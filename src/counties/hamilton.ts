import { arcgisQuery, arcgisQueryPost, num, requireRows, str, type Waiter } from "../http.js";
import { NOMINAL_PRICE, type ParcelSale } from "../rules.js";
import { dropGovernmentSales } from "./exempt.js";
import type { CountyAdapter, SfCache } from "./types.js";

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
 *  - No building SF in the parcel layer. SF comes from a spatial join to the CAGIS planimetric Building
 *    Polygons layer (COUNTYWIDE/PlanimetricLayers/MapServer/6, field SQFT): the sum of the polygons wholly
 *    contained in the parcel. That is FOOTPRINT, not gross building area (multi-story space is not counted), so
 *    $/SF is an upper bound on multi-story buildings; sfSource says "footprint". A parcel with an improvement
 *    value but no contained polygon, with ANY polygon that straddles a lot line (fail closed: the contained
 *    outbuildings alone would understate SF), or with a polygon that has no SQFT stays SF-UNPUBLISHED. Only priced rows are joined. Seller is the PREVIOUS owner on the parcel (PREVOWN1), inferred, never published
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

const BUILDINGS =
  "https://cagisonline.hamilton-co.org/arcgis/rest/services/COUNTYWIDE/PlanimetricLayers/MapServer/6";
const STATE_PLANE_OH_SOUTH_FT = "3735";
/** Parcels per geometry fetch. The Worker execute has a hard wall-clock limit (a join of ~215 paced requests hit a
 *  504), so a pull makes about one request per parcel plus a few geometry fetches. */
const PARCEL_BATCH = 25;
const BUILDING_CAP = 2000;
const IN_FLIGHT = 4;

type Ring = number[][];
type Pt = [number, number];

/** Even-odd point-in-polygon over every ring (holes handled by parity). */
export function pointInRings(pt: Pt, rings: Ring[]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o = (p: Pt, q: Pt, r: Pt) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0;
}

/**
 * How a building polygon relates to a parcel: "inside" (every vertex inside the parcel and no edge crossing),
 * "straddles" (partly inside, or an edge crosses, or it swallows the parcel), or "outside". Vertex and edge tests
 * are done locally so one spatial query can serve a whole batch of parcels.
 */
export function relate(parcel: Ring[], building: Ring[]): "inside" | "straddles" | "outside" {
  const bv = building.flat() as Pt[];
  if (bv.length === 0) return "outside";
  const inCount = bv.filter((v) => pointInRings(v, parcel)).length;
  let crossing = false;
  outer: for (const pr of parcel) {
    for (let i = 0; i < pr.length - 1; i++) {
      for (const br of building) {
        for (let k = 0; k < br.length - 1; k++) {
          if (segmentsCross(pr[i] as Pt, pr[i + 1] as Pt, br[k] as Pt, br[k + 1] as Pt)) {
            crossing = true;
            break outer;
          }
        }
      }
    }
  }
  if (inCount === bv.length && !crossing) return "inside";
  if (inCount > 0 || crossing) return "straddles";
  // No building vertex inside and no edge crossing: either disjoint or the building encloses the parcel.
  const pv = parcel.flat() as Pt[];
  return pv.length > 0 && pointInRings(pv[0], building) ? "straddles" : "outside";
}

/**
 * Footprint SF of one parcel from candidate building polygons. Null (fail closed) when no polygon lies inside, any
 * polygon straddles a lot line, or any contained polygon lacks a usable SQFT. Polygons marked demolished/removed
 * are ignored.
 */
export function parcelFootprintSf(
  parcel: Ring[],
  buildings: { attributes: Record<string, unknown>; geometry?: { rings?: Ring[] } }[],
): number | null {
  const inside: { attributes: Record<string, unknown> }[] = [];
  for (const b of buildings) {
    const status = str(b.attributes.STATUS).toUpperCase();
    if (/DEMO|REMOV|DELET/.test(status)) continue;
    if (!b.geometry?.rings) return null;
    const rel = relate(parcel, b.geometry.rings);
    if (rel === "straddles") return null;
    if (rel === "inside") inside.push(b);
  }
  return sumFootprints(inside);
}

/**
 * Sum of SQFT over contained polygons. Null when none, or any lacks a usable SQFT (an incomplete sum would
 * understate SF and overstate $/SF). Demolished/removed polygons are ignored.
 */
export function sumFootprints(features: { attributes: Record<string, unknown> }[]): number | null {
  let total = 0;
  let n = 0;
  for (const f of features) {
    const status = str(f.attributes.STATUS).toUpperCase();
    if (/DEMO|REMOV|DELET/.test(status)) continue;
    const sf = num(f.attributes.SQFT);
    if (sf === null || sf <= 0) return null;
    total += sf;
    n++;
  }
  return n === 0 ? null : Math.round(total);
}

