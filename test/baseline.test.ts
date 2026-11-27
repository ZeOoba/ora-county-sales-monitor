/**
 * Per-county LATE-POSTED baseline (audit 2026-11-23, M01-global-baseline-late-posted). Synthetic counties,
 * no network. A county appended to COUNTIES after the sync's first cycle, or one whose first cycle failed,
 * must treat ITS first successful cycle as its baseline: its 12-month backlog is not LATE-POSTED and gets no
 * Days to First Seen. Established counties keep flagging genuinely late deeds.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { COUNTIES, SEED_VERIFIED } from "../src/index.js";
import { isoDaysAgo, type ParcelSale } from "../src/rules.js";
import type { CountyAdapter } from "../src/counties/types.js";

const TODAY = new Date().toISOString().slice(0, 10);
const d = (days: number) => isoDaysAgo(TODAY, days);

const R = (o: Partial<ParcelSale>): ParcelSale => ({
  parcelId: "X", address: "1 TEST ST", saleDate: d(120), price: 1_000_000, bldgSf: 10_000, assessed: 800_000,
  buyer: "ACME LLC", seller: "not published", useCode: "340", useDescription: "", validityCode: "", instrument: "",
  sfSource: "in-layer", source: "synthetic", ...o,
});

type Change = { type: string; key: string; properties?: Record<string, unknown[]> };
type State = Record<string, unknown> & { seen: Record<string, string> };
type Res = { changes: Change[]; hasMore: boolean; nextUserContext: State };
const flags = (c: Change) => JSON.stringify(c.properties!.Flags ?? "");
const lag = (c: Change) => JSON.stringify(c.properties!["Days to First Seen"] ?? "");
const late = (c: Change) => flags(c).includes("LATE-POSTED");

const rowsByCounty: Record<string, ParcelSale[]> = {};
const failing = new Set<string>();
const adapter = (county: string): CountyAdapter => ({
  county, state: "OH", market: "Columbus OH",
  async pull() {
    if (failing.has(county)) throw new Error("synthetic outage");
    const rows = rowsByCounty[county] ?? [];
    return { rows, meta: { rawCount: rows.length, maxSaleDate: TODAY, notes: [], warn: false } };
  },
});
COUNTIES.splice(0, COUNTIES.length, adapter("OldCo"), adapter("NewCo"), adapter("FlakyCo"));

/** Run one whole cycle dated `cycleDate` from `st`; return the comp upserts and the closing state. */
async function cycle(st: State, cycleDate: string): Promise<{ ups: Change[]; st: State }> {
  let s: State = { ...st, cycle: { date: cycleDate, countyIdx: 0, page: 0 } };
  const ups: Change[] = [];
  for (let i = 0; i < 50; i++) {
    const r = (await worker.run("countySalesSync", { state: s }, { concreteOutput: true })) as Res;
    ups.push(...r.changes.filter((c) => c.type === "upsert"));
    s = r.nextUserContext;
    if (!r.hasMore) return { ups, st: s };
  }
  throw new Error("cycle did not finish");
}
/** Replace the reviewed seed map (the deploy gate's evidence) for one test. */
const verify = (m: Record<string, string>) => {
  for (const k of Object.keys(SEED_VERIFIED)) delete SEED_VERIFIED[k];
  Object.assign(SEED_VERIFIED, m);
};
const keyFor = (county: string, parcel: string, saleDate: string, price = 1_000_000) =>
  `${county}|${parcel}|${saleDate}|${price}`;

test("a county appended after the global baseline gets its own baseline (no false LATE-POSTED backlog)", async () => {
  const base = d(40);
  rowsByCounty.OldCo = [R({ parcelId: "O1", saleDate: d(200) })];
  rowsByCounty.NewCo = [R({ parcelId: "N1", saleDate: d(150) }), R({ parcelId: "N2", saleDate: d(60), price: 2_000_000 })];
  rowsByCounty.FlakyCo = [];
  // Sync already ran a cycle on `base` with OldCo only (NewCo did not exist then).
  const st0: State = { v: 1, baselineDate: base, seen: { [keyFor("OldCo", "O1", d(200))]: base } };

  const { ups } = await cycle(st0, d(10));
  for (const c of ups.filter((x) => x.key.startsWith("NewCo|"))) {
    assert.ok(!late(c), `NewCo backlog row ${c.key} must not be LATE-POSTED on its first cycle`);
    assert.ok(!/\d/.test(lag(c)), `NewCo backlog row ${c.key} must have no Days to First Seen (got ${lag(c)})`);
  }
  assert.equal(ups.filter((x) => x.key.startsWith("NewCo|")).length, 2);
});

