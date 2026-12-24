import { arcgisQuery, arcgisQueryPost, getText, num, str, type Waiter } from "../http.js";
import type { ParcelSale } from "../rules.js";
import { dropGovernmentSales } from "./exempt.js";
import type { CountyAdapter } from "./types.js";

/**
 * Polk County IA (Des Moines) — recorded transfers from the county GIS, probed live 2026-12-22. NO SALE PRICES.
 *
 * The assessor's commercial sales and inventory CSV exports were retired in November 2026. The assessor's new site
 * refuses automated requests (HTTP 403; do not work around it), and none of the county's open GIS services has a sale price.
 * So this adapter reports transfers with `price: null`, and says so in `source` and in the coverage notes. Under the
 * doctrine a missing price is NONARMS, so every Polk row carries that flag: here it means "price unknown".
 *
 *  - DEEDS (Auditor table 147, one row per parcel): recording date, book, page and instrument number of the LAST deed
 *    and the LAST contract. A parcel deeded twice in the window shows once (G7). Dates are recording timestamps.
 *  - POINTS (assessor attributes, one row per parcel): title holder, contract buyer, address, occupancy code, building
 *    area, assessed value.
 *  - `occupancy` is the assessor's number, but the layer's own `occdescr` is decoded with the wrong lookup table
 *    (hotels read "Cold Storage Facility", churches read "Stable"). Never read or publish it: see OCCUPANCY.
 *  - One transaction per recorded instrument. Parcels on it come from the shared book and page. If any improved member
 *    has no building area, SF is unknown, never a partial sum.
 *  - Parcel IDs are the 14-digit district/parcel number, as in the rows saved from the retired export.
 */
const DEEDS = "https://gis4.polkcountyiowa.gov/server/rest/services/Auditor/Auditor_Export/FeatureServer/147";
const POINTS_SERVICE = "https://gis4.polkcountyiowa.gov/server/rest/services/All_Polk_Point/MapServer";
const POINTS_LAYER = "All Polk Point";

/**
 * Assessor occupancy code -> meaning, checked 2026-12-22 against the 64 industrial sales saved from the retired export
 * (old codes 46, 25C, 20A, 48, 20B; 62 parcels still exist). Deeds recorded 2025-12-22..2026-07-24 that were such a
 * sale: 54 5 of 5, 31 22 of 34, 32 5 of 10, 109 13 of 29 (why the rest were not in the export is not known). Left out: 21 office (2 of
 * 58), bare land (4 of 86) and every other code (0). So a few old "Office & Warehouse" parcels (25C) are now missed.
 */
export const OCCUPANCY: Record<number, string> = {
  31: "Warehouse",
  32: "Warehouse (small)",
  54: "Industrial",
  109: "Warehouse or office-warehouse",
};

const PAGE = 2000;
const BATCH = 200;
/** Far below a normal pull (about 17,900 transfers a year; about 2,300 industrial parcels). Less means a broken source. */
const MIN_TRANSFERS = 1000;
const MIN_INDUSTRIAL = 300;
/** The feed is normally days old. The retired export sat frozen for months unnoticed, so say so when this one stops. */
const STALE_DAYS = 45;

const DEED_FIELDS =
  "ParcelNumber,AlternateParcel,LastDeededDate,LastDeededBook,LastDeededPage,LastDeededInstrumentNumber," +
  "LastContractDate,LastContractBook,LastContractPage,LastContractInstrumentNumber";
const POINT_FIELDS = "gp,address,titlehold,contractby,occupancy,bldg_area,class,total_full";

type Attrs = Record<string, unknown>;

