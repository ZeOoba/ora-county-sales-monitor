/**
 * Franklin County Auditor "Tax Accounting" Transfer*.txt ingest (county-endpoints.md, Franklin section).
 *
 * The monthly bulk drop ships inside Tab-Delimited.zip (~121 MB; the three Transfer entries are ~41 MB
 * compressed). The server honours HTTP Range, so we read the zip's central directory from the last 64 KB,
 * range-fetch only the Transfer entries, stream-inflate them and keep ONLY the rows for the parcels the
 * GIS pull already returned. Nothing larger than one network chunk plus the filtered rows is held.
 *
 * Facts verified live 2026-10-02 (see memory project_county_sales_monitor_worker_decisions_2026-10-02):
 *  - Columns: Parcel Id, SaleDate, ConveyNumber, SaleAmount, ParcelCount, OwnerName1, OwnerName2,
 *    TransferType, InstrumentType, ExemptType, SaleType, IsValid.
 *  - OwnerName1/2 is the GRANTEE. There is no grantor column; a seller can only be INFERRED as the
 *    previous grantee on the same parcel.
 *  - SaleAmount is the deed total repeated on every parcel row of the deed; ParcelCount is the deed's
 *    full parcel count; ConveyNumber groups the deed.
 *  - IsValid is NOT an arm's-length signal (county-endpoints.md 2026-09-18 correction). Never read.
 *  - The drop lags the GIS layer by about a month: unmatched GIS sales dated on/after the folder date are
 *    expected, not an error.
 * Pure parsing/enrichment functions live here so they can be unit-tested without the network.
 */
import type { ParcelSale } from "./rules.js";

export const AUDITOR_ROOT = "https://apps.franklincountyauditor.com/Outside_User_Files";

export interface ZipEntry {
  name: string;
  headerOffset: number;
  compSize: number;
  uncompSize: number;
  method: number;
}

export interface TransferRow {
  iso: string; // sale date, YYYY-MM-DD
  amount: number;
  convey: string;
  parcelCount: number;
  owner1: string;
  owner2: string;
  instrument: string;
}

export type TransferIndex = Map<string, TransferRow[]>;

/** Tax-file id '"010-104049-00"' → GIS id '010-104049' (strip quotes, first 10 chars). */
export function parcel10(taxId: string): string {
  return taxId.replace(/"/g, "").trim().slice(0, 10);
}

/** Parse the zip End-Of-Central-Directory + central directory from the tail of the file. */
export function parseZipDirectory(tail: Uint8Array, totalSize: number): Map<string, ZipEntry> {
  const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip: end-of-central-directory not found in tail");
  const count = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new Error("zip64 not supported");
  let p = tail.length - (totalSize - cdOffset);
  if (p < 0) throw new Error("zip: central directory outside fetched tail");
  const out = new Map<string, ZipEntry>();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("zip: bad central directory signature");
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const uncompSize = dv.getUint32(p + 24, true);
    const fl = dv.getUint16(p + 28, true);
    const el = dv.getUint16(p + 30, true);
    const cl = dv.getUint16(p + 32, true);
    const headerOffset = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(tail.subarray(p + 46, p + 46 + fl));
    if (compSize === 0xffffffff || uncompSize === 0xffffffff) throw new Error(`zip64 entry ${name} not supported`);
    out.set(name, { name, headerOffset, compSize, uncompSize, method });
    p += 46 + fl + el + cl;
  }
  return out;
}

export const isTransferEntry = (name: string) => /^Transfer[^/\\]*\.txt$/i.test(name);

/** Every "YYYY-MM-DD Tax Accounting" folder in a year's directory listing, newest first. */
export function taxAccountingFolders(listingHtml: string): { date: string; url: string }[] {
  const re = /HREF="([^"]*\/(\d{4}-\d{2}-\d{2})%20Tax%20Accounting\/)"/gi;
  const seen = new Map<string, string>();
  for (const m of listingHtml.matchAll(re)) seen.set(m[2], m[1]);
  return [...seen.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
    .map(([date, path]) => ({ date, url: `https://apps.franklincountyauditor.com${path}` }));
}

