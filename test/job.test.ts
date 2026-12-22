/** The GitHub weekly job: value conversion, state rebuild, write order, refusals. Synthetic data, fake Notion, no network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { COUNTIES, SEED_VERIFIED } from "../src/index.js";
import { isoDaysAgo, type ParcelSale } from "../src/rules.js";
import type { CountyAdapter } from "../src/counties/types.js";
import { COMPS, COVERAGE, readProps, toNotion } from "../src/job/values.js";
import { NotionClient, NotionError } from "../src/job/notion.js";
import { runWeekly, rebuildState } from "../src/job/weekly.js";
import { JobError } from "../src/job/errors.js";
import { migrate } from "../src/job/migrate.js";
import { cli, describe } from "../src/job/cli.js";

const TODAY = new Date().toISOString().slice(0, 10);
const ago = (n: number) => isoDaysAgo(TODAY, n);
const sale = (o: Partial<ParcelSale>): ParcelSale => ({
  parcelId: "P1", address: "1 TEST ST", saleDate: ago(90), price: 1_000_000, bldgSf: 10_000, assessed: 900_000,
  buyer: "ACME LLC", seller: "S LLC", useCode: "340", useDescription: "", validityCode: "", instrument: "",
  sfSource: "in-layer", source: "synthetic", ...o,
});

type Page = { id: string; ds: string; properties: Record<string, unknown>; in_trash?: boolean };
/** In-memory Notion: stores written properties and reads them back in the API's response shape. */
class FakeNotion {
  pages: Page[] = [];
  log: string[] = [];
  fail: (op: string, body: unknown) => boolean = () => false;
  private n = 0;
  sorts: string[] = [];
  async queryAll(ds: string, sortBy: string) {
    this.sorts.push(`${ds}:${sortBy}`);
    return this.pages.filter((p) => p.ds === ds && !p.in_trash).map((p) => ({ id: p.id, properties: p.properties }));
  }
  async create(ds: string, properties: Record<string, unknown>) {
    if (this.fail("create", properties)) throw new NotionError(500, "internal_server_error");
    this.log.push("create");
    this.pages.push({ id: `pg${++this.n}`, ds, properties: response(properties) });
  }
  async update(id: string, properties: Record<string, unknown>) {
    if (this.fail("update", properties)) throw new NotionError(500, "internal_server_error");
    this.log.push("update");
    const p = this.pages.find((x) => x.id === id)!;
    p.properties = { ...p.properties, ...response(properties) };
  }
  async trash(id: string) {
    if (this.fail("trash", id)) throw new NotionError(500, "internal_server_error");
    this.log.push("trash");
    this.pages.find((x) => x.id === id)!.in_trash = true;
  }
}
/** Written value -> read value: text gains plain_text, as the real API does. */
function response(props: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(props).map(([k, v]) => {
    const [type, val] = Object.entries(v as Record<string, unknown>)[0];
    const out = type === "title" || type === "rich_text"
      ? (val as { text: { content: string } }[]).map((t) => ({ plain_text: t.text.content }))
      : val;
    return [k, { type, [type]: out }];
  }));
}

const rows: Record<string, ParcelSale[] | Error> = {};
/** Runs before each pull of a county; lets a test change what the next pull returns. */
const onPull: Record<string, () => void> = {};
const metaFor: Record<string, object> = {};
const ctxSeen: Record<string, unknown> = {};
const pricedSeen: Record<string, string[] | undefined> = {};
const adapter = (county: string, deedGroups = false): CountyAdapter => ({
  county, state: "OH", market: "Columbus OH", deedGroups,
  async pull(_w, _wait, ctx) {
    const r = rows[county] ?? [];
    ctxSeen[county] = ctx?.sfCache;
    pricedSeen[county] = ctx?.pricedSources;
    onPull[county]?.();
    if (r instanceof Error) throw r;
    return { rows: r, meta: { rawCount: r.length, maxSaleDate: TODAY, notes: ["note"], warn: false, ...metaFor[county] } };
  },
});
COUNTIES.splice(0, COUNTIES.length, adapter("A", true), adapter("B"), adapter("Hamilton"));
for (const k of Object.keys(SEED_VERIFIED)) delete SEED_VERIFIED[k];
Object.assign(SEED_VERIFIED, { A: ago(60), B: ago(60) });

