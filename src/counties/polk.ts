import { getText, num, parseCsv, str } from "../http.js";
import type { ParcelSale } from "../rules.js";
import type { CountyAdapter } from "./types.js";

/**
 * Polk County IA — assessor commercial sales export + commercial inventory export
 * (county-endpoints.md, verified 2026-06-09; both re-verified live 2026-10-01).
 *
 *  - One sales row per deed; `gps` lists every geoparcel in a multi-parcel sale. SF is rolled up by
 *    summing inventory `gross_area` across `gps`. If any member is missing from the current inventory
 *    snapshot (retired IDs after combination), SF is treated as unknown — never a partial sum.
 *  - `quality` (Iowa DOR sale-validity class) is the primary non-arm's-length signal.
 *  - `instrument = Contract` → CONTRACT-SALE.
 */
const SALES = "https://web.assess.co.polk.ia.us/info/web/exports/comm/sales/polk/POLKCOUNTY.csv";
const INVENTORY = "https://web.assess.co.polk.ia.us/info/web/exports/comm/inven/polk/POLKCOUNTY.csv";

// Industrial occupancy codes (county-sales-monitor step 2). Excluded by design: 47 Warehouse Mini
// (self-storage), 37 Auto Repair. Not in the ratified list (flagged for review, not added): 25D Flex,
// 46A Warehouse Cold Storage.
const OCCUPANCY = new Set(["46", "25C", "20A", "48", "44", "20B"]);

// DOR quality classes that denote a non-market transfer. Classes that are assessment-usability
// codes (Vacant Building, Dual Classification, Change in Classification, Partial Assessment, ...)
// are stored raw but do not by themselves flag NONARMS; the price and ratio tests still run.
const NONARMS_QUALITY = [
  /^landlord to tenant/i,
  /^exchange, trade, gift, estate/i,
  /^no consideration/i,
  /^family/i,
  /^partial interest/i,
  /^corporate merger/i,
  /^foreclosure/i,
  /^quit claim/i,
  /^under 10000/i,
  /^adjoining/i,
  /^prior year contract/i,
];
const EXEMPT_QUALITY = /^government or exempt/i;

/**
 * Since 2026-11-29 both export URLs redirect to the county's landing page with HTTP 200 (the old assessor host was
 * retired; the replacement site is behind a bot check). Say so, rather than parsing HTML into "schema drift".
 */
async function getExport(label: string, url: string, wait: () => Promise<void>): Promise<Record<string, string>[]> {
  const text = await getText(url, wait, "latin1", 120_000);
  if (/^\s*<(!doctype|html)/i.test(text)) {
    throw new Error(`Polk ${label} export unavailable: the county URL returned a web page, not CSV — ${url}`);
  }
  return parseCsv(text);
}

export const polk: CountyAdapter = {
  county: "Polk",
  state: "IA",
  market: "Des Moines IA",
  async pull(windowStart, wait) {
    const sales = await getExport("sales", SALES, wait);
    if (!sales.length || !("sale_date" in sales[0]) || !("gps" in sales[0])) {
      throw new Error("Polk sales CSV schema drift: expected sale_date / gps columns");
    }
    const inScope = sales.filter(
      (s) => str(s.sale_date) >= windowStart && OCCUPANCY.has(str(s.occupancy)),
    );
    let maxEntry: string | null = null;
    for (const s of sales) {
      const e = str(s.initial_entry_date);
      if (e && (!maxEntry || e > maxEntry)) maxEntry = e;
    }

    const exempt = inScope.filter((s) => EXEMPT_QUALITY.test(str(s.quality)));
    const kept = inScope.filter((s) => !EXEMPT_QUALITY.test(str(s.quality)));

    const needInventory = kept.some((s) => str(s.gps).includes(","));
    const inv = new Map<string, { sf: number | null; total: number | null }>();
    if (needInventory) {
      for (const r of await getExport("inventory", INVENTORY, wait)) {
        inv.set(str(r.gp), { sf: num(r.gross_area), total: num(r.total_full) });
      }
      if (inv.size < 1000) throw new Error(`Polk inventory CSV looks truncated (${inv.size} rows)`);
    }

    const rows: ParcelSale[] = [];
    let maxSale: string | null = null;
    let incomplete = 0;
    for (const s of kept) {
      const saleDate = str(s.sale_date).slice(0, 10);
      if (!maxSale || saleDate > maxSale) maxSale = saleDate;
      const members = str(s.gps)
        .split(",")
        .map((g) => g.trim())
        .filter(Boolean);
      const multi = members.length > 1;
      let sf: number | null;
      let assessed: number | null;
      let complete = true;
      if (multi) {
        const hits = members.map((g) => inv.get(g));
        complete = hits.every((h) => h && h.sf !== null);
        if (!complete) incomplete++;
        sf = complete ? hits.reduce((a, h) => a + (h!.sf ?? 0), 0) : null;
        assessed = hits.every((h) => h && h.total !== null) ? hits.reduce((a, h) => a + (h!.total ?? 0), 0) : null;
      } else {
        const g = num(s.gross_area);
        sf = g && g > 0 ? g : null;
        assessed = num(s.total_full);
      }
      const quality = str(s.quality);
      rows.push({
        parcelId: str(s.dp),
        address: str(s.address) || "(no site address)",
        saleDate,
        price: num(s.price),
        bldgSf: sf,
        assessed,
        buyer: str(s.buyer) || "not published",
        seller: str(s.seller) || "not published",
        useCode: str(s.occupancy),
        useDescription: str(s.occupancy_descr),
        validityCode: quality,
        nonArmsSignal: NONARMS_QUALITY.some((re) => re.test(quality)),
        instrument: str(s.instrument),
        memberParcels: multi ? members : [str(s.gp)],
        memberSfComplete: complete,
        sfSource: sf === null ? "none" : multi ? "CAMA extract (summed)" : "CAMA extract",
        source: `Polk IA assessor comm/sales POLKCOUNTY.csv (book ${str(s.book)} pg ${str(s.pg)})`,
        entryDate: str(s.initial_entry_date) || undefined,
      });
    }
    return {
      rows,
      meta: {
        rawCount: inScope.length,
        maxSaleDate: maxSale,
        maxEntryDate: maxEntry,
        notes: [
          `${exempt.length} government/exempt sale(s) excluded.`,
          `${incomplete} multi-parcel sale(s) with incomplete inventory join (SF left unknown).`,
          `Newest county entry date in export: ${maxEntry ?? "n/a"}.`,
        ],
        warn: false,
      },
    };
  },
};
