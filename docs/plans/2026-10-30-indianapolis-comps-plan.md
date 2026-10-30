# Plan: Indianapolis industrial sale comps

Status: **P0 complete (2026-10-30). Revised plan below. Nothing built yet.** Lane L3.

## 1. Objective

Get priced industrial sale comps (under 150,000 SF) for the Indianapolis cluster into the Worker comps database every week. The cluster is Marion, Hamilton, Hendricks, Johnson, Boone and Hancock counties. The sales Indiana keeps confidential should feed a short manual-lookup list.

## 2. P0 results (verified 2026-10-30)

| Check | Result |
|---|---|
| P0.2 Indiana SDF file (`stats.indiana.edu/sdfdata/SDF_<yr>.zip`, weekly Fri, refreshed 2026-10-30) | **Usable comp source.** It does include Marion and Boone, listed as "MARION COUNTY" / "BOONE COUNTY", so names must be normalized. Statewide, **142 of 545** industrial (3xx) SDFs carry a price. All 403 unpriced rows but 2 carry the filer flag `G_Confidential_Finance = Y`. Price is in **cents**, in `E1_Sales_Price` or `G1_Sales_Price` (Part G). |
| Cluster, 2026 YTD | 165 industrial SDFs, **50 priced**: Marion 25/113, Boone 17/17, Hamilton 8/9, Hendricks 0/5, Johnson 0/8, Hancock 0/13. Buyer and seller are on 100% of rows. Median filing lag is 2–14 days by county. |
| P0.1 Marion source | The SDF file itself. Building SF is **not** published anywhere public. `ESTSQFT` on the IndyGIS parcel layer (`gis.indy.gov/.../MapIndy/MapIndyProperty/MapServer/10`) is **land** area. Building footprints (layer 8, 312K features, joined by `PARCEL_TAG`) are the only proxy. Hamilton publishes `sq_ft_comm` (see `listing-enrichment-gate`). |
| P0.3 Inbox baseline (since 2026-08-01) | **0** closed sales under 150K SF. There were 5 big-box closings (all over 500K SF; 1 priced), all from `connect.media`. Crexi, CBRE and M&M send listings at asking prices. **No CoStar alert email exists in 2026**; the CoStar mail is support tickets about ORA listings. |
| P0.5 Host | **The Worker.** `transferFetch.ts` already streams individual zip entries over HTTP Range, and the SDF server honors Range. Compressed entries per year: SALEPARCEL 6.4 MB, SALEDISC 5.4 MB, SALECONTAC 10.5 MB. The 365-day window needs both the current-year and prior-year zips. |
| Earlier claims retracted | "Marion absent" and "47 of 545 priced" were wrong (a county-name mismatch, and the `G1` price field was missed). They have been removed from ZeOoba/ora-county-sales-monitor#7 and ZeOoba/ora-skills#188. |

**Design consequence:** the public SDF file, not the inbox, is the backbone. The inbox price channel is deferred because the measured yield for this asset size is zero.

## 3. Constraints

- Unpriced SDFs are **not** emitted as comps. Doctrine flags a null price as NONARMS, which would mislabel confidential sales; a new flag would need a schema migration. The coverage notes count them instead, and they feed the P3 list.
- Never change the `transactionKey` format or existing county labels. New county labels are additive select options (replay `migrate` before deploy).
- CoStar data only through human lookup or CoStar's own alert email. No automation.
- No outbound email to counterparties or government without Gabriel's in-turn OK.
- Doctrine changes go in `county-sales-monitor` first.

## 4. Phases

### P1: Indiana SDF Worker adapter (priced comps)