const DS = { comps: "c", coverage: "v" };
/** The engine memoizes a county's pull for 15 minutes per window; step the clock so each case pulls afresh. */
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const fresh = () => { skew += 16 * 60_000; };
const seed = (key: string, firstSeen: string) =>
  response(toNotion({ "Property Address": [["old"]], "Comp Key": [[key]], County: [[key.split("|")[0]]],
    "First Seen": [["‣", [["d", { type: "date", start_date: firstSeen }]]]] } as never, COMPS));
const start = (...keys: [string, string][]) => {
  fresh();
  const n = new FakeNotion();
  keys.forEach(([k, d], i) => n.pages.push({ id: `old${i}`, ds: "c", properties: seed(k, d) }));
  return n;
};
const comps = (n: FakeNotion) => n.pages.filter((p) => p.ds === "c" && !p.in_trash).map((p) => readProps(p.properties, COMPS));
const cov = (n: FakeNotion, county: string) =>
  n.pages.filter((p) => p.ds === "v").map((p) => readProps(p.properties, COVERAGE)).find((p) => p.County === county)!;
const quiet = { log: () => {}, pauseMs: 0 };

test("SDK values convert to Notion REST values, blanks clear, long text is chunked", () => {
  const out = toNotion({ "Property Address": [["1 MAIN"]], "Sale Price": [["1500000"]], "Building SF": [], Buyer: [[""]],
    Flags: [["NONARMS,MULTI-PARCEL"]], "Parcel ID": [["x".repeat(4100)]], County: [["Cook"]],
    "Sale Date": [["‣", [["d", { type: "date", start_date: "2026-01-02" }]]]] } as never, COMPS) as Record<string, never>;
  assert.deepEqual(out["Sale Price"], { number: 1_500_000 });
  assert.deepEqual(out["Building SF"], { number: null });
  assert.deepEqual(out.Buyer, { rich_text: [] });
  assert.deepEqual(out.Flags, { multi_select: [{ name: "NONARMS" }, { name: "MULTI-PARCEL" }] });
  assert.deepEqual(out["Sale Date"], { date: { start: "2026-01-02" } });
  assert.deepEqual((out["Parcel ID"] as { rich_text: { text: { content: string } }[] }).rich_text.map((t) => t.text.content.length), [1900, 1900, 300]);
  assert.throws(() => toNotion({ Nope: [["x"]] } as never, COMPS), /unknown property/);
});

test("a known row keeps its First Seen and is updated; a new late row is created and flagged", async () => {
  rows.A = [sale({}), sale({ parcelId: "P2", saleDate: ago(80) })];
  rows.B = [];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  const by = new Map(comps(n).map((p) => [p["Comp Key"], p]));
  assert.equal(by.size, 2);
  assert.equal(by.get(`A|P1|${ago(90)}|1000000`)!["First Seen"], ago(70));
  assert.deepEqual(by.get(`A|P2|${ago(80)}|1000000`)!.Flags, ["LATE-POSTED"]);
  assert.equal(cov(n, "A").Status, "OK");
  assert.equal(r.ok, true);
});

test("a dry run writes nothing", async () => {
  rows.A = [sale({}), sale({ parcelId: "P2", saleDate: ago(80) })];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  const r = await runWeekly(n, DS, { dryRun: true, ...quiet });
  assert.deepEqual(n.log, []);
  assert.equal(r.planned.creates, 1);
  assert.equal(r.planned.updates, 1);
});

const regroup = () => {
  rows.A = [sale({ parcelId: "P1", conveyNumber: "D1" } as never), sale({ parcelId: "P2", conveyNumber: "D1" } as never)];
  return start([`A|P1|${ago(90)}|1000000`, ago(70)], [`A|P2|${ago(90)}|1000000`, ago(65)]);
};
test("a regroup trashes the stale rows only after the replacement is saved, and carries First Seen", async () => {
  const n = regroup();
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  const left = comps(n);
  assert.equal(left.length, 1);
  assert.equal(left[0]["First Seen"], ago(70));
  assert.ok(n.log.indexOf("trash") > n.log.indexOf("create"));
});

test("a failed save leaves stale rows alone, marks the county ERROR and fails the run", async () => {
  const n = regroup();
  n.fail = (op, body) => op === "create" && "Comp Key" in (body as object);
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.ok(!n.log.includes("trash"));
  assert.equal(cov(n, "A").Status, "ERROR");
  assert.equal(cov(n, "B").Status, "OK");
  assert.equal(r.ok, false);
});

