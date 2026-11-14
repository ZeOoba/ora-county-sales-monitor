import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TransferScanner,
  enrichFranklin,
  isTransferEntry,
  newestTaxAccountingFolder,
  taxAccountingFolders, staleTransferAlert,
  parcel10,
  parseZipDirectory,
  priorOwner,
  type TransferRow,
} from "../src/transfer.js";
import { classify, rollUp, transactionKey, type ParcelSale } from "../src/rules.js";
import { planRegroup, type RegroupPlan } from "../src/index.js";

const HDR =
  "Parcel Id\tSaleDate\tConveyNumber\tSaleAmount\tParcelCount\tOwnerName1\tOwnerName2\tTransferType\tInstrumentType\tExemptType\tSaleType\tIsValid";
const line = (pid: string, d: string, conv: string, amt: string, pc: string, o1: string, inst: string, o2 = "") =>
  `"${pid}"\t${d}\t"${conv}"\t${amt}\t${pc}\t"${o1}"\t"${o2}"\t""\t"${inst}"\t""\t"LB"\t"F"`;

const scan = (text: string, wanted: string[], chunk = 7) => {
  const s = new TransferScanner(new Set(wanted));
  for (let i = 0; i < text.length; i += chunk) s.push(text.slice(i, i + chunk)); // tiny chunks split every line
  s.finish();
  return s;
};

test("parcel10 strips quotes and the -00 suffix", () => {
  assert.equal(parcel10('"010-104049-00"'), "010-104049");
  assert.equal(parcel10("010-104049-00"), "010-104049");
});

test("scanner keeps only wanted parcels, across arbitrary chunk boundaries, with BOM and CRLF", () => {
  const text = `\uFEFF${HDR}\r\n${line("010-000001-00", "12/02/2021", "219012694", "0.00", "2", "CAUTIOUS CARROT LLC", "GW")}\r\n${line("010-000002-00", "01/06/1987", "", "45000.00", "1", "CLEARY GEORGE R &", "")}\r\n`;
  const s = scan(text, ["010-000001"]);
  assert.equal(s.rows, 2);
  assert.equal(s.badLines, 0);
  assert.equal(s.index.size, 1);
  const r = s.index.get("010-000001")![0];
  assert.deepEqual(
    [r.iso, r.amount, r.convey, r.parcelCount, r.owner1, r.instrument],
    ["2021-12-02", 0, "219012694", 2, "CAUTIOUS CARROT LLC", "GW"],
  );
  assert.equal(s.maxIso, "2021-12-02");
});

test("a second file's header row is not parsed as data once startFile() is called", () => {
  const s = new TransferScanner(new Set(["010-000001"]));
  s.startFile();
  s.push(`${HDR}\n${line("010-000001-00", "12/02/2021", "1", "10.00", "1", "A", "GW")}\n`);
  s.finish();
  s.startFile();
  s.push(`${HDR}\n${line("010-000001-00", "01/02/2022", "2", "20.00", "1", "B", "WD")}\n`);
  s.finish();
  assert.equal(s.badLines, 0);
  assert.equal(s.rows, 2);
  assert.equal(s.index.get("010-000001")!.length, 2);
});

test("malformed lines are counted, never silently dropped; missing columns throw", () => {
  const text = `${HDR}\n${line("010-000001-00", "12/02/2021", "1", "10.00", "1", "A", "GW")}\n"010-000001-00"\t12/02/2021\n${line("010-000001-00", "13/45/2021", "1", "10.00", "1", "A", "GW")}\n`;
  const s = scan(text, ["010-000001"]);
  assert.equal(s.badLines, 2);
  assert.throws(() => scan("Parcel Id\tSaleDate\n", ["x"]), /missing columns/);
});

test("zip central directory parse from a tail slice", () => {
  const name = new TextEncoder().encode("Transfer010.txt");
  const cd = new Uint8Array(46 + name.length);
  const dv = new DataView(cd.buffer);
  dv.setUint32(0, 0x02014b50, true);
  dv.setUint16(10, 8, true);
  dv.setUint32(20, 1000, true);
  dv.setUint32(24, 5000, true);
  dv.setUint16(28, name.length, true);
  dv.setUint32(42, 777, true);
  cd.set(name, 46);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, cd.length, true);
  const total = 100_000;
  ev.setUint32(16, total - cd.length - 22, true);
  const tail = new Uint8Array(500 + cd.length + 22);
  tail.set(cd, 500);
  tail.set(eocd, 500 + cd.length);
  const m = parseZipDirectory(tail, total);
  assert.deepEqual(m.get("Transfer010.txt"), {
    name: "Transfer010.txt", headerOffset: 777, compSize: 1000, uncompSize: 5000, method: 8,
  });
  assert.throws(() => parseZipDirectory(new Uint8Array(64), total), /not found/);
});

