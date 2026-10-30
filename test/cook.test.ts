import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCookRows, indexValuations, pin14, type CookSale, type CookValuation } from "../src/counties/cook.js";
import { classify, rollUp, transactionKey } from "../src/rules.js";
import { planRegroup } from "../src/index.js";

const sale = (o: Partial<CookSale>): CookSale => ({
  pin: "20223260160000", sale_date: "2026-03-02T00:00:00.000", sale_price: "1000000", doc_no: "2606100001",
  deed_type: "Warranty", mydec_deed_type: "Warranty Deed", seller_name: "ALPHA LLC", buyer_name: "BETA HOLDINGS LLC",
  num_parcels_sale: "1", class: "593", sale_filter_deed_type: false, sale_filter_same_sale_within_365: false, ...o,
});
const val = (o: Partial<CookValuation>): CookValuation => ({
  keypin: "20-22-326-016-0000", pins: "20-22-326-016-0000", year: "2025", address: "100 W INDUSTRIAL CHICAGO",
  bldgsf: "10000.0", finalmarketvalue: "800000.0", ...o,
});
type DeedPins = Map<string, { pin: string; class: string }[]>;
const run = (sales: CookSale[], vals: CookValuation[], deedPins: DeedPins = new Map()) =>
  buildCookRows(sales, deedPins, indexValuations(vals)).map((r) => classify(rollUp([r])[0]));

test("pin14 strips dashes and spaces", () => {
  assert.equal(pin14(" 20-22-326-016-0000 "), "20223260160000");
});

test("single-PIN sale with a single-PIN valuation is a clean comp", () => {
  const [t] = run([sale({})], [val({})]);
  assert.deepEqual(t?.flags, []);
  assert.equal(t?.bldgSf, 10_000);
  assert.equal(t?.assessed, 800_000);
  assert.equal(t?.pricePsf, 100);
  assert.equal(t?.sfSource, "CAMA extract");
  assert.equal(t?.address, "100 W INDUSTRIAL CHICAGO");
  assert.equal(t?.conveyNumber, "2606100001");
  assert.equal(t?.saleDate, "2026-03-02");
});

test("one deed over several PINs is one transaction keyed on the full deed, SF summed per valuation group", () => {
  const sales = [
    sale({ pin: "20223260160000", num_parcels_sale: "3" }),
    sale({ pin: "20223260170000", num_parcels_sale: "3" }),
  ];
  const vals = [
    val({ pins: "20-22-326-016-0000, 20-22-326-018-0000", bldgsf: "12000.0", finalmarketvalue: "700000.0" }),
    val({ keypin: "20-22-326-017-0000", pins: "20-22-326-017-0000", bldgsf: "8000.0", finalmarketvalue: "300000.0" }),
  ];
  const deed: DeedPins = new Map([
    ["2606100001", [
      { pin: "20223260160000", class: "593" },
      { pin: "20223260170000", class: "593" },
      { pin: "20223260180000", class: "550" },
    ]],
  ]);
  const out = run(sales, vals, deed);
  assert.equal(out.length, 1);
  const t = out[0]!;
  assert.equal(t.parcelCount, 3);
  assert.deepEqual(t.flags, ["MULTI-PARCEL"]);
  assert.equal(t.bldgSf, 20_000);
  assert.equal(t.assessed, 1_000_000);
  assert.equal(t.sfSource, "CAMA extract (summed)");
  assert.equal(t.pricePsf, 50);
  assert.equal(transactionKey("Cook", t), "Cook|20223260160000+2|2026-03-02|1000000");
});

test("valuation group wider than the deed leaves SF and value unknown", () => {
  const vals = [val({ pins: "20-22-326-016-0000, 99-99-999-999-0000", bldgsf: "40000.0" })];
  const [t] = run([sale({})], vals);
  assert.equal(t?.bldgSf, null);
  assert.equal(t?.assessed, null);
  assert.equal(t?.pricePsf, null);
  assert.ok(t?.flags.includes("SF-UNPUBLISHED"));
  // SF of a group reaching outside the deed is not this deed's SF, so it cannot drop the row via the cap.
  // ...but a deed selling part of a valuation group that is itself over the cap is out of scope.
  assert.deepEqual(run([sale({})], [val({ pins: "20-22-326-016-0000, 99-99-999-999-0000", bldgsf: "200000.0" })]), [null]);
});

test("deed missing members from the pull is SF-INCOMPLETE, never a partial sum", () => {
  const sales = [sale({ num_parcels_sale: "2" })];
  const [t] = run(sales, [val({})]);
  assert.equal(t?.parcelCount, 2);
  assert.equal(t?.bldgSf, null);
  assert.ok(t?.flags.includes("SF-INCOMPLETE"));
  assert.equal(t?.pricePsf, null);
  assert.deepEqual(run(sales, [val({ bldgsf: "160000.0" })]), [null]); // known SF still enforces the cap
});

test("no valuation row: kept, SF-UNPUBLISHED, placeholder address", () => {
  const [t] = run([sale({})], []);
  assert.ok(t?.flags.includes("SF-UNPUBLISHED"));
  assert.equal(t?.address, "(no site address)");
});

test("county deed-type filter, repeat-sale filter and judicial deeds raise NONARMS", () => {
  for (const o of [
    { sale_filter_deed_type: true },
    { sale_filter_same_sale_within_365: true },
    { mydec_deed_type: "Judge's Deed" },
    { deed_type: "Quit claim", mydec_deed_type: "" },
  ] as Partial<CookSale>[]) {
    const [t] = run([sale(o)], [val({})]);
    assert.ok(t?.flags.includes("NONARMS"), JSON.stringify(o));
    assert.equal(t?.pricePsf, null);
  }
});

