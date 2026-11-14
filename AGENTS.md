# ora-county-sales-monitor — agent guide

Notion Worker (`@notionhq/workers`) that pulls recorded industrial sales for Franklin OH, Baltimore Co MD, Polk IA, Cook IL and six Indianapolis-cluster counties, applies the ORA county-sales-monitor doctrine, and writes two Notion-managed databases. Overview and doctrine table: `README.md`. Diagrams: `docs/diagrams.md`. Generic Notion Workers SDK reference (sync, pacers, CLI, debugging): `.agents/INSTRUCTIONS.md` and the vendored skills in `.agents/skills/` (mirrored in `.claude/skills/`; do not edit or delete either tree).

## Architecture (src/)
- `index.ts`: the worker. `countySalesSync` (comps, key `County|Parcel|SaleDate|Price`) and `countySalesCoverageSync` (one row per county per cycle). Both `mode: "incremental"`, `schedule: "7d"`, one county per execute chain. `COUNTIES = [franklin, baltimore, polk, cook, ...indianaCounties, hamilton]` (append new counties at the END: sync state indexes into this list); `TIER_C` (Warren, Johnson, Platte, Kent) are static NO PUBLIC SALE PRICE coverage rows. Also holds `planRegroup`, `medianBasis`, `compUpsert`, `coverageUpsert`, `processCounty` (15-min in-process pull memo), pacer `countyGis` (4 req/s), `PAGE = 100` upserts per execute.
- `rules.ts`: pure doctrine (no I/O). `rollUp` (multi-parcel grouping), `classify` (flags, SF cap, $/SF), `transactionKey`, constants (`SF_CAP` 150,000; `NOMINAL_PRICE` 25,000; ratio 0.5-4.0; `LOOKBACK_DAYS` 365; `LATE_DAYS` 30).
- `counties/{franklin,baltimore,polk,cook,indiana,hamilton}.ts` (`indiana.ts` builds six adapters over one memoized SDF load; pure parsing in `sdf.ts`): adapters implementing `CountyAdapter.pull()` (`counties/types.ts`). `http.ts`: `getText`, `arcgisQuery`, `socrataQuery`, `parseCsv` (timeouts, no retries). `transfer.ts` + `transferFetch.ts`: Franklin Tax Accounting `Transfer*.txt` ingest (HTTP Range reads of the auditor zip), deed matching and inferred seller.
- Sync state (Notion-hosted): `seen` (key to First Seen), `carry` (First Seen inherited across regroup), `cycle`, `baselineDate`. Deploys do NOT reset it.

## Commands
- `npm ci`; `npm run check` (`tsc --noEmit`, covers `src/` only; tests are not type-checked); `npm test` (node:test via tsx, `test/{rules,transfer,exempt,cook,indiana,hamilton}.test.ts`, 107 tests, offline).
- `npm run carry`: synthetic, no network. `npm run simulate`, `migrate`, `degraded`, `measure`: hit LIVE county endpoints (read-only; they write nothing to Notion). Do not run them in CI or without need.
- Deploy is a supervised step: `ntn workers deploy`, then `ntn workers sync trigger <key> --preview` first. Never deploy or write to Notion from an automated agent run without explicit instruction.

## Rules that must not break
- Never rename a county's `county` label and never change the `transactionKey` format: both are in the upsert key and a change duplicates every row for that county.
- Any change to a managed database's `schema.properties` migrates it on deploy and can drop data. Replay `test/migrate.ts` and review before deploy.
- Rows are never deleted by price/ratio logic: suspect rows are flagged, not dropped. Only `planRegroup` deletes, and only keys retired by a regroup. Legacy/old data is archived, not deleted.
- Doctrine constants come from the county-sales-monitor skill (v0.5): change the skill first, then `rules.ts`.
- Flags: NONARMS (price null/<$25k, shared surname/entity stem where a seller is published, county non-market signal); RATIO-REVIEW (price/assessed outside 0.5-4.0x as the ONLY signal: keeps $/SF, excluded from the coverage median via `medianBasis`); CONTRACT-SALE; MULTI-PARCEL (deed-number grouping or Polk `gps`) vs MULTI-PARCEL-INFERRED (grouped on date+price+buyer); LATE-POSTED; ORA-AFFILIATED; SF-UNPUBLISHED; SF-INCOMPLETE. $/SF is blank unless price and SF are real and no NONARMS/CONTRACT-SALE/SF-INCOMPLETE flag.
- No confidential ORA deal data in this repo, its Notion output or test fixtures: it handles public county records only.

## Gotchas (verified in code)
- Franklin publishes no grantor. Seller is the INFERRED prior owner (`sellerInferred`), which never drives NONARMS or ORA-AFFILIATED. Franklin `SALEDATE` holds only the last sale of a parcel. `IsValid` is never read.
- Franklin degraded pull (`meta.skipComps`: transfer file unavailable, or unmatched sales over max(2, 10%), or bad lines over 0.5%): comps emit nothing for that county that cycle (grouping would revert to inference and recreate retired rows); coverage shows WARN.
- A comps pull that throws is logged only (`console.error`) and the county is skipped; coverage re-pulls independently and records ERROR. No retry or backoff exists; the next 7-day tick is the retry. The two syncs can therefore disagree.
- Franklin stale-feed alert: newer auditor folders with no Transfer files are only noted while the Transfer drop in use is recent; once that drop is older than 45 days (`staleTransferAlert`) coverage goes WARN.
- Hamilton OH reads the CAGIS MapServer mirror (the AGOL FeatureServer/51 URL in county-endpoints.md is dead). `SALDAT` is an Excel date serial, not epoch ms. About 12 legacy $0 rows decode to 2088-2098 and are dropped (WARN only if a priced sale is lost). Building SF is a FOOTPRINT join to CAGIS planimetric Building Polygons (`COUNTYWIDE/PlanimetricLayers/MapServer/6`, `SQFT`), priced rows only, `sfSource` "footprint" (a select option added to the comps DB). Sum of polygons wholly inside the parcel; if any polygon merely intersects it (building straddles a lot line) or lacks SQFT, SF stays blank (fail closed). Footprint is not gross area, so multi-story $/SF is an upper bound. Live 2026-11-14: 34 of 107 priced parcels joined, 29 clean $/SF comps, median ~$75/SF. The Auditor Building Info layer (`AuditorParcelInformation/17`) is residential-only and empty for these parcels. Seller is the previous owner, inferred.
- Probed and rejected (2026-11-14): Jackson County MO Certificate-of-Value search (scriptable ASP.NET form, but none of the 2026 sales tested appear and newest records seen are 2025) and Richmond City VA transfers layer (newest sale 2024-10-16; the parcel layer has no sale fields).
- `test/migrate.ts` derives its expected deletes and anchor from the live feed; it needs live network and replays every county.
- Baltimore `TRADATE` lags recording by 4+ months; judge freshness by Coverage `Newest Sale Date`. Owner join warns below 90% match. Polk multi-parcel SF is unknown (SF-INCOMPLETE) if any member is missing from the inventory export, never a partial sum.
- `.claude/skills` and `.agents/skills` are identical vendored SDK skills; `.examples/` are unused SDK samples; `workers.json` is generated and git-ignored.
- Style: 2-space indent, double quotes, ESM with `.js` import suffixes (the generic SDK text saying "use tabs" does not apply here).
- `county-endpoints.md` (cited in adapter comments) is not in this repo; it belongs to the county-sales-monitor skill.
