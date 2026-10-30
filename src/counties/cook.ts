import { num, socrataQuery, str } from "../http.js";
import type { ParcelSale } from "../rules.js";
import type { CountyAdapter } from "./types.js";

/**
 * Cook County IL — Assessor open data on Socrata (verified live 2026-10-30).
 *
 *  - Parcel sales `wvhk-k5uv`: one row per PIN per deed, with sale price, deed number (`doc_no`),
 *    published grantor and grantee, deed parcel count and the Assessor's own non-market filters.
 *    Unfiltered since 2023-10-31, so non-arm's-length deeds are present and must be flagged here.
 *  - Commercial Valuation `csik-bsws`: building SF and market value per valuation group (`keypin`
 *    plus its `pins`). A group can span several PINs, so SF is attached to a deed only when every
 *    group the deed touches lies wholly inside the deed — never a partial sum.
 *  - Sale dates run ~3 months behind recording (newest sale 2026-08-06 when probed 2026-10-30).
 */
const SALES = "https://datacatalog.cookcountyil.gov/resource/wvhk-k5uv.json";
const VALUATION = "https://datacatalog.cookcountyil.gov/resource/csik-bsws.json";

// Industrial building classes (Assessor classcode.pdf): 5-93 industrial building, 5-83 Quonset/butler,
// 6-63 / 6-73 the 6b incentive equivalents, 8-93 class 8 incentive industrial building. Excluded by
// design: land (5-50, 6-51), minor/ancillary improvements, special improvements and condominium units.
// Incentive classes carry letter suffixes in the sales data (663A, 663B).
const CLASSES = ["593", "583", "663", "663A", "663B", "673", "673A", "673B", "893"];
const VAL_CLASSES = ["5-93", "5-83", "6-63", "6-73", "8-93"];
const CLASS_DESC: Record<string, string> = {
  "593": "Industrial building",
  "583": "Industrial Quonset/butler building",
  "663": "Industrial building (6b incentive)",
  "673": "Industrial Quonset/butler (6b incentive)",
  "893": "Industrial building (class 8 incentive)",
};
// Deed types that denote a non-market transfer, matched on the MyDec and recorder deed-type fields.
const NONARMS_DEED = /judge|judicial|sheriff|quit\s*claim|executor|administrator|tax deed/i;
// Deed members that carry no building of their own: land and minor/ancillary improvement classes. Every
// other member (an industrial building, but also a house or store on a mixed deed) must be covered by a
// valuation group before SF or value is published, or the result would be a partial sum.
const NO_BUILDING = /^(1\d\d|241|550|58[01]|590|651|67[01]|681|70[01]|74[23]|80[01]|8[89]0|881|637|65[45])[A-Z]?$/;
export const hasBuilding = (cls: string) => !NO_BUILDING.test(cls.trim());

export interface CookSale {
  pin: string;
  sale_date: string;
  sale_price?: string;
  doc_no?: string;
  deed_type?: string;
  mydec_deed_type?: string;
  seller_name?: string;
  buyer_name?: string;
  num_parcels_sale?: string;
  class: string;
  sale_filter_deed_type?: boolean;
  sale_filter_same_sale_within_365?: boolean;
}

export interface CookValuation {
  keypin: string;
  pins?: string;
  year: string;
  address?: string;
  bldgsf?: string;
  finalmarketvalue?: string;
}

interface ValGroup {
  key: string;
  pins: string[];
  year: string;
  address: string;
  sf: number | null;
  value: number | null;
  /** Year the value comes from; earlier than `year` when the latest year has no market value yet. */
  valueYear: string;
}

export const pin14 = (p: string) => p.replace(/[\s-]/g, "");

/**
 * PIN → its latest-year valuation group. A keypin can carry one row per building in a year; those rows
 * merge into one group whose SF and value are summed only when every row has them (never a partial sum).
 */
export function indexValuations(vals: CookValuation[]): Map<string, ValGroup> {
  const merged = new Map<string, ValGroup>();
  for (const v of vals) {
    const key = pin14(v.keypin);
    const year = str(v.year);
    const pins = (v.pins || v.keypin).split(",").map(pin14).filter(Boolean);
    const sf = num(v.bldgsf);
    const rowSf = sf && sf > 0 ? sf : null;
    const rowValue = num(v.finalmarketvalue);
    const cur = merged.get(`${key}|${year}`);
    if (!cur) {
      merged.set(`${key}|${year}`, {
        key, pins: [...new Set(pins)], year, address: str(v.address), sf: rowSf, value: rowValue, valueYear: year,
      });
      continue;
    }
    cur.pins = [...new Set([...cur.pins, ...pins])];
    cur.sf = cur.sf !== null && rowSf !== null ? cur.sf + rowSf : null;
    cur.value = cur.value !== null && rowValue !== null ? cur.value + rowValue : null;
  }
  // The year in reassessment publishes SF but no market value yet (all 2025 rows on 2026-10-30). Borrow
  // the newest earlier value for the same keypin, and only when its PIN set is identical.
  const byKey = new Map<string, ValGroup[]>();
  for (const g of merged.values()) byKey.set(g.key, [...(byKey.get(g.key) ?? []), g]);
  const samePins = (a: string[], b: string[]) => a.length === b.length && a.every((p) => b.includes(p));
  for (const groups of byKey.values()) {
    groups.sort((a, b) => b.year.localeCompare(a.year));
    for (const g of groups) {
      if (g.value !== null) continue;
      const prior = groups.find((o) => o.year < g.year && o.value !== null && samePins(o.pins, g.pins));
      if (prior) {
        g.value = prior.value;
        g.valueYear = prior.year;
      }
    }
  }
  const idx = new Map<string, ValGroup>();
  for (const g of merged.values()) {
    for (const p of g.pins) {
      const cur = idx.get(p);
      if (!cur || g.year > cur.year) idx.set(p, g);
    }
  }
  return idx;
}

