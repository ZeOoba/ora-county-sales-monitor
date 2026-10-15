import assert from "node:assert/strict";
import { test } from "node:test";
import { dropGovernmentSales, isGovernmentOrPublicOwner } from "../src/counties/exempt.js";
import { classify, rollUp, transactionKey, type ParcelSale } from "../src/rules.js";
import { planRegroup, processCounty } from "../src/index.js";
import type { CountyAdapter } from "../src/counties/types.js";

const row = (o: Partial<ParcelSale>): ParcelSale => ({
  parcelId: "010-000001", address: "1 MAIN ST", saleDate: "2026-06-01", price: 1_000_000, bldgSf: 10_000,
  assessed: 800_000, buyer: "ACME HOLDINGS LLC", seller: "not published", useCode: "340", useDescription: "",
  validityCode: "", instrument: "", sfSource: "in-layer", source: "test", ...o,
});

test("government and public-institution owners are recognised (live Franklin names)", () => {
  for (const n of [
    "THE STATE OF OHIO",
    "STATE OF OHIO DEPARTMENT OF TRANSPORTATION",
    "CITY OF COLUMBUS, OHIO",
    "COLUMBUS REGIONAL AIRPORT AUTHORITY  **LANE AVIATION LEASE**",
    "COLUMBUS STATE COMMUNITY COLLEGE",
    "FRANKLIN COUNTY COMMISSIONERS",
    "BOARD OF EDUCATION OF COLUMBUS CITY SCHOOLS",
    "OHIO DEPARTMENT OF NATURAL RESOURCES",
    "UNITED STATES OF AMERICA",
    "USA",
    "VILLAGE OF OBETZ",
    "PLAIN TOWNSHIP TRUSTEES",
    "METROPOLITAN HOUSING AUTHORITY",
    "FRANKLIN COUNTY LAND REUTILIZATION CORPORATION",
  ]) {
    assert.equal(isGovernmentOrPublicOwner(n), true, n);
  }
});

test("private owners are never excluded, including look-alike names", () => {
  for (const n of [
    "DUPON USA LLC", // the live false positive: contains USA
    "COUNTY LINE PROPERTIES LLC",
    "ORANGE COUNTY HOLDINGS LLC",
    "CITY VIEW HOLDINGS LLC",
    "STATEWIDE LOGISTICS LLC",
    "STATE OF THE ART STORAGE LLC",
    "SECURITY AUTHORITY SERVICES INC",
    "TOWNSHIP LINE REALTY LLC",
    "COLUMBUS STATE LOGISTICS LLC",
    "EASTGATE FLEX PARK LLC",
    "ACME HOLDINGS LLC",
    "not published",
    "",
  ]) {
    assert.equal(isGovernmentOrPublicOwner(n), false, n);
  }
});

test("decision A: churches and private institutions are NOT excluded", () => {
  for (const n of [
    "JESUS POWER ASSEMBLY OF GOD CHURCH EAST",
    "FIRST BAPTIST CHURCH",
    "LUTHERAN SERVICES IN IOWA INC",
    "CAPITAL UNIVERSITY",
  ]) {
    assert.equal(isGovernmentOrPublicOwner(n), false, n);
  }
});

test("null and undefined names are safe", () => {
  assert.equal(isGovernmentOrPublicOwner(undefined as unknown as string), false);
  assert.equal(isGovernmentOrPublicOwner(null as unknown as string), false);
});

test("a government sale is removed and counted as one sale", () => {
  const rows = [
    row({ parcelId: "A", buyer: "THE STATE OF OHIO", price: 0 }),
    row({ parcelId: "B", buyer: "ACME HOLDINGS LLC" }),
  ];
  const r = dropGovernmentSales(rows);
  assert.deepEqual(r.kept.map((x) => x.parcelId), ["B"]);
  assert.equal(r.excludedSales, 1);
});

test("decision C: if any parcel of a numbered deed is government, the whole deed is dropped", () => {
  const rows = [
    row({ parcelId: "P1", buyer: "THE STATE OF OHIO", conveyNumber: "D100", publishedParcelCount: 3 }),
    row({ parcelId: "P2", buyer: "ACME HOLDINGS LLC", conveyNumber: "D100", publishedParcelCount: 3 }),
    row({ parcelId: "P3", buyer: "ACME HOLDINGS LLC", conveyNumber: "D100", publishedParcelCount: 3 }),
    row({ parcelId: "Q1", buyer: "ACME HOLDINGS LLC", conveyNumber: "D200", publishedParcelCount: 1 }),
  ];
  const r = dropGovernmentSales(rows);
  assert.deepEqual(r.kept.map((x) => x.parcelId), ["Q1"]);
  assert.equal(r.excludedSales, 1, "three parcels of one deed are one sale");
});