/** One recorded instrument and the parcels whose last deed (or contract) it is. */
interface Recording {
  kind: "Deed" | "Contract";
  date: string;
  book: string;
  page: string;
  number: string;
  parcels: { gp: string; dp: string }[];
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Group the per-parcel deed rows into recorded instruments dated windowStart..today. */
export function recordings(rows: Attrs[], windowStart: string, today: string): { list: Recording[]; future: number } {
  const byKey = new Map<string, Recording>();
  let future = 0;
  for (const r of rows) {
    const gp = str(r.ParcelNumber);
    if (!gp) continue;
    for (const kind of ["Deed", "Contract"] as const) {
      const col = kind === "Deed" ? "LastDeeded" : "LastContract";
      const ms = num(r[`${col}Date`]);
      if (ms === null) continue;
      const date = isoDay(ms);
      if (date < windowStart) continue;
      if (date > today) {
        future++;
        continue;
      }
      const [book, page, number] = [str(r[`${col}Book`]), str(r[`${col}Page`]), str(r[`${col}InstrumentNumber`])];
      // Without a book and page nothing proves two parcels share an instrument.
      const key = `${kind}|${date}|${book && page ? `${book}|${page}` : gp}`;
      const rec = byKey.get(key) ?? { kind, date, book, page, number, parcels: [] };
      rec.parcels.push({ gp, dp: str(r.AlternateParcel) || gp });
      byKey.set(key, rec);
    }
  }
  return { list: [...byKey.values()], future };
}

const isIndustrial = (p: Attrs | undefined) =>
  !!p && (num(p.occupancy) ?? -1) in OCCUPANCY && ["Comm", "Ind"].includes(str(p.class));

/** Building SF of one parcel: 0 for bare land, null when it is improved but the area is not published. */
function areaOf(p: Attrs | undefined): number | null {
  if (!p) return null;
  const sf = num(p.bldg_area);
  if (sf && sf > 0) return sf;
  return num(p.occupancy) === null ? 0 : null;
}

export function buildPolkRows(list: Recording[], points: Map<string, Attrs>): ParcelSale[] {
  const rows: ParcelSale[] = [];
  for (const rec of list) {
    const parcels = [...rec.parcels].sort((a, b) => a.dp.localeCompare(b.dp));
    const lead = parcels.find((p) => isIndustrial(points.get(p.gp)));
    if (!lead) continue;
    const at = points.get(lead.gp)!;
    const areas = parcels.map((p) => areaOf(points.get(p.gp)));
    const known = areas.reduce<number>((a, x) => a + (x ?? 0), 0);
    const complete = areas.every((x) => x !== null);
    const sf = complete && known > 0 ? known : null;
    const values = parcels.map((p) => num(points.get(p.gp)?.total_full));
    const code = num(at.occupancy)!;
    const holder = str(at.titlehold);
    rows.push({
      parcelId: lead.dp,
      address: str(at.address) || "(no site address)",
      saleDate: rec.date,
      price: null,
      bldgSf: sf,
      capSf: known > 0 ? known : null,
      assessed: values.every((v) => v !== null) ? values.reduce<number>((a, v) => a + v!, 0) || null : null,
      buyer: (rec.kind === "Contract" ? str(at.contractby) : holder) || "not published",
      seller: "not published",
      useCode: String(code),
      useDescription: OCCUPANCY[code],
      validityCode: "",
      instrument: rec.kind,
      conveyNumber: rec.number || undefined,
      memberParcels: parcels.map((p) => p.dp),
      memberSfComplete: complete,
      sfSource: sf === null ? "none" : parcels.length > 1 ? "CAMA extract (summed)" : "CAMA extract",
      source:
        `Polk IA county GIS, last recorded ${rec.kind.toLowerCase()} (book ${rec.book || "n/a"} pg ${rec.page || "n/a"}); ` +
        "SALE PRICE NOT PUBLISHED; sale date = recording date; buyer = current holder of record",
    });
  }
  return rows;
}

/** Name the source in every failure, so the coverage row says what died. */
async function source<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    throw new Error(`Polk ${label} source failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** "book|page" of each saved comp that has a price: the retired export's rows and these both quote it in Source. */
export function pricedDeeds(sources: string[] = []): Set<string> {
  return new Set(sources.map((s) => /\(book (\S+) pg (\S+)\)/.exec(s)).filter((m) => m !== null).map((m) => `${m[1]}|${m[2]}`));
}

/** The county renumbers this layer when it republishes (107 on 2026-12-22, 134 on 2026-12-24), so look it up by name. */
async function pointsLayer(wait: Waiter): Promise<string> {
  const body = JSON.parse(await getText(`${POINTS_SERVICE}?f=json`, wait)) as { layers?: { id: number; name: string }[] };
  const layer = body.layers?.find((l) => l.name === POINTS_LAYER);
  if (!layer) throw new Error(`no layer named "${POINTS_LAYER}" — ${POINTS_SERVICE}`);
  return `${POINTS_SERVICE}/${layer.id}`;
}

async function pointsFor(pointsUrl: string, gps: string[], wait: Waiter): Promise<Attrs[]> {
  const out: Attrs[] = [];
  for (let i = 0; i < gps.length; i += BATCH) {
    const ids = gps.slice(i, i + BATCH).map((g) => `'${g.replace(/'/g, "")}'`);
    out.push(
      ...(
        await arcgisQueryPost(
          pointsUrl,
          { where: `gp IN (${ids.join(",")})`, outFields: POINT_FIELDS, returnGeometry: "false" },
          wait,
        )
      ).map((f) => f.attributes),
    );
  }
  return out;
}

