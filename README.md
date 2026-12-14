# ORA County Sales Monitor — Notion Worker

This worker is a hosted version of the `county-sales-monitor` skill (v0.5), covering the pull, filter and format stages for the Tier A counties: Franklin OH, Baltimore Co MD, Polk IA, Cook IL and the six Indianapolis-cluster counties (Marion, Hamilton, Boone, Hendricks, Johnson, Hancock IN). It runs on Notion's infrastructure on a weekly schedule, with no dependency on the Desktop app or the scheduler fleets.

> **Status 2026-12-14:** Notion Workers need a Business plan, so the hosted Worker is stopped (last run 2026-11-29). The same engine now runs as a weekly GitHub Actions job that writes two ordinary Notion databases: `src/job/`, `.github/workflows/weekly.yml`, design in [`docs/plans/2026-12-14-github-weekly-job.md`](docs/plans/2026-12-14-github-weekly-job.md). Polk IA is `SOURCE UNAVAILABLE`: the county retired its export.

## What it does

The worker defines two syncs, and each writes to its own Notion-managed database.

`countySalesSync` writes to **County Sales Comps (Worker)**, with one row per transaction. Every cycle re-pulls a trailing 365-day window from each county. It then rolls multi-parcel deeds into transactions, applies the skill's flags, and computes $/SF only on clean rows. Rows are upserted on the key `County|Parcel|SaleDate|Price`. The sync runs in incremental mode and never deletes, so the database accumulates rows across runs.

Because the full window is re-pulled each cycle, late-posted deeds are caught. Persistent sync state records each key's first-seen date. A deed first seen more than 30 days after its sale date, on any cycle after that county's baseline (its first cycle that emitted comps, so a county added later or one that failed on the first cycle gets its own), is flagged `LATE-POSTED`. The `Days to First Seen` column measures each county's recording lag directly.

`countySalesCoverageSync` writes to **County Sales Coverage (Worker)**, with one row per county per cycle. Each row carries a status (OK / WARN / ERROR / NO PUBLIC SALE PRICE), raw and transaction counts, the clean-row count, the NONARMS count, median $/SF (RATIO-REVIEW rows excluded), the newest sale date and the newest county entry date. The four Tier C counties get a structural-absence line every cycle. A failed county is recorded as ERROR here instead of disappearing.

## Doctrine carried (all from the skill; not re-derived)

| Rule | Implementation |
|---|---|
| SF cap | < 150,000 SF where SF is published. Rows with unpublished SF are kept and flagged `SF-UNPUBLISHED`. |
| Exclusions | Government/exempt only: Baltimore `EXCLASS`, Polk DOR "Government or Exempt", Franklin by current-owner name (state, city, county, authorities, public colleges and schools; the parcel layer has no exempt field). A Franklin deed with any government parcel is dropped whole. Churches, other nonprofits and private institutions are kept, as are institutional buyers. |
| NONARMS (flagged, never dropped) | Price null, $0 or < $25,000; shared surname or entity stem (Polk only, where a seller is published; an inferred Franklin prior owner never counts); Polk DOR non-market quality classes. |
| `RATIO-REVIEW` | Price/assessed outside 0.5–4.0x as the only signal (a stale assessed value can trip it on a genuine sale). The row keeps its $/SF but is excluded from the coverage median until a human validates it; `Coverage Notes` count these rows. If another NONARMS signal is present the row is NONARMS instead. |
| `CONTRACT-SALE` | Polk `instrument = Contract`. |
| Multi-parcel | Polk `gps`: SF is summed from the inventory export. If any member is missing, SF is unknown (`SF-INCOMPLETE`), never a partial sum. Franklin: grouped by Tax Accounting deed number (`MULTI-PARCEL`); sales with no deed match fall back to grouping on (date, price, buyer) and are flagged `MULTI-PARCEL-INFERRED`. Baltimore: grouped on (date, price, buyer), flagged `MULTI-PARCEL-INFERRED`. |
| $/SF | Blank unless price and SF are both real and the row carries none of NONARMS, CONTRACT-SALE or SF-INCOMPLETE. Never zero, never imputed. |
| `ORA-AFFILIATED` | Buyer or seller matches Oxford, Goldberg or FJ&S. |
| Use codes | Franklin DTE 3xx. Baltimore CIUSE 50000/50710/51000/52000/55000. Polk occupancy 46/25C/20A/48/44/20B. |

## Known limits (deliberate in v1)

