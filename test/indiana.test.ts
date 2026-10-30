import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SdfScanner,
  buildIndianaRows,
  emptySdf,
  holdDisc,
  mergeDisc,
  sniffEncoding,
  type SdfData,
  type SdfRow,
} from "../src/sdf.js";
import { classify, rollUp, transactionKey } from "../src/rules.js";

const DISC_HDR = ["SDF_ID", "County_ID", "County_Name", "Unique_Sales_ID", "C6_Multiple_Forms", "C6_Form_Total", "B4_Trade", "B5_Land_Contract", "B6_Partial_Interest",
  "B8_Court_Order", "C1_Sheriff_Sale", "C3_Quitclaim", "C4_Auction", "C5_Other", "C7_Conveyance_Date",
  "C9_Num_Parcels", "E1_Sales_Price", "G_Confidential_Finance", "G1_Sales_Price", "G2_Existing_Business",
  "G4_Portfolio_Sale", "G11_Special_Relationship", "P2_14_Date_Received", "P2_16_Valid_Trending"];
const PARCEL_HDR = ["SDF_ID", "Parcel_Instance_No", "A1_Parcel_Number", "A5_Street1", "A5_City",
  "P2_2_AV_Land", "P2_3_AV_Improvement", "P2_5_Total_AV", "P2_6_Prop_Class_Code"];
const CONTACT_HDR = ["SDF_ID", "Contact_Instance_No", "Contact_Type", "Name", "Company"];

const tsv = (hdr: string[], rows: Record<string, string>[]) =>
  [hdr, ...rows.map((r) => hdr.map((h) => r[h] ?? ""))].map((cells) => cells.map((c) => `"${c}"`).join("\t")).join("\r\n") + "\r\n";

const disc = (o: Record<string, string>) => ({
  SDF_ID: "C49-2026-0000001", County_ID: "49", County_Name: "MARION COUNTY", C7_Conveyance_Date: "2026-05-01",
  C9_Num_Parcels: "1", E1_Sales_Price: "0", G1_Sales_Price: "150000000", G_Confidential_Finance: "N",
  C5_Other: "General Warranty Deed", P2_14_Date_Received: "2026-05-08", P2_16_Valid_Trending: "Y", ...o,
});
const parcel = (o: Record<string, string>) => ({
  SDF_ID: "C49-2026-0000001", Parcel_Instance_No: "001", A1_Parcel_Number: "490731122005000101",
  A5_Street1: "2245 VALLEY AVE", A5_City: "INDIANAPOLIS", P2_2_AV_Land: "300000", P2_3_AV_Improvement: "1100000",
  P2_5_Total_AV: "1400000", P2_6_Prop_Class_Code: "350", ...o,
});
const contacts = (id = "C49-2026-0000001") => [
  { SDF_ID: id, Contact_Instance_No: "001", Contact_Type: "B", Name: "", Company: "ACME WAREHOUSE LLC" },
  { SDF_ID: id, Contact_Instance_No: "002", Contact_Type: "S", Name: "", Company: "VALLEY HOLDINGS LLC" },
  { SDF_ID: id, Contact_Instance_No: "003", Contact_Type: "P", Name: "PREPARER NAME", Company: "" },
];

/** Feed the three files through the real scanners, as the loader does. */
function load(discs: Record<string, string>[], parcels: Record<string, string>[], cons: Record<string, string>[]): SdfData {
  const data = emptySdf();
  const scan = (text: string, into: (r: SdfRow) => void) => {
    const s = new SdfScanner(() => true, into);
    s.push(text);
    s.finish();
  };
  scan(tsv(DISC_HDR, discs), (r) => data.disc.set(r.SDF_ID, r));
  scan(tsv(PARCEL_HDR, parcels), (r) => data.parcels.set(r.SDF_ID, [...(data.parcels.get(r.SDF_ID) ?? []), r]));
  scan(tsv(CONTACT_HDR, cons), (r) => data.contacts.set(r.SDF_ID, [...(data.contacts.get(r.SDF_ID) ?? []), r]));
  return data;
}
const build = (data: SdfData, county = "49") => buildIndianaRows(data, county, "2025-10-30", "2026-10-30");
const txn = (data: SdfData, county = "49") => build(data, county).rows.map((r) => classify(rollUp([r])[0]));