/** Newest "YYYY-MM-DD Tax Accounting" folder in a year's directory listing, or null. */
export function newestTaxAccountingFolder(listingHtml: string, _year: number): { date: string; url: string } | null {
  return taxAccountingFolders(listingHtml)[0] ?? null;
}

const unquote = (s: string) => {
  const t = s.trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/""/g, '"').trim() : t;
};

/**
 * Incremental scanner for the tab-delimited text: feed decoded chunks, it keeps only rows whose parcel is
 * in `wanted`. Lines with the wrong column count are counted, never silently dropped.
 */
export class TransferScanner {
  readonly index: TransferIndex = new Map();
  rows = 0;
  badLines = 0;
  maxIso = "";
  private carry = "";
  private cols: Record<string, number> | null = null;

  constructor(private readonly wanted: Set<string>) {}

  /** Each Transfer*.txt carries its own header row; call before feeding the next file. */
  startFile(): void {
    this.cols = null;
    this.carry = "";
  }

  push(chunk: string): void {
    const text = this.carry + chunk;
    const lines = text.split("\n");
    this.carry = lines.pop() ?? "";
    for (const line of lines) this.line(line);
  }

  finish(): void {
    if (this.carry) this.line(this.carry);
    this.carry = "";
  }

  private line(raw: string): void {
    const line = raw.replace(/\r$/, "").replace(/^\uFEFF/, "");
    if (!line) return;
    if (!this.cols) {
      const f = line.split("\t");
      const need = ["Parcel Id", "SaleDate", "ConveyNumber", "SaleAmount", "ParcelCount", "OwnerName1", "OwnerName2", "InstrumentType"];
      const cols: Record<string, number> = {};
      f.forEach((h, i) => (cols[unquote(h)] = i));
      const missing = need.filter((h) => cols[h] === undefined);
      if (missing.length) throw new Error(`Transfer header missing columns: ${missing.join(", ")}`);
      this.cols = cols;
      this.width = f.length;
      this.pidCol = cols["Parcel Id"];
      return;
    }
    this.rows++;
    // Fast path: ~99% of the 194 MB belongs to other parcels, so test the parcel id before paying for a
    // split. It is only valid while Parcel Id is column 0; any other layout takes the slow path. Malformed-
    // line accounting therefore covers lines for wanted parcels only (the only ones that can affect output).
    const pid =
      this.pidCol === 0
        ? line.charCodeAt(0) === 34
          ? line.slice(1, 11)
          : line.slice(0, 10)
        : parcel10(line.split("\t")[this.pidCol] ?? "");
    if (!this.wanted.has(pid)) return;
    const f = line.split("\t");
    if (f.length !== this.width) {
      this.badLines++;
      return;
    }
    const c = this.cols;
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(unquote(f[c.SaleDate]));
    const iso = m ? `${m[3]}-${m[1]}-${m[2]}` : "";
    const ms = m ? Date.parse(`${iso}T00:00:00Z`) : NaN;
    if (!m || Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== iso) {
      this.badLines++; // not a real calendar date (e.g. 13/45/2021) — counted, never trusted
      return;
    }
    if (iso > this.maxIso) this.maxIso = iso;
    const amount = Number(unquote(f[c.SaleAmount]));
    const pc = Number(unquote(f[c.ParcelCount]));
    const row: TransferRow = {
      iso,
      amount: Number.isFinite(amount) ? amount : 0,
      convey: unquote(f[c.ConveyNumber]),
      parcelCount: Number.isFinite(pc) && pc > 0 ? pc : 1,
      owner1: unquote(f[c.OwnerName1]),
      owner2: unquote(f[c.OwnerName2]),
      instrument: unquote(f[c.InstrumentType]),
    };
    const list = this.index.get(pid);
    if (list) list.push(row);
    else this.index.set(pid, [row]);
  }

  private width = 0;
  private pidCol = 0;
}

export interface EnrichStats {
  matched: number;
  unmatchedLag: number; // sale dated on/after the folder date: expected (bulk drop lags the GIS layer)
  unmatchedUnexpected: number; // dated before the folder date yet absent: a real join problem
  ambiguous: number; // several deeds fit and the buyer does not pick one: nothing is published for the row
  sellerInferred: number;
  total: number;
}