- **Franklin publishes no grantor.** The Tax Accounting `Transfer*.txt` file (43 MB, monthly, lags the GIS layer by about a month) is ingested: it supplies the deed number, parcel count and instrument, and `Seller` is the **inferred** prior owner, not a published grantor (it never drives NONARMS or ORA-AFFILIATED). Buyer is the current owner of record. Sales dated after the latest drop are expected to be unmatched.
- **Degraded Franklin pull emits no comps.** If the transfer file is unavailable or too many sales fail to match (more than max(2, 10%)), Franklin comps are skipped for that cycle (grouping would otherwise revert to inference and recreate retired rows) and the coverage row shows WARN. Rows already in Notion are untouched.
- **A failed comps pull is log-only and there is no retry.** The coverage sync re-pulls independently and records ERROR, so the two syncs can disagree for a cycle. The next 7-day tick is the retry.
- **Franklin `SALEDATE` holds only the last sale (G7).** A parcel that sold twice in the window appears once.
- **Baltimore `TRADATE` lags recording by 4+ months.** Judge regressions by `Newest Sale Date` on the coverage rows, not by row count.
- **Pre-fix LATE-POSTED residue on aged-out rows.** Until 2026-11-24 one global baseline judged every county, so the first-cycle backlog of counties added later (Cook, the six Indiana counties, Hamilton) was stamped `LATE-POSTED` with a bogus `Days to First Seen`. Rows still inside the 365-day window are re-upserted with correct flags on the next cycle; rows whose sale date has already left the window are never touched again (incremental mode) and keep the stale flag. Treat `LATE-POSTED` / `Days to First Seen` on those counties' rows older than the window as unreliable, or clear them with a supervised one-off Notion edit.
- **Baltimore `CONVEY1` is stored raw in `Validity Code`.** It is undecoded publicly, so it is never used as a flag on its own.
- **Polk 25D Flex and 46A Cold Storage are not in the ratified occupancy list,** so they are excluded pending ratification.
- **Franklin government filter is a name heuristic, best effort** (`src/counties/exempt.ts`). Names carrying a private-entity suffix (LLC, INC, LP, ... and a trailing CO) or a church/ministry/foundation word are never excluded. A public body named without the usual words slips through, a private college is not recognised as public, a public body whose name contains a guard word (for example "Chapel Hill Township Trustees") is kept, and a suffix-less private name that happens to read like a public body (for example "STATE OF THE ART STORAGE") would be dropped. Rows written before the filter existed are left in place and stop updating; the Coverage Notes line `N government/public-institution sale(s) excluded.` shows the per-cycle count.
- **Regroups and First Seen.** When deed data re-groups a multi-parcel sale, the stale row key is deleted and the replacement inherits its First Seen (`carry` in sync state), so a regroup never stamps LATE-POSTED.
- **Cook IL (Assessor open data, Socrata).** Industrial building classes 5-93, 5-83, 6-63, 6-73, 8-93 only (land, minor improvements and condo units excluded). Buyer and seller are published. Multi-PIN deeds group on `doc_no`, and the full deed PIN list is fetched for deeds that span non-industrial PINs. Building SF and the ratio-test value come from the Commercial Valuation dataset (all rows for a keypin and year merged). SF is published only when every building PIN on the deed is valued and every valuation group lies wholly inside the deed; otherwise it is unknown, and the cap uses the SF of groups wholly inside the deed or of any single touched valuation group over the cap; valuation groups from different years that share PINs are never summed. The reassessment year publishes SF before market value, so a group borrows the newest earlier year's value when its PIN set is unchanged (the Source column names both years). The Assessed Value column holds the Assessor's market value for Cook, not the 25%-level assessed value. Sale dates lag recording ~3 months. Government buyers are not screened beyond the class filter.
- **Indiana (statewide sales-disclosure file, STATS Indiana `SDF_<year>.zip`).** One shared load serves six county adapters (`Marion IN` ... `Hancock IN`): the three zip entries are streamed over HTTP Range for every year the window touches (~67 MB compressed for 2025+2026), filtered by SDF_ID county prefix, then to disclosures with an industrial building parcel (DLGF classes 330/340/345/346/350/370), and projected to the columns used. Encoding is sniffed per entry (UTF-16 or windows-1252), fields are split on quote-tab-quote (fields contain raw tabs), prices are cents. One sale filed on several forms (shared `Unique_Sales_ID`, `C6_Form_Total` = form N of M) is merged into one transaction over the union of its parcels, each parcel once; the file repeats some parcel and disclosure rows. **Only priced sales are emitted**: a filer can mark Part G confidential, which withholds the price, and those are counted in Coverage Notes instead (12-month window on 2026-10-30: Marion 92 of 103 withheld, Hendricks and Johnson all, Hancock 12 of 13, Boone and Hamilton none; 34 priced comps). Buyer and seller are published. No building SF (SF-UNPUBLISHED, no $/SF) until a county GIS join exists. Assessed Value = land + improvement AV (Indiana assesses at market value-in-use). Coverage WARN when the county's newest received filing (any property class) is more than 45 days old (some counties submit monthly), when kept lines are malformed, or when the current-year zip is not yet published (January), in which case the prior year alone covers the window.
- **No email.** Workers have no Outlook path. The monthly digest is a separate reader of these databases.