test("transfer entry names and newest folder discovery", () => {
  assert.ok(["Transfer010.txt", "Transfer020-277.txt", "Transfer410-610.txt"].every(isTransferEntry));
  assert.ok(!isTransferEntry("TaxDetail.txt") && !isTransferEntry("Transfer010.xlsx"));
  const html =
    '<A HREF="/Outside_User_Files/2026/2026-07-15%20Tax%20Accounting/">x</A><A HREF="/Outside_User_Files/2026/2026-09-15%20Tax%20Accounting/">y</A><A HREF="/Outside_User_Files/2026/2026-09-15%20Appraisal/">z</A><A HREF="/Outside_User_Files/2026/2026-08-15%20Tax%20Accounting/">w</A>';
  const f = newestTaxAccountingFolder(html, 2026);
  assert.equal(f?.date, "2026-09-15");
  assert.equal(f?.url, "https://apps.franklincountyauditor.com/Outside_User_Files/2026/2026-09-15%20Tax%20Accounting/");
  assert.equal(newestTaxAccountingFolder("<A HREF='x'>", 2026), null);
});

test("taxAccountingFolders lists every folder newest first (off-cycle drops included, duplicates collapsed)", () => {
  const html =
    '<A HREF="/Outside_User_Files/2026/2026-10-15%20Tax%20Accounting/">a</A><A HREF="/Outside_User_Files/2026/2026-11-06%20Tax%20Accounting/">b</A><A HREF="/Outside_User_Files/2026/2026-09-15%20Tax%20Accounting/">c</A><A HREF="/Outside_User_Files/2026/2026-11-06%20Tax%20Accounting/">dup</A>';
  assert.deepEqual(taxAccountingFolders(html).map((f) => f.date), ["2026-11-06", "2026-10-15", "2026-09-15"]);
  assert.deepEqual(taxAccountingFolders("<A HREF='x'>"), []);
});

const tr = (o: Partial<TransferRow>): TransferRow => ({
  iso: "2026-06-01", amount: 1_000_000, convey: "C1", parcelCount: 1, owner1: "NEW LLC", owner2: "", instrument: "GW", ...o,
});
const row = (o: Partial<ParcelSale>): ParcelSale => ({
  parcelId: "010-000001", address: "1 MAIN ST", saleDate: "2026-06-01", price: 1_000_000, bldgSf: 10_000,
  assessed: 800_000, buyer: "NEW LLC", seller: "not published", useCode: "340", useDescription: "",
  validityCode: "", instrument: "", sfSource: "in-layer", source: "test", ...o,
});

test("prior owner = latest earlier grantee with a name; blank-owner rows skipped", () => {
  const hist = [
    tr({ iso: "2010-01-01", owner1: "FIRST OWNER" }),
    tr({ iso: "2015-01-01", owner1: "SECOND OWNER", owner2: "SPOUSE" }),
    tr({ iso: "2020-01-01", owner1: "" }),
    tr({ iso: "2026-06-01" }),
  ];
  assert.equal(priorOwner(hist, hist[3]), "SECOND OWNER / SPOUSE");
  assert.equal(priorOwner([hist[0]], hist[0]), null);
});

test("enrich: match on parcel+date+price, label inferred seller, count lag vs unexpected", () => {
  const idx = new Map([
    ["010-000001", [tr({ iso: "2015-01-01", owner1: "OLD CO" }), tr({}), tr({ amount: 5, convey: "OTHER" })]],
  ]);
  const rows = [
    row({}),
    row({ parcelId: "010-000009", saleDate: "2026-09-20" }), // after folder date: lag
    row({ parcelId: "010-000010", saleDate: "2026-03-01" }), // before folder date, absent: unexpected
    row({ saleDate: "2026-06-01", price: 777_000 }), // same day, different price: must NOT match
  ];
  const st = enrichFranklin(rows, idx, "2026-09-15");
  assert.deepEqual(
    [st.matched, st.unmatchedLag, st.unmatchedUnexpected, st.sellerInferred, st.total],
    [1, 1, 2, 1, 4],
  );
  assert.equal(rows[0].seller, "OLD CO (prior owner, inferred)");
  assert.equal(rows[0].sellerInferred, true);
  assert.equal(rows[0].conveyNumber, "C1");
  assert.equal(rows[0].instrument, "GW");
  assert.equal(rows[1].seller, "not published");
});