test("sniffEncoding reads the byte-order mark; no BOM means windows-1252", () => {
  assert.equal(sniffEncoding(new Uint8Array([0xff, 0xfe, 0x22, 0x00])), "utf-16le");
  assert.equal(sniffEncoding(new Uint8Array([0xef, 0xbb, 0xbf, 0x22])), "utf-8");
  assert.equal(sniffEncoding(new Uint8Array([0x22, 0x43, 0x30])), "windows-1252");
});

test("scanner handles chunks split mid-line, unescaped inner quotes and ragged lines", () => {
  const text = tsv(PARCEL_HDR, [parcel({ A5_Street1: `LOT 10 50X130 - PT LOT 11 W 6'6"X130` })]) + `"C49-2026-9"\t"short"\r\n`;
  const got: SdfRow[] = [];
  const s = new SdfScanner(() => true, (r) => got.push(r));
  for (let i = 0; i < text.length; i += 7) s.push(text.slice(i, i + 7));
  s.finish();
  assert.equal(got.length, 1);
  assert.equal(got[0].A5_Street1, `LOT 10 50X130 - PT LOT 11 W 6'6"X130`);
  assert.equal(s.badLines, 1);
});

test("scanner keeps a raw tab inside a quoted field", () => {
  const text = tsv(CONTACT_HDR, [{ SDF_ID: "C49-2026-0000001", Contact_Type: "S", Name: "Robert E\tTucker, Jr." }]);
  const got: SdfRow[] = [];
  const s = new SdfScanner(() => true, (r) => got.push(r));
  s.push(text);
  s.finish();
  assert.equal(s.badLines, 0);
  assert.equal(got[0].Name, "Robert E\tTucker, Jr.");
  assert.equal(got[0].Company, "");
});

test("scanner projects onto the requested columns and rejects a missing one", () => {
  const got: SdfRow[] = [];
  const s = new SdfScanner(() => true, (r) => got.push(r), ["SDF_ID", "A5_City"]);
  s.push(tsv(PARCEL_HDR, [parcel({})]));
  s.finish();
  assert.deepEqual(got[0], { SDF_ID: "C49-2026-0000001", A5_City: "INDIANAPOLIS" });
  const bad = new SdfScanner(() => true, () => undefined, ["SDF_ID", "NO_SUCH_COLUMN"]);
  assert.throws(() => bad.push(tsv(PARCEL_HDR, [parcel({})])), /schema drift: missing column\(s\) NO_SUCH_COLUMN/);
});

test("scanner keep predicate filters rows before they are stored", () => {
  const text = tsv(PARCEL_HDR, [parcel({}), parcel({ SDF_ID: "C29-2026-0000002" })]);
  const got: SdfRow[] = [];
  const s = new SdfScanner((id) => id.startsWith("C49-"), (r) => got.push(r));
  s.push(text);
  s.finish();
  assert.deepEqual(got.map((r) => r.SDF_ID), ["C49-2026-0000001"]);
  assert.equal(s.rows, 2);
});

test("priced industrial sale: cents to dollars, Part G price, buyer/seller, land+improvement AV", () => {
  const [t] = txn(load([disc({})], [parcel({})], contacts()));
  assert.equal(t?.price, 1_500_000);
  assert.equal(t?.assessed, 1_400_000);
  assert.equal(t?.buyer, "ACME WAREHOUSE LLC");
  assert.equal(t?.seller, "VALLEY HOLDINGS LLC");
  assert.equal(t?.address, "2245 VALLEY AVE, INDIANAPOLIS");
  assert.equal(t?.useCode, "350");
  assert.equal(t?.conveyNumber, "C49-2026-0000001");
  assert.equal(t?.saleDate, "2026-05-01");
  assert.deepEqual(t?.flags, ["SF-UNPUBLISHED"]);
  assert.equal(transactionKey("Marion IN", t!), "Marion IN|490731122005000101|2026-05-01|1500000");
});