test("same deed number on a different sale date is a different deed and is kept", () => {
  const rows = [
    row({ parcelId: "P1", buyer: "CITY OF COLUMBUS", conveyNumber: "D100", saleDate: "2026-01-05" }),
    row({ parcelId: "P2", buyer: "ACME HOLDINGS LLC", conveyNumber: "D100", saleDate: "2026-03-09" }),
  ];
  const r = dropGovernmentSales(rows);
  assert.deepEqual(r.kept.map((x) => x.parcelId), ["P2"]);
});

test("a government sale with no deed match drops only itself", () => {
  const rows = [
    row({ parcelId: "A", buyer: "CITY OF COLUMBUS, OHIO", price: 0 }),
    row({ parcelId: "B", buyer: "ACME HOLDINGS LLC", price: 0 }), // same date and price, different buyer
  ];
  const r = dropGovernmentSales(rows);
  assert.deepEqual(r.kept.map((x) => x.parcelId), ["B"]);
  assert.equal(r.excludedSales, 1);
});

test("an inferred (un-numbered) group with a government buyer is one excluded sale", () => {
  const rows = [
    row({ parcelId: "A", buyer: "THE STATE OF OHIO", price: 500_000 }),
    row({ parcelId: "B", buyer: "THE STATE OF OHIO", price: 500_000 }),
  ];
  const r = dropGovernmentSales(rows);
  assert.equal(r.kept.length, 0);
  assert.equal(r.excludedSales, 1);
});

test("nothing to exclude returns the same rows in order and a zero count", () => {
  const rows = [row({ parcelId: "A" }), row({ parcelId: "B", buyer: "DUPON USA LLC" })];
  const r = dropGovernmentSales(rows);
  assert.deepEqual(r.kept.map((x) => x.parcelId), ["A", "B"]);
  assert.equal(r.excludedSales, 0);
});

test("input rows are not mutated", () => {
  const rows = [row({ parcelId: "A", buyer: "THE STATE OF OHIO" }), row({ parcelId: "B" })];
  const snapshot = JSON.stringify(rows);
  dropGovernmentSales(rows);
  assert.equal(JSON.stringify(rows), snapshot);
});

test("downstream: an excluded government sale yields no transaction, and the rest still classify", () => {
  const { kept } = dropGovernmentSales([
    row({ parcelId: "A", buyer: "THE STATE OF OHIO", price: 0 }),
    row({ parcelId: "B", buyer: "ACME HOLDINGS LLC", price: 1_200_000, bldgSf: 12_000, assessed: 900_000 }),
  ]);
  const txns = rollUp(kept).map(classify).filter((t) => t !== null);
  assert.equal(txns.length, 1);
  assert.equal(txns[0]?.parcelId, "B");
  assert.equal(txns[0]?.pricePsf, 100);
});

// ---- Review follow-ups (2026-10-15): real Franklin owner formats, scope guards, delete safety ----

test("real Franklin government and public-body names (sampled from the live layer) are recognised", () => {
  for (const n of [
    "BOARD OF TRUSTEES OF THE COLUMBUS METRO LIBRARY",
    "OHIO RAIL DEVELOPMENT COMMISSION",
    "THE CITY OF GAHANNA",
    "CITY OF CANAL WINCHESTER",
    "VILLAGE OF CANAL WINCHESTER",
    "CITY OF HILLIARD OHIO",
    "COLUMBUS MUNICIPAL AIRPORT AUTHORITY",
    "COLUMBUS REGIONAL AIRPORT AUTHORITY **TAXATION ONLY PROPERTY**",
    "STATE OF OHIO SCIENCE AND TECHNOLOGY CAMPUS CORPORATION LEASE",
    "FRANKLIN CO COMMISSIONERS", // CO is the county abbreviation here, not a private suffix
    "FRANKLIN COUNTY BOARD OF COMMISSIONERS",
    "FRANKLIN COUNTY",
  ]) {
    assert.equal(isGovernmentOrPublicOwner(n), true, n);
  }
});

test("real private Franklin owners that contain government-looking words are kept", () => {
  for (const n of [
    "CENTRAL OHIO MEDICAL TEXTILES",
    "CINTAS CORPORATION-OHIO",
    "COMMUNITY BANC CONSULTING OF OHIO",
    "DUKE REALTY OHIO",
    "OHIO POWER COMPANY",
    "OHIOHEALTH CORPORATION",
    "OHIO STATE BAR ASSOC",
    "SCIVF OHIO HOLDING LLC",
  ]) {
    assert.equal(isGovernmentOrPublicOwner(n), false, n);
  }
});

