/** Polk IA adapter: recorded transfers without prices, and loud failure on a dead source. Synthetic data, no network. */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { OCCUPANCY, buildPolkRows, polk, recordings } from "../src/counties/polk.js";
import { classify, isoDaysAgo, rollUp } from "../src/rules.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const wait = async () => {};
const TODAY = new Date().toISOString().slice(0, 10);
const ago = (n: number) => isoDaysAgo(TODAY, n);
const START = ago(365);
const IND = Number(Object.keys(OCCUPANCY)[0]);

const deed = (gp: string, date: string | null, o: Record<string, unknown> = {}) => ({
  ParcelNumber: gp, AlternateParcel: `dp${gp}`, LastDeededDate: date && Date.parse(`${date}T15:00:00Z`),
  LastDeededBook: "100", LastDeededPage: gp, LastDeededInstrumentNumber: `N${gp}`, LastContractDate: null, ...o,
});
const point = (gp: string, o: Record<string, unknown> = {}) => ({
  gp, address: "1 TEST ST", titlehold: "HOLDER LLC", contractby: "", occupancy: IND, occdescr: "Stable", bldg_area: 10_000,
  class: "Comm", total_full: 500_000, ...o,
});

type Attrs = Record<string, unknown>;
/** Fake county service: the deed table, the industrial parcels, and lookups of other parcels by number. */
function serve(deeds: Attrs[], points: Attrs[], raw: { deeds?: () => Response; points?: () => Response; layers?: Attrs[] } = {}) {
  const answer = (rows: Attrs[], q: URLSearchParams) => {
    const off = Number(q.get("resultOffset") ?? 0);
    const n = Number(q.get("resultRecordCount") ?? rows.length);
    return Response.json({ features: rows.slice(off, off + n).map((attributes) => ({ attributes })) });
  };
  globalThis.fetch = (async (url: string, init?: { body?: string }) => {
    const u = new URL(url);
    if (u.pathname.includes("Auditor_Export")) return raw.deeds?.() ?? answer(deeds, u.searchParams);
    // The county renumbers this layer (107 on 2026-12-22, 134 on 2026-12-24), so only its name is dependable.
    if (u.pathname.endsWith("/MapServer")) return Response.json({ layers: raw.layers ?? [{ id: 9, name: "Other" }, { id: 512, name: "All Polk Point" }] });
    if (!u.pathname.endsWith("/MapServer/512/query")) return Response.json({ error: { message: "Layer not found" } });
    if (raw.points) return raw.points();
    if (!init?.body) return answer(points.filter((p) => (p.occupancy as number) in OCCUPANCY), u.searchParams);
    const q = new URLSearchParams(init.body);
    return answer(points.filter((p) => q.get("where")!.includes(`'${p.gp as string}'`)), q);
  }) as typeof fetch;
}
/** Enough unrelated records for the pull to look like a whole county. */
const filler = (n: number, f: (id: string) => Attrs) => Array.from({ length: n }, (_, i) => f(`F${i}`));
const bulkDeeds = (date = ago(5)) => filler(2500, (id) => deed(id, date));
const bulkPoints = () => filler(400, (id) => point(`X${id}`));

test("the parcel layer is found by name, and a missing one fails the county", async () => {
  serve(bulkDeeds(), bulkPoints(), { layers: [{ id: 107, name: "Something Else" }] });
  await assert.rejects(polk.pull(START, wait), /Polk parcel source failed: no layer named "All Polk Point"/);
});

test("a normal pull reports each transfer with no price and says why", async () => {
  serve([...bulkDeeds(), deed("1", ago(20))], [...bulkPoints(), point("1")]);
  const { rows, meta } = await polk.pull(START, wait);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].price, null);
  assert.equal(rows[0].parcelId, "dp1");
  assert.equal(rows[0].saleDate, ago(20));
  assert.equal(rows[0].buyer, "HOLDER LLC");
  assert.match(rows[0].source, /SALE PRICE NOT PUBLISHED/);
  assert.match(meta.notes[0], /NO SALE PRICES/);
  assert.equal(meta.warn, false);
  assert.equal(meta.maxEntryDate, ago(5));
  const t = classify(rollUp(rows)[0])!;
  assert.equal(t.pricePsf, null);
  assert.deepEqual(t.flags, ["NONARMS"]);
});

test("the layer's own occupancy label is never published: it is decoded with the wrong table", () => {
  const { list } = recordings([deed("1", ago(20))], START, TODAY);
  const [r] = buildPolkRows(list, new Map([["1", point("1")]]));
  assert.equal(r.useDescription, OCCUPANCY[IND]);
  assert.doesNotMatch(JSON.stringify(r), /Stable/);
});

