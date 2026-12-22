import type { ParcelSale } from "../rules.js";

/**
 * Government / public-institution owner test for counties whose parcel layer carries no exempt-class
 * field (Franklin OH: no EXCLASS analogue; EXPLUC is empty and TOTVALUEEXP reflects partial exemptions).
 * county-sales-monitor skill step 3 drops government/exempt parties; Baltimore (EXCLASS) does it
 * from a county field, Polk from its class field plus this test, so for Franklin the only signal is the current owner's name.
 *
 * Scope ratified 2026-10-15: government and PUBLIC institutions (state, city, county, authorities, public
 * colleges and schools). Churches, other nonprofits and private colleges are deliberately NOT matched.
 *
 * Heuristic by nature. The guard that matters most is the private-entity suffix check: a name carrying LLC,
 * INC, LP, ... is a private owner whatever words it contains ("DUPON USA LLC", "CITY VIEW HOLDINGS LLC").
 */

const PRIVATE_SUFFIX = /\b(LLC|L L C|PLLC|LLP|LP|LTD|INC|INCORPORATED|CORP)\b/;
// CO is a private suffix only as the LAST word ("ACME CO"). Mid-name it is the county abbreviation
// ("FRANKLIN CO COMMISSIONERS").
const TRAILING_CO = /\bCO$/;
// Private nonprofit and religious bodies stay in the feed whatever else the name says ("CITY OF REFUGE
// CHURCH", "OHIO STATE UNIVERSITY FOUNDATION"). Ratified scope: churches and nonprofits are NOT excluded.
const NOT_PUBLIC =
  /\b(CHURCH|CHURCHES|MINISTRY|MINISTRIES|FOUNDATION|ASSEMBLY OF GOD|TEMPLE|MOSQUE|SYNAGOGUE|CHAPEL|CATHEDRAL|PARISH|DIOCESE|CONGREGATION)\b/;

// A "<X> COUNTY" owner is government only when bare or followed by a government noun; "FRANKLIN COUNTY
// MATERIALS" is a private name.
const COUNTY_BODY =
  "BOARD|COMMISSIONERS|AUDITOR|TREASURER|ENGINEER|SHERIFF|PARKS?|METRO|CHILDREN|DEPARTMENT|DEPT|COURTS?|LIBRARY|SANITARY|SEWER|SCHOOLS?|TRANSIT|DRAINAGE";
// Deliberately omitted as too generic after "<X> COUNTY" (LAND, PORT, WATER, HEALTH, HOUSING, DISTRICT, ...):
// real public bodies with those words are caught by LAND REUTILIZATION, AUTHORITY, METROPOLITAN HOUSING etc.

const GOVERNMENT = [
  /^(THE )?STATE OF\b/, // STATE OF OHIO, STATE OF OHIO DEPARTMENT OF ...
  /^(THE )?(CITY|VILLAGE|TOWN|TOWNSHIP|COUNTY) OF\b/,
  /^(THE )?[A-Z]+ COUNTY$/,
  new RegExp(`^(THE )?[A-Z]+ COUNTY (${COUNTY_BODY})\\b`),
  /^(THE )?UNITED STATES\b/,
  /^(THE )?(U S A|USA)$/,
  /\b(DEPARTMENT|DEPT) OF\b/,
  /\bCOMMISSIONERS\b|\bCOMMISSION$/, // county commissioners; "OHIO RAIL DEVELOPMENT COMMISSION" (anchored: not "COMMISSION STREET PROPERTIES")
  /\bTOWNSHIP TRUSTEES\b/,
  /\bBOARD OF EDUCATION\b/,
  /\bSCHOOL DISTRICT\b/,
  /\b(CITY|LOCAL|EXEMPTED VILLAGE) SCHOOLS?\b/,
  /\bCOMMUNITY COLLEGE\b/,
  /\bSTATE (UNIVERSITY|COLLEGE)\b/,
  /\bAUTHORITY\b/, // airport, port, housing, transit authorities
  /\b(METRO|METROPOLITAN) (PARKS?|LIBRARY|HOUSING)\b/,
  /\bLAND REUTILIZATION\b/, // county land bank
];

function normalize(name: string): string {
  return name
    .toUpperCase()
    .replace(/[^A-Z0-9&]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isGovernmentOrPublicOwner(name: string | null | undefined): boolean {
  if (!name) return false;
  const n = normalize(name);
  if (!n || n === "NOT PUBLISHED") return false;
  if (PRIVATE_SUFFIX.test(n) || TRAILING_CO.test(n) || NOT_PUBLIC.test(n)) return false;
  return GOVERNMENT.some((re) => re.test(n));
}

/** Key of the sale a row belongs to, mirroring rules.ts rollUp: deed number when published, else date+price+buyer. */
function saleKey(r: ParcelSale): string {
  return r.conveyNumber ? `C|${r.saleDate}|${r.conveyNumber}` : `I|${r.saleDate}|${r.price ?? "null"}|${r.buyer}`;
}

/**
 * Remove every sale whose owner is government or a public institution. If ANY parcel of a numbered deed
 * matches, the whole deed goes (no partial groups with a wrong parcel count or a wrong summed SF).
 *
 * Call AFTER deed enrichment: the deed numbers it attaches are what let a mixed deed be recognised.
 * Excluded sales are simply not returned. They must NOT be reported as `dropped` groups: planRegroup would
 * read that as a regroup and delete the sale's existing Notion rows. Existing rows are left in place (ratified
 * 2026-10-15), so they stop updating and are listed in the skill changelog instead.
 */
export function dropGovernmentSales(rows: ParcelSale[]): { kept: ParcelSale[]; excludedSales: number } {
  const excluded = new Set<string>();
  for (const r of rows) if (isGovernmentOrPublicOwner(r.buyer)) excluded.add(saleKey(r));
  if (!excluded.size) return { kept: rows, excludedSales: 0 };
  return { kept: rows.filter((r) => !excluded.has(saleKey(r))), excludedSales: excluded.size };
}
