import { arcgisQuery, num, str } from "../http.js";
import type { ParcelSale } from "../rules.js";
import type { CountyAdapter } from "./types.js";

/**
 * Franklin County OH — parcel layer SALEDATE/SALEPRICE (county-endpoints.md, verified 2026-07-19,
 * re-verified live 2026-10-01).
 *
 * Known limits carried from the registry:
 *  - SALEDATE/SALEPRICE are the LAST sale only (G7): a parcel that sold twice in the window shows once.
 *  - Seller is not on the GIS layer. The Tax Accounting Transfer*.txt file has grantees but is a 43 MB
 *    monthly bulk drop that lags the GIS layer ~1 month; it is out of scope for this worker (v1).
 *  - IsValid / VALID are NOT usable arm's-length signals (2026-09-18 correction) — not read.
 *  - Buyer = current owner of record (OWNERNME1), which equals the grantee unless the parcel re-sold.
 */
const LAYER =
  "https://gis.franklincountyohio.gov/hosting/rest/services/ParcelFeatures/Parcel_Features/MapServer/0";

export const franklin: CountyAdapter = {
  county: "Franklin",
  state: "OH",
  market: "Columbus OH",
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
    return {
      rows,
      meta: {
        rawCount: attrs.length,
        maxSaleDate: maxSale,
        notes: ["Seller not published on GIS layer (Transfer file not ingested by this worker)."],
        warn: false,
      },
    };
  },
};
