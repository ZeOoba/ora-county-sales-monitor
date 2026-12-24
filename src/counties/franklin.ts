import { arcgisQuery, num, requireRows, str } from "../http.js";
import type { ParcelSale } from "../rules.js";
import { enrichFranklin, staleTransferAlert } from "../transfer.js";
import { loadFranklinTransfers } from "../transferFetch.js";
import { dropGovernmentSales } from "./exempt.js";
import type { CountyAdapter } from "./types.js";

/**
 * Franklin County OH — parcel layer SALEDATE/SALEPRICE (county-endpoints.md, verified 2026-07-19,
 * re-verified live 2026-10-01).
 *
 * Known limits carried from the registry:
 *  - SALEDATE/SALEPRICE are the LAST sale only (G7): a parcel that sold twice in the window shows once.
 *  - Seller is not on the GIS layer. The Tax Accounting Transfer*.txt files (monthly bulk drop, ~1 month
 *    behind the GIS layer) have grantees only, so Seller is the INFERRED prior owner (see transfer.ts); the
 *    same join supplies ConveyNumber, ParcelCount and InstrumentType. Failure degrades to "not published".
 *  - IsValid / VALID are NOT usable arm's-length signals (2026-09-18 correction) — not read.
 *  - Buyer = current owner of record (OWNERNME1), which equals the grantee unless the parcel re-sold.
 */
const LAYER =
  "https://gis.franklincountyohio.gov/hosting/rest/services/ParcelFeatures/Parcel_Features/MapServer/0";

/** Normal is about 220 industrial sales a year (217 on 2026-12-24). */
const MIN_SALES = 40;

export const franklin: CountyAdapter = {
  county: "Franklin",
  state: "OH",
  market: "Columbus OH",
  deedGroups: true,
  async pull(windowStart, wait) {
    const attrs = await arcgisQuery(
      LAYER,
      {
        // Ohio DTE 300-series = industrial (county-parcel-screen mapping).
        where: `CLASSCD LIKE '3%' AND SALEDATE >= DATE '${windowStart}'`,
        outFields: "PARCELID,CLASSCD,CLASSDSCRP,SITEADDRESS,OWNERNME1,SALEDATE,SALEPRICE,BLDGAREA,TOTVALUEBASE",
        orderByFields: "PARCELID",
      },
      wait,
      2000,
    );
    requireRows(attrs.length, MIN_SALES, "Franklin");
    const rows: ParcelSale[] = [];
    let maxSale: string | null = null;
    for (const a of attrs) {
      const ms = num(a.SALEDATE);
      if (ms === null) continue;
      const saleDate = new Date(ms).toISOString().slice(0, 10);
      if (!maxSale || saleDate > maxSale) maxSale = saleDate;
      const sf = num(a.BLDGAREA);
      rows.push({
        parcelId: str(a.PARCELID),
        address: str(a.SITEADDRESS) || "(no site address)",
        saleDate,
        price: num(a.SALEPRICE),
        bldgSf: sf && sf > 0 ? sf : null,
        assessed: num(a.TOTVALUEBASE),
        buyer: str(a.OWNERNME1) || "not published",
        seller: "not published",
        useCode: str(a.CLASSCD),
        useDescription: str(a.CLASSDSCRP),
        validityCode: "",
        instrument: "",
        sfSource: sf && sf > 0 ? "in-layer" : "none",
        source: "Franklin OH GIS Parcel_Features/MapServer/0 (SALEDATE/SALEPRICE; buyer = current owner of record)",
      });
    }
    const notes: string[] = [];
    let warn = false;
    let skipComps = false;
    try {
      const t = await loadFranklinTransfers(new Set(rows.map((r) => r.parcelId)), wait);
      const st = enrichFranklin(rows, t.index, t.folderDate);
      notes.push(
        `Deed signals from the ${t.folderDate} Tax Accounting drop: ${st.matched}/${st.total} sales matched ` +
          `(${st.unmatchedLag} dated on/after the drop, expected bulk-file lag). Seller is the INFERRED prior owner ` +
          `on ${st.sellerInferred} rows, not a published grantor; the county publishes no grantor.`,
      );
      if (t.skippedFolders.length) notes.push(`Newer auditor folder(s) passed over: ${t.skippedFolders.join("; ")}.`);
      const stale = staleTransferAlert(t.folderDate, t.skippedFolders, new Date().toISOString().slice(0, 10));
      if (stale) {
        warn = true;
        notes.push(stale);
      }
      const badShare = t.rowsScanned ? t.badLines / t.rowsScanned : 0;
      if (st.ambiguous) notes.push(`${st.ambiguous} sale(s) fit several same-day deeds; no deed data published for them.`);
      if (st.unmatchedUnexpected > Math.max(2, Math.ceil(st.total * 0.1)) || badShare > 0.005) {
        warn = true;
        skipComps = true;
        notes.push(
          `WARN: ${st.unmatchedUnexpected} sales dated before the drop found no transfer row; ` +
            `${t.badLines}/${t.rowsScanned} transfer lines unparseable. Join degraded: Franklin comps not emitted this cycle.`,
        );
      }
    } catch (err) {
      warn = true;
      skipComps = true;
      notes.push(
        (
          `WARN: Transfer-file enrichment failed (${err instanceof Error ? err.message : String(err)}); ` +
          `Franklin comps not emitted this cycle (grouping would revert to inference).`
        ).slice(0, 600),
      );
    }
    // Government / public-institution owners (skill step 3). Runs AFTER enrichment on purpose: the deed
    // numbers attached above are what let a government parcel take its whole deed with it, and the degradation
    // thresholds above are computed on the unfiltered sales so an exclusion can never trip a false WARN.
    const { kept, excludedSales } = dropGovernmentSales(rows);
    notes.push(`${excludedSales} government/public-institution sale(s) excluded.`);
    return {
      rows: kept,
      meta: { rawCount: attrs.length, maxSaleDate: maxSale, notes, warn, skipComps },
    };
  },
};