test("decision A: churches, ministries and foundations are kept even when the name starts with CITY OF / STATE OF", () => {
  for (const n of [
    "CITY OF REFUGE CHURCH",
    "STATE OF GRACE CHURCH",
    "CITY OF FAITH MINISTRIES",
    "OHIO STATE UNIVERSITY FOUNDATION",
    "THE OHIO STATE UNIVERSITY RESEARCH FOUNDATION",
  ]) {
    assert.equal(isGovernmentOrPublicOwner(n), false, n);
  }
});

test("a suffix-less private name that merely starts with a county is kept", () => {
  for (const n of ["FRANKLIN COUNTY MATERIALS", "FRANKLIN COUNTY HOLDINGS", "ACME CO", "SMITH BROS CO"]) {
    assert.equal(isGovernmentOrPublicOwner(n), false, n);
  }
});

test("a numbered deed at $0 is one sale: a government parcel takes its deed-mates with it", () => {
  const rows = [
    row({ parcelId: "Z1", buyer: "CITY OF COLUMBUS", price: 0, conveyNumber: "D900", publishedParcelCount: 2 }),
    row({ parcelId: "Z2", buyer: "ACME HOLDINGS LLC", price: 0, conveyNumber: "D900", publishedParcelCount: 2 }),
    row({ parcelId: "Z3", buyer: "ACME HOLDINGS LLC", price: 0, conveyNumber: "D901", publishedParcelCount: 1 }),
  ];
  const r = dropGovernmentSales(rows);
  assert.deepEqual(r.kept.map((x) => x.parcelId), ["Z3"]);
  assert.equal(r.excludedSales, 1);
});

test("delete safety: processCounty on the filtered rows reports no dropped groups, so planRegroup retires nothing", async () => {
  const rows = [
    // already in Notion from before the filter existed (single and group keys), government lead
    row({ parcelId: "G1", buyer: "THE STATE OF OHIO", price: 0, saleDate: "2026-02-09" }),
    row({ parcelId: "G2", buyer: "CITY OF COLUMBUS", price: 500_000, saleDate: "2026-03-01", conveyNumber: "D1", publishedParcelCount: 2 }),
    row({ parcelId: "G3", buyer: "ACME HOLDINGS LLC", price: 500_000, saleDate: "2026-03-01", conveyNumber: "D1", publishedParcelCount: 2 }),
    // a private sale that shares a (saleDate|price) bucket with each government sale and is still emitted
    row({ parcelId: "P1", buyer: "ACME HOLDINGS LLC", price: 0, saleDate: "2026-02-09" }),
    row({ parcelId: "P2", buyer: "ACME HOLDINGS LLC", price: 500_000, saleDate: "2026-03-01", conveyNumber: "D2", publishedParcelCount: 1 }),
  ];
  // Stub adapter applying the same filter franklin.pull() applies, so the REAL processCounty/rollUp/classify
  // decide what is `dropped`. (The wiring inside franklin.pull itself needs live endpoints and is covered by
  // the read-only probe noted in the PR, not by this offline test.)
  const stub: CountyAdapter = {
    county: "Franklin",
    state: "OH",
    market: "Columbus OH",
    deedGroups: true,
    pull: async () => ({
      rows: dropGovernmentSales(rows).kept,
      meta: { rawCount: rows.length, maxSaleDate: null, notes: [], warn: false },
    }),
  };
  const { txns, dropped } = await processCounty(stub, "2025-10-15", async () => {});
  assert.deepEqual(txns.map((t) => t.parcelId).sort(), ["P1", "P2"]);
  assert.deepEqual(dropped, [], "a filtered government sale must never appear as a dropped group");
  const seen = {
    "Franklin|G1|2026-02-09|0": "2026-10-02",
    "Franklin|G2+G3|2026-03-01|500000": "2026-10-02",
    "Franklin|G2|2026-03-01|500000": "2026-10-02",
    [transactionKey("Franklin", txns[0])]: "2026-10-02",
    [transactionKey("Franklin", txns[1])]: "2026-10-02",
  };
  assert.deepEqual(planRegroup("Franklin", txns, dropped, seen), [], "no stale keys => no delete changes can be emitted");
});

test("anchoring: COMMISSION must end the name; generic county nouns do not make a private name public", () => {
  for (const n of ["COMMISSION STREET PROPERTIES", "FRANKLIN COUNTY WATER SERVICES", "FRANKLIN COUNTY PORT PROPERTIES", "FRANKLIN COUNTY HEALTH PROPERTIES", "FRANKLIN COUNTY HOUSING PARTNERS"]) {
    assert.equal(isGovernmentOrPublicOwner(n), false, n);
  }
  for (const n of ["OHIO RAIL DEVELOPMENT COMMISSION", "FRANKLIN COUNTY SANITARY ENGINEER", "FRANKLIN COUNTY BOARD OF DEVELOPMENTAL DISABILITIES"]) {
    assert.equal(isGovernmentOrPublicOwner(n), true, n);
  }
});