test("published buyer and seller feed the shared-stem test", () => {
  const [t] = run([sale({ seller_name: "KOWALSKI FAMILY TRUST", buyer_name: "KOWALSKI PROPERTIES LLC" })], [val({})]);
  assert.ok(t?.flags.includes("NONARMS"));
});

test("latest valuation year wins when a PIN appears in several years", () => {
  const vals = [val({ year: "2022", bldgsf: "5000.0" }), val({ year: "2025", bldgsf: "10000.0" })];
  const [t] = run([sale({})], vals);
  assert.equal(t?.bldgSf, 10_000);
});

test("a house on the deed with no commercial valuation blocks SF (never a partial sum)", () => {
  const sales = [sale({ num_parcels_sale: "2" })];
  const deed: DeedPins = new Map([
    ["2606100001", [{ pin: "20223260160000", class: "593" }, { pin: "20223260990000", class: "203" }]],
  ]);
  const [t] = run(sales, [val({})], deed);
  assert.equal(t?.parcelCount, 2);
  assert.equal(t?.bldgSf, null);
  assert.equal(t?.assessed, null);
  assert.ok(t?.flags.includes("SF-INCOMPLETE"));
  assert.equal(t?.pricePsf, null);
});

test("vacant land on the deed without a valuation does not block SF", () => {
  const sales = [sale({ num_parcels_sale: "2" })];
  const deed: DeedPins = new Map([
    ["2606100001", [{ pin: "20223260160000", class: "593" }, { pin: "20223260990000", class: "550" }]],
  ]);
  const [t] = run(sales, [val({})], deed);
  assert.equal(t?.bldgSf, 10_000);
  assert.deepEqual(t?.flags, ["MULTI-PARCEL"]);
});

test("several building rows for one keypin and year are summed, or unknown if any lacks SF", () => {
  const two = [val({ bldgsf: "900.0", finalmarketvalue: "50000.0" }), val({ bldgsf: "27769.0", finalmarketvalue: "1500000.0" })];
  const [t] = run([sale({ sale_price: "2000000" })], two);
  assert.equal(t?.bldgSf, 28_669);
  assert.equal(t?.assessed, 1_550_000);
  const partial = [val({ bldgsf: "900.0" }), val({ bldgsf: "" })];
  assert.equal(run([sale({})], partial)[0]?.bldgSf, null);
});

test("short deed with a nominal price publishes no SF and still respects the cap", () => {
  const sales = [sale({ num_parcels_sale: "2", sale_price: "100" })];
  const [t] = run(sales, [val({ bldgsf: "23939.0" })]);
  assert.equal(t?.bldgSf, null);
  assert.ok(t?.flags.includes("NONARMS"));
  assert.equal(t?.pricePsf, null);
  assert.deepEqual(run(sales, [val({ bldgsf: "160000.0" })]), [null]);
});

test("a short deed that later gains its missing PIN re-keys and the old key is retired", () => {
  const short = run([sale({ num_parcels_sale: "2" })], [val({})])[0]!;
  const oldKey = transactionKey("Cook", short);
  assert.equal(oldKey, "Cook|20223260160000|2026-03-02|1000000");
  const deed: DeedPins = new Map([
    ["2606100001", [{ pin: "20223260160000", class: "593" }, { pin: "20223260990000", class: "550" }]],
  ]);
  const full = run([sale({ num_parcels_sale: "2" })], [val({})], deed)[0]!;
  const plans = planRegroup("Cook", [full], [], { [oldKey]: "2026-04-01" });
  assert.deepEqual(plans[0]?.stale, [oldKey]);
  assert.deepEqual(plans[0]?.carryTo, [transactionKey("Cook", full)]);
});

test("a valuation year with no market value borrows the prior year's value only for an identical PIN set", () => {
  const vals = [val({ year: "2025", finalmarketvalue: "" }), val({ year: "2022", finalmarketvalue: "700000.0" })];
  const [t] = run([sale({})], vals);
  assert.equal(t?.bldgSf, 10_000);
  assert.equal(t?.assessed, 700_000);
  assert.match(t?.source ?? "", /csik-bsws 2025 \(assessed = Assessor market value 2022\)/);
  const changed = [val({ year: "2025", finalmarketvalue: "" }), val({ year: "2022", pins: "20-22-326-016-0000, 20-22-326-099-0000" })];
  assert.equal(run([sale({})], changed)[0]?.assessed, null);
});

test("valuation groups from different years that share PINs are never summed", () => {
  // PINs 33 and 35 index to keypin 35 (2025); PIN 34 still indexes to keypin 33 (2022), whose set is {33,34,35}.
  const vals = [
    val({ keypin: "08-16-400-035-0000", pins: "08-16-400-033-0000, 08-16-400-035-0000", year: "2025", bldgsf: "13140.0" }),
    val({ keypin: "08-16-400-033-0000", pins: "08-16-400-033-0000, 08-16-400-034-0000, 08-16-400-035-0000", year: "2022", bldgsf: "14716.0" }),
  ];
  const pins = ["08164000330000", "08164000340000", "08164000350000"];
  const sales = pins.map((pin) => sale({ pin, num_parcels_sale: "3", sale_price: "2000000" }));
  const [t] = run(sales, vals);
  assert.equal(t?.bldgSf, null);
  assert.equal(t?.assessed, null);
  assert.equal(t?.pricePsf, null);
  assert.ok(t?.flags.includes("SF-INCOMPLETE"));
});