const normName = (s: string) =>
  s
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Previous owner of the parcel before `match`: the latest strictly-earlier grantee with a name.
 * Returns null when another deed with a different grantee is recorded the same day (a same-day chain),
 * because the true seller is then unknowable from this file.
 */
export function priorOwner(hist: TransferRow[], match: TransferRow): string | null {
  if (hist.some((h) => h !== match && h.iso === match.iso && h.owner1 && h.owner1 !== match.owner1)) return null;
  const before = hist
    .filter((h) => h.iso < match.iso && h.owner1)
    .sort((a, b) => a.iso.localeCompare(b.iso));
  const p = before.at(-1);
  if (!p) return null;
  return p.owner2 ? `${p.owner1} / ${p.owner2}` : p.owner1;
}

/**
 * Pick the transfer row for one GIS sale. Several rows can share parcel + date + price (chain or corrective
 * deeds): then the GIS buyer must single one out, otherwise nothing is published. With no GIS price only a
 * lone deed on that date qualifies.
 */
export function pickDeed(r: ParcelSale, hist: TransferRow[]): { row?: TransferRow; ambiguous: boolean } {
  const same = hist.filter((h) => h.iso === r.saleDate && (r.price === null || Math.abs(h.amount - r.price) < 1));
  if (!same.length) return { ambiguous: false };
  if (r.price === null) return same.length === 1 ? { row: same[0], ambiguous: false } : { ambiguous: true };
  if (new Set(same.map((h) => h.convey || `#${h.owner1}`)).size === 1) return { row: same[0], ambiguous: false };
  const bn = normName(r.buyer);
  const byBuyer = same.filter((h) => normName(h.owner1) === bn || normName(`${h.owner1} ${h.owner2}`) === bn);
  return byBuyer.length === 1 ? { row: byBuyer[0], ambiguous: false } : { ambiguous: true };
}

/**
 * Attach deed signals to GIS sale rows (mutates). Match key = parcel + sale date + price (the GIS layer
 * carries only the last sale, so date alone could hit a different deed on the same day).
 */
export function enrichFranklin(rows: ParcelSale[], idx: TransferIndex, folderDate: string): EnrichStats {
  const st: EnrichStats = {
    matched: 0,
    unmatchedLag: 0,
    unmatchedUnexpected: 0,
    ambiguous: 0,
    sellerInferred: 0,
    total: rows.length,
  };
  for (const r of rows) {
    const hist = idx.get(r.parcelId) ?? [];
    const { row: m, ambiguous } = pickDeed(r, hist);
    if (ambiguous) {
      st.ambiguous++;
      continue;
    }
    if (!m) {
      if (r.saleDate >= folderDate) st.unmatchedLag++;
      else st.unmatchedUnexpected++;
      continue;
    }
    st.matched++;
    if (m.convey) r.conveyNumber = m.convey;
    r.publishedParcelCount = m.parcelCount;
    if (m.instrument) r.instrument = m.instrument;
    const prior = priorOwner(hist, m);
    if (prior) {
      r.seller = `${prior} (prior owner, inferred)`;
      r.sellerInferred = true;
      st.sellerInferred++;
    }
  }
  return st;
}

/** Transfer drop older than this many days, with newer auditor folders passed over, is a stale-feed alert. */
export const TRANSFER_STALE_DAYS = 45;

/**
 * Alert text when newer auditor Tax Accounting folders were passed over (no Transfer*.txt) AND the drop in use is
 * stale. An off-cycle folder that lacks Transfer files is routine while the last real drop is recent, so it is only
 * noted; it becomes a WARN once the drop in use is older than TRANSFER_STALE_DAYS, i.e. when the missing file has
 * started to cost freshness. Pure: today is passed in.
 */
export function staleTransferAlert(folderDate: string, skippedFolders: string[], today: string): string | null {
  if (!skippedFolders.length) return null;
  const age = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${folderDate}T00:00:00Z`)) / 86_400_000);
  if (!(age > TRANSFER_STALE_DAYS)) return null;
  return (
    `WARN: newest Transfer drop is ${age} days old (${folderDate}); newer auditor folder(s) without Transfer files: ` +
    `${skippedFolders.join("; ")}.`
  );
}
