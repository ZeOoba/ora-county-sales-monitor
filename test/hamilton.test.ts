import assert from "node:assert/strict";
import { test } from "node:test";
import { buildHamiltonRows, cleanOwner, excelSerial, isoFromSerial, parcelFootprintSf, pointInRings, relate, sumFootprints } from "../src/counties/hamilton.js";
import { classify, rollUp, transactionKey } from "../src/rules.js";

const rec = (o: Record<string, unknown>): Record<string, unknown> => ({
  PARCELID: "019200680024", CLASS: 350, OWNNM1: "BETA HOLDINGS LLC", PREVOWN1: "ALPHA PROPERTIES LLC", ADDRNO: "3424",
  ADDRST: "BEEKMAN", ADDRSF: "ST", SALDAT: 46280, SALAMT: 800000, CONVEY_NO: 418152, NUMPCL: 1, INSTTY: "WD",
  MKTLND: 35660, MKTIMP: 400000, ...o,
});
const run = (attrs: Record<string, unknown>[]) => rollUp(buildHamiltonRows(attrs).rows).map(classify);

test("Excel serial round-trips and matches the probed CoStar closing date", () => {
  assert.equal(isoFromSerial(46280), "2026-09-15");
  assert.equal(isoFromSerial(46329), "2026-11-03");
  assert.equal(excelSerial("2025-11-14"), 45975);
  assert.equal(isoFromSerial(excelSerial("2026-01-01")), "2026-01-01");
});

test("implausible serials are not dates", () => {
  assert.equal(isoFromSerial(null), null);
  assert.equal(isoFromSerial(5), null);
  assert.equal(isoFromSerial(999_999), null);
});

test("single-parcel sale: no SF so no $/SF, SF-UNPUBLISHED, seller inferred", () => {
  const [t] = run([rec({})]);
  assert.ok(t);
  assert.equal(t.saleDate, "2026-09-15");
  assert.equal(t.address, "3424 BEEKMAN ST");
  assert.equal(t.assessed, 435_660);
  assert.equal(t.pricePsf, null);
  assert.ok(t.flags.includes("SF-UNPUBLISHED"));
  assert.equal(t.seller, "ALPHA PROPERTIES LLC");
  assert.equal(t.sellerInferred, true);
  assert.equal(t.instrument, "WD");
  assert.equal(t.sfSource, "none");
});

test("inferred seller never raises NONARMS even when it shares the buyer's stem", () => {
  const [t] = run([rec({ OWNNM1: "ALPHA HOLDINGS LLC", PREVOWN1: "ALPHA PROPERTIES LLC" })]);
  assert.ok(t);
  assert.ok(!t.flags.includes("NONARMS"));
});

test("nominal price is NONARMS but the row is kept", () => {
  const [t] = run([rec({ SALAMT: 1 })]);
  assert.ok(t);
  assert.ok(t.flags.includes("NONARMS"));
});

test("multi-parcel deed groups on CONVEY_NO as one MULTI-PARCEL transaction keyed on the lead parcel", () => {
  const ts = run([
    rec({ PARCELID: "019200680024", NUMPCL: 2, SALAMT: 800000 }),
    rec({ PARCELID: "019200680025", NUMPCL: 2, SALAMT: 800000, MKTLND: 1000, MKTIMP: 0 }),
  ]);
  assert.equal(ts.length, 1);
  assert.equal(ts[0]!.parcelCount, 2);
  assert.ok(ts[0]!.flags.includes("MULTI-PARCEL"));
  assert.ok(transactionKey("Hamilton", ts[0]!).startsWith("Hamilton|019200680024"));
});

test("deed that covers more parcels than the feed holds is MULTI-PARCEL + SF-INCOMPLETE", () => {
  const [t] = run([rec({ NUMPCL: 3 })]);
  assert.ok(t);
  assert.ok(t.flags.includes("MULTI-PARCEL"));
  assert.ok(t.flags.includes("SF-INCOMPLETE"));
});

test("rows with an unreadable SALDAT are dropped from the build (the adapter WARNs on the gap)", () => {
  const { rows, maxSale } = buildHamiltonRows([rec({}), rec({ SALDAT: null, PARCELID: "x" })], "2026-11-14");
  assert.equal(rows.length, 1);
  assert.equal(maxSale, "2026-09-15");
});

test("a sale dated after today (bogus serial) is dropped and cannot become the newest sale", () => {
  const { rows, maxSale } = buildHamiltonRows([rec({}), rec({ SALDAT: 72_000, PARCELID: "bad" })], "2026-11-14");
  assert.equal(rows.length, 1);
  assert.equal(maxSale, "2026-09-15");
});

