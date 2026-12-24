/** A dead or half-dead source must fail its county, never read as a quiet week. Synthetic data, no network. */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { baltimore } from "../src/counties/baltimore.js";
import { franklin } from "../src/counties/franklin.js";
import { hamilton } from "../src/counties/hamilton.js";
import { indianaCounties } from "../src/counties/indiana.js";
import { arcgisQuery, arcgisQueryPost } from "../src/http.js";
import { isoDaysAgo } from "../src/rules.js";
import { CONTACT_FIELDS, DISC_FIELDS, PARCEL_FIELDS } from "../src/sdf.js";
import { loadFranklinTransfers } from "../src/transferFetch.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const wait = async () => {};
const TODAY = new Date().toISOString().slice(0, 10);
const START = isoDaysAgo(TODAY, 365);
type Attrs = Record<string, unknown>;

/** A real zip with stored (uncompressed) entries. */
function zip(files: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const dir: Uint8Array[] = [];
  let at = 0;
  for (const [n, text] of Object.entries(files)) {
    const name = enc.encode(n);
    const body = enc.encode(text);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, body.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, at, true);
    cd.set(name, 46);
    parts.push(local, body);
    dir.push(cd);
    at += local.length + body.length;
  }
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(10, dir.length, true);
  ev.setUint32(12, dir.reduce((n, d) => n + d.length, 0), true);
  ev.setUint32(16, at, true);
  return Uint8Array.from([...parts, ...dir, eocd].flatMap((p) => [...p]));
}

function ranged(file: Uint8Array, init?: RequestInit): Response {
  const spec = new Headers(init?.headers).get("Range")!.replace("bytes=", "");
  const [a, b] = spec.split("-");
  const from = a === "" ? Math.max(0, file.length - Number(b)) : Number(a);
  const to = a === "" || b === "" ? file.length : Number(b) + 1;
  return new Response(file.slice(from, to), { status: 206, headers: { "content-range": `bytes ${from}-${to - 1}/${file.length}` } });
}

const features = (rows: Attrs[]) => Response.json({ features: rows.map((attributes) => ({ attributes })) });
const serve = (f: (url: string, init?: RequestInit) => Response) => {
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => f(String(url), init)) as typeof fetch;
};

// ---- Franklin -------------------------------------------------------------------------------------------------

const HDR = "Parcel Id\tSaleDate\tConveyNumber\tSaleAmount\tParcelCount\tOwnerName1\tOwnerName2\tTransferType\tInstrumentType\tExemptType\tSaleType\tIsValid";
const us = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
const SALE = isoDaysAgo(TODAY, 100);
const parcels = Array.from({ length: 80 }, (_, i) => `010-${String(i).padStart(6, "0")}`);
const TRANSFERS = zip({
  "Transfer010.txt": [HDR, ...parcels.map((p, i) => `"${p}-00"\t${us(SALE)}\t"${i + 1}"\t500000.00\t1\t"BUYER ${i} LLC"\t""\t""\t"GW"\t""\t"LB"\t"F"`)].join("\n") + "\n",
});
const franklinSales = (n = parcels.length): Attrs[] =>
  parcels.slice(0, n).map((p, i) => ({
    PARCELID: p, CLASSCD: "350", CLASSDSCRP: "WAREHOUSE", SITEADDRESS: `${i} TEST ST`, OWNERNME1: `BUYER ${i} LLC`,
    SALEDATE: Date.parse(`${SALE}T12:00:00Z`), SALEPRICE: 500_000, BLDGAREA: 10_000, TOTVALUEBASE: 450_000,
  }));