test("after its baseline, a newly appearing old deed in the appended county IS LATE-POSTED", async () => {
  rowsByCounty.OldCo = [];
  rowsByCounty.NewCo = [R({ parcelId: "N1", saleDate: d(150) })];
  rowsByCounty.FlakyCo = [];
  const first = await cycle({ v: 1, baselineDate: d(60), seen: {} }, d(20));
  assert.ok(!first.ups.some(late), "first NewCo cycle is its baseline");
  rowsByCounty.NewCo.push(R({ parcelId: "N9", saleDate: d(90), price: 3_000_000 }));
  const second = await cycle(first.st, d(5));
  const n9 = second.ups.find((c) => c.key === keyFor("NewCo", "N9", d(90), 3_000_000));
  assert.ok(n9 && late(n9), "a deed first seen 85 days after sale, after NewCo's baseline, is LATE-POSTED");
  const n1 = second.ups.find((c) => c.key === keyFor("NewCo", "N1", d(150)));
  assert.ok(n1 && !late(n1), "the baseline backlog row stays clean on later cycles");
});

test("a county whose first cycle FAILED takes its first successful cycle as baseline", async () => {
  rowsByCounty.OldCo = [];
  rowsByCounty.NewCo = [];
  rowsByCounty.FlakyCo = [R({ parcelId: "F1", saleDate: d(100) })];
  failing.add("FlakyCo");
  const c1 = await cycle({ v: 1, seen: {} }, d(30)); // global baseline set here; FlakyCo emitted nothing
  assert.equal(c1.ups.length, 0);
  failing.delete("FlakyCo");
  const c2 = await cycle(c1.st, d(15));
  const f1 = c2.ups.find((c) => c.key.startsWith("FlakyCo|"));
  assert.ok(f1 && !late(f1), "FlakyCo's backlog is not LATE-POSTED on its first successful cycle");
});

test("existing state (no per-county baselines yet) heals: a late-added county's rows lose the false flag", async () => {
  const globalBase = d(50);
  const newCoFirst = d(30); // NewCo's first cycle, after the global baseline: today's code flagged its backlog
  rowsByCounty.OldCo = [R({ parcelId: "O1", saleDate: d(200) })];
  rowsByCounty.NewCo = [R({ parcelId: "N1", saleDate: d(150) })];
  rowsByCounty.FlakyCo = [];
  const st: State = {
    v: 1,
    baselineDate: globalBase,
    seen: { [keyFor("OldCo", "O1", d(200))]: globalBase, [keyFor("NewCo", "N1", d(150))]: newCoFirst },
  };
  verify({ OldCo: globalBase, NewCo: newCoFirst });
  const { ups, st: after } = await cycle(st, d(2));
  const n1 = ups.find((c) => c.key === keyFor("NewCo", "N1", d(150)));
  assert.ok(n1 && !late(n1), "NewCo's baseline-cycle row is re-upserted without LATE-POSTED");
  const o1 = ups.find((c) => c.key === keyFor("OldCo", "O1", d(200)));
  assert.ok(o1 && !late(o1));
  const cb = (after as { countyBaseline?: Record<string, string> }).countyBaseline;
  assert.equal(cb?.NewCo, newCoFirst, "derived NewCo baseline is persisted");
  assert.equal(cb?.OldCo, globalBase);
});

test("no regression: an established county still flags a genuinely late deed", async () => {
  const base = d(60);
  rowsByCounty.OldCo = [R({ parcelId: "O1", saleDate: d(200) }), R({ parcelId: "O2", saleDate: d(100), price: 4_000_000 })];
  rowsByCounty.NewCo = [];
  rowsByCounty.FlakyCo = [];
  const st: State = { v: 1, baselineDate: base, seen: { [keyFor("OldCo", "O1", d(200))]: base } };
  verify({ OldCo: base });
  const { ups } = await cycle(st, d(3));
  const o2 = ups.find((c) => c.key === keyFor("OldCo", "O2", d(100), 4_000_000));
  assert.ok(o2 && late(o2), "O2 first seen 97 days after sale, after OldCo's baseline: LATE-POSTED");
  assert.ok(lag(o2!).includes("97"), `Days to First Seen = 97 (got ${lag(o2!)})`);
});

