/**
 * Indiana sales-disclosure (SDF) parsing — pure, no I/O, so it is unit-testable outside the Workers runtime.
 * The network side lives in counties/indiana.ts.
 *
 * Source: STATS Indiana `sdfdata/SDF_<year>.zip` (weekly, Fridays; current year cumulative), three entries:
 *  - SALEDISC.txt   one row per disclosure (SDF_ID): dates, form answers, price
 *  - SALEPARCEL.txt one row per parcel on a disclosure: parcel number, address, AV, property class
 *  - SALECONTAC.txt buyer (B), seller (S) and preparer (P) contacts
 * Format (verified 2026-10-30): tab-separated, every field wrapped in double quotes, inner quotes NOT
 * escaped (`6'6"X130`), CRLF lines, no embedded newlines. Encoding varies by file and year (UTF-16LE with
 * BOM, or windows-1252 with no BOM), so it is sniffed per entry. Price fields are format 12.2 (cents).
 * Commercial/industrial price is withheld when the filer marks Part G confidential (`G_Confidential_Finance`).
 */
import type { ParcelSale } from "./rules.js";

export type SdfRow = Record<string, string>;
export type SdfEncoding = "utf-16le" | "utf-8" | "windows-1252";

export interface SdfData {
  disc: Map<string, SdfRow>;
  parcels: Map<string, SdfRow[]>;
  contacts: Map<string, SdfRow[]>;
  /** County_ID → newest `P2_14_Date_Received` over every disclosure in the county (submission freshness). */
  received: Map<string, string>;
}
export const emptySdf = (): SdfData => ({ disc: new Map(), parcels: new Map(), contacts: new Map(), received: new Map() });

export function sniffEncoding(head: Uint8Array): SdfEncoding {
  if (head[0] === 0xff && head[1] === 0xfe) return "utf-16le";
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return "utf-8";
  return "windows-1252";
}

/**
 * Streaming line parser. The SDF_ID (first field) is read without splitting the line, so rows `keep` rejects
 * cost no allocation; kept rows are split, checked for the header's field count (`badLines` counts kept rows
 * that fail) and projected onto `fields` when given. A projected field missing from the header is schema drift.
 */
export class SdfScanner {
  private buf = "";
  private header: string[] | null = null;
  private pick: [string, number][] | null = null;
  rows = 0;
  /** Rows the keep predicate accepted (the denominator for badLines). */
  kept = 0;
  badLines = 0;

  constructor(
    private readonly keep: (sdfId: string) => boolean,
    private readonly onRow: (row: SdfRow) => void,
    private readonly fields?: readonly string[],
  ) {}

  push(text: string): void {
    this.buf += text;
    const end = this.buf.lastIndexOf("\n");
    if (end < 0) return;
    const block = this.buf.slice(0, end);
    this.buf = this.buf.slice(end + 1);
    for (let start = 0; ; ) {
      const nl = block.indexOf("\n", start);
      this.line(nl < 0 ? block.slice(start) : block.slice(start, nl));
      if (nl < 0) break;
      start = nl + 1;
    }
  }

  finish(): void {
    if (this.buf) this.line(this.buf);
    this.buf = "";
  }

  private line(raw: string): void {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line) return;
    if (!this.header) {
      this.header = line.split("\t").map((c) => unquote(c).replace(/^\uFEFF/, "").trim());
      if (this.fields) {
        const missing = this.fields.filter((f) => !this.header!.includes(f));
        if (missing.length) throw new Error(`SDF schema drift: missing column(s) ${missing.join(", ")}`);
        this.pick = this.fields.map((f) => [f, this.header!.indexOf(f)]);
      }
      return;
    }
    this.rows++;
    const tab = line.indexOf("\t");
    if (!this.keep(unquote(tab < 0 ? line : line.slice(0, tab)))) return;
    this.kept++;
    // Every field is quoted and fields can hold raw tabs ("Robert E<TAB>Tucker, Jr."), so the delimiter is
    // quote-tab-quote. Inner quotes are unescaped but never sit directly before a tab and a quote.
    const cells = unquote(line).split('"\t"');
    if (cells.length !== this.header.length) {
      this.badLines++;
      return;
    }
    const row: SdfRow = {};
    if (this.pick) for (const [f, i] of this.pick) row[f] = cells[i];
    else this.header.forEach((h, i) => (row[h] = cells[i]));
    this.onRow(row);
  }
}

const unquote = (c: string) => (c.length >= 2 && c.startsWith('"') && c.endsWith('"') ? c.slice(1, -1) : c);

/** Indiana DLGF Code List 1 industrial building classes in scope, ratified by Gabriel 2026-10-30 (land, special-purpose, terminals,
 *  extraction, grain and leasehold improvements excluded — mirror of the other counties' use-code lists). */