/** Wall-clock budget for the whole footprint join; a Worker execute dies with a 504 near a minute. The GitHub job has no such limit and raises it. */
const JOIN_BUDGET_MS = Number(process.env.FOOTPRINT_BUDGET_MS) || 28_000;
/** A cached footprint SF is re-resolved after this many days (a new addition changes the footprint). */
export const SF_CACHE_DAYS = 180;

export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

/**
 * PARCELID -> footprint SF (null = unknown). Cost model, because the Worker pacer allows ~4 req/s and an execute
 * dies near 60 s: (1) parcel geometry in batches of 25; (2) one ID-only intersects query per parcel (cheap, no
 * geometry); (3) building geometry fetched ONCE for the unique candidate IDs, in batches; (4) containment decided
 * locally. About 75 requests for a 12-month Hamilton window. Parcels not reached inside the budget, or hit by a
 * failed request, stay unknown and are counted in `failed` (coverage WARN), never guessed.
 */
export async function footprintSf(
  parcelIds: string[],
  wait: Waiter,
  now: () => number = Date.now,
): Promise<{ sf: Map<string, number | null>; failed: number; firstError: string | null }> {
  const sf = new Map<string, number | null>();
  let firstError: string | null = null;
  const note = (e: unknown) => {
    firstError ??= e instanceof Error ? e.message : String(e);
  };
  const deadline = now() + JOIN_BUDGET_MS;
  const parcels = new Map<string, Ring[]>();
  let failed = 0;
  for (let i = 0; i < parcelIds.length; i += PARCEL_BATCH) {
    const batch = parcelIds.slice(i, i + PARCEL_BATCH);
    try {
      const geoms = await arcgisQueryPost(
        LAYER,
        {
          where: `PARCELID IN (${batch.map((b) => `'${b.replace(/'/g, "")}'`).join(",")})`,
          outFields: "PARCELID",
          returnGeometry: "true",
        },
        wait,
      );
      for (const g of geoms) {
        const id = str(g.attributes.PARCELID);
        if (g.geometry?.rings) parcels.set(id, g.geometry.rings);
        else sf.set(id, null);
      }
    } catch (e) {
      note(e);
      failed += batch.length;
    }
  }
  const candidates = new Map<string, number[]>();
  const entries = [...parcels];
  // The pacer starts at most ~4 requests/s but does not serialize their latency (~0.5-1 s each), so run a small
  // fixed number in flight: the join then costs ~pacing time instead of requests x latency.
  const lookup = async ([id, rings]: [string, Ring[]]): Promise<void> => {
    if (now() > deadline) {
      failed++;
      return;
    }
    try {
      const hits = await arcgisQueryPost(
        BUILDINGS,
        {
          geometry: JSON.stringify({ rings, spatialReference: { wkid: Number(STATE_PLANE_OH_SOUTH_FT) } }),
          geometryType: "esriGeometryPolygon",
          inSR: STATE_PLANE_OH_SOUTH_FT,
          spatialRel: "esriSpatialRelIntersects",
          where: "1=1",
          outFields: "OBJECTID",
          returnGeometry: "false",
        },
        wait,
        12_000,
      );
      if (hits.length >= BUILDING_CAP) throw new Error("building query hit the record cap");
      candidates.set(
        id,
        hits.map((h) => Number(h.attributes.OBJECTID)).filter((n) => Number.isFinite(n)),
      );
    } catch (e) {
      note(e);
      failed++;
    }
  };
  for (let i = 0; i < entries.length; i += IN_FLIGHT) await Promise.all(entries.slice(i, i + IN_FLIGHT).map(lookup));
  const oids = [...new Set([...candidates.values()].flat())];
  const byOid = new Map<number, { attributes: Record<string, unknown>; geometry?: { rings?: Ring[] } }>();
  const badOid = new Set<number>();
  for (let i = 0; i < oids.length; i += 150) {
    const batch = oids.slice(i, i + 150);
    try {
      if (now() > deadline + 8_000) throw new Error("time budget");
      const page = await arcgisQueryPost(
        BUILDINGS,
        {
          where: `OBJECTID IN (${batch.join(",")})`,
          outFields: "OBJECTID,SQFT,STATUS",
          outSR: STATE_PLANE_OH_SOUTH_FT,
          returnGeometry: "true",
        },
        wait,
        15_000,
      );
      for (const f of page) byOid.set(Number(f.attributes.OBJECTID), f);
    } catch (e) {
      note(e);
      for (const o of batch) badOid.add(o);
    }
  }
  for (const [id, ids] of candidates) {
    if (ids.some((o) => badOid.has(o) || !byOid.has(o))) {
      failed++;
      continue;
    }
    sf.set(id, parcelFootprintSf(parcels.get(id) ?? [], ids.map((o) => byOid.get(o)!)));
  }
  return { sf, failed, firstError };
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
  sfByParcel: Map<string, number | null> = new Map(),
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
    const fpSf = sfByParcel.get(str(a.PARCELID)) ?? null;
    rows.push({
      parcelId: str(a.PARCELID),
      address: addr || "(no site address)",
      saleDate,
      price: num(a.SALAMT),
      bldgSf: fpSf,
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
      sfSource: fpSf !== null ? "footprint" : "none",
      source:
        "Hamilton OH CAGIS Countywide_Layers/QueryLayers/MapServer/1 (SALDAT/SALAMT; seller = previous owner, inferred)" +
        (fpSf !== null ? " + COUNTYWIDE/PlanimetricLayers/MapServer/6 (building footprint SQFT)" : ""),
    });
  }
  return { rows, maxSale };
}