export const polk: CountyAdapter = {
  county: "Polk",
  state: "IA",
  market: "Des Moines IA",
  deedGroups: true,
  sourceSince: "2026-12-22",
  async pull(windowStart, wait, ctx) {
    const today = isoDay(Date.now());
    const deeds = await source("deed", () =>
      arcgisQuery(
        DEEDS,
        {
          where: `LastDeededDate >= DATE '${windowStart}' OR LastContractDate >= DATE '${windowStart}'`,
          outFields: DEED_FIELDS,
          orderByFields: "OBJECTID",
        },
        wait,
        PAGE,
      ),
    );
    if (deeds.length < MIN_TRANSFERS) {
      throw new Error(`Polk deed source failed: only ${deeds.length} transfers countywide since ${windowStart}, expected thousands`);
    }
    const pointsUrl = await source("parcel", () => pointsLayer(wait));
    const industrial = await source("parcel", () =>
      arcgisQuery(
        pointsUrl,
        {
          where: `occupancy IN (${Object.keys(OCCUPANCY).join(",")}) AND class IN ('Comm','Ind')`,
          outFields: POINT_FIELDS,
          orderByFields: "uid",
        },
        wait,
        PAGE,
      ),
    );
    if (industrial.length < MIN_INDUSTRIAL) {
      throw new Error(`Polk parcel source failed: only ${industrial.length} industrial parcels, expected over a thousand`);
    }

    const { list, future } = recordings(deeds, windowStart, today);
    const points = new Map(industrial.map((p) => [str(p.gp), p]));
    const industrialDeeds = list.filter((r) => r.parcels.some((p) => isIndustrial(points.get(p.gp))));
    // A deed already saved with its price stays as it is: a second, unpriced row for it would be a duplicate.
    const priced = pricedDeeds(ctx?.pricedSources);
    const inScope = industrialDeeds.filter((r) => !priced.has(`${r.book}|${r.page}`));
    const others = [...new Set(inScope.flatMap((r) => r.parcels.map((p) => p.gp)))].filter((g) => !points.has(g));
    for (const p of await source("parcel", () => pointsFor(pointsUrl, others, wait))) points.set(str(p.gp), p);

    const { kept, excludedSales } = dropGovernmentSales(buildPolkRows(inScope, points));
    const newest = (xs: { date?: string; saleDate?: string }[]) =>
      xs.reduce<string | null>((m, x) => ((x.date ?? x.saleDate)! > (m ?? "") ? (x.date ?? x.saleDate)! : m), null);
    const newestRecorded = newest(list);
    const stale = !newestRecorded || (Date.parse(today) - Date.parse(newestRecorded)) / 86_400_000 > STALE_DAYS;
    const notes = [
      "NO SALE PRICES: Polk publishes none since November 2026. These are recorded transfers with the price blank, so every row is NONARMS (price unknown, not proof of a non-market sale) and none has a $/SF.",
      "Sale Date is the recording date; Buyer is the current holder of record; no seller is published.",
      `${excludedSales} government/public-institution transfer(s) excluded.`,
      `Newest recording countywide: ${newestRecorded ?? "none"}.`,
    ];
    const already = industrialDeeds.length - inScope.length;
    if (already) notes.push(`${already} transfer(s) already saved with a price from the retired assessor export; not repeated.`);
    if (future) notes.push(`${future} parcel(s) with a future recording date skipped.`);
    if (stale) notes.push(`WARN: no recording in the last ${STALE_DAYS} days; the county feed looks frozen.`);
    return {
      rows: kept,
      meta: { rawCount: industrialDeeds.length, maxSaleDate: newest(kept), maxEntryDate: newestRecorded, notes, warn: stale },
    };
  },
};
