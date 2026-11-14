import assert from "node:assert/strict";
import { test } from "node:test";
import { buildHamiltonRows, cleanOwner, excelSerial, isoFromSerial } from "../src/counties/hamilton.js";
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