/**
 * Roll in-scope sale rows into one ParcelSale per deed (pre-grouped, so rules.rollUp leaves them alone).
 * `deedPins` holds every PIN (and its class) on a deed that spans PINs outside the pull.
 */
export function buildCookRows(
  sales: CookSale[],
  deedPins: Map<string, { pin: string; class: string }[]>,
  vals: Map<string, ValGroup>,
): ParcelSale[] {
  const deeds = new Map<string, CookSale[]>();
  for (const s of sales) {
    const k = s.doc_no ? `D|${s.doc_no}` : `P|${pin14(s.pin)}|${s.sale_date}`;
    const g = deeds.get(k);
    if (g) g.push(s);
    else deeds.set(k, [s]);
  }
  const rows: ParcelSale[] = [];
  for (const group of deeds.values()) {
    const inScope = [...new Set(group.map((s) => pin14(s.pin)))].sort();
    const lead = group.find((s) => pin14(s.pin) === inScope[0])!;
    const published = Math.max(1, num(lead.num_parcels_sale) ?? 1);
    const classOf = new Map<string, string>(group.map((s) => [pin14(s.pin), str(s.class)]));
    for (const m of lead.doc_no ? deedPins.get(lead.doc_no) ?? [] : []) {
      if (!classOf.has(pin14(m.pin))) classOf.set(pin14(m.pin), str(m.class));
    }
    const members = [...classOf.keys()].sort();
    const memberSet = new Set(members);
    const allMembersKnown = members.length >= published;
    const buildingsValued = members.filter((p) => hasBuilding(classOf.get(p) ?? "")).every((p) => vals.has(p));

    const touched = new Map<string, ValGroup>();
    for (const p of members) {
      const g = vals.get(p);
      if (g) touched.set(g.key, g);
    }
    const groups = [...touched.values()];
    const inside = groups.filter((g) => g.pins.every((p) => memberSet.has(p)));
    const groupsInside = inside.length === groups.length;
    // Groups from different years can share PINs when a keypin's PIN set changed; summing them double-counts.
    const seenPin = new Set<string>();
    const overlap = groups.some((g) => g.pins.some((p) => seenPin.has(p) || !seenPin.add(p)));
    const usable = allMembersKnown && groupsInside && buildingsValued && !overlap;
    const sfComplete = usable && groups.every((g) => g.sf !== null);
    const sf = sfComplete ? groups.reduce((a, g) => a + (g.sf ?? 0), 0) : null;
    // Land PINs without a valuation only understate value, which pushes the ratio test toward RATIO-REVIEW.
    const valueComplete = usable && groups.every((g) => g.value !== null);
    // Cap: SF certainly on this deed (inside groups, never summed across an overlap), and any single touched
    // valuation group already over the cap, since the deed then sells part of an over-cap property.
    const insideSf = overlap
      ? Math.max(0, ...inside.map((g) => g.sf ?? 0))
      : inside.reduce((a, g) => a + (g.sf ?? 0), 0);
    const largestGroup = Math.max(0, ...groups.map((g) => g.sf ?? 0));
    const leadVal = vals.get(inScope[0]);
    const cls = str(lead.class);
    const instrument = str(lead.mydec_deed_type) || str(lead.deed_type);
    const capSf = sf === null && groups.some((g) => g.sf !== null) ? Math.max(insideSf, largestGroup) : undefined;
    rows.push({
      parcelId: inScope[0],
      address: leadVal?.address || "(no site address)",
      saleDate: str(lead.sale_date).slice(0, 10),
      price: num(lead.sale_price),
      // A deed with members missing from the pull is left to rules.rollUp (short-deed branch: parcel count
      // from the deed); SF stays unknown and only capSf carries the inside SF for the cap.
      bldgSf: allMembersKnown ? sf : null,
      capSf,
      assessed: valueComplete ? groups.reduce((a, g) => a + (g.value ?? 0), 0) : null,
      buyer: str(lead.buyer_name) || "not published",
      seller: str(lead.seller_name) || "not published",
      useCode: cls,
      useDescription: CLASS_DESC[cls.replace(/[A-Z]$/, "")] ?? "",
      validityCode: "",
      nonArmsSignal: group.some(
        (s) =>
          s.sale_filter_deed_type === true ||
          s.sale_filter_same_sale_within_365 === true ||
          NONARMS_DEED.test(`${str(s.mydec_deed_type)} ${str(s.deed_type)}`),
      ),
      instrument,
      memberParcels: allMembersKnown ? members : undefined,
      memberSfComplete: sfComplete,
      sfSource: sf === null ? "none" : groups.length > 1 ? "CAMA extract (summed)" : "CAMA extract",
      source:
        `Cook IL Assessor parcel sales wvhk-k5uv (doc ${str(lead.doc_no) || "n/a"})` +
        (leadVal
          ? ` + Commercial Valuation csik-bsws ${leadVal.year} (assessed = Assessor market value` +
            `${leadVal.valueYear !== leadVal.year ? ` ${leadVal.valueYear}` : ""})`
          : ""),
      conveyNumber: str(lead.doc_no) || undefined,
      publishedParcelCount: published,
    });
  }
  return rows;
}

