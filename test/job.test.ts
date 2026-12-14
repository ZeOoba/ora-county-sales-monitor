/** The GitHub weekly job: value conversion, state rebuild, write order, refusals. Synthetic data, fake Notion, no network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { COUNTIES, SEED_VERIFIED } from "../src/index.js";
import { isoDaysAgo, type ParcelSale } from "../src/rules.js";
import type { CountyAdapter } from "../src/counties/types.js";
import { COMPS, COVERAGE, readProps, toNotion } from "../src/job/values.js";
import { NotionClient, NotionError } from "../src/job/notion.js";
import { runWeekly, rebuildState } from "../src/job/weekly.js";
import { migrate } from "../src/job/migrate.js";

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
  async queryAll(ds: string) {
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
const adapter = (county: string, deedGroups = false): CountyAdapter => ({
  county, state: "OH", market: "Columbus OH", deedGroups,
  async pull() {
    const r = rows[county] ?? [];
    if (r instanceof Error) throw r;
    return { rows: r, meta: { rawCount: r.length, maxSaleDate: TODAY, notes: ["note"], warn: false } };
  },
});
COUNTIES.splice(0, COUNTIES.length, adapter("A", true), adapter("B"));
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
const quiet = { log: () => {} };

test("SDK values convert to Notion REST values, blanks clear, long text is chunked", () => {
  const out = toNotion({ "Property Address": [["1 MAIN"]], "Sale Price": [["1500000"]], "Building SF": [], Buyer: [[""]],
    Flags: [["NONARMS,MULTI-PARCEL"]], "Parcel ID": [["x".repeat(4100)]], County: [["Cook"]],
    "Sale Date": [["‣", [["d", { type: "date", start_date: "2026-01-02" }]]]] } as never, COMPS) as Record<string, never>;
  assert.deepEqual(out["Sale Price"], { number: 1_500_000 });
  assert.deepEqual(out["Building SF"], { number: null });
  assert.deepEqual(out.Buyer, { rich_text: [] });
  assert.deepEqual(out.Flags, { multi_select: [{ name: "NONARMS" }, { name: "MULTI-PARCEL" }] });
  assert.deepEqual(out["Sale Date"], { date: { start: "2026-01-02" } });
  assert.deepEqual((out["Parcel ID"] as { rich_text: { text: { content: string } }[] }).rich_text.map((t) => t.text.content.length), [2000, 2000, 100]);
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

test("one county's failed pull does not stop the others; a retired source does not fail the run", async () => {
  rows.A = [sale({})];
  rows.B = new Error("Polk sales export unavailable: the county URL returned a web page, not CSV");
  const n = start([`A|P1|${ago(90)}|1000000`, ago(70)]);
  const r = await runWeekly(n, DS, { dryRun: false, ...quiet });
  assert.equal(cov(n, "B").Status, "SOURCE UNAVAILABLE");
  assert.equal(r.ok, true);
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
    replies = [[500, {}], [200, {}]];
    await cl.update("p", {});
    assert.equal(calls, 2);
    replies = [[200, { results: [{ id: "1", properties: {} }], has_more: true, next_cursor: "n" }], [200, { results: [], has_more: false, request_status: { type: "incomplete" } }]];
    await assert.rejects(cl.queryAll("c"), /incomplete/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