test("one county's failed pull does not stop the others, and a dead source fails the run", async () => {
  rows.A = [sale({})];
  rows.B = new Error("Polk deed source failed: got a web page, not data (source moved or retired?)");
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.equal(cov(n, "B").Status, "ERROR");
  assert.match(cov(n, "B").Notes as string, /source moved or retired/);
  assert.equal(r.ok, false);
  rows.B = new Error("HTTP 500");
  const n2 = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  const r2 = await runWeekly(n2, DS, { dryRun: false, ...quiet });
  assert.equal(cov(n2, "B").Status, "ERROR");
  assert.equal(cov(n2, "A").Status, "OK");
  assert.equal(r2.ok, false);
  rows.B = [];
});

test("an empty or duplicate-keyed comps database is refused before any write", async () => {
  const empty = start();
  await assert.rejects(runWeekly(empty, DS, { dryRun: false, ...quiet }), /empty/);
  const k = `A|P1|${ago(90)}|1000000`;
  const dup = start([k, ago(70)], [k, ago(60)]);
  await assert.rejects(runWeekly(dup, DS, { dryRun: false, ...quiet }), /duplicate/);
  assert.deepEqual([...empty.log, ...dup.log], []);
});

test("a same-day rerun updates Coverage in place", async () => {
  rows.A = [sale({})];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  const before = n.pages.length;
  fresh();
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.equal(n.pages.length, before);
});

test("state rebuild: reviewed baseline wins, else the first Coverage row with sales; footprint SF is cached", () => {
  const c = (o: Record<string, unknown>) => ({ id: "x", props: o });
  const st = rebuildState(
    [c({ "Comp Key": "Hamilton|H1|2026-01-01|5", County: "Hamilton", "First Seen": "2026-11-14", "Parcel ID": "H1", "Building SF": 900, "SF Source": "footprint", "Parcel Count": 1 })],
    [c({ County: "New", "Run Date": "2026-12-07", Status: "OK", Transactions: 0 }), c({ County: "New", "Run Date": "2026-12-21", Status: "OK", Transactions: 3 }),
     c({ County: "New", "Run Date": "2026-12-14", Status: "ERROR", Transactions: 9 }), c({ County: "A", "Run Date": "2026-12-28", Status: "OK", Transactions: 4 })],
  );
  assert.equal(st.countyBaseline!.New, "2026-12-21");
  assert.equal(st.countyBaseline!.A, ago(60));
  assert.equal(st.baselineSeeded, true);
  assert.deepEqual(st.sf!.Hamilton, { H1: [900, "2026-11-14"] });
});

test("migration copies by key, verifies every field, and is safe to repeat", async () => {
  const n = start();
  n.pages.push({ id: "w1", ds: "oldc", properties: seed("A|P1|2026-01-01|5", "2026-10-02") });
  n.pages.push({ id: "w2", ds: "oldc", properties: seed("B|P9|2026-01-01|5", "2026-10-02") });
  const a = await migrate(n, "oldc", "c", COMPS, { dryRun: false, ...quiet });
  assert.deepEqual([a.copied, a.mismatched], [2, 0]);
  const b = await migrate(n, "oldc", "c", COMPS, { dryRun: false, ...quiet });
  assert.deepEqual([b.copied, b.mismatched], [0, 0]);
  // A row already there but wrong is caught on every run, not only the run that copied it.
  const bad = n.pages.find((p) => p.ds === "c")!;
  bad.properties = { ...bad.properties, Buyer: { type: "rich_text", rich_text: [{ plain_text: "WRONG" }] } };
  for (const dryRun of [true, false]) {
    const c = await migrate(n, "oldc", "c", COMPS, { dryRun, ...quiet });
    assert.deepEqual([c.missing, c.mismatched], [0, 1]);
  }
  assert.ok(n.pages.filter((p) => p.ds === "oldc").every((p) => !p.in_trash));
  assert.deepEqual(n.log, ["create", "create"]);
});

test("migration reports rows that failed to copy", async () => {
  const n = start();
  n.pages.push({ id: "w1", ds: "oldc", properties: seed("A|P1|2026-01-01|5", "2026-10-02") });
  assert.equal((await migrate(n, "oldc", "c", COMPS, { dryRun: true, ...quiet })).missing, 1);
  n.fail = () => true;
  assert.equal((await migrate(n, "oldc", "c", COMPS, { dryRun: false, ...quiet })).missing, 1);
});

