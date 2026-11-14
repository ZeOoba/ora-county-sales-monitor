import { arcgisQuery, num, str } from "../http.js";
import { NOMINAL_PRICE, type ParcelSale } from "../rules.js";
import { dropGovernmentSales } from "./exempt.js";
import type { CountyAdapter } from "./types.js";

/**
 * Hamilton County OH (Cincinnati) — CAGIS Countywide parcel layer, probed live 2026-11-14.
 *
 *  - Source: the CAGIS MapServer mirror, NOT the AGOL Open_Data/FeatureServer/51 copy named in
 *    county-endpoints.md (that URL returns "Invalid URL" at every services*.arcgis.com host). The mirror is
 *    live: newest SALDAT 2026-11-03, 242 class-3xx sales in the trailing 12 months, maxRecordCount 2000,
 *    resultOffset paging supported.
 *  - SALDAT is an INTEGER Excel date serial (days since 1899-12-30), not epoch ms: 46280 = 2026-09-15, which
 *    matches the CoStar closing date for 3424 Beekman St at the same $800,000. Filter on the serial, never a
 *    timestamp literal (the server rejects it).
 *  - SALAMT is the deed total repeated on each parcel (same semantics as Franklin); CONVEY_NO is the deed
 *    number and NUMPCL its full parcel count, so a multi-parcel deed groups for real (MULTI-PARCEL).
 *  - Like Franklin, the layer holds the LAST sale only (G7). SALTYP and VALID were null on every sampled
 *    row: neither is read as an arm's-length signal. INSTTY is shown raw and is NOT a gate.
 *  - No building SF anywhere in REST: every row carries SF-UNPUBLISHED and no $/SF until a CAGIS building
 *    footprint join exists. Seller is the PREVIOUS owner on the parcel (PREVOWN1), inferred, never published
 *    as a grantor, so it never drives NONARMS or ORA-AFFILIATED.
 *  - Class scope mirrors Franklin (DTE 3xx, county-parcel-screen mapping); class 300 (vacant industrial land)
 *    is therefore present and visible in Use Code.
 */
const LAYER = "https://cagisonline.hamilton-co.org/arcgis/rest/services/Countywide_Layers/QueryLayers/MapServer/1";

const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);
const DAY_MS = 86_400_000;

/** ISO date -> Excel serial. */
export function excelSerial(iso: string): number {
  return Math.round((Date.parse(`${iso}T00:00:00Z`) - EXCEL_EPOCH_MS) / DAY_MS);
}

/** Excel serial -> ISO date; null for anything that is not a plausible serial (1990-2100). */
export function isoFromSerial(serial: unknown): string | null {
  const n = num(serial);
  if (n === null || n < 32_874 || n > 73_050) return null;
  return new Date(EXCEL_EPOCH_MS + Math.trunc(n) * DAY_MS).toISOString().slice(0, 10);
}

const FIELDS =
  "PARCELID,CLASS,OWNNM1,PREVOWN1,ADDRNO,ADDRST,ADDRSF,SALDAT,SALAMT,CONVEY_NO,NUMPCL,INSTTY,MKTLND,MKTIMP";

/** Hamilton appends "@n" to co-owner names ("POWERS MICHAEL J@3"); drop the marker. */
export function cleanOwner(v: unknown): string {
  return str(v).replace(/@\d+\b/g, "").replace(/\s+/g, " ").trim();
}

/**
 * today bounds the sale date: the live layer holds at least one bogus serial that decodes to 2098, which would
 * otherwise become the county's "newest sale". A sale dated after today is unreadable, not future.
 */
export function buildHamiltonRows(
  attrs: Record<string, unknown>[],
  today = new Date().toISOString().slice(0, 10),
): { rows: ParcelSale[]; maxSale: string | null } {
  const rows: ParcelSale[] = [];
  let maxSale: string | null = null;
  for (const a of attrs) {
    const saleDate = isoFromSerial(a.SALDAT);
    if (!saleDate || saleDate > today) continue;
    if (!maxSale || saleDate > maxSale) maxSale = saleDate;
    const addr = [str(a.ADDRNO), str(a.ADDRST), str(a.ADDRSF)].filter(Boolean).join(" ");
    const land = num(a.MKTLND);
    const impr = num(a.MKTIMP);
    const assessed = land === null && impr === null ? null : (land ?? 0) + (impr ?? 0);
    const convey = num(a.CONVEY_NO);
    const nPcl = num(a.NUMPCL);
    const prev = cleanOwner(a.PREVOWN1);
    rows.push({
      parcelId: str(a.PARCELID),
      address: addr || "(no site address)",
      saleDate,
      price: num(a.SALAMT),
      bldgSf: null,
      assessed: assessed && assessed > 0 ? assessed : null,
      buyer: cleanOwner(a.OWNNM1) || "not published",
      seller: prev || "not published",
      sellerInferred: prev ? true : undefined,
      useCode: str(a.CLASS),
      useDescription: "",
      validityCode: "",
      instrument: str(a.INSTTY),
      conveyNumber: convey && convey > 0 ? String(convey) : undefined,
      publishedParcelCount: nPcl && nPcl > 1 ? nPcl : undefined,
      sfSource: "none",
      source: "Hamilton OH CAGIS Countywide_Layers/QueryLayers/MapServer/1 (SALDAT/SALAMT; seller = previous owner, inferred)",
    });
  }
  return { rows, maxSale };
}

export const hamilton: CountyAdapter = {
  county: "Hamilton",
  state: "OH",
  market: "Cincinnati OH",
  deedGroups: true,
  async pull(windowStart, wait) {
    const attrs = await arcgisQuery(
      LAYER,
      {
        where: `CLASS >= 300 AND CLASS < 400 AND SALDAT >= ${excelSerial(windowStart)}`,
        outFields: FIELDS,
        orderByFields: "PARCELID",
      },
      wait,
      2000,
    );
    const { rows, maxSale } = buildHamiltonRows(attrs);
    const notes: string[] = [
      "No building SF in the county REST layer: all rows SF-UNPUBLISHED, no $/SF. " +
        "Seller is the PREVIOUS owner on the parcel (inferred), not a published grantor. " +
        "Class 300 (vacant industrial land) is included, as in Franklin.",
    ];
    const dropped = attrs.length - rows.length;
    let warn = false;
    if (dropped > 0) {
      // Known source quirk: legacy $0 rows carry two-digit-year serials that decode to 2088-2098 (live probe
      // 2026-11-14: 12 rows, all $0 with no deed number). They are noise, so only losing a REAL priced sale to a bad
      // date is a WARN.
      const today = new Date().toISOString().slice(0, 10);
      const lostReal = attrs.filter((a) => {
        const d = isoFromSerial(a.SALDAT);
        return (!d || d > today) && (num(a.SALAMT) ?? 0) >= NOMINAL_PRICE;
      }).length;
      notes.push(`${dropped} row(s) with an unreadable or future SALDAT serial skipped (${lostReal} with a real price).`);
      if (lostReal > 0) {
        warn = true;
        notes.push(`WARN: ${lostReal} priced sale(s) lost to an unreadable SALDAT serial.`);
      }
    }
    const { kept, excludedSales } = dropGovernmentSales(rows);
    notes.push(`${excludedSales} government/public-institution sale(s) excluded.`);
    return { rows: kept, meta: { rawCount: attrs.length, maxSaleDate: maxSale, notes, warn } };
  },
};