test("inferred seller never drives the shared-stem NONARMS rule", () => {
  const t = classify(
    rollUp([row({ buyer: "ACME HOLDINGS LLC", seller: "ACME CO (prior owner, inferred)", sellerInferred: true })])[0],
  );
  assert.deepEqual(t?.flags, []);
  const published = classify(rollUp([row({ buyer: "ACME HOLDINGS LLC", seller: "ACME CO" })])[0]);
  assert.deepEqual(published?.flags, ["NONARMS"]);
});

test("deed number groups a multi-parcel sale for real: MULTI-PARCEL, not INFERRED, key unchanged", () => {
  const a = row({ parcelId: "A", conveyNumber: "D1", publishedParcelCount: 2, buyer: "X LLC" });
  const b = row({ parcelId: "B", conveyNumber: "D1", publishedParcelCount: 2, buyer: "DIFFERENT NAME LLC" });
  const real = classify(rollUp([a, b])[0])!;
  assert.deepEqual(real.flags, ["MULTI-PARCEL"]);
  assert.equal(real.parcelCount, 2);
  assert.equal(real.bldgSf, 20_000);
  assert.equal(real.pricePsf, 50);
  const inferred = classify(rollUp([row({ parcelId: "A" }), row({ parcelId: "B" })])[0])!;
  assert.deepEqual(inferred.flags, ["MULTI-PARCEL-INFERRED"]);
  assert.equal(transactionKey("Franklin", real), transactionKey("Franklin", inferred)); // no duplicate comp rows on deploy
});

test("deed covers more parcels than the feed holds: SF-INCOMPLETE, no $/SF, no ratio flag", () => {
  const one = classify(
    rollUp([row({ conveyNumber: "D9", publishedParcelCount: 3, price: 12_000_000, assessed: 900_000 })])[0],
  )!;
  assert.deepEqual(one.flags, ["MULTI-PARCEL", "SF-INCOMPLETE"]);
  assert.equal(one.parcelCount, 3);
  assert.equal(one.pricePsf, null);
  assert.equal(one.bldgSf, null);
  assert.equal(transactionKey("Franklin", one), "Franklin|010-000001|2026-06-01|12000000"); // key unchanged
  const part = classify(
    rollUp([
      row({ parcelId: "A", conveyNumber: "D9", publishedParcelCount: 3 }),
      row({ parcelId: "B", conveyNumber: "D9", publishedParcelCount: 3 }),
    ])[0],
  )!;
  assert.ok(part.flags.includes("SF-INCOMPLETE") && !part.flags.includes("RATIO-REVIEW"));
  assert.equal(part.pricePsf, null);
  assert.equal(part.parcelCount, 3);
});

// ---- regroup planning -------------------------------------------------------------------------------
const K = (p: string, d = "2026-06-01", price = 1_000_000) => `Franklin|${p}|${d}|${price}`;
const grp = (rs: ParcelSale[]) => rollUp(rs).map(classify).filter((t): t is NonNullable<typeof t> => t !== null);
const deed = (id: string, conv: string, pc: number, o: Partial<ParcelSale> = {}) =>
  row({ parcelId: id, conveyNumber: conv, publishedParcelCount: pc, ...o });
const staleOf = (plans: RegroupPlan[]) => plans.flatMap((p) => p.stale).sort();

test("regroup plan: stale singles retire when their replacement is written; plan never mutates seen", () => {
  const txns = grp([deed("A", "D1", 2), deed("B", "D1", 2)]);
  const seen: Record<string, string> = {
    [K("A")]: "2026-10-09",
    [K("B")]: "2026-10-02",
    [K("B", "2025-01-01")]: "2026-10-02", // same parcel, other date: history
    [K("C")]: "2026-10-02", // different parcel, same date+price, not a member: history
  };
  const before = JSON.stringify(seen);
  const plans = planRegroup("Franklin", txns, [], seen);
  assert.deepEqual(staleOf(plans), [K("A"), K("B")]);
  assert.equal(plans[0].anchor, K("A+1")); // delete rides with the upsert of its replacement
  assert.equal(plans[0].carry, "2026-10-02");
  assert.deepEqual(plans[0].carryTo, [K("A+1")]);
  assert.equal(JSON.stringify(seen), before, "planning must not touch seen: deletes are applied when emitted");
});