| ID | Task | Size |
|---|---|---|
| P1.1 | Stream reader for the three SDF entries via Range + `DecompressionStream`, reusing `transferFetch.ts`. UTF-16 for SALEDISC and SALECONTAC; latin-1 for SALEPARCEL. Pass 1: SALEPARCEL keeps the industrial SDF_IDs in the 6 counties. Passes 2–3 keep only those IDs. | M |
| P1.2 | Pure `buildIndianaRows()`: one ParcelSale per SDF_ID with all parcels (`memberParcels`), class, AV (`P2_5_Total_AV`), buyer and seller from SALECONTAC (B/S), price in cents ÷ 100, conveyance date. `nonArmsSignal` from B4 trade, B5 land contract (→ CONTRACT-SALE), B6 partial interest, B8 court order, C1 sheriff, C2 short sale, C3 quitclaim, C4 auction, and E4/G11 special relationship. Unpriced plus confidential-flagged rows go to meta, not rows. | M |
| P1.3 | Tests: fixture slices of the real files, cents conversion, county-name normalization, multi-parcel, NONARMS mapping, confidential rows excluded and counted. | S |
| P1.4 | Ratio-test basis. Indiana AV is market-value-in-use (100%), so it is usable directly; confirm on 10 priced rows. | XS |
| P1.5 | Wiring: one adapter, or one per county (labels are part of the key, so decide before deploy). Plus coverage notes for confidential counts. | S |
| P1.6 | Skill v0.11: Indiana to Tier A (partial price) with codes and caveats. | XS |

### P2: Building SF

| ID | Task | Size |
|---|---|---|
| P2.1 | Hamilton: `sq_ft_comm` join on state parcel number. | S |
| P2.2 | Marion: footprint SF from IndyGIS layer 8 by `PARCEL_TAG` (via the parcel layer's `STATEPARCELNUMBER`). This needs a new `SF Source` option "footprint", an additive schema change. **Decision for Gabriel:** accept footprint SF on $/SF, or keep Marion SF-UNPUBLISHED. | S |
| P2.3 | Boone, Hendricks, Johnson, Hancock: discover GIS SF fields (`county-parcel-screen` Step 1). | S each |

### P3: Confidential-price lookup list

| ID | Task | Size |
|---|---|---|
| P3.1 | Weekly list of confidential industrial SDFs that fit the buy box: address, date, buyer, seller, AV, SF. Top 10 for Gabriel's manual CoStar lookup or a broker call. It goes into the monthly digest. | S |
| P3.2 | **Gabriel:** set up CoStar sale-comp alerts for the cluster (none exist today). | XS |

### Deferred: inbox comp extractor

Revisit only if P1 plus P3 leave a gap. P0.3 measured zero sub-150K closed sales by email over 90 days.

## 5. Risk assessment

| Risk | Reversible | Mitigation |
|---|---|---|
| Worker memory or time on a 3-entry stream × 2 years | Yes | Streaming filter keeps only wanted IDs; `npm run measure` before deploy |
| Label or key choice duplicates rows later | Hard to reverse | Decide P1.5 before the first deploy |
| Price-in-cents misread | Yes | Unit test plus a live check against 5 known Hamilton deals |
| Footprint SF understates multi-story buildings | Yes | Separate `SF Source` value; Gabriel decides in P2.2 |
| SDF schema or encoding drift | Yes | Throw on a missing column; WARN on a zero-event week |

## 6. File inventory

**Create:**
- `src/counties/indiana.ts`
- `src/sdfFetch.ts` (or extend `transferFetch.ts`)
- `test/indiana.test.ts`
- Fixtures under `test/fixtures/sdf/`

**Modify:**
- `src/index.ts` (COUNTIES)
- `README.md`
- `AGENTS.md`
- `county-sales-monitor/SKILL.md` (v0.11)

**Must not touch:**
- `transactionKey`
- Existing county labels
- `rules.ts` constants
- Governor constants
- CoStar/LoopNet UIs
- oxfordra.net

## 7. Success measures

- 40 or more priced Indianapolis comps per year flowing weekly (2026 YTD pace: 50 priced in 9 months)
- Confidential-list items looked up: 5 or more per month