test("a pull that fails for comps can never read OK in Coverage, even if a second pull would work", async () => {
  rows.A = [sale({})];
  rows.B = new Error("HTTP 500");
  onPull.B = () => { rows.B = [sale({ parcelId: "B1" })]; };
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  delete onPull.B;
  rows.B = [];
  assert.equal(cov(n, "B").Status, "ERROR");
  assert.equal(comps(n).filter((p) => p.County === "B").length, 0);
  assert.equal(r.ok, false);
});

test("a degraded pull saves no comps, reads WARN, and is never a baseline", async () => {
  rows.A = [sale({})];
  rows.B = [sale({ parcelId: "B1" })];
  metaFor.B = { skipComps: true };
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  delete metaFor.B;
  rows.B = [];
  assert.equal(cov(n, "B").Status, "WARN");
  assert.equal(cov(n, "B").Transactions, null);
  assert.equal(comps(n).filter((p) => p.County === "B").length, 0);
});

test("two sales with one key are saved as one row", async () => {
  rows.A = [];
  rows.B = [sale({ parcelId: "B1", conveyNumber: "D1" } as never), sale({ parcelId: "B1", conveyNumber: "D2", buyer: "LAST LLC" } as never)];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  rows.B = [];
  assert.equal(comps(n).filter((p) => p.County === "B").length, 1);
  assert.equal(r.ok, true);
  fresh();
  await runWeekly(n, DS, { dryRun: false, ...quiet });
});

test("the footprint cache is saved whole in Coverage and read back, including parcels with no footprint", async () => {
  rows.A = [sale({})];
  const cache = { H1: [900, "2026-11-14"], H2: [0, "2026-12-01"], H3: [200000, "2026-12-01"] };
  metaFor.Hamilton = { sfCache: cache };
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  delete metaFor.Hamilton;
  rows.Hamilton = new Error("HTTP 500"); // a failed week must not lose it
  fresh();
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  rows.Hamilton = [];
  fresh();
  ctxSeen.Hamilton = undefined;
  await runWeekly(n, DS, { dryRun: true, ...quiet });
  assert.deepEqual(ctxSeen.Hamilton, cache);
});

test("too many removals: nothing is removed, the county reads ERROR, and a reviewed limit clears it", async () => {
  const n = regroup();
  const r = await runWeekly(n, DS, { dryRun: false, maxRemovals: 1, ...quiet });
  assert.ok(!n.log.includes("trash"));
  assert.equal(cov(n, "A").Status, "ERROR");
  assert.equal(r.ok, false);
  fresh();
  const r2 = await runWeekly(n, DS, { dryRun: false, maxRemovals: 2, ...quiet });
  assert.equal(comps(n).length, 1);
  assert.equal(comps(n)[0]["First Seen"], ago(70));
  assert.equal(r2.ok, true);
});

test("failed removals and failed Coverage saves fail the run", async () => {
  const n = regroup();
  n.fail = (op) => op === "trash";
  assert.equal((await runWeekly(n, DS, { dryRun: false, ...quiet })).ok, false);
  assert.equal(cov(n, "A").Status, "ERROR");
  rows.A = [sale({})];
  const m = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  m.fail = (op, body) => op === "create" && "Coverage Key" in (body as object);
  assert.equal((await runWeekly(m, DS, { dryRun: false, ...quiet })).ok, false);
});

test("a Notion outage stops saving after a few failures but Coverage is still attempted", async () => {
  rows.A = Array.from({ length: 30 }, (_, i) => sale({ parcelId: `Q${i}`, saleDate: ago(40 + i) }));
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  let tries = 0;
  n.fail = (_op, body) => "Comp Key" in (body as object) && !!++tries;
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.equal(tries, 6, "five in a row, one pause, one last try");
  assert.equal(cov(n, "A").Status, "ERROR");
  assert.equal(r.ok, false);
});

test("a wholly blank row is ignored; a row with a title but no key stops the run", async () => {
  rows.A = [sale({})];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  n.pages.push({ id: "blank", ds: "c", properties: {} });
  await runWeekly(n, DS, { dryRun: true, ...quiet });
  n.pages.push({ id: "half", ds: "c", properties: response({ "Property Address": { title: [{ text: { content: "X" } }] } }) });
  fresh();
  await assert.rejects(runWeekly(n, DS, { dryRun: true, ...quiet }), /no Comp Key/);
});