/** Auditor site as of `year`: which listings exist, and the date of the one Tax Accounting folder. */
function serveFranklin(o: { sales?: Attrs[]; listing: (year: string) => Response; root?: () => Response }) {
  serve((url, init) => {
    if (url.includes("Parcel_Features")) return features(o.sales ?? franklinSales());
    if (url.endsWith("Tab-Delimited.zip")) return ranged(TRANSFERS, init);
    if (url.endsWith("/Outside_User_Files/")) return o.root?.() ?? years("2025", "2026");
    return o.listing(/Outside_User_Files\/(\d{4})\/$/.exec(url)![1]);
  });
}
const folder = (date: string) => `<A HREF="/Outside_User_Files/${date.slice(0, 4)}/${date}%20Tax%20Accounting/">x</A>`;
const years = (...ys: string[]) => new Response(ys.map((y) => `<A HREF="/Outside_User_Files/${y}/">${y}</A>`).join(""));
const gone = () => new Response("not found", { status: 404, statusText: "Not Found" });

test("Franklin in January: a new-year folder that is not posted yet falls back to the prior year", async () => {
  serveFranklin({ listing: (y) => (y === "2027" ? gone() : new Response(folder("2026-12-15"))) });
  const t = await loadFranklinTransfers(new Set(parcels), wait, new Date("2027-01-04T12:00:00Z"));
  assert.equal(t.folderDate, "2026-12-15");
  assert.equal(t.rowsScanned, parcels.length);
  // Recorded as passed over, so staleTransferAlert turns it into a WARN if the new year never appears.
  assert.match(t.skippedFolders.join(), /2027/);
});

test("Franklin: only a 404 on the current year is tolerated", async () => {
  const now = new Date("2027-01-04T12:00:00Z");
  serveFranklin({ listing: (y) => (y === "2027" ? new Response("", { status: 503 }) : new Response(folder("2026-12-15"))) });
  await assert.rejects(loadFranklinTransfers(new Set(parcels), wait, now), /HTTP 503/);
  serveFranklin({ listing: (y) => (y === "2027" ? new Response(folder("2027-01-15").repeat(1)) : gone()) });
  await assert.rejects(loadFranklinTransfers(new Set(parcels), wait, now), /HTTP 404/);
  serveFranklin({ listing: gone });
  await assert.rejects(loadFranklinTransfers(new Set(parcels), wait, now), /HTTP 404/);
});

test("Franklin: a new-year page with no Tax Accounting folder is recorded as passed over", async () => {
  serveFranklin({ listing: (y) => new Response(y === "2027" ? "" : folder("2026-12-15")) });
  const t = await loadFranklinTransfers(new Set(parcels), wait, new Date("2027-01-25T12:00:00Z"));
  assert.match(t.skippedFolders.join(), /2027/);
});

test("Franklin: a 404 on a year the auditor does list, or cannot be asked about, never falls back to older deeds", async () => {
  const listing = (y: string) => (y === "2027" ? gone() : new Response(folder("2026-12-15")));
  for (const root of [() => years("2026", "2027"), () => new Response("", { status: 503 }), () => new Response("<html>moved</html>")]) {
    serveFranklin({ listing, root });
    await assert.rejects(loadFranklinTransfers(new Set(parcels), wait, new Date("2027-01-25T12:00:00Z")), /HTTP (404|503)/);
  }
});

test("Franklin: a normal pull emits comps; a lost transfer file holds them back with a WARN", async () => {
  const drop = isoDaysAgo(TODAY, 20);
  serveFranklin({ listing: (y) => new Response(y === drop.slice(0, 4) ? folder(drop) : "") });
  const ok = await franklin.pull(START, wait);
  assert.equal(ok.rows.length, parcels.length);
  assert.equal(ok.meta.warn, false);
  assert.equal(ok.meta.skipComps, false);
  assert.equal(ok.rows[0].conveyNumber, "1");
  serveFranklin({ listing: () => new Response("", { status: 503 }) });
  const bad = await franklin.pull(START, wait);
  assert.equal(bad.meta.skipComps, true);
  assert.equal(bad.meta.warn, true);
});

// ---- Every source: empty or nearly empty is a failure ------------------------------------------------------------