/** Normal is about 260 industrial sales a year (264 on 2026-12-24). */
const MIN_SALES = 50;

export const hamilton: CountyAdapter = {
  county: "Hamilton",
  state: "OH",
  market: "Cincinnati OH",
  deedGroups: true,
  async pull(windowStart, wait, ctx) {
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
    requireRows(attrs.length, MIN_SALES, "Hamilton OH");
    const today = new Date().toISOString().slice(0, 10);
    // Footprint join only for priced, improved, readable-date rows: nominal/$0 transfers and bare land never get a $/SF.
    // Newest sales first, so a join cut short by the time budget leaves the oldest comps for the next cycle.
    const pricedIds = [
      ...new Set(
        attrs
          .filter((a) => (num(a.SALAMT) ?? 0) >= NOMINAL_PRICE && (num(a.MKTIMP) ?? 0) > 0)
          .filter((a) => {
            const d = isoFromSerial(a.SALDAT);
            return d !== null && d <= today;
          })
          .sort((a, b) => (num(b.SALDAT) ?? 0) - (num(a.SALDAT) ?? 0))
          .map((a) => str(a.PARCELID))
          .filter(Boolean),
      ),
    ];
    // Cache across cycles: a parcel's footprint SF barely changes, so only uncached (or stale) parcels are looked up
    // and the gaps a slow CAGIS leaves close over a few runs.
    const cache = ctx?.sfCache ?? {};
    const hit = (id: string) => {
      const e = cache[id];
      return e && daysBetween(e[1], today) <= SF_CACHE_DAYS ? e : null;
    };
    const toResolve = pricedIds.filter((id) => !hit(id));
    const joined = toResolve.length
      ? await footprintSf(toResolve, wait)
      : { sf: new Map<string, number | null>(), failed: 0, firstError: null as string | null };
    const { failed, firstError } = joined;
    const sf = new Map<string, number | null>();
    const used: SfCache = {};
    let fromCache = 0;
    for (const id of pricedIds) {
      if (joined.sf.has(id)) {
        const v = joined.sf.get(id) ?? null;
        sf.set(id, v);
        used[id] = [v ?? 0, today];
      } else {
        const e = hit(id);
        if (e) {
          sf.set(id, e[0] > 0 ? e[0] : null);
          used[id] = e;
          fromCache++;
        }
      }
    }
    const { rows, maxSale } = buildHamiltonRows(attrs, today, sf);
    const withSf = rows.filter((r) => r.bldgSf !== null).length;
    const notes: string[] = [
      `Building SF is FOOTPRINT from the CAGIS building polygons wholly inside the parcel (not gross area: multi-story space is not counted, so $/SF is an upper bound there). ${withSf} of ${pricedIds.length} priced improved parcels joined (${fromCache} from the cross-cycle cache); the rest stay SF-UNPUBLISHED. ` +
        "Seller is the PREVIOUS owner on the parcel (inferred), not a published grantor. " +
        "Class 300 (vacant industrial land) is included, as in Franklin.",
    ];
    let warn = false;
    if (failed > 0) {
      warn = true;
      notes.push(`WARN: footprint join failed for ${failed} parcel(s); their SF is blank this cycle and is retried next cycle (first error: ${firstError ?? "time budget"}).`);
    }
    const dropped = attrs.length - rows.length;
    if (dropped > 0) {
      // Known source quirk: legacy $0 rows carry two-digit-year serials that decode to 2088-2098 (live probe
      // 2026-11-14: 12 rows, all $0 with no deed number). They are noise, so only losing a REAL priced sale to a bad
      // date is a WARN.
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
    return { rows: kept, meta: { rawCount: attrs.length, maxSaleDate: maxSale, notes, warn, sfCache: used } };
  },
};
