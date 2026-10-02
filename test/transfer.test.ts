import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TransferScanner,
  enrichFranklin,
  isTransferEntry,
  newestTaxAccountingFolder,
  parcel10,
  parseZipDirectory,
  priorOwner,
  type TransferRow,
} from "../src/transfer.js";
import { classify, rollUp, transactionKey, type ParcelSale } from "../src/rules.js";
import { adoptSuperseded } from "../src/index.js";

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
  const text = `﻿${HDR}\r\n${line("010-000001-00", "12/02/2021", "219012694", "0.00", "2", "CAUTIOUS CARROT LLC", "GW")}\r\n${line("010-000002-00", "01/06/1987", "", "45000.00", "1", "CLEARY GEORGE R &", "")}\r\n`;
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

test("deed group supersedes only the worker's own stale single rows and keeps the earliest First Seen", () => {
  const a = row({ parcelId: "A", conveyNumber: "D1", publishedParcelCount: 2, buyer: "X LLC" });
  const b = row({ parcelId: "B", conveyNumber: "D1", publishedParcelCount: 2, buyer: "Y LLC" });
  const g = classify(rollUp([a, b])[0])!;
  const seen: Record<string, string> = {
    "Franklin|A|2026-06-01|1000000": "2026-10-09",
    "Franklin|B|2026-06-01|1000000": "2026-10-02",
    "Franklin|B|2025-01-01|1000000": "2026-10-02", // same parcel, different date: history, must survive
    "Franklin|C|2026-06-01|1000000": "2026-10-02", // different parcel: must survive
  };
  const dropped = adoptSuperseded("Franklin", g, seen).sort();
  assert.deepEqual(dropped, ["Franklin|A|2026-06-01|1000000", "Franklin|B|2026-06-01|1000000"]);
  assert.equal(seen[transactionKey("Franklin", g)], "2026-10-02"); // earliest of the two, not today
  assert.ok("Franklin|B|2025-01-01|1000000" in seen && "Franklin|C|2026-06-01|1000000" in seen);
  // idempotent: a second cycle finds nothing left to supersede
  assert.deepEqual(adoptSuperseded("Franklin", g, seen), []);
  // singles and unseen groups are untouched
  assert.deepEqual(adoptSuperseded("Franklin", classify(rollUp([row({})])[0])!, seen), []);
});

test("zero-price deed rows stay individual rows (re-titlings), deed number or not", () => {
  const out = rollUp([
    row({ parcelId: "A", price: 0, conveyNumber: "Z1", publishedParcelCount: 5 }),
    row({ parcelId: "B", price: 0, conveyNumber: "Z1", publishedParcelCount: 5 }),
  ]);
  assert.equal(out.length, 2);
  assert.ok(out.every((t) => t.parcelCount === 1));
});