test("co-owner @n markers are stripped from buyer and seller", () => {
  assert.equal(cleanOwner("POWERS MICHAEL J@3"), "POWERS MICHAEL J");
  const [r] = buildHamiltonRows([rec({ OWNNM1: "POWERS MICHAEL J@3", PREVOWN1: "SMITH JOHN@1 & JANE" })]).rows;
  assert.equal(r!.buyer, "POWERS MICHAEL J");
  assert.equal(r!.seller, "SMITH JOHN & JANE");
});

const bld = (SQFT: unknown, STATUS = " ") => ({ attributes: { SQFT, STATUS } });

test("sumFootprints sums contained polygons and fails closed on missing SQFT", () => {
  assert.equal(sumFootprints([bld(7106.667)]), 7107);
  assert.equal(sumFootprints([bld(6000), bld(1218.55)]), 7219);
  assert.equal(sumFootprints([]), null);
  assert.equal(sumFootprints([bld(6000), bld(null)]), null);
  assert.equal(sumFootprints([bld(6000), bld(0)]), null);
  assert.equal(sumFootprints([bld(6000), bld(5000, "DEMOLISHED")]), 6000);
  assert.equal(sumFootprints([bld(5000, "REMOVED")]), null);
});

test("footprint SF feeds $/SF with sfSource footprint; unjoined parcels stay SF-UNPUBLISHED", () => {
  const sf = new Map<string, number | null>([["019200680024", 20000]]);
  const [t] = rollUp(buildHamiltonRows([rec({})], "2026-11-14", sf).rows).map(classify);
  assert.equal(t.sfSource, "footprint");
  assert.equal(t.bldgSf, 20000);
  assert.equal(t.pricePsf, 40);
  assert.ok(!t.flags.includes("SF-UNPUBLISHED"));
  const [u] = rollUp(buildHamiltonRows([rec({})], "2026-11-14", new Map()).rows).map(classify);
  assert.equal(u.sfSource, "none");
  assert.equal(u.pricePsf, null);
  assert.ok(u.flags.includes("SF-UNPUBLISHED"));
});

test("multi-parcel deed sums footprints only when every member parcel joined", () => {
  const mk = (id: string) => rec({ PARCELID: id, NUMPCL: 2, SALAMT: 1_000_000 });
  const both = new Map<string, number | null>([["A1", 10000], ["A2", 15000]]);
  const [ok] = rollUp(buildHamiltonRows([mk("A1"), mk("A2")], "2026-11-14", both).rows).map(classify);
  assert.equal(ok.bldgSf, 25000);
  assert.equal(ok.pricePsf, 40);
  const half = new Map<string, number | null>([["A1", 10000], ["A2", null]]);
  const [bad] = rollUp(buildHamiltonRows([mk("A1"), mk("A2")], "2026-11-14", half).rows).map(classify);
  assert.equal(bad.bldgSf, null);
  assert.equal(bad.pricePsf, null);
  assert.ok(bad.flags.includes("SF-INCOMPLETE"));
});

const sq = (x: number, y: number, w: number, h = w): number[][][] => [
  [[x, y], [x, y + h], [x + w, y + h], [x + w, y], [x, y]],
];
const poly = (rings: number[][][], SQFT: unknown, STATUS = " ") => ({ attributes: { SQFT, STATUS }, geometry: { rings } });

test("pointInRings honors holes by parity", () => {
  const donut = [...sq(0, 0, 10), ...sq(4, 4, 2)];
  assert.equal(pointInRings([1, 1], donut), true);
  assert.equal(pointInRings([5, 5], donut), false);
  assert.equal(pointInRings([20, 20], donut), false);
});

test("relate: inside, straddles (partial and crossing), encloses, outside", () => {
  const parcel = sq(0, 0, 100);
  assert.equal(relate(parcel, sq(10, 10, 20)), "inside");
  assert.equal(relate(parcel, sq(90, 10, 20)), "straddles");
  assert.equal(relate(parcel, sq(-10, 40, 120, 10)), "straddles"); // crosses two edges, no vertex inside
  assert.equal(relate(parcel, sq(-50, -50, 300)), "straddles"); // swallows the parcel
  assert.equal(relate(parcel, sq(200, 200, 10)), "outside");
});

test("parcelFootprintSf fails closed on a straddling neighbour and sums contained buildings", () => {
  const parcel = sq(0, 0, 100);
  assert.equal(parcelFootprintSf(parcel, [poly(sq(10, 10, 20), 400), poly(sq(50, 50, 10), 100)]), 500);
  assert.equal(parcelFootprintSf(parcel, [poly(sq(10, 10, 20), 400), poly(sq(90, 10, 20), 400)]), null);
  assert.equal(parcelFootprintSf(parcel, [poly(sq(300, 300, 20), 400)]), null); // nothing inside
  assert.equal(parcelFootprintSf(parcel, [poly(sq(10, 10, 20), null)]), null);
  assert.equal(parcelFootprintSf(parcel, [poly(sq(10, 10, 20), 400), poly(sq(60, 60, 10), 90, "DEMOLISHED")]), 400);
});
