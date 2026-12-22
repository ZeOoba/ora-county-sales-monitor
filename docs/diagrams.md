# Diagrams

The `.mmd` files in this folder are the sources, and the blocks below are copies. If the code and a diagram disagree, the code wins: fix the diagram in both places and update its `diagram-verified` date.

**Colour key:** purple trigger · blue code in this repo · green data or good result · grey external · amber check or warning · red dropped or failed.

- [1. Architecture](#1-architecture)
- [2. Weekly run](#2-weekly-run)
- [3. From county record to comp](#3-from-county-record-to-comp)
- [4. Statuses and failures](#4-statuses-and-failures)

## 1. Architecture

Source: [`01_architecture.mmd`](01_architecture.mmd). The job supplies state and does the writing; the engine decides what each row says.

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

## 2. Weekly run

Source: [`04_weekly_run.mmd`](04_weekly_run.mmd). Nothing is saved until every county has been pulled.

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

## 3. From county record to comp

Source: [`02_data_flow.mmd`](02_data_flow.mmd). Franklin OH, Hamilton OH and Baltimore County MD screen government or exempt parties in their adapters.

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

## 4. Statuses and failures

Source: [`03_cycle_state_and_failures.mmd`](03_cycle_state_and_failures.mmd). This decides each county's coverage status, and whether the run passes. On a same-day rerun, a failed county that was saved earlier that day shows `WARN`, but the run still fails.

```mermaid
flowchart TB
    P{"County pull"}:::gate
    P -->|"source retired"| UNAV["SOURCE UNAVAILABLE<br/>run can still pass"]:::ext
    P -->|degraded| SKIP["WARN<br/>no comps saved"]:::gate
    P -->|complete| SAVE{"All rows saved, removals<br/>within the limit?"}:::gate
    P -->|failed| ERR["ERROR<br/>run fails"]:::stop
    SAVE -->|no| ERR
    SAVE -->|yes| NOTE{"Adapter raised<br/>a warning?"}:::gate
    NOTE -->|yes| WARN["WARN<br/>comps saved"]:::gate
    NOTE -->|no| OK["OK"]:::store

    classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
    classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
    classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
    classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
```
<!-- diagram-verified: 2026-12-22 -->