test("a dead source rejects, whatever way it dies", async () => {
  const page = () => new Response("\r\n<!DOCTYPE html><html><head><title>County Assessor</title></head></html>");
  const cases: [string, () => Response, RegExp][] = [
    ["redirect to a web page", page, /web page, not data/],
    ["HTTP error", () => new Response("no", { status: 503 }), /HTTP 503/],
    ["ArcGIS error with HTTP 200", () => Response.json({ error: { code: 499, message: "Token Required" } }), /Token Required/],
    ["empty layer", () => Response.json({ features: [] }), /only 0 /],
  ];
  for (const [name, res, why] of cases) {
    serve(bulkDeeds(), bulkPoints(), { deeds: res });
    await assert.rejects(polk.pull(START, wait), (e: Error) => /^Polk deed source failed/.test(e.message) && why.test(e.message), name);
    serve(bulkDeeds(), bulkPoints(), { points: res });
    await assert.rejects(polk.pull(START, wait), (e: Error) => /^Polk parcel source failed/.test(e.message) && why.test(e.message), name);
  }
});

test("a feed that stopped updating is a warning, not a clean result", async () => {
  serve(bulkDeeds(ago(60)), bulkPoints());
  const { meta } = await polk.pull(START, wait);
  assert.equal(meta.warn, true);
  assert.match(meta.notes.join(" "), /looks frozen/);
});

test("parcels on one book and page are one transfer; bare land adds no SF", async () => {
  const same = { LastDeededPage: "7", LastDeededInstrumentNumber: "N7" };
  serve(
    [...bulkDeeds(), deed("1", ago(20), same), deed("2", ago(20), same), deed("3", ago(20))],
    [...bulkPoints(), point("1"), point("2", { occupancy: null, bldg_area: 0, class: "Comm" }), point("3")],
  );
  const { rows } = await polk.pull(START, wait);
  assert.equal(rows.length, 2);
  const multi = rows.find((r) => r.memberParcels!.length === 2)!;
  assert.deepEqual(multi.memberParcels, ["dp1", "dp2"]);
  assert.equal(multi.bldgSf, 10_000);
  assert.equal(multi.assessed, 1_000_000);
  assert.ok(classify(rollUp([multi])[0])!.flags.includes("MULTI-PARCEL"));
});

test("an improved member with no published area, or no record at all, leaves SF unknown", () => {
  const same = { LastDeededPage: "7" };
  const { list } = recordings([deed("1", ago(20), same), deed("2", ago(20), same)], START, TODAY);
  for (const other of [point("2", { bldg_area: 0 }), undefined]) {
    const points = new Map<string, Attrs>([["1", point("1")]]);
    if (other) points.set("2", other);
    const [r] = buildPolkRows(list, points);
    assert.equal(r.bldgSf, null);
    assert.equal(r.memberSfComplete, false);
    assert.equal(r.capSf, 10_000);
  }
});

test("a deed already saved with a price is not repeated without one", async () => {
  serve([...bulkDeeds(), deed("1", ago(20)), deed("2", ago(20))], [...bulkPoints(), point("1"), point("2")]);
  const { rows, meta } = await polk.pull(START, wait, {
    pricedSources: ["Polk IA assessor comm/sales POLKCOUNTY.csv (book 100 pg 1)", "no deed quoted"],
  });
  assert.deepEqual(rows.map((r) => r.parcelId), ["dp2"]);
  assert.match(meta.notes.join(" "), /1 transfer\(s\) already saved with a price/);
});

test("no book and page: same-day parcels are not assumed to be one deed", () => {
  const none = { LastDeededBook: null, LastDeededPage: "" };
  assert.equal(recordings([deed("1", ago(20), none), deed("2", ago(20), none)], START, TODAY).list.length, 2);
});

test("dates outside the window are dropped and future ones counted", () => {
  const { list, future } = recordings([deed("1", ago(400)), deed("2", "2049-01-04"), deed("3", null)], START, TODAY);
  assert.equal(list.length, 0);
  assert.equal(future, 1);
});

test("a recorded contract is its own transfer, to the contract buyer", () => {
  const c = { LastContractDate: Date.parse(`${ago(10)}T15:00:00Z`), LastContractBook: "9", LastContractPage: "9" };
  const { list } = recordings([deed("1", ago(900), c)], START, TODAY);
  const rows = buildPolkRows(list, new Map([["1", point("1", { contractby: "CONTRACT BUYER LLC" })]]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].buyer, "CONTRACT BUYER LLC");
  assert.ok(classify(rollUp(rows)[0])!.flags.includes("CONTRACT-SALE"));
});

test("exempt parcels and government buyers are left out", async () => {
  serve(
    [...bulkDeeds(), deed("1", ago(20)), deed("2", ago(20))],
    [...bulkPoints(), point("1", { class: "Govt" }), point("2", { titlehold: "CITY OF TESTVILLE" })],
  );
  const { rows, meta } = await polk.pull(START, wait);
  assert.equal(rows.length, 0);
  assert.match(meta.notes.join(" "), /1 government/);
});