export const IN_CLASSES: Record<string, string> = {
  "330": "Industrial medium manufacturing & assembly",
  "340": "Industrial light manufacturing & assembly",
  "345": "Industrial office",
  "346": "Industrial research and development facility",
  "350": "Industrial warehouse",
  "370": "Industrial small shops",
};

// Disclosure-form answers that make the price something other than a market sale of the real estate.
const NONARMS_FIELDS = [
  "B4_Trade", "B6_Partial_Interest", "B8_Court_Order", "B9_Partition", "B10_Charity", "C1_Sheriff_Sale",
  "C2_Short_Sale", "C3_Quitclaim", "C4_Auction", "G2_Existing_Business", "G4_Portfolio_Sale",
  "G11_Special_Relationship", "G11_Special_Foreclosure", "G11_Special_Auction", "G11_Special_Trade",
  "G11_Special_Partial",
];

// Columns each entry is projected onto: everything buildIndianaRows reads, nothing more.
export const PARCEL_FIELDS = ["SDF_ID", "A1_Parcel_Number", "A5_Street1", "A5_City", "P2_2_AV_Land",
  "P2_3_AV_Improvement", "P2_6_Prop_Class_Code"] as const;
export const DISC_FIELDS = ["SDF_ID", "County_ID", "Unique_Sales_ID", "C6_Multiple_Forms", "C6_Form_Total",
  "C7_Conveyance_Date", "C9_Num_Parcels", "E1_Sales_Price", "G1_Sales_Price", "B5_Land_Contract", "C5_Other",
  "P2_14_Date_Received", "P2_16_Valid_Trending", ...NONARMS_FIELDS] as const;
export const CONTACT_FIELDS = ["SDF_ID", "Contact_Type", "Name", "Company"] as const;

/** SDF_IDs with at least one in-scope industrial building parcel. */
export function industrialIds(parcels: Map<string, SdfRow[]>): Set<string> {
  const out = new Set<string>();
  for (const [id, ps] of parcels) if (ps.some((p) => s(p.P2_6_Prop_Class_Code) in IN_CLASSES)) out.add(id);
  return out;
}

/** A disclosure row worth holding: industrial itself, or one form of a multi-form sale (a sibling form may be). */
export const holdDisc = (row: SdfRow, industrial: Set<string>) =>
  industrial.has(row.SDF_ID) || s(row.C6_Multiple_Forms) === "Y" || (!!s(row.Unique_Sales_ID) && s(row.Unique_Sales_ID) !== row.SDF_ID);

/** The file repeats some disclosure rows; keep a priced copy over an unpriced one, else the first seen. */
export function mergeDisc(cur: SdfRow | undefined, next: SdfRow): SdfRow {
  if (!cur) return next;
  return price(cur) === null && price(next) !== null ? next : cur;
}

