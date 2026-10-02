/**
 * Doctrine rules for county-sales-monitor (skill v0.5). Pure functions — no I/O —
 * so they are unit-testable outside the Workers runtime.
 *
 * Every constant here is carried from the county-sales-monitor / county-parcel-screen
 * skills. Do not re-derive; change the skill first, then this file.
 */

/** Building SF awareness cap (skill §Digest scope). Not the 10-80K buy-box. */
export const SF_CAP = 150_000;
/** Nominal-transfer threshold (county-parcel-screen step 5). */
export const NOMINAL_PRICE = 25_000;
/** Arm's-length ratio band, price / assessed total (skill step 5, "~0.5-4.0x"). */
export const RATIO_LO = 0.5;
export const RATIO_HI = 4.0;
/** Trailing pull window. Ratified first-run lookback = 12 months; re-pulled every cycle to catch late-posted deeds (G1). */
export const LOOKBACK_DAYS = 365;
/** A deed first seen more than this many days after its sale date is LATE-POSTED. */
export const LATE_DAYS = 30;

export type Flag =
  | "NONARMS"
  | "RATIO-REVIEW"
  | "CONTRACT-SALE"
  | "MULTI-PARCEL"
  | "MULTI-PARCEL-INFERRED"
  | "LATE-POSTED"
  | "ORA-AFFILIATED"
  | "SF-UNPUBLISHED"
  | "SF-INCOMPLETE";

export const ALL_FLAGS: Flag[] = [
  "NONARMS",
  "RATIO-REVIEW",
  "CONTRACT-SALE",
  "MULTI-PARCEL",
  "MULTI-PARCEL-INFERRED",
  "LATE-POSTED",
  "ORA-AFFILIATED",
  "SF-UNPUBLISHED",
  "SF-INCOMPLETE",
];

export type SfSource = "in-layer" | "CAMA extract" | "CAMA extract (summed)" | "none";

/** One parcel-level sale record as normalized by a county adapter. */
export interface ParcelSale {
  parcelId: string;
  address: string;
  saleDate: string; // ISO YYYY-MM-DD
  price: number | null;
  bldgSf: number | null;
  assessed: number | null;
  buyer: string; // "not published" when the county does not publish it
  seller: string;
  useCode: string;
  useDescription: string;
  validityCode: string; // raw county validity / conveyance code, "" if none
  /** County-published validity code says non-arm's-length (Polk DOR quality, etc.). */
  nonArmsSignal?: boolean;
  instrument: string; // raw, "" if none
  /** Pre-resolved multi-parcel group (Polk gps). When set, adapter has already rolled up. */
  memberParcels?: string[];
  memberSfComplete?: boolean;
  sfSource: SfSource;
  source: string;
  /** County-side entry date where published (Polk initial_entry_date). */
  entryDate?: string;
}

export interface Transaction extends ParcelSale {
  parcelCount: number;
  multiInferred: boolean;
  flags: Flag[];
  pricePsf: number | null;
}

export function normalizeName(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

const ENTITY_NOISE = new Set([
  "LLC", "L.L.C.", "LC", "INC", "INC.", "CO", "CORP", "CORPORATION", "COMPANY", "LTD", "LP", "LLP",
  "THE", "TRUST", "TRUSTEE", "PROPERTIES", "PROPERTY", "HOLDINGS", "REAL", "ESTATE", "&", "AND", "OF",
]);

/** First meaningful token (surname for "LAST, FIRST" formats; entity stem for companies). */
export function nameStem(s: string): string | null {
  const toks = normalizeName(s)
    .toUpperCase()
    .replace(/[,.]/g, " ")
    .split(" ")
    .filter((t) => t && !ENTITY_NOISE.has(t));
  const t = toks[0];
  return t && t.length >= 4 ? t : null;
}

export function sharesStem(a: string, b: string): boolean {
  if (!a || !b || /not published/i.test(a) || /not published/i.test(b)) return false;
  const sa = nameStem(a);
  const sb = nameStem(b);
  return sa !== null && sa === sb;
}

const ORA_RE = /\bOXFORD\b|\bGOLDBERG\b|\bFJ\s*&\s*S\b/i;
export function isOraAffiliated(...names: string[]): boolean {
  return names.some((n) => ORA_RE.test(n ?? ""));
}

export function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(toIso + "T00:00:00Z") - Date.parse(fromIso + "T00:00:00Z")) / 86_400_000);
}

