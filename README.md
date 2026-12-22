# ORA County Sales Monitor

**A weekly job that collects recorded industrial sales from public county records and keeps them in two Notion databases.**

[![CI](https://github.com/ZeOoba/ora-county-sales-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeOoba/ora-county-sales-monitor/actions/workflows/ci.yml)
[![Weekly county sales](https://github.com/ZeOoba/ora-county-sales-monitor/actions/workflows/weekly.yml/badge.svg)](https://github.com/ZeOoba/ora-county-sales-monitor/actions/workflows/weekly.yml)

It implements the pull, filter and format stages of the `county-sales-monitor` skill for industrial buildings under 150,000 SF.

> [!IMPORTANT]
> **This repository and its run logs are public.** The job prints counts, county names, statuses and error codes only. Never print a row value, a Notion error message or pull error text, and never commit a token or database ID.

> [!WARNING]
> **Merging to `main` changes the live job.** The next scheduled run uses whatever is on `main`.

## Contents

- [At a glance](#at-a-glance)
- [Architecture](#architecture)
- [How a weekly run works](#how-a-weekly-run-works)
- [From county record to comp](#from-county-record-to-comp)
- [County coverage](#county-coverage)
- [Rules and flags](#rules-and-flags)
- [Statuses and failures](#statuses-and-failures)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Operations](#operations)
- [Known limits](#known-limits)
- [Further reading](#further-reading)

## At a glance

| | |
|---|---|
| Schedule | Mondays 03:17 UTC, in [`weekly.yml`](.github/workflows/weekly.yml), while the repository variable `WEEKLY_ENABLED` is `true` |
| Window | Trailing 365 days, pulled again in full on every run |
| Output | A comps database (one row per sale) and a coverage database (one row per county per run) |
| Runtime | Node 22 or later, TypeScript run with `tsx`, on a GitHub-hosted runner |
| Tests | `npm test`: offline, no county or Notion calls |

## Architecture

```mermaid
flowchart TB
    T(["GitHub Actions<br/>Mondays, or by hand"]):::actor --> RUN["src/job/weekly.ts<br/>load, drive, save"]:::code
    RUN -->|"runs both syncs"| IDX["src/index.ts<br/>sync engine"]:::code
    RUN -->|"reads and saves"| NC["src/job/notion.ts<br/>Notion client"]:::code
    IDX --> RULES["src/rules.ts<br/>grouping and flags"]:::code
    IDX --> ADP["src/counties/<br/>source adapters"]:::code
    ADP --> SRC["Public county<br/>sources"]:::ext
    NC <--> COMPS[("Comps<br/>row per sale")]:::store
    NC <--> COV[("Coverage<br/>row per county")]:::store
    COMPS -.-> DIG["Readers outside<br/>this repo"]:::ext
    COV -.-> DIG

    classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
```
<!-- diagram-verified: 2026-12-22 -->

**Colour key:** purple trigger · blue code in this repo · green data · grey external.

The job in `src/job/` drives a sync engine that was first written for a hosted Notion Worker, which is why `src/index.ts` still uses the `@notionhq/workers` library. The engine decides what each row should say. The job rebuilds the engine's memory from the two databases and does all the writing itself.

Every county is pulled before anything is saved, and both syncs share one pull per county. A coverage row therefore cannot read `OK` for a county whose comps failed.

## How a weekly run works

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub Actions
    participant J as weekly.ts
    participant E as Sync engine
    participant C as County sources
    participant N as Notion

    GH->>J: mode weekly or dry-run
    J->>N: read every comps and coverage row
    J->>J: rebuild first-seen dates, baselines, SF cache
    J->>E: run comps sync, then coverage sync
    loop each county, pulled once
        E->>C: request the trailing 365 days
        C-->>E: sales, or an error
    end
    E-->>J: planned saves and removals
    alt dry-run
        J-->>GH: print the plan, write nothing
    else weekly
        loop each county
            J->>N: save every sale
            J->>N: remove regrouped rows if every save worked
        end
        J->>N: save coverage rows
        J-->>GH: exit 0, or exit 1 on failure
    end
```
<!-- diagram-verified: 2026-12-22 -->

- **State lives in the databases.** First-seen dates, county baselines and the Hamilton OH building-size cache are rebuilt from saved rows, plus a reviewed list of baseline dates in the code. An empty comps database, or a duplicate key in either one, stops the job.
- **Regrouping is the only thing that removes rows.** When deed data shows that rows were grouped wrongly, the old row goes to Notion's trash after its replacement is saved. More than 50 removals in one run is refused unless someone sets `max_removals` after review.
- **Outages are contained.** After five Notion outage errors in a row the job waits, tries once more, then stops saving comps and still tries to record coverage.

## From county record to comp

```mermaid
flowchart TB
    PULL["Adapter pull<br/>trailing 365 days"]:::code --> ROLL["rollUp<br/>parcels into one sale"]:::code
    PULL -.->|"government or exempt,<br/>where screened"| OUT1["Excluded"]:::stop
    ROLL --> CAP{"150,000 SF<br/>or more?"}:::gate
    CAP -->|yes| OUT2["Out of scope"]:::stop
    CAP -->|"no, or SF unknown"| CLS["classify<br/>set flags"]:::code
    CLS --> CLEAN{"Price and SF real,<br/>no blocking flag?"}:::gate
    CLEAN -->|yes| PSF["Compute price per SF"]:::code
    CLEAN -->|no| BLANK["Leave price per SF blank"]:::code
    PSF --> COMPS[("Comps<br/>saved by upsert key")]:::store
    BLANK --> COMPS
    PSF -->|"except RATIO-REVIEW"| MED["County median"]:::code
    MED --> COV[("Coverage")]:::store

    classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
```
<!-- diagram-verified: 2026-12-22 -->

**Colour key:** blue code · green data · amber check · red dropped.

Suspect sales are flagged, not dropped. Price per SF is blank unless the price and the building size are both real and the sale carries none of `NONARMS`, `CONTRACT-SALE` or `SF-INCOMPLETE`. It is never zero and never estimated.

## County coverage

| County | Source | Building size | Notes |
|---|---|---|---|
| Franklin OH | County parcel layer, plus the Auditor's transfer file | Published | Seller is an inferred prior owner |
| Hamilton OH | CAGIS parcel layer | Building footprint, joined by location | Seller is an inferred prior owner |
| Baltimore County MD | Statewide property layer, plus county owner names | Published | No seller published; sale dates lag by 4 months or more |
| Cook IL | Assessor open data | Published by valuation group | Buyer and seller published; sale dates lag by about 3 months |
| Marion, Hamilton, Boone, Hendricks, Johnson, Hancock IN | One statewide sales-disclosure file | Not published | Only sales with a disclosed price are kept |
| Polk IA | County GIS: Auditor deed table, plus assessor parcel points | Published | **No sale prices.** Recorded transfers only; every row is `NONARMS` with a blank price |

Warren OH, Johnson KS, Platte MO and Kent MI publish no usable sale prices. Each still gets a `NO PUBLIC SALE PRICE` coverage row on every run, so the gap stays visible.

## Rules and flags

The rules come from the `county-sales-monitor` skill. Change the skill first, then [`src/rules.ts`](src/rules.ts).

| Flag | Set when |
|---|---|
| `NONARMS` | Price is missing or under $25,000, a published seller shares a name stem with the buyer, or the county marks the sale as non-market |
| `RATIO-REVIEW` | Price is outside 0.5 to 4.0 times assessed value and the sale is not `NONARMS`. Any price per SF is shown but left out of the county median |
| `CONTRACT-SALE` | The recorded instrument is a contract |
| `MULTI-PARCEL` | Several parcels sold together, proven by a deed number or a county parcel list |
| `MULTI-PARCEL-INFERRED` | Several parcels grouped by matching date and price, not proven by a deed number |
| `LATE-POSTED` | First seen more than 30 days after the sale date, and after the county's baseline run |
| `ORA-AFFILIATED` | The buyer or a published seller matches the firm's own entity names |
| `SF-UNPUBLISHED` | No building size is available for the sale |
| `SF-INCOMPLETE` | Some parcels in the sale have no known size, so no total is given |

> [!CAUTION]
> Never rename a county's `county` label and never change the `transactionKey` format. Both are part of the upsert key (`County|Parcel|SaleDate|Price`), so a change duplicates every row for that county.

## Statuses and failures

```mermaid
flowchart TB
    P{"County pull"}:::gate
    P -->|degraded| SKIP["WARN<br/>no comps saved"]:::gate
    P -->|complete| SAVE{"All rows saved, removals<br/>within the limit?"}:::gate
    P -->|"failed, or source dead"| ERR["ERROR<br/>run fails"]:::stop
    SAVE -->|no| ERR
    SAVE -->|yes| NOTE{"Adapter raised<br/>a warning?"}:::gate
    NOTE -->|yes| WARN["WARN<br/>comps saved"]:::gate
    NOTE -->|no| OK["OK"]:::store

    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
```
<!-- diagram-verified: 2026-12-22 -->

**Colour key:** green good · amber check or warning · red failed.

A failed pull never stops the other counties, and that county's existing rows stay as they were. A source that is retired, redirected or empty is a failed pull, never a zero-sales result. The run exits with an error if any county ends in `ERROR` or any save fails, and the next run repairs the gap. A same-day rerun that saves nothing for a county keeps the good coverage row from earlier that day. If a county that was saved earlier that day fails on a rerun, its row shows `WARN` instead of `ERROR`, but the run still fails.

To finish inside GitHub's 60-minute job limit, the run starts no new comps save after 35 minutes and no new coverage save after 50.

## Repository layout

```text
.github/workflows/
  weekly.yml         scheduled job, manual modes, schedule keepalive
  ci.yml             type check, lint, tests
src/
  job/               weekly job: modes, Notion client, database schemas, one-time migration
  index.ts           sync engine: comps sync, coverage sync, regroup plan, baselines
  rules.ts           grouping, flags, price per SF, upsert key (pure functions)
  counties/          source adapters, plus the government-owner filter
  http.ts            HTTP, ArcGIS, Socrata and CSV helpers
  transfer*.ts       Franklin OH transfer file: range reads, parsing, deed matching
  sdf.ts             Indiana sales-disclosure file parser
test/                offline tests, plus scripts that call live county endpoints
docs/                diagrams, design notes and plans
```

`.agents/`, `.claude/skills/` and `.examples/` are vendored SDK material. Do not edit them.

## Getting started

Requires Node 22 or later and npm 10.9.2 or later.

```bash
npm ci
npm run check    # type check src/
npm run lint
npm test         # offline
```

| Script | Network | Purpose |
|---|---|---|
| `npm run job -- <mode>` | County sources and Notion | Run the job; see the modes below |
| `npm run carry` | None | Check that first-seen dates survive a regroup |
| `npm run simulate` | Live county sources | Full cycle through the engine; writes nothing to Notion |
| `npm run migrate`, `degraded`, `measure` | Live county sources | Replay, degraded-pull, and Franklin run-time, memory and match-rate checks; write nothing to Notion |

`npm run migrate` is a test script. It is not the job's `migrate` mode. Do not run the live scripts in CI.

## Operations

Start a run by hand from the Actions tab (**Weekly county sales**, then **Run workflow**).

| Mode | Writes | Purpose |
|---|---|---|
| `dry-run` (default) | Nothing | Pull every county and print the plan |
| `weekly` | Both databases | The normal run; refused unless `MIGRATION_VERIFIED` is `true` |
| `migrate-check` | Nothing | Compare the retired Worker databases with the current ones |
| `migrate` | Both databases | One-time copy, already done; refused while `MIGRATION_VERIFIED` is `true` |

| Setting | Kind | Purpose |
|---|---|---|
| `NOTION_TOKEN` | Secret | Notion access |
| `NOTION_COMPS_DS`, `NOTION_COVERAGE_DS` | Secrets | The two databases the job writes |
| `NOTION_OLD_COMPS_DS`, `NOTION_OLD_COVERAGE_DS` | Secrets | Read by the migration modes only |
| `WEEKLY_ENABLED` | Variable | Set to `false` to pause the schedule |
| `MIGRATION_VERIFIED` | Variable | Unlocks `weekly` and locks `migrate` |

The job sends no email. A separate task outside this repo reads the databases.

## Known limits

**All counties.** A failed county pull is not repeated inside a run, so the next run is the retry. A row that Notion refuses to save gets its first-seen date in the week it finally saves, which can make a recent sale read `LATE-POSTED`.

<details>
<summary><b>Limits by county</b></summary>

- **Franklin OH**
  - The layer holds only the last sale of each parcel, so a parcel that sold twice in the window appears once.
  - The transfer file runs about a month behind. If it is unavailable, or too many sales fail to match, comps are skipped for that run and coverage shows `WARN`.
  - Government owners are screened by name, on a best-effort basis (`src/counties/exempt.ts`).
- **Hamilton OH**
  - The layer holds only the last sale of each parcel, and government owners are screened the same way as Franklin.
  - Building size is a footprint, not gross floor area, so price per SF is an upper bound for multi-story buildings.
  - Size stays blank if any building crosses a lot line. Lookups are cached for 180 days.
- **Baltimore County MD**
  - Judge freshness by `Newest Sale Date` on the coverage row, not by row count.
  - The county's conveyance code is stored as published and is not used as a flag.
- **Cook IL**
  - Building size appears only when every building on the deed is valued and every valuation group lies wholly inside the deed.
  - The assessed value column holds the Assessor's market value.
  - Government buyers are not screened beyond the building-class filter.
- **Polk IA**
  - No public source has sale prices since the assessor retired its exports in November 2026, so the price and price per SF are always blank. `NONARMS` on a Polk row means "price unknown", not "proven non-market".
  - The sale date is the recording date, the buyer is the current holder of record, and no seller is published.
  - The county keeps only the last deed and last contract of each parcel, so a parcel deeded twice in the window appears once.
  - Deeds already saved with a price from the retired export are matched by book and page and not repeated.
  - The county's own text for its occupancy codes is wrong on this layer. The adapter uses a checked code list instead.
  - Coverage shows `WARN` when nothing has been recorded countywide for 45 days.
- **Indiana counties**
  - A filer can withhold the price. Withheld sales are counted in the coverage notes and never saved as comps.
  - Coverage shows `WARN` when a county's newest filing is more than 45 days old, when filing lines are malformed, or when the current year's file is missing.
- **Counties added after the first run** (Cook, Hamilton OH and the Indiana counties)
  - Rows that left the window before per-county baselines arrived in late November 2026 can keep a wrong `LATE-POSTED` flag.

</details>

## Further reading

- [`docs/diagrams.md`](docs/diagrams.md): every diagram on this page, with links to its source file
- [`docs/plans/2026-12-14-github-weekly-job.md`](docs/plans/2026-12-14-github-weekly-job.md): why the job left Notion Workers, and its design
- [`AGENTS.md`](AGENTS.md): code-level notes for contributors and agents
- [`docs/staleness-monitor-spec.md`](docs/staleness-monitor-spec.md) and [`docs/pull-sharing-design.md`](docs/pull-sharing-design.md): earlier design notes