const s = (v: string | undefined) => (v ?? "").replace(/\s+/g, " ").trim();
const cents = (v: string | undefined) => {
  const n = Number(s(v));
  return Number.isFinite(n) && n > 0 ? n / 100 : null;
};
const price = (d: SdfRow) => cents(d.E1_Sales_Price) ?? cents(d.G1_Sales_Price);
const whole = (v: string | undefined) => {
  const t = s(v);
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
const party = (cs: SdfRow[], type: string) =>
  [...new Set(cs.filter((c) => s(c.Contact_Type) === type).map((c) => s(c.Company) || s(c.Name)).filter(Boolean))].join("; ");
/** `C6_Form_Total` is "NNNNMMMM": form NNNN of MMMM. */
const formTotal = (v: string | undefined) => {
  const t = s(v);
  return /^\d{8}$/.test(t) ? Number(t.slice(4)) : 1;
};

export interface IndianaStats {
  /** In-county, in-window sales (all forms of one sale count once) with an in-scope industrial building parcel. */
  industrial: number;
  /** Of those, price withheld (confidential or blank) — not emitted as comps. */
  confidential: number;
  /** Newest conveyance date among those, priced or not. */
  maxDate: string | null;
}

/**
 * One ParcelSale per sale. A sale filed on several forms shares a `Unique_Sales_ID` and every form repeats the
 * full price, so the forms are merged: parcels are unioned (each parcel once), the sale is complete only when
 * every form and every listed parcel is held, and forms that disagree on price mark the row non-market.
 */
export function buildIndianaRows(
  data: SdfData,
  countyId: string,
  windowStart: string,
  today: string,
): { rows: ParcelSale[]; stats: IndianaStats } {
  const sales = new Map<string, SdfRow[]>();
  for (const d of data.disc.values()) {
    if (s(d.County_ID) !== countyId) continue;
    const k = s(d.Unique_Sales_ID) || d.SDF_ID;
    const g = sales.get(k);
    if (g) g.push(d);
    else sales.set(k, [d]);
  }
  const rows: ParcelSale[] = [];
  const stats: IndianaStats = { industrial: 0, confidential: 0, maxDate: null };
  for (const [saleId, forms] of sales) {
    forms.sort((a, b) => a.SDF_ID.localeCompare(b.SDF_ID));
    const head = forms[0];
    const saleDate = s(head.C7_Conveyance_Date).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(saleDate) || saleDate < windowStart || saleDate > today) continue;
    const byParcel = new Map<string, SdfRow>();
    for (const f of forms) {
      for (const p of data.parcels.get(f.SDF_ID) ?? []) {
        const n = s(p.A1_Parcel_Number);
        if (n && !byParcel.has(n)) byParcel.set(n, p);
      }
    }
    const parcels = [...byParcel.values()];
    const ind = parcels.filter((p) => s(p.P2_6_Prop_Class_Code) in IN_CLASSES);
    if (!ind.length) continue;
    stats.industrial++;
    if (!stats.maxDate || saleDate > stats.maxDate) stats.maxDate = saleDate;
    const prices = [...new Set(forms.map(price).filter((p): p is number => p !== null))];
    if (!prices.length) {
      stats.confidential++;
      continue;
    }
    const members = [...byParcel.keys()].sort();
    const lead = [...ind].sort((a, b) => s(a.A1_Parcel_Number).localeCompare(s(b.A1_Parcel_Number)))[0];
    const listed = forms.reduce((a, f) => a + Math.max(1, whole(f.C9_Num_Parcels) ?? 1), 0);
    const formsTotal = Math.max(...forms.map((f) => formTotal(f.C6_Form_Total)));
    const formsHeld = forms.length >= formsTotal;
    const allKnown = formsHeld && members.length >= listed;
    const avs = parcels.map((p) => {
      const land = whole(p.P2_2_AV_Land);
      const imp = whole(p.P2_3_AV_Improvement);
      return land === null || imp === null ? null : land + imp;
    });
    const cs = forms.flatMap((f) => data.contacts.get(f.SDF_ID) ?? []);
    const cls = s(lead.P2_6_Prop_Class_Code);
    const valid = s(head.P2_16_Valid_Trending);
    const disagree = prices.length > 1;
    rows.push({
      parcelId: s(lead.A1_Parcel_Number),
      address: [s(lead.A5_Street1), s(lead.A5_City)].filter(Boolean).join(", ") || "(no site address)",
      saleDate,
      price: Math.max(...prices),
      bldgSf: null,
      assessed: allKnown && avs.every((v) => v !== null) ? avs.reduce((a, v) => a + (v ?? 0), 0) : null,
      buyer: party(cs, "B") || "not published",
      seller: party(cs, "S") || "not published",
      useCode: cls,
      useDescription: IN_CLASSES[cls],
      validityCode: [
        valid ? `Assessor valid-for-trending=${valid}` : "",
        disagree ? "forms disagree on price" : "",
        formsHeld ? "" : `forms missing (${forms.length} of ${formsTotal} held)`,
      ]
        .filter(Boolean)
        .join("; "),
      // Forms of one sale are not always linked by Unique_Sales_ID (each then repeats the full price over its
      // own parcels), so a sale holding fewer forms than it declares stays out of the median as non-market.
      nonArmsSignal: disagree || !formsHeld || forms.some((f) => NONARMS_FIELDS.some((k) => s(f[k]) === "Y")),
      instrument: forms.some((f) => s(f.B5_Land_Contract) === "Y") ? "Contract" : s(head.C5_Other),
      // A sale with forms or parcels missing from the file is left to rules.rollUp's short-deed branch.
      memberParcels: allKnown ? members : undefined,
      sfSource: "none",
      source:
        `Indiana SDF ${forms.map((f) => f.SDF_ID).join("+")} (STATS Indiana SDF_${head.SDF_ID.slice(4, 8)}.zip; ` +
        "price as disclosed, cents converted)",
      entryDate: s(head.P2_14_Date_Received) || undefined,
      conveyNumber: saleId,
      publishedParcelCount: Math.max(listed, members.length + (allKnown ? 0 : 1)),
    });
  }
  return { rows, stats };
}

/** WARN when a county's newest received filing (any property class) is older than this. Some counties
 *  submit monthly (Johnson and Hancock were 31 and 37 days behind on 2026-10-30), so a month is normal. */
export const STALE_FILING_DAYS = 45;