test("nothing identifying reaches the output: row values, notes or pull errors", async () => {
  const out: string[] = [];
  const saved = [console.log, console.error, console.warn, console.info];
  const grab = (...a: unknown[]) => { out.push(a.map(String).join(" ")); };
  [console.log, console.error, console.warn, console.info] = [grab, grab, grab, grab];
  try {
    rows.A = [sale({ buyer: "PLANTED BUYER", address: "PLANTED ST", parcelId: "PLANTEDPARCEL" })];
    rows.B = new Error("PLANTED pull error");
    metaFor.A = { notes: ["PLANTED note"] };
    const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
    n.fail = (op, b) => op === "create" && "Comp Key" in (b as object);
    await runWeekly(n, DS, { dryRun: false, pauseMs: 0 });
    fresh();
    const m = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
    m.create = async () => { throw new Error("PLANTED unexpected"); };
    await runWeekly(m, DS, { dryRun: false, pauseMs: 0 });
  } finally {
    [console.log, console.error, console.warn, console.info] = saved;
    delete metaFor.A;
    rows.B = [];
  }
  assert.ok(out.length > 3);
  assert.ok(!out.join("\n").includes("PLANTED"), out.join("\n"));
});

test("client: 429 waits and retries; a create is not retried on 500 but an update is; errors carry no message text", async () => {
  const realFetch = globalThis.fetch;
  let replies: [number, unknown][] = [];
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    const [s, b] = replies.shift()!;
    return new Response(JSON.stringify(b), { status: s, headers: { "retry-after": "0" } });
  }) as typeof fetch;
  try {
    const cl = new NotionClient("k", { gapMs: 0, backoffMs: 0 });
    replies = [[429, {}], [200, {}]];
    await cl.create("c", {});
    assert.equal(calls, 2);
    calls = 0;
    replies = [[500, { code: "internal_server_error", message: "SECRET ROW" }]];
    await assert.rejects(cl.create("c", {}), (e: Error) => !e.message.includes("SECRET") && /500/.test(e.message));
    assert.equal(calls, 1);
    calls = 0;
    const reply = globalThis.fetch;
    globalThis.fetch = (async () => { calls++; throw new Error("connect PLANTED-HOST"); }) as typeof fetch;
    await assert.rejects(cl.create("c", {}), (e: Error) => !e.message.includes("PLANTED"));
    assert.equal(calls, 1, "a create with no answer may have worked: never sent twice");
    globalThis.fetch = reply;
    calls = 0;
    replies = [[500, {}], [200, {}]];
    await cl.update("p", {});
    assert.equal(calls, 2);
    replies = [[200, { results: [{ id: "1", properties: {} }], has_more: true, next_cursor: "n" }], [200, { results: [], has_more: false, request_status: { type: "incomplete" } }]];
    await assert.rejects(cl.queryAll("c", "Comp Key"), /incomplete/);
    const bodies: string[] = [];
    globalThis.fetch = (async (_u: unknown, i: RequestInit) => {
      bodies.push(String(i.body));
      const last = bodies.length > 1;
      return new Response(JSON.stringify({ results: [{ id: "1", properties: {} }], has_more: !last, next_cursor: last ? null : "n" }));
    }) as typeof fetch;
    assert.equal((await cl.queryAll("c", "Comp Key")).length, 1, "a row served on two pages counts once");
    assert.match(bodies[0], /"sorts":\[\{"property":"Comp Key","direction":"ascending"\}\]/);
    assert.match(bodies[0], /"archive_status":"all"/);
    await cl.trash("1");
    assert.equal(bodies.at(-1), '{"in_trash":true}');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("rows Notion rejects for one county do not stop the next county", async () => {
  rows.A = Array.from({ length: 8 }, (_, i) => sale({ parcelId: `Q${i}`, saleDate: ago(40 + i) }));
  rows.B = [sale({ parcelId: "B1" })];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  const create = n.create.bind(n);
  n.create = async (ds, p) => {
    if (JSON.stringify(p).includes('"A|Q')) throw new NotionError(400, "validation_error");
    return create(ds, p);
  };
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  rows.B = [];
  assert.equal(cov(n, "A").Status, "ERROR");
  assert.equal(cov(n, "B").Status, "OK");
  assert.equal(comps(n).filter((p) => p.County === "B").length, 1);
  assert.equal(r.ok, false);
});

test("a short Notion outage is waited out, not treated as the end of the run", async () => {
  rows.A = Array.from({ length: 9 }, (_, i) => sale({ parcelId: `Q${i}`, saleDate: ago(40 + i) }));
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  let left = 5;
  n.fail = (_op, body) => "Comp Key" in (body as object) && left-- > 0;
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.equal(comps(n).length, 5, "the 4 sales after the pause were saved");
});

test("a damaged footprint cache falls back to the next newest, then to saved footprints", async () => {
  rows.A = [sale({})];
  const row = (id: string, date: string, cache: string) => ({ id, ds: "v", properties: response(toNotion({
    "Coverage Key": [[`Hamilton|OH|${date}`]], County: [["Hamilton"]], Status: [["OK"]], "SF Cache": [[cache]],
    "Run Date": [["‣", [["d", { type: "date", start_date: date }]]]] } as never, COVERAGE)) });
  const old = { H1: [111, "2026-11-14"] }, newer = { H1: [222, "2026-11-21"] };
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  n.pages.push(row("h2", ago(14), JSON.stringify(newer)), row("h1", ago(21), JSON.stringify(old)));
  await runWeekly(n, DS, { dryRun: true, ...quiet });
  assert.deepEqual(ctxSeen.Hamilton, newer);
  for (const bad of ["PLANTED-0570", "null", "[]", '{"H1":5}', '{"H1":["x","2026-01-01"]}', '{"H1":[1,"soon"]}']) {
    fresh();
    const m = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
    m.pages.push(row("h3", ago(7), bad), row("h1", ago(21), JSON.stringify(old)));
    await runWeekly(m, DS, { dryRun: true, ...quiet });
    assert.deepEqual(ctxSeen.Hamilton, old, bad);
  }
});

test("both syncs see one pull: a second pull with the same row count cannot change Coverage", async () => {
  rows.A = [sale({})];
  rows.B = [sale({ parcelId: "B1", price: 1_000_000 })];
  let pulls = 0;
  onPull.B = () => { pulls++; };
  metaFor.B = { skipComps: false };
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  // Step past the engine's own 15-minute memo after every Hamilton pull, so only the job's sharing can hold.
  onPull.Hamilton = fresh;
  await runWeekly(n, DS, { dryRun: true, ...quiet });
  delete onPull.B; delete onPull.Hamilton; delete metaFor.B;
  rows.B = [];
  assert.equal(pulls, 1);
});

test("a same-day rerun whose pull fails leaves that day's good Coverage row alone, and still fails the run", async () => {
  rows.A = [sale({})];
  rows.B = [sale({ parcelId: "B1" })];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  rows.B = new Error("HTTP 500");
  fresh();
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  rows.B = [];
  assert.equal(cov(n, "B").Status, "OK");
  assert.equal(cov(n, "B").Transactions, 1);
  assert.equal(r.ok, false);
});

test("command line: gates, exit result, and only our own messages are printable", async () => {
  const env = { NOTION_COMPS_DS: "c", NOTION_COVERAGE_DS: "v", NOTION_OLD_COMPS_DS: "oldc", NOTION_OLD_COVERAGE_DS: "oldv" };
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  rows.A = [sale({})];
  await assert.rejects(cli("weekly", env, n, quiet), /MIGRATION_VERIFIED/);
  await assert.rejects(cli("migrate", { ...env, MIGRATION_VERIFIED: "true" }, n, quiet), /already verified/);
  await assert.rejects(cli("weekly", { ...env, MIGRATION_VERIFIED: "true", MAX_REMOVALS: "-1" }, n, quiet), /whole number/);
  await assert.rejects(cli("nope", env, n, quiet), /usage/);
  await assert.rejects(cli("dry-run", { ...env, NOTION_COMPS_DS: " " }, n, quiet), /NOTION_COMPS_DS is not set/);
  assert.deepEqual(n.log, []);
  assert.equal(await cli("weekly", { ...env, MIGRATION_VERIFIED: "true" }, n, quiet), true);

  const m = start();
  m.pages.push({ id: "w1", ds: "oldc", properties: seed("A|P1|2026-01-01|5", "2026-10-02") });
  assert.equal(await cli("migrate-check", env, m, quiet), false, "a missing row fails the check");
  assert.equal(await cli("migrate", env, m, quiet), true);
  assert.equal(await cli("migrate-check", env, m, quiet), true);
  const t = m.pages.find((p) => p.ds === "c")!;
  t.properties = { ...t.properties, Buyer: { type: "rich_text", rich_text: [{ plain_text: "WRONG" }] } };
  assert.equal(await cli("migrate-check", env, m, quiet), false, "a different row fails the check");

  assert.equal(describe(new SyntaxError("PLANTED is not valid JSON")), "unexpected error");
  assert.equal(describe(new NotionError(404, "object_not_found")), "Notion 404 object_not_found");
});

test("a sale the engine could not turn into a row marks the county ERROR, not OK", async () => {
  rows.A = [sale({})];
  rows.B = [sale({ parcelId: "B1" }), sale({ parcelId: "B2", saleDate: "09/25/2026" })];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  rows.B = [];
  assert.equal(cov(n, "B").Status, "ERROR");
  assert.equal(r.ok, false);
});

test("a same-day rerun whose saves fail keeps the day's baseline, says WARN, and still fails the run", async () => {
  rows.A = [sale({})];
  rows.B = [sale({ parcelId: "B1" })];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  n.fail = (op, body) => op === "update" && "Comp Key" in (body as object) && JSON.stringify(body).includes('"B|');
  fresh();
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  rows.B = [];
  assert.equal(r.ok, false);
  assert.equal(cov(n, "B").Status, "WARN");
  assert.equal(cov(n, "B").Transactions, 1);
  assert.match(cov(n, "B").Notes as string, /failed to save/);
});

test("an earlier ERROR or empty row from today is replaced, not kept", async () => {
  rows.A = [sale({})];
  rows.B = new Error("HTTP 500");
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.equal(cov(n, "B").Status, "ERROR");
  rows.B = [];
  fresh();
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.equal(cov(n, "B").Status, "OK");
  rows.B = new Error("HTTP 500");
  fresh();
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  rows.B = [];
  assert.equal(cov(n, "B").Status, "ERROR", "an OK row with no sales is not worth keeping over a failure");
});

test("saving stops at a deadline so Coverage is always recorded inside the hour", async () => {
  rows.A = Array.from({ length: 8 }, (_, i) => sale({ parcelId: `Q${i}`, saleDate: ago(40 + i) }));
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  const create = n.create.bind(n);
  let saved = 0;
  n.create = async (ds, p) => {
    if (ds === "c") { saved++; skew += 10 * 60_000; }
    return create(ds, p);
  };
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.equal(saved, 4, "0, 10, 20 and 30 minutes in; not 40");
  assert.equal(cov(n, "A").Status, "ERROR");
  assert.equal(cov(n, "B").Status, "OK");
  assert.equal(r.ok, false);
});

test("command line: dry-run writes nothing, a bad week fails, and the removal limit is passed on", async () => {
  const env = { NOTION_COMPS_DS: "c", NOTION_COVERAGE_DS: "v", MIGRATION_VERIFIED: "true" };
  rows.A = [sale({}), sale({ parcelId: "P2", saleDate: ago(80) })];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  assert.equal(await cli("dry-run", env, n, quiet), true);
  assert.deepEqual(n.log, []);
  assert.deepEqual(n.sorts, ["c:Comp Key", "v:Coverage Key"]);
  rows.B = new Error("HTTP 500");
  fresh();
  assert.equal(await cli("weekly", env, n, quiet), false);
  rows.B = [];
  const m = regroup();
  fresh();
  assert.equal(await cli("weekly", { ...env, MAX_REMOVALS: "1" }, m, quiet), false);
  assert.ok(!m.log.includes("trash"));
  fresh();
  assert.equal(await cli("weekly", { ...env, MAX_REMOVALS: "2" }, m, quiet), true);
  assert.ok(m.log.includes("trash"));
});

test("command line: a difference in Coverage alone fails the migration check; copy errors print no detail", async () => {
  const env = { NOTION_COMPS_DS: "c", NOTION_COVERAGE_DS: "v", NOTION_OLD_COMPS_DS: "oldc", NOTION_OLD_COVERAGE_DS: "oldv" };
  const n = start();
  const covRow = (notes: string) => response(toNotion({ "Coverage Key": [["A|OH|2026-01-01"]], Notes: [[notes]] } as never, COVERAGE));
  n.pages.push({ id: "o", ds: "oldv", properties: covRow("x") }, { id: "w", ds: "v", properties: covRow("x") });
  assert.equal(await cli("migrate-check", env, n, quiet), true);
  n.pages.find((p) => p.id === "w")!.properties = covRow("y");
  assert.equal(await cli("migrate-check", env, n, quiet), false);
  const m = start();
  m.pages.push({ id: "w1", ds: "oldc", properties: seed("A|P1|2026-01-01|5", "2026-10-02") });
  m.create = async () => { throw new Error("PLANTED"); };
  const out: string[] = [];
  assert.equal(await cli("migrate", env, m, { pauseMs: 0, log: (l) => out.push(l) }), false);
  assert.ok(!out.join().includes("PLANTED"));
});

test("which Notion errors count as an outage, and what may be printed", () => {
  const out = (s: number) => new NotionError(s, "x").outage;
  assert.deepEqual([0, 429, 500, 503, 529].map(out), [true, true, true, true, true]);
  assert.deepEqual([400, 401, 404, 409].map(out), [false, false, false, false]);
  assert.equal(describe(new JobError("NOTION_TOKEN is not set")), "NOTION_TOKEN is not set");
});

test("same-day reruns: a good one updates the row, a repeated failure stays ERROR, a failed removal shows", async () => {
  rows.A = [sale({})];
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  rows.A = [sale({}), sale({ parcelId: "P3", saleDate: ago(50) })];
  fresh();
  await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.equal(cov(n, "A").Transactions, 2);

  // The two parcels turn out to be one deed over the size cap: no row replaces the stale one, and removing it fails.
  rows.A = ["P1", "P9"].map((parcelId) => sale({ parcelId, conveyNumber: "D1", bldgSf: 100_000 } as never));
  n.fail = (op) => op === "trash";
  fresh();
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.equal(r.ok, false);
  assert.equal(cov(n, "A").Status, "WARN");
  assert.match(cov(n, "A").Notes as string, /failed to save/);

  rows.A = [sale({})];
  const m = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  m.fail = (op, body) => op === "update" && "Comp Key" in (body as object);
  for (let i = 0; i < 2; i++) {
    await runWeekly(m, DS, { dryRun: false, ...quiet });
    assert.equal(cov(m, "A").Status, "ERROR");
    fresh();
  }
});

test("a county on a new source: its backlog is not LATE-POSTED, and later rows are judged from the first run", async () => {
  const b = COUNTIES.find((c) => c.county === "B")!;
  const reviewed = SEED_VERIFIED.B;
  const oldRun = { id: "o", props: { County: "B", "Run Date": ago(40), Status: "OK", Transactions: 5 } };
  const newRun = { id: "n", props: { County: "B", "Run Date": ago(3), Status: "OK", Transactions: 5 } };
  try {
    delete SEED_VERIFIED.B;
    assert.equal(rebuildState([], [oldRun]).countyBaseline!.B, ago(40));
    b.sourceSince = ago(10);
    assert.equal(rebuildState([], [oldRun]).countyBaseline!.B, undefined);
    assert.equal(rebuildState([], [oldRun, newRun]).countyBaseline!.B, ago(3));
    rows.B = [sale({ price: null, saleDate: ago(90) })];
    const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
    await runWeekly(n, DS, { dryRun: false, ...quiet });
    const row = comps(n).find((p) => p.County === "B")!;
    assert.equal(row["Sale Price"], null);
    assert.ok(!(row.Flags as string[]).includes("LATE-POSTED"));
  } finally {
    SEED_VERIFIED.B = reviewed;
    delete b.sourceSince;
    rows.B = [];
  }
});

test("each pull is told which of its own county's comps are already saved with a price", async () => {
  const n = start();
  const page = (key: string, price: string, source: string) =>
    response(toNotion({ "Property Address": [["old"]], "Comp Key": [[key]], County: [[key.split("|")[0]]], "Sale Price": price ? [[price]] : [], Source: [[source]],
      "First Seen": [["‣", [["d", { type: "date", start_date: ago(70) }]]]] } as never, COMPS));
  const add = (id: string, props: Record<string, unknown>) => n.pages.push({ id, ds: "c", properties: props });
  add("p1", page(`A|P1|${ago(90)}|5`, "5", "deed one"));
  add("p2", page(`A|P2|${ago(90)}|null`, "", "deed two"));
  add("p3", page(`B|P3|${ago(90)}|5`, "5", "deed three"));
  await runWeekly(n, DS, { dryRun: true, ...quiet });
  assert.deepEqual(pricedSeen.A, ["deed one"]);
  assert.deepEqual(pricedSeen.B, ["deed three"]);
});