test("an ArcGIS reply without a features list throws; an empty list is still a valid answer", async () => {
  serve(() => Response.json({}));
  await assert.rejects(arcgisQuery("https://example.test/0", {}, wait, 10), /no features list/);
  await assert.rejects(arcgisQueryPost("https://example.test/0", {}, wait), /no features list/);
  serve(() => features([]));
  assert.deepEqual(await arcgisQuery("https://example.test/0", {}, wait, 10), []);
});

test("Franklin, Baltimore and Hamilton OH fail when the county returns no or almost no sales", async () => {
  for (const c of [franklin, baltimore, hamilton]) {
    for (const rows of [[], [{ PARCELID: "1", ACCTID: "0400000001" }]]) {
      serve(() => features(rows));
      await assert.rejects(c.pull(START, wait, {}), /sale source failed: only [01] /, c.county);
    }
  }
});

test("Baltimore: a normal pull skips exempt owners and warns when the owner join is poor", async () => {
  const sale = (i: number, o: Attrs = {}): Attrs => ({
    ACCTID: `0400${String(i).padStart(6, "0")}`, ADDRESS: `${i} TEST RD`, CITY: "TOWSON", CIUSE: "50000", SQFTSTRC: 10_000,
    TRADATE: isoDaysAgo(TODAY, 150).replace(/-/g, ""), CONSIDR1: 900_000, NFMTTLVL: 800_000, EXCLASS: "", ...o,
  });
  const sales = [...Array.from({ length: 30 }, (_, i) => sale(i)), sale(99, { EXCLASS: "X" })];
  const run = (owners: number) => {
    serve((url) =>
      url.includes("MD_PropertyData")
        ? features(sales)
        : features(sales.slice(0, owners).map((s) => ({ TAXPIN: String(s.ACCTID).slice(4), FULL_OWNER_NAME: "OWNER LLC", PREMISE_ADDRESS: "" }))),
    );
    return baltimore.pull(START, wait);
  };
  const good = await run(30);
  assert.equal(good.rows.length, 30);
  assert.equal(good.meta.warn, false);
  assert.equal((await run(10)).meta.warn, true);
});

// ---- Indiana ---------------------------------------------------------------------------------------------------

const sdf = (n: number, propClass: string, year: number) => {
  const ids = Array.from({ length: n }, (_, i) => `C49-${year}-${String(i).padStart(7, "0")}`);
  const table = (fields: readonly string[], row: (id: string) => Record<string, string>) =>
    [fields, ...ids.map((id) => fields.map((f) => row(id)[f] ?? ""))].map((c) => c.map((x) => `"${x}"`).join("\t")).join("\r\n") + "\r\n";
  return zip({
    "SALEPARCEL.txt": table(PARCEL_FIELDS, (id) => ({ SDF_ID: id, A1_Parcel_Number: id, P2_6_Prop_Class_Code: propClass })),
    "SALEDISC.txt": table(DISC_FIELDS, (id) => ({ SDF_ID: id, County_ID: "49", C7_Conveyance_Date: SALE, P2_14_Date_Received: isoDaysAgo(TODAY, 10) })),
    "SALECONTAC.txt": table(CONTACT_FIELDS, (id) => ({ SDF_ID: id })),
  });
};

test("Indiana fails every county when the statewide file holds almost no industrial sales", async () => {
  const [marion, ...others] = indianaCounties;
  // A file full of sales whose class codes no longer read as industrial (a format change), then a normal one.
  const file = (cls: string) => serve((url, init) => ranged(sdf(200, cls, Number(/SDF_(\d{4})/.exec(url)![1])), init));
  file("0350-X");
  for (const c of [marion, ...others]) await assert.rejects(c.pull(START, wait), /sale source failed: only 0 /, c.county);
  file("350");
  assert.ok((await marion.pull(START, wait)).meta.rawCount > 0);
  // One small county with none of its own is legitimate.
  assert.equal((await others[others.length - 1].pull(START, wait)).meta.rawCount, 0);
});