export const cook: CountyAdapter = {
  county: "Cook",
  state: "IL",
  market: "Chicago–Greater Cook County IL",
  // doc_no is a real deed number: a deed that later gains its missing PINs re-keys, so retire the old key.
  deedGroups: true,
  async pull(windowStart, wait) {
    const sales = await socrataQuery<CookSale>(
      SALES,
      {
        $select:
          "pin,sale_date,sale_price,doc_no,deed_type,mydec_deed_type,seller_name,buyer_name,num_parcels_sale,class,sale_filter_deed_type,sale_filter_same_sale_within_365",
        $where: `sale_date >= '${windowStart}' AND class in(${CLASSES.map((c) => `'${c}'`).join(",")})`,
        $order: "row_id",
      },
      wait,
      5000,
    );
    // A year of Cook industrial sales is never empty: zero rows means a class-code or schema change.
    if (!sales.length) throw new Error("Cook sales pull returned 0 rows — class codes or schema drifted");
    if (!("pin" in sales[0]) || !("doc_no" in sales[0])) {
      throw new Error("Cook sales schema drift: expected pin / doc_no columns");
    }

    // Every PIN on deeds that span more parcels than the pull holds (land and ancillary PINs).
    const inPull = new Map<string, number>();
    for (const s of sales) if (s.doc_no) inPull.set(s.doc_no, (inPull.get(s.doc_no) ?? 0) + 1);
    const wide = [...inPull.keys()].filter((d) => {
      const s = sales.find((x) => x.doc_no === d)!;
      return (num(s.num_parcels_sale) ?? 1) > (inPull.get(d) ?? 0);
    });
    const deedPins = new Map<string, { pin: string; class: string }[]>();
    for (let i = 0; i < wide.length; i += 100) {
      const batch = wide.slice(i, i + 100);
      const res = await socrataQuery<{ pin: string; doc_no: string; class: string }>(
        SALES,
        { $select: "pin,doc_no,class", $where: `doc_no in(${batch.map((d) => `'${d}'`).join(",")})`, $order: "row_id" },
        wait,
        5000,
      );
      for (const r of res) deedPins.set(r.doc_no, [...(deedPins.get(r.doc_no) ?? []), { pin: r.pin, class: r.class }]);
    }

    const vals = await socrataQuery<CookValuation>(
      VALUATION,
      {
        $select: "keypin,pins,year,address,bldgsf,finalmarketvalue",
        $where: VAL_CLASSES.map((c) => `class_es like '%${c}%'`).join(" OR "),
        $order: "keypin,year,:id",
      },
      wait,
      10000,
    );
    if (vals.length < 1000) throw new Error(`Cook valuation pull looks truncated (${vals.length} rows)`);
    const idx = indexValuations(vals);

    const rows = buildCookRows(sales, deedPins, idx);
    let maxSale: string | null = null;
    for (const r of rows) if (!maxSale || r.saleDate > maxSale) maxSale = r.saleDate;
    const noVal = rows.filter((r) => !idx.has(r.parcelId)).length;
    return {
      rows,
      meta: {
        rawCount: sales.length,
        maxSaleDate: maxSale,
        notes: [
          `${noVal} deed(s) with no Commercial Valuation match (SF unpublished).`,
          `${wide.length} deed(s) spanning PINs outside the industrial classes (full deed PIN list fetched).`,
          "Class filter excludes exempt classes; government buyers are not otherwise screened.",
          "Sale dates lag recording ~3 months — judge regressions by max sale date, not row count.",
        ],
        warn: false,
      },
    };
  },
};