test("regroup plan: an old GROUP key retires; every new key that may share its parcels inherits First Seen", () => {
  // old inferred group {A,B,C}; deed data now says {A,B} is one deed and C another
  const txns = grp([deed("A", "X", 2), deed("B", "X", 2), deed("C", "Y", 1)]);
  const seen: Record<string, string> = { [K("A+2")]: "2026-10-02", [K("Z")]: "2026-10-02" };
  const plans = planRegroup("Franklin", txns, [], seen);
  assert.deepEqual(staleOf(plans), [K("A+2")]);
  assert.deepEqual([...plans[0].carryTo].sort(), [K("A+1"), K("C")]);
  assert.equal(plans[0].anchor, K("A+1")); // smallest replacement key
  assert.ok(!staleOf(plans).includes(K("Z")), "a row that merely left the feed is history");
});

test("regroup plan: stale SINGLES carry only to new keys that share their parcels (no false carry)", () => {
  const txns = grp([deed("A", "D1", 2), deed("B", "D1", 2), row({ parcelId: "Q", buyer: "UNRELATED LLC" })]);
  const seen: Record<string, string> = { [K("A")]: "2026-01-20", [K("B")]: "2026-01-20" };
  const plans = planRegroup("Franklin", txns, [], seen);
  assert.deepEqual(plans[0].carryTo, [K("A+1")]);
  assert.ok(!plans.some((p) => p.carryTo.includes(K("Q"))), "an unrelated new sale in the same bucket must not inherit First Seen");
});

test("regroup plan: a grown group retires its smaller predecessor", () => {
  const txns = grp([deed("A", "X", 3), deed("B", "X", 3), deed("C", "X", 3)]);
  const plans = planRegroup("Franklin", txns, [], { [K("A+1")]: "2026-10-02" });
  assert.deepEqual(staleOf(plans), [K("A+1")]);
  assert.equal(plans[0].anchor, K("A+2"));
});

test("regroup plan: an over-cap group still retires the stale single; no replacement means no anchor", () => {
  const rs = [deed("A", "X", 2, { bldgSf: 100_000 }), deed("B", "X", 2, { bldgSf: 60_000 })];
  assert.equal(classify(rollUp(rs)[0]), null); // 160K total: out of scope
  const dropped = [{ saleDate: "2026-06-01", price: 1_000_000, members: ["A", "B"] }];
  const plans = planRegroup("Franklin", [], dropped, { [K("A")]: "2026-10-02" });
  assert.deepEqual(staleOf(plans), [K("A")]);
  assert.equal(plans[0].anchor, null);
});

test("regroup plan is idempotent once the stale keys are gone", () => {
  const txns = grp([deed("A", "D1", 2), deed("B", "D1", 2)]);
  assert.deepEqual(planRegroup("Franklin", txns, [], { [K("A+1")]: "2026-10-02" }), []);
});

// ---- a member left without a deed number must not show an overstated $/SF (reviewer, round 2) ---------
test("deed member without a deed number never gets a clean $/SF from the full deed price", () => {
  // deed X covers A and B; A also has an ambiguous same-day record so it carries no deed number
  const a = row({ parcelId: "A", price: 1_000_000, bldgSf: 10_000 });
  const b = deed("B", "X", 2, { price: 1_000_000, bldgSf: 10_000 });
  const out = rollUp([a, b]).map(classify);
  assert.equal(out.length, 2);
  for (const t of out) {
    assert.ok(t!.flags.includes("SF-INCOMPLETE"), t!.parcelId);
    assert.equal(t!.pricePsf, null, t!.parcelId);
    assert.equal(t!.parcelCount, 2);
  }
  // an unrelated sale on another date or price is untouched
  assert.equal(classify(rollUp([row({ parcelId: "A" }), deed("B", "X", 2, { saleDate: "2026-07-01" })])[0])!.pricePsf, 100);
});

// ---- SF cap must see through the multi-parcel guard (reviewer defect 9a) ----------------------------
test("over-cap parcel of a larger deed stays out of scope; known partial SF >= cap also drops", () => {
  assert.equal(classify(rollUp([deed("A", "X", 2, { bldgSf: 200_000 })])[0]), null);
  const part = rollUp([deed("A", "X", 3, { bldgSf: 100_000 }), deed("B", "X", 3, { bldgSf: 60_000 })])[0];
  assert.equal(classify(part), null);
  const under = classify(rollUp([deed("A", "X", 2, { bldgSf: 20_000 })])[0]);
  assert.ok(under && under.flags.includes("SF-INCOMPLETE") && under.pricePsf === null);
});