test("E1 price is used when present", () => {
  const [t] = txn(load([disc({ E1_Sales_Price: "52500000", G1_Sales_Price: "0" })], [parcel({})], contacts()));
  assert.equal(t?.price, 525_000);
});

test("confidential unpriced sales are not emitted, only counted", () => {
  const out = build(load([disc({ E1_Sales_Price: "0", G1_Sales_Price: "", G_Confidential_Finance: "Y" })], [parcel({})], contacts()));
  assert.equal(out.rows.length, 0);
  assert.equal(out.stats.confidential, 1);
  assert.equal(out.stats.industrial, 1);
});

test("only industrial building classes qualify; land-only and other counties are ignored", () => {
  const data = load(
    [disc({}), disc({ SDF_ID: "C49-2026-0000002" }), disc({ SDF_ID: "C29-2026-0000003", County_ID: "29" })],
    [
      parcel({ P2_6_Prop_Class_Code: "510" }),
      parcel({ SDF_ID: "C49-2026-0000002", P2_6_Prop_Class_Code: "300" }),
      parcel({ SDF_ID: "C29-2026-0000003" }),
    ],
    [],
  );
  assert.equal(build(data).rows.length, 0);
  assert.equal(build(data, "29").rows.length, 1);
});

test("industrial building plus its land parcel is one MULTI-PARCEL transaction", () => {
  const data = load(
    [disc({ C9_Num_Parcels: "2" })],
    [parcel({}), parcel({ Parcel_Instance_No: "002", A1_Parcel_Number: "490731122006000101", P2_6_Prop_Class_Code: "300", P2_2_AV_Land: "100000", P2_3_AV_Improvement: "0" })],
    contacts(),
  );
  const [t] = txn(data);
  assert.equal(t?.parcelCount, 2);
  assert.equal(t?.assessed, 1_500_000);
  assert.ok(t?.flags.includes("MULTI-PARCEL"));
  assert.equal(transactionKey("Marion IN", t!), "Marion IN|490731122005000101+1|2026-05-01|1500000");
});

test("a sale listing more parcels than the file holds is SF-INCOMPLETE with no assessed value", () => {
  const [t] = txn(load([disc({ C9_Num_Parcels: "3" })], [parcel({})], contacts()));
  assert.equal(t?.parcelCount, 3);
  assert.equal(t?.assessed, null);
  assert.ok(t?.flags.includes("SF-INCOMPLETE"));
});

test("disclosure-form non-market answers raise NONARMS; a land contract is CONTRACT-SALE", () => {
  for (const o of [{ C3_Quitclaim: "Y" }, { C1_Sheriff_Sale: "Y" }, { B6_Partial_Interest: "Y" }, { B4_Trade: "Y" },
    { G4_Portfolio_Sale: "Y" }, { G2_Existing_Business: "Y" }, { G11_Special_Relationship: "Y" }, { B8_Court_Order: "Y" }]) {
    const [t] = txn(load([disc(o)], [parcel({})], contacts()));
    assert.ok(t?.flags.includes("NONARMS"), JSON.stringify(o));
  }
  const [c] = txn(load([disc({ B5_Land_Contract: "Y" })], [parcel({})], contacts()));
  assert.ok(c?.flags.includes("CONTRACT-SALE"));
});

test("sales outside the window or dated in the future are dropped", () => {
  const data = load(
    [disc({ C7_Conveyance_Date: "2025-09-01" }), disc({ SDF_ID: "C49-2026-0000009", C7_Conveyance_Date: "2026-12-31" })],
    [parcel({}), parcel({ SDF_ID: "C49-2026-0000009" })],
    [],
  );
  assert.equal(build(data).rows.length, 0);
});