test("keys left by a county's FAILED partial cycle never become its baseline (review C2)", async () => {
  // State after the seed ran, where NewCo's earlier cycle wrote page 0 (100 keys) on d(40) and then threw on
  // page 1: no pinned baseline. Its next full cycle is the baseline, so none of its 250 rows is LATE-POSTED.
  const failedOn = d(40);
  const rows = Array.from({ length: 250 }, (_, i) =>
    R({ parcelId: `P${String(i).padStart(3, "0")}`, saleDate: d(100 + (i % 200)), price: 1_000_000 + i }));
  rowsByCounty.OldCo = [];
  rowsByCounty.NewCo = rows;
  rowsByCounty.FlakyCo = [];
  const seen: Record<string, string> = {};
  for (const r of rows.slice(0, 100)) seen[keyFor("NewCo", r.parcelId, r.saleDate, r.price!)] = failedOn;
  const st: State = { v: 1, baselineDate: d(90), baselineSeeded: true, seen };
  // Cycle dates are unique per test: processCounty memoizes a pull for 15 min per county+window.
  const { ups, st: after } = await cycle(st, d(6));
  const newCo = ups.filter((c) => c.key.startsWith("NewCo|"));
  assert.equal(newCo.length, 250, "all three pages emitted");
  assert.equal(newCo.filter(late).length, 0, "no row judged against the failed cycle's date");
  assert.equal((after as { countyBaseline?: Record<string, string> }).countyBaseline?.NewCo, d(6));
});

test("a multi-page first cycle flags nothing and pins once; an empty pull pins nothing", async () => {
  rowsByCounty.OldCo = [];
  rowsByCounty.NewCo = Array.from({ length: 230 }, (_, i) =>
    R({ parcelId: `Q${String(i).padStart(3, "0")}`, saleDate: d(60 + i), price: 2_000_000 + i }));
  rowsByCounty.FlakyCo = []; // succeeds with zero rows
  const { ups, st: after } = await cycle({ v: 1, seen: {} }, d(8));
  assert.equal(ups.filter(late).length, 0);
  const cb = (after as { countyBaseline?: Record<string, string> }).countyBaseline ?? {};
  assert.equal(cb.NewCo, d(8));
  assert.equal(cb.FlakyCo, undefined, "an empty pull is not a baseline");
  // FlakyCo's first real rows, next cycle, are its backlog: not LATE-POSTED.
  rowsByCounty.FlakyCo = [R({ parcelId: "F7", saleDate: d(120) })];
  const next = await cycle(after, d(1));
  const f7 = next.ups.find((c) => c.key.startsWith("FlakyCo|"));
  assert.ok(f7 && !late(f7));
});

test("the seed refuses a county with no reviewed date and seeds the reviewed date on a mismatch", async () => {
  // Pre-deploy state: NewCo's only earlier cycle wrote page 0 on d(45) and threw on page 1. The derived seed
  // (earliest First Seen) would be d(45), but no completed cycle ran that day, so the reviewed map lacks it.
  const failedOn = d(45);
  const rows = Array.from({ length: 220 }, (_, i) =>
    R({ parcelId: `S${String(i).padStart(3, "0")}`, saleDate: d(100 + (i % 200)), price: 5_000_000 + i }));
  rowsByCounty.OldCo = [R({ parcelId: "O1", saleDate: d(200) })];
  rowsByCounty.NewCo = rows;
  rowsByCounty.FlakyCo = [];
  const seen: Record<string, string> = { [keyFor("OldCo", "O1", d(200))]: d(70) };
  for (const r of rows.slice(0, 100)) seen[keyFor("NewCo", r.parcelId, r.saleDate, r.price!)] = failedOn;
  verify({ OldCo: d(70) }); // NewCo absent: unverified
  const { ups, st: after } = await cycle({ v: 1, baselineDate: d(70), seen }, d(7));
  assert.equal(ups.filter((c) => c.key.startsWith("NewCo|")).filter(late).length, 0, "no row judged against the partial date");
  const cb = (after as { countyBaseline?: Record<string, string> }).countyBaseline ?? {};
  assert.equal(cb.OldCo, d(70), "the verified county is seeded");
  assert.equal(cb.NewCo, d(7), "the refused county re-baselines on its next full cycle");

  // Reviewed date later than derived (keys from a partial cycle before the verified one): the reviewed date wins,
  // so the partial cycle's keys are backlog and a genuinely late deed after it is still flagged.
  rowsByCounty.OldCo = [R({ parcelId: "O1", saleDate: d(200) }), R({ parcelId: "O4", saleDate: d(150), price: 7_000_000 })];
  verify({ OldCo: d(60) });
  const seen2 = { [keyFor("OldCo", "O1", d(200))]: d(70), [keyFor("OldCo", "O4", d(150), 7_000_000)]: d(50) };
  const r2 = await cycle({ v: 1, baselineDate: d(70), seen: seen2 }, d(4));
  const cb2 = (r2.st as { countyBaseline?: Record<string, string> }).countyBaseline ?? {};
  assert.equal(cb2.OldCo, d(60), "a mismatch seeds the reviewed date, not the derived one");
  const o1 = r2.ups.find((c) => c.key === keyFor("OldCo", "O1", d(200)));
  const o4 = r2.ups.find((c) => c.key === keyFor("OldCo", "O4", d(150), 7_000_000));
  assert.ok(o1 && !late(o1), "a key from before the reviewed cycle is backlog");
  assert.ok(o4 && late(o4), "a deed first seen after the reviewed cycle, 100 days after sale, keeps LATE-POSTED");
});

