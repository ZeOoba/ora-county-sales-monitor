import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, nameStem, rollUp, sharesStem, transactionKey, type ParcelSale } from "../src/rules.js";
import { parseCsv } from "../src/http.js";
import { median, medianBasis } from "../src/index.js";

const row = (o: Partial<ParcelSale>): ParcelSale => ({
  parcelId: "010-000001", address: "1 MAIN ST", saleDate: "2026-06-01", price: 1_000_000, bldgSf: 10_000,
  assessed: 800_000, buyer: "ACME HOLDINGS LLC", seller: "not published", useCode: "340", useDescription: "",
  validityCode: "", instrument: "", sfSource: "in-layer", source: "test", ...o,
});
const one = (o: Partial<ParcelSale>) => classify(rollUp([row(o)])[0]);

test("clean arm's-length sale gets $/SF", () => {
  const t = one({});
  assert.deepEqual(t?.flags, []);
  assert.equal(t?.pricePsf, 100);
});

test("SF at/over 150K cap is dropped; under is kept", () => {
  assert.equal(one({ bldgSf: 150_000 }), null);
  assert.ok(one({ bldgSf: 149_999, price: 10_000_000, assessed: 9_000_000 }));
});

test("unpublished SF is kept, flagged, $/SF blank (never zero)", () => {
  const t = one({ bldgSf: null, sfSource: "none" });
  assert.ok(t?.flags.includes("SF-UNPUBLISHED"));
  assert.equal(t?.pricePsf, null);
});

test("nominal and $0 transfers flag NONARMS and stay in the feed", () => {
  for (const price of [0, 24_999, null]) {
    const t = one({ price });
    assert.ok(t?.flags.includes("NONARMS"), String(price));
    assert.equal(t?.pricePsf, null);
  }
});

test("ratio band 0.5–4.0x flags RATIO-REVIEW, not NONARMS, and keeps $/SF", () => {
  const hi = one({ price: 3_000_000, assessed: 553_600 }); // 5.4x
  assert.deepEqual(hi?.flags, ["RATIO-REVIEW"]);
  assert.equal(hi?.pricePsf, 300);
  const lo = one({ price: 300_000, assessed: 800_000 }); // 0.375x
  assert.deepEqual(lo?.flags, ["RATIO-REVIEW"]);
  assert.equal(lo?.pricePsf, 30);
  assert.deepEqual(one({ price: 3_000_000, assessed: 800_000 })?.flags, []); // 3.75x
});

test("ratio trip plus a hard signal stays NONARMS with no RATIO-REVIEW and no $/SF", () => {
  const t = one({ price: 3_000_000, assessed: 553_600, nonArmsSignal: true });
  assert.deepEqual(t?.flags, ["NONARMS"]);
  assert.equal(t?.pricePsf, null);
  const shared = one({ price: 3_000_000, assessed: 553_600, buyer: "SMITH HOLDINGS LLC", seller: "SMITH, JOHN" });
  assert.deepEqual(shared?.flags, ["NONARMS"]);
  // nominal price is never rescued into RATIO-REVIEW, even when the ratio also trips
  const nominal = one({ price: 20_000, assessed: 100_000 });
  assert.deepEqual(nominal?.flags, ["NONARMS"]);
  assert.equal(nominal?.pricePsf, null);
});

test("county validity signal and contract sales", () => {
  assert.ok(one({ nonArmsSignal: true })?.flags.includes("NONARMS"));
  const c = one({ instrument: "Contract" });
  assert.ok(c?.flags.includes("CONTRACT-SALE"));
  assert.equal(c?.pricePsf, null);
});

test("shared surname / entity stem", () => {
  assert.equal(nameStem("MCDONALD, LUCAS"), "MCDONALD");
  assert.equal(nameStem("THE SMITH FAMILY TRUST"), "SMITH");
  assert.ok(sharesStem("SMITH, JOHN", "SMITH PROPERTIES LLC"));
  assert.ok(!sharesStem("SMITH, JOHN", "not published"));
  assert.ok(!sharesStem("ABC LLC", "ABC INC")); // 3-char stem too weak to call
});

test("ORA-affiliated flagged, kept", () => {
  assert.ok(one({ buyer: "OXFORD SALISBURY LLC" })?.flags.includes("ORA-AFFILIATED"));
  assert.ok(one({ seller: "ERIC GOLDBERG FAMILY LLC" })?.flags.includes("ORA-AFFILIATED"));
});

test("inferred multi-parcel rollup sums SF and computes $/SF once", () => {
  const txns = rollUp([
    row({ parcelId: "B", bldgSf: 6_000, assessed: 400_000 }),
    row({ parcelId: "A", bldgSf: 4_000, assessed: 400_000 }),
    row({ parcelId: "C", price: 0 }),
  ]).map(classify);
  assert.equal(txns.length, 2);
  const g = txns.find((t) => t!.parcelCount === 2)!;
  assert.equal(g.bldgSf, 10_000);
  assert.equal(g.pricePsf, 100);
  assert.ok(g.flags.includes("MULTI-PARCEL-INFERRED"));
  assert.equal(transactionKey("Franklin", g), "Franklin|A+1|2026-06-01|1000000");
});

test("multi-parcel with incomplete SF join → SF unknown, no $/SF", () => {
  const t = one({ memberParcels: ["1", "2"], memberSfComplete: false, bldgSf: null, sfSource: "none" });
  assert.ok(t?.flags.includes("SF-INCOMPLETE"));
  assert.ok(!t?.flags.includes("SF-UNPUBLISHED"));
  assert.equal(t?.pricePsf, null);
});

test("CSV parser handles quotes, commas, newlines", () => {
  const r = parseCsv('a,b,c\r\n1,"x, y","he said ""hi"""\n2,"multi\nline",\n');
  assert.equal(r.length, 2);
  assert.equal(r[0].b, "x, y");
  assert.equal(r[0].c, 'he said "hi"');
  assert.equal(r[1].b, "multi\nline");
  assert.equal(r[1].c, "");
});

test("median", () => {
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
});

test("median basis excludes RATIO-REVIEW rows but counts them", () => {
  const txns = [
    one({ price: 1_000_000, assessed: 800_000 }), // clean, $100
    one({ price: 1_200_000, assessed: 800_000 }), // clean, $120
    one({ price: 3_000_000, assessed: 553_600 }), // RATIO-REVIEW, $300 shown on row
    one({ price: 0 }), // hard NONARMS, no $/SF
  ].filter((t): t is NonNullable<typeof t> => t !== null);
  const { clean, reviewN } = medianBasis(txns);
  assert.equal(clean.length, 2);
  assert.equal(reviewN, 1);
  assert.equal(median(clean.map((t) => t.pricePsf!)), 110);
});