// ---- deed matching ambiguity (reviewer defect 6) ----------------------------------------------------
test("two deeds, same parcel/date/price: pick the buyer's deed; no seller when same-day owners differ", () => {
  const idx = new Map([
    ["010-000001", [
      tr({ iso: "2010-01-01", owner1: "OLD OWNER", convey: "1" }),
      tr({ iso: "2026-01-15", amount: 900_000, convey: "2", owner1: "MIDDLE LLC" }),
      tr({ iso: "2026-01-15", amount: 900_000, convey: "3", owner1: "ACME LLC" }),
    ]],
  ]);
  const r = row({ saleDate: "2026-01-15", price: 900_000, buyer: "ACME LLC" });
  const st = enrichFranklin([r], idx, "2026-09-15");
  assert.equal(r.conveyNumber, "3");
  assert.equal(r.sellerInferred, undefined);
  assert.equal(r.seller, "not published");
  assert.equal(st.matched, 1);
});

test("ambiguous match with no buyer agreement publishes nothing from the transfer file", () => {
  const idx = new Map([
    ["010-000001", [
      tr({ iso: "2026-01-15", amount: 900_000, convey: "2", owner1: "ONE LLC" }),
      tr({ iso: "2026-01-15", amount: 900_000, convey: "3", owner1: "TWO LLC" }),
    ]],
  ]);
  const r = row({ saleDate: "2026-01-15", price: 900_000, buyer: "SOMEBODY ELSE" });
  const st = enrichFranklin([r], idx, "2026-09-15");
  assert.equal(r.conveyNumber, undefined);
  assert.equal(r.instrument, "");
  assert.equal(st.ambiguous, 1);
  assert.equal(st.matched, 0);
});

test("null GIS price matches only when exactly one deed is on that date", () => {
  const one = new Map([["010-000001", [tr({ iso: "2026-01-15", convey: "2" })]]]);
  const r1 = row({ saleDate: "2026-01-15", price: null });
  enrichFranklin([r1], one, "2026-09-15");
  assert.equal(r1.conveyNumber, "2");
  const two = new Map([["010-000001", [tr({ iso: "2026-01-15", convey: "2" }), tr({ iso: "2026-01-15", convey: "3", owner1: "X" })]]]);
  const r2 = row({ saleDate: "2026-01-15", price: null });
  enrichFranklin([r2], two, "2026-09-15");
  assert.equal(r2.conveyNumber, undefined);
});

// ---- inferred seller must not set ORA-AFFILIATED (reviewer defect 7) --------------------------------
test("inferred seller never sets ORA-AFFILIATED; a published one still does", () => {
  const inferred = classify(rollUp([row({ seller: "OXFORD WIDGETS INC (prior owner, inferred)", sellerInferred: true })])[0]);
  assert.ok(!inferred?.flags.includes("ORA-AFFILIATED"));
  const published = classify(rollUp([row({ seller: "OXFORD WIDGETS INC" })])[0]);
  assert.ok(published?.flags.includes("ORA-AFFILIATED"));
});

test("zero-price deed rows stay individual rows (re-titlings), deed number or not", () => {
  const out = rollUp([
    row({ parcelId: "A", price: 0, conveyNumber: "Z1", publishedParcelCount: 5 }),
    row({ parcelId: "B", price: 0, conveyNumber: "Z1", publishedParcelCount: 5 }),
  ]);
  assert.equal(out.length, 2);
  assert.ok(out.every((t) => t.parcelCount === 1));
});

test("staleTransferAlert: routine off-cycle folder is only noted, a stale drop with skipped folders warns", () => {
  assert.equal(staleTransferAlert("2026-10-15", [], "2026-12-30"), null);
  assert.equal(staleTransferAlert("2026-10-15", ["2026-11-06 (no Transfer*.txt in Tab-Delimited.zip)"], "2026-11-14"), null);
  const w = staleTransferAlert("2026-10-15", ["2026-11-06 (no Transfer*.txt)"], "2026-12-05");
  assert.ok(w && w.startsWith("WARN:") && w.includes("51 days old"));
  assert.equal(staleTransferAlert("2026-10-15", ["x"], "2026-11-29"), null); // exactly 45 days: not yet
});
