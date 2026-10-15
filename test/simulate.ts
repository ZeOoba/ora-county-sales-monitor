/**
 * Local end-to-end run: drives both syncs through the SDK's real handler (worker.run, concreteOutput)
 * against LIVE county endpoints, exactly as the runtime would, and asserts the sync contract.
 * Writes nothing to Notion. Usage: npx tsx test/simulate.ts
 */
import assert from "node:assert/strict";
import worker from "../src/index.js";

type Change = { type: string; key: string; properties: Record<string, unknown[]> };
type Result = { changes: Change[]; hasMore: boolean; nextUserContext?: unknown };

const txt = (v: unknown[] | undefined) => (v && v.length ? String((v as unknown[][])[0][0]) : "");

async function cycle(key: string, state: unknown) {
  const all: Change[] = [];
  let calls = 0;
  for (;;) {
    const r = (await worker.run(key, { state }, { concreteOutput: true })) as Result;
    calls++;
    assert.ok(r.changes.filter((c) => c.type !== "delete").length <= 100, `batch of ${r.changes.length} > 100`);
    all.push(...r.changes);
    state = r.nextUserContext;
    if (!r.hasMore) break;
    assert.ok(state !== undefined, "hasMore without nextState");
    assert.ok(calls < 50, "runaway cycle");
  }
  return { all, state, calls };
}

const t0 = Date.now();
const c1 = await cycle("countySalesSync", undefined);
const keys = c1.all.filter((c) => c.type !== "delete").map((c) => c.key);
assert.equal(new Set(keys).size, keys.length, "duplicate comp keys within a cycle");
for (const c of c1.all.filter((c) => c.type !== "delete")) assert.equal(txt(c.properties["Comp Key"]), c.key, "key ≠ Comp Key property");

const byCounty = new Map<string, Change[]>();
for (const c of c1.all) {
  const k = c.key.split("|")[0];
  byCounty.set(k, [...(byCounty.get(k) ?? []), c]);
}
// Cycle 2 asserts exactly one LATE-POSTED key, so a county missing from cycle 1 (its pull failed or was skipped
// as degraded) would surface there as a wall of false late keys. Fail here, with the cause, instead.
for (const county of ["Franklin", "Baltimore County", "Polk"]) {
  assert.ok(byCounty.has(county), `${county} emitted no rows in cycle 1 (pull failed or degraded); rerun`);
}
console.log(`comps cycle: ${c1.calls} executes, ${c1.all.length} rows, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
for (const [k, rows] of byCounty) {
  const psf = rows.map((r) => Number(txt(r.properties["Price PSF"]))).filter((x) => x > 0).sort((a, b) => a - b);
  const flags = new Map<string, number>();
  for (const r of rows) for (const f of (r.properties.Flags as unknown[][] | undefined) ?? []) {
    for (const v of String(f[0]).split(",")) flags.set(v.trim(), (flags.get(v.trim()) ?? 0) + 1);
  }
  const dates = rows.map((r) => r.key.split("|")[2]).sort();
  console.log(
    `  ${k.padEnd(17)} rows=${String(rows.length).padStart(3)}  clean$/SF n=${String(psf.length).padStart(3)}  median=${psf.length ? psf[Math.floor(psf.length / 2)] : "-"}  dates ${dates[0]}..${dates.at(-1)}`,
  );
  console.log(`  ${"".padEnd(17)} flags ${JSON.stringify(Object.fromEntries(flags))}`);
}
const st = c1.state as { v: number; baselineDate: string; seen: Record<string, string> };
assert.equal(st.v, 1);
assert.equal(Object.keys(st.seen).length, keys.length);
console.log(`state: baseline ${st.baselineDate}, ${Object.keys(st.seen).length} keys, ${JSON.stringify(st).length} bytes`);
assert.ok(!c1.all.some((c) => txt(c.properties.Flags).includes("LATE-POSTED")), "LATE-POSTED on baseline cycle");

// Second cycle one week later, with one key removed from state to simulate a deed that posted late.
const realNow = Date.now;
Date.now = () => realNow() + 7 * 86_400_000;
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...a: ConstructorParameters<typeof Date>) { super(...(a.length ? a : [Date.now()])); }
  static now() { return realNow() + 7 * 86_400_000; }
} as DateConstructor;
// The victim must still be inside the cycle-2 window (a 365-day window that has rolled forward 7 days) and old
// enough to read as late. Pick a plain single-parcel key from the middle of that band; taking the oldest key
// in the window picks a sale that rolls out of it within a week, which breaks the assertion below.
const isoAgo = (days: number) => new RealDate(realNow() - days * 86_400_000).toISOString().slice(0, 10);
const [bandFrom, bandTo] = [isoAgo(340), isoAgo(60)];
const band = keys
  .filter((k) => !k.split("|")[1].includes("+") && k.split("|")[2] >= bandFrom && k.split("|")[2] < bandTo)
  .sort((a, b) => a.split("|")[2].localeCompare(b.split("|")[2]) || a.localeCompare(b));
assert.ok(band.length > 0, `no cycle-1 key dated ${bandFrom}..${bandTo} to use as the late-posted victim`);
const victim = band[Math.floor(band.length / 2)];
const st2 = structuredClone(st);
delete st2.seen[victim];
const c2 = await cycle("countySalesSync", st2);
const late = c2.all.filter((c) => (c.properties.Flags as unknown[][]).some((f) => String(f[0]).includes("LATE-POSTED")));
assert.deepEqual(late.map((c) => c.key), [victim], "exactly the late key flagged");
const carried = c2.all.find((c) => c.key === keys[0])!;
assert.equal(txt(carried.properties["First Seen"]).length > 0, true);
console.log(`cycle 2 (+7d): ${c2.all.length} rows, LATE-POSTED = ${late.map((c) => c.key).join(", ")}`);
globalThis.Date = RealDate;

const cov = await cycle("countySalesCoverageSync", undefined);
console.log(`coverage cycle: ${cov.calls} executes, ${cov.all.length} rows`);
for (const c of cov.all) {
  const p = c.properties;
  console.log(`  ${txt(p.Name).padEnd(28)} ${txt(p.Status).padEnd(21)} txns=${txt(p.Transactions) || "-"} median=${txt(p["Median PSF"]) || "-"} newestSale=${dateOf(p["Newest Sale Date"])} | ${txt(p.Notes).slice(0, 110)}`);
}
function dateOf(v: unknown[] | undefined) {
  const s = JSON.stringify(v ?? []);
  return s.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "-";
}
console.log("ALL ASSERTIONS PASSED");