## Deploy (Claude Code / WSL2 surface)

Requires Node >= 22 and npm >= 10.9.2 (`package.json` engines).

```bash
curl -fsSL https://ntn.dev | bash        # installs the ntn CLI
npm install
npm run check && npm test                 # typecheck (src/) + 92 offline tests
npm run simulate                          # full live cycle through the SDK handler; writes nothing to Notion
ntn workers deploy                        # prompts for Notion workspace auth; creates both databases
ntn workers sync trigger countySalesSync --preview
ntn workers sync trigger countySalesSync
ntn workers sync trigger countySalesCoverageSync
ntn workers sync status
```

After the first run:

1. Move both databases under Knowledge Base `3386ecd8`.
2. Run a parity check against the legacy `County Sales Comps` pilot database (`311cf712…`, 304 rows).
3. Move the legacy database to the archive. Do not delete it.

## Operations

| Task | Command |
|---|---|
| Pause | `ntn workers capabilities disable countySalesSync` |
| Logs | `ntn workers runs list`, then `ntn workers runs logs <runId>` |
| Inspect state | `ntn workers sync state get countySalesSync` |
| Re-baseline | `ntn workers sync state reset countySalesSync` |

Re-baselining resets the first-seen dates, so the next cycle becomes a new baseline with no LATE-POSTED flags.

**Schema changes migrate the managed database on deploy and can drop data.** Review any change to `schema.properties` before redeploying.

**Never rename a county's `county` label.** It is part of the upsert key, and renaming it would duplicate every row for that county.

## Development scripts

| Script | Network | Purpose |
|---|---|---|
| `npm run check` | none | `tsc --noEmit` on `src/` (tests are not type-checked) |
| `npm test` | none | 92 `node:test` tests: `test/rules.test.ts`, `test/transfer.test.ts`, `test/exempt.test.ts`, `test/cook.test.ts`, `test/indiana.test.ts` |
| `npm run carry` | none | First Seen carry across a regroup with an abandoned page (synthetic county) |
| `npm run simulate`, `migrate`, `degraded`, `measure` | **live county endpoints** | Full cycle through the SDK handler, first post-deploy replay, degraded-pull behaviour, request/byte measurement. Read-only; they write nothing to Notion. Do not run in CI. |

## Diagrams

Full set in [`docs/diagrams.md`](docs/diagrams.md) (sources: `docs/*.mmd`): [architecture](docs/01_architecture.mmd), [data flow](docs/02_data_flow.mmd), [cycle state and failure paths](docs/03_cycle_state_and_failures.mmd). Agent/contributor notes: [`AGENTS.md`](AGENTS.md).

```mermaid
%% Architecture - ora-county-sales-monitor (derived from code; no prior diagram existed)
flowchart LR
  subgraph SRC["Public county sources (no auth, no retries)"]
    FGIS["Franklin OH ArcGIS Parcel_Features/0<br/>franklin.ts:19"]
    FAUD["Franklin Auditor Tab-Delimited.zip (~121MB)<br/>Range reads: tail + Transfer*.txt<br/>transferFetch.ts"]
    BST["MD MdProperty MapServer/0<br/>baltimore.ts:15"]
    BCO["bcgis Property/MapServer/1 owner join<br/>baltimore.ts:16"]
    PSL["Polk assessor sales CSV<br/>polk.ts:15"]
    PIN["Polk inventory CSV (only if multi-parcel)<br/>polk.ts:16"]
  end
  subgraph WRK["Notion Worker runtime (src/index.ts)"]
    HTTP["http.ts getText / arcgisQuery / parseCsv"]
    PACE["pacer countyGis 4 req/s<br/>index.ts:115"]
    ADP["CountyAdapter.pull x3<br/>counties/*.ts"]
    MEMO["pullMemo in-process 15 min<br/>index.ts:235"]
    RULES["rules.ts rollUp + classify + key"]
    S1["countySalesSync 7d incremental<br/>index.ts:354"]
    S2["countySalesCoverageSync 7d incremental<br/>index.ts:451"]
    ST[("Sync state: seen / carry / cycle")]
  end
  subgraph NTN["Notion managed DBs"]
    DB1[("County Sales Comps (Worker)<br/>key County|Parcel|Date|Price")]
    DB2[("County Sales Coverage (Worker)<br/>key County|State|RunDate")]
  end
  EXT["Monthly digest task + KB comps<br/>OUTSIDE this repo"]
  FGIS --> HTTP
  FAUD --> HTTP
  BST --> HTTP
  BCO --> HTTP
  PSL --> HTTP
  PIN --> HTTP
  HTTP --> PACE --> ADP --> MEMO --> RULES
  RULES --> S1
  RULES --> S2
  S1 <--> ST
  S1 --> DB1
  S2 --> DB2
  DB1 -.read.-> EXT
  DB2 -.read.-> EXT
```