export function isoDaysAgo(today: string, days: number): string {
  return new Date(Date.parse(today + "T00:00:00Z") - days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Roll parcel-level rows into transactions (skill step 6).
 * Adapters that publish an instrument group (Polk gps) pass memberParcels and are left alone.
 * Otherwise group on (sale date, price, buyer) — only for real-priced sales — and flag INFERRED.
 */
export function rollUp(rows: ParcelSale[]): Transaction[] {
  const out: Transaction[] = [];
  const groups = new Map<string, ParcelSale[]>();
  for (const r of rows) {
    if (r.memberParcels) {
      out.push(base(r, r.memberParcels.length, false));
      continue;
    }
    if (r.price === null || r.price < NOMINAL_PRICE) {
      out.push(base(r, 1, false));
      continue;
    }
    const k = `${r.saleDate}|${r.price}|${normalizeName(r.buyer).toUpperCase()}`;
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  for (const g of groups.values()) {
    if (g.length === 1) {
      out.push(base(g[0], 1, false));
      continue;
    }
    g.sort((a, b) => a.parcelId.localeCompare(b.parcelId));
    const sfKnown = g.every((x) => x.bldgSf !== null);
    const sf = sfKnown ? g.reduce((s, x) => s + (x.bldgSf ?? 0), 0) : null;
    const lead = g[0];
    out.push(
      base(
        {
          ...lead,
          bldgSf: sf,
          assessed: g.every((x) => x.assessed !== null) ? g.reduce((s, x) => s + (x.assessed ?? 0), 0) : null,
          memberParcels: g.map((x) => x.parcelId),
          memberSfComplete: sfKnown,
          sfSource: sfKnown ? lead.sfSource : "none",
        },
        g.length,
        true,
      ),
    );
  }
  return out;
}

function base(r: ParcelSale, parcelCount: number, multiInferred: boolean): Transaction {
  return { ...r, parcelCount, multiInferred, flags: [], pricePsf: null };
}

/**
 * Apply flags and $/SF (skill steps 4, 5, 7). Returns null when the row is out of scope
 * (building SF at or above the cap). Government/exempt removal happens in adapters,
 * since its signal is county-specific.
 */
export function classify(t: Transaction): Transaction | null {
  if (t.bldgSf !== null && t.bldgSf >= SF_CAP) return null;
  const flags = new Set<Flag>();

  const price = t.price;
  if (price === null || price < NOMINAL_PRICE) flags.add("NONARMS");
  if (sharesStem(t.buyer, t.seller)) flags.add("NONARMS");
  if (t.nonArmsSignal) flags.add("NONARMS");
  // Ratio test alone is weak evidence: stale assessed values (G8) trip it on genuine high-value sales.
  // A real-priced row whose ONLY non-arm's-length signal is the ratio band gets RATIO-REVIEW instead of
  // NONARMS: it keeps its $/SF on the row but stays out of the median until a human validates it.
  if (price !== null && t.assessed && t.assessed > 0) {
    const ratio = price / t.assessed;
    if (ratio < RATIO_LO || ratio > RATIO_HI) flags.add(flags.has("NONARMS") ? "NONARMS" : "RATIO-REVIEW");
  }
  if (/^contract$/i.test(t.instrument.trim())) flags.add("CONTRACT-SALE");
  if (t.parcelCount > 1) flags.add(t.multiInferred ? "MULTI-PARCEL-INFERRED" : "MULTI-PARCEL");
  if (t.parcelCount > 1 && t.memberSfComplete === false) flags.add("SF-INCOMPLETE");
  if (t.bldgSf === null && !flags.has("SF-INCOMPLETE")) flags.add("SF-UNPUBLISHED");
  if (isOraAffiliated(t.buyer, t.seller)) flags.add("ORA-AFFILIATED");

  // $/SF: only where price and SF are both real, transaction is clean. Blank, never zero, never imputed.
  let psf: number | null = null;
  if (
    price !== null &&
    price > 0 &&
    t.bldgSf !== null &&
    t.bldgSf > 0 &&
    !flags.has("NONARMS") &&
    !flags.has("CONTRACT-SALE") &&
    !flags.has("SF-INCOMPLETE")
  ) {
    psf = Math.round((price / t.bldgSf) * 100) / 100;
  }
  return { ...t, flags: ALL_FLAGS.filter((f) => flags.has(f)), pricePsf: psf };
}

/** Upsert key — county + parcel + sale date + price (skill step 8). */
export function transactionKey(county: string, t: Transaction): string {
  const p = t.memberParcels && t.memberParcels.length > 1 ? `${t.parcelId}+${t.memberParcels.length - 1}` : t.parcelId;
  return `${county}|${p}|${t.saleDate}|${t.price ?? "null"}`;
}