test("a deploy that lands mid-cycle defers the seed to the next cycle boundary", async () => {
  // First execute after deploy finds a cycle already past county 0: seeding now could pin a partial cycle.
  rowsByCounty.OldCo = [R({ parcelId: "O1", saleDate: d(200) }), R({ parcelId: "O3", saleDate: d(100), price: 6_000_000 })];
  rowsByCounty.NewCo = [R({ parcelId: "N5", saleDate: d(90) })];
  rowsByCounty.FlakyCo = [];
  const base = d(66);
  verify({ OldCo: base });
  let s: State = { v: 1, baselineDate: base, seen: { [keyFor("OldCo", "O1", d(200))]: base }, cycle: { date: d(9), countyIdx: 1, page: 0 } };
  for (let i = 0; i < 20; i++) {
    const r = (await worker.run("countySalesSync", { state: s }, { concreteOutput: true })) as Res;
    s = r.nextUserContext;
    if (!r.hasMore) break;
  }
  assert.notEqual(s.baselineSeeded, true, "cycle closed without seeding: the seed is still owed");
  assert.equal((s as { countyBaseline?: Record<string, string> }).countyBaseline, undefined, "nothing pinned while unseeded");
  // Cycle dates stay unique across tests (15-min pull memo). Next cycle starts at a boundary: the seed runs and OldCo keeps its reviewed baseline, so O3 is LATE-POSTED.
  const { ups, st: after } = await cycle(s, d(12));
  const cb = (after as { countyBaseline?: Record<string, string> }).countyBaseline ?? {};
  assert.equal(cb.OldCo, base);
  const o3 = ups.find((c) => c.key === keyFor("OldCo", "O3", d(100), 6_000_000));
  assert.ok(o3 && late(o3), "a late deed in the established county is flagged once seeded");
  assert.equal(cb.NewCo, d(12), "an unverified county re-baselines instead of being seeded");
});

test("a deploy that lands mid-way through county 0's pages also defers the seed", async () => {
  rowsByCounty.OldCo = Array.from({ length: 150 }, (_, i) =>
    R({ parcelId: `M${String(i).padStart(3, "0")}`, saleDate: d(80 + i), price: 8_000_000 + i }));
  rowsByCounty.NewCo = [];
  rowsByCounty.FlakyCo = [];
  const base = d(77);
  verify({ OldCo: base });
  let s: State = { v: 1, baselineDate: base, seen: {}, cycle: { date: d(13), countyIdx: 0, page: 1 } };
  for (const r of rowsByCounty.OldCo.slice(0, 100)) s.seen[keyFor("OldCo", r.parcelId, r.saleDate, r.price!)] = d(13);
  for (let i = 0; i < 20; i++) {
    const r = (await worker.run("countySalesSync", { state: s }, { concreteOutput: true })) as Res;
    s = r.nextUserContext;
    if (!r.hasMore) break;
  }
  assert.notEqual(s.baselineSeeded, true, "page > 0 on county 0 is mid-cycle: the seed is still owed");
  assert.equal((s as { countyBaseline?: Record<string, string> }).countyBaseline, undefined);
});
