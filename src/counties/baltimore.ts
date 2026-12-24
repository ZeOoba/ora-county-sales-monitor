import { arcgisQuery, num, requireRows, str } from "../http.js";
import type { ParcelSale } from "../rules.js";
import type { CountyAdapter } from "./types.js";

/**
 * Baltimore County MD — statewide MdProperty layer (JURSCODE='BACO') for TRADATE / CONSIDR1 / SQFTSTRC,
 * joined to the county's own Property/MapServer/1 for owner names on ACCTID[4:] = TAXPIN
 * (county-endpoints.md; join re-verified live 2026-10-01).
 *
 * Known limits carried from the registry:
 *  - TRADATE runs ~4+ months behind recording. A quiet recent window is EXPECTED, not a regression.
 *  - CONVEY1 is stored raw. Its codes are undocumented publicly; it is not used as a flag on its own.
 *  - No grantor on either layer — seller "not published"; shared-surname test cannot run here.
 */
const STATE_LAYER = "https://mdgeodata.md.gov/imap/rest/services/PlanningCadastre/MD_PropertyData/MapServer/0";
const COUNTY_LAYER = "https://bcgis.baltimorecountymd.gov/arcgis/rest/services/Property/Property/MapServer/1";

// Product CIUSE codes (county-endpoints.md, Anne Arundel section; same method statewide).
// Excluded by design: 53000 Mini-Storage, 54000 Truck Terminal, 56000 Tank Farm, 57000 Cement.
const CIUSE = ["50000", "50710", "51000", "52000", "55000"];

/** Normal is about 40 industrial sales a year (41 on 2026-12-24). */
const MIN_SALES = 8;

export const baltimore: CountyAdapter = {
  county: "Baltimore County",
  state: "MD",
  market: "Maryland (Baltimore metro)",
  async pull(windowStart, wait) {
    const tradate = windowStart.replace(/-/g, "");
    const attrs = await arcgisQuery(
      STATE_LAYER,
      {
        where: `JURSCODE='BACO' AND CIUSE IN (${CIUSE.map((c) => `'${c}'`).join(",")}) AND TRADATE >= '${tradate}'`,
        outFields: "ACCTID,ADDRESS,CITY,CIUSE,DESCCIUSE,SQFTSTRC,TRADATE,CONSIDR1,CONVEY1,NFMTTLVL,EXCLASS",
        orderByFields: "OBJECTID",
      },
      wait,
      2000,
    );

    requireRows(attrs.length, MIN_SALES, "Baltimore County");

    // Government / exempt parties are the only exclusion tier (skill step 3).
    const taxable = attrs.filter((a) => !str(a.EXCLASS));
    const exempt = attrs.length - taxable.length;

    // Owner-name join.
    const pins = [...new Set(taxable.map((a) => str(a.ACCTID).slice(4)).filter(Boolean))];
    const owners = new Map<string, { name: string; premise: string }>();
    for (let i = 0; i < pins.length; i += 100) {
      const batch = pins.slice(i, i + 100);
      const res = await arcgisQuery(
        COUNTY_LAYER,
        {
          where: `TAXPIN IN (${batch.map((p) => `'${p}'`).join(",")})`,
          outFields: "TAXPIN,FULL_OWNER_NAME,PREMISE_ADDRESS",
        },
        wait,
        1000,
      );
      for (const r of res) owners.set(str(r.TAXPIN), { name: str(r.FULL_OWNER_NAME), premise: str(r.PREMISE_ADDRESS) });
    }
    const matched = pins.filter((p) => owners.has(p)).length;
    const matchRate = pins.length ? matched / pins.length : 1;

    const rows: ParcelSale[] = [];
    let maxSale: string | null = null;
    for (const a of taxable) {
      const t = str(a.TRADATE);
      if (!/^\d{8}$/.test(t)) continue;
      const saleDate = `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
      if (!maxSale || saleDate > maxSale) maxSale = saleDate;
      const acct = str(a.ACCTID);
      const own = owners.get(acct.slice(4));
      const sf = num(a.SQFTSTRC);
      const addr = str(a.ADDRESS) || own?.premise || "";
      rows.push({
        parcelId: acct,
        address: addr ? `${addr}${str(a.CITY) ? ", " + str(a.CITY) : ""}` : `(no site address) ${str(a.CITY)}`.trim(),
        saleDate,
        price: num(a.CONSIDR1),
        bldgSf: sf && sf > 0 ? sf : null,
        assessed: num(a.NFMTTLVL),
        buyer: own?.name || "not published",
        seller: "not published",
        useCode: str(a.CIUSE),
        useDescription: str(a.DESCCIUSE),
        validityCode: a.CONVEY1 === null || a.CONVEY1 === undefined ? "" : `CONVEY1=${str(a.CONVEY1)}`,
        instrument: "",
        sfSource: sf && sf > 0 ? "in-layer" : "none",
        source: "MD MdProperty MapServer/0 JURSCODE=BACO (TRADATE/CONSIDR1) + bcgis Property/MapServer/1 owner join",
      });
    }
    const notes = [
      `Owner-name join ${matched}/${pins.length} (${(matchRate * 100).toFixed(1)}%).`,
      `${exempt} exempt-class parcel(s) excluded.`,
      "TRADATE lags recording ~4+ months — judge regressions by max sale date, not row count.",
    ];
    return {
      rows,
      meta: { rawCount: attrs.length, maxSaleDate: maxSale, notes, warn: pins.length > 0 && matchRate < 0.9 },
    };
  },
};