test("missing buyer or seller reads 'not published'", () => {
  const [t] = txn(load([disc({})], [parcel({})], []));
  assert.equal(t?.buyer, "not published");
  assert.equal(t?.seller, "not published");
});

test("a parcel repeated on one disclosure counts once in members and assessed value", () => {
  const [t] = txn(load([disc({})], [parcel({}), parcel({ Parcel_Instance_No: "002" })], contacts()));
  assert.equal(t?.parcelCount, 1);
  assert.equal(t?.assessed, 1_400_000);
});

test("one sale filed on two forms is one comp over the union of their parcels", () => {
  const forms = [
    disc({ SDF_ID: "C49-2026-0013738", Unique_Sales_ID: "C49-2026-0013738", C6_Multiple_Forms: "Y", C6_Form_Total: "00010002", C9_Num_Parcels: "1" }),
    disc({ SDF_ID: "C49-2026-0013740", Unique_Sales_ID: "C49-2026-0013738", C6_Multiple_Forms: "Y", C6_Form_Total: "00020002", C9_Num_Parcels: "1" }),
  ];
  const parcels = [
    parcel({ SDF_ID: "C49-2026-0013738" }),
    parcel({ SDF_ID: "C49-2026-0013740", A1_Parcel_Number: "490731122006000101", P2_6_Prop_Class_Code: "300", P2_2_AV_Land: "100000", P2_3_AV_Improvement: "0" }),
  ];
  const out = txn(load(forms, parcels, contacts("C49-2026-0013738")));
  assert.equal(out.length, 1);
  const t = out[0]!;
  assert.equal(t.parcelCount, 2);
  assert.equal(t.price, 1_500_000);
  assert.equal(t.assessed, 1_500_000);
  assert.equal(t.conveyNumber, "C49-2026-0013738");
  assert.ok(t.flags.includes("MULTI-PARCEL"));
});

test("a multi-form sale with a form missing is incomplete: no assessed value, SF-INCOMPLETE", () => {
  const forms = [disc({ Unique_Sales_ID: "C49-2026-0000001", C6_Multiple_Forms: "Y", C6_Form_Total: "00010003" })];
  const [t] = txn(load(forms, [parcel({})], contacts()));
  assert.equal(t?.assessed, null);
  assert.ok((t?.parcelCount ?? 0) > 1);
  assert.ok(t?.flags.includes("SF-INCOMPLETE"));
  // Unlinked sibling forms each repeat the full price, so this row must never reach the median.
  assert.ok(t?.flags.includes("NONARMS"));
  assert.match(t?.validityCode ?? "", /forms missing \(1 of 3 held\)/);
});

test("forms that disagree on price are flagged non-market", () => {
  const forms = [
    disc({ Unique_Sales_ID: "C49-2026-0000001", C6_Form_Total: "00010002" }),
    disc({ SDF_ID: "C49-2026-0000002", Unique_Sales_ID: "C49-2026-0000001", C6_Form_Total: "00020002", G1_Sales_Price: "90000000" }),
  ];
  const [t] = txn(load(forms, [parcel({}), parcel({ SDF_ID: "C49-2026-0000002", A1_Parcel_Number: "490731122007000101" })], contacts()));
  assert.ok(t?.flags.includes("NONARMS"));
  assert.match(t?.validityCode ?? "", /forms disagree on price/);
});

test("duplicate disclosure rows keep the priced copy; multi-form siblings are held", () => {
  const unpriced = disc({ G1_Sales_Price: "0" });
  const priced = disc({});
  assert.equal(mergeDisc(unpriced, priced), priced);
  assert.equal(mergeDisc(priced, unpriced), priced);
  assert.equal(holdDisc(disc({ SDF_ID: "C49-2026-0000005" }), new Set()), false);
  assert.equal(holdDisc(disc({ SDF_ID: "C49-2026-0000005", C6_Multiple_Forms: "Y" }), new Set()), true);
  assert.equal(holdDisc(disc({ SDF_ID: "C49-2026-0000005" }), new Set(["C49-2026-0000005"])), true);
});
