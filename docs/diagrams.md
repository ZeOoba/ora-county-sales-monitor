# Diagrams

Derived from the code at the commit that introduced them; the `.mmd` files in this directory are the sources. Line references point into `src/`. If code and diagram disagree, the code wins: fix the diagram.

## 1. Architecture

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

## 2. Data flow (county pull to comps row)

```mermaid
%% Data flow per county to comps row. IsValid is never read; Franklin/Baltimore publish no grantor.
flowchart TD
  W["windowStart = today - 365d (rules.ts:17)"] --> FP
  W --> BP
  W --> PP
  subgraph F["Franklin (deedGroups=true)"]
    FP["arcgisQuery CLASSCD like 3% and SALEDATE>=window<br/>last sale only (G7); page 2000"]
    FT["loadFranklinTransfers: newest Tax Accounting folder, zip tail, Range-fetch Transfer*.txt, keep wanted parcels"]
    FE["enrichFranklin: match parcel+date+price<br/>adds ConveyNumber, ParcelCount, Instrument<br/>Seller = INFERRED prior owner"]
    FS["skipComps=true + WARN"]
    FP --> FT --> FE
    FT -.error.-> FS
    FE -.unmatched over max 2 or 10pct, or badLines over 0.5pct.-> FS
  end
  subgraph B["Baltimore Co"]
    BP["arcgisQuery MdProperty BACO, 5 CIUSE codes, TRADATE>=window"]
    BX["drop EXCLASS exempt"]
    BJ["owner join by TAXPIN batches of 100; warn if match under 90pct"]
    BP --> BX --> BJ
  end
  subgraph P["Polk IA"]
    PP["sales CSV, schema-drift check, occupancy filter"]
    PX["drop DOR Government or Exempt"]
    PI["inventory CSV if any gps multi; sum SF; incomplete means SF unknown"]
    PP --> PX --> PI
  end
  FE --> PS
  BJ --> PS
  PI --> PS
  PS["ParcelSale[] normalized (seller 'not published' where absent)"]
  PS --> RU["rollUp: group by deed number else (date,price,buyer); short-bucket fail-closed"]
  RU --> CL["classify: SF cap 150k drop; NONARMS; RATIO-REVIEW if ratio-only; CONTRACT-SALE; ORA-AFFILIATED; SF flags; psf only if clean"]
  CL --> KEY["transactionKey County|Parcel(+n)|Date|Price"]
  CL -.dropped multi-parcel group.-> PR
  KEY --> PR["planRegroup (deed counties): stale keys vs seen; delete rides with anchor upsert; carry First Seen"]
  PR --> UP["compUpsert: First Seen from seen/carry/today; LATE-POSTED if over 30d after baseline"]
  UP --> DB1[("Comps DB")]
  CL --> MB["medianBasis: psf rows minus RATIO-REVIEW"]
  MB --> COV["coverageUpsert: status, counts, median, newest sale/entry"]
  COV --> DB2[("Coverage DB")]
  TC["TIER_C static rows: Warren, Johnson, Platte, Kent"] --> DB2
```

## 3. Cycle state and failure paths

```mermaid
%% Scheduling, execute-chain state machine and failure paths (index.ts:354-487)
flowchart TD
  T["Schedule tick every 7d - two independent syncs"] --> C1["countySalesSync execute chain"]
  T --> C2["countySalesCoverageSync execute chain"]
  C1 --> P1{"countyIdx < 3 ?"}
  P1 -- yes --> PULL["processCounty (memo hit only if same process within 15 min)"]
  PULL -- throws --> LOG["console.error only; county skipped; NO row written; retry = next 7d tick"]
  PULL -- skipComps --> LOG2["emit nothing for county (Franklin degraded)"]
  PULL -- ok --> PLAN["page 0 and deedGroups: planRegroup, stash pending deletes in cycle state"]
  PLAN --> EMIT["emit slice of 100 upserts; deletes ride with anchor upsert"]
  EMIT -- more pages --> P1
  EMIT -- done --> P1
  LOG --> P1
  LOG2 --> P1
  P1 -- no --> CLOSE["prune seen/carry to window - 30d; baselineDate set once; hasMore=false"]
  C2 --> P2{"idx < 3 ?"}
  P2 -- yes --> CPULL["processCounty again (usually a SECOND full pull; separate execution)"]
  CPULL -- ok --> COK["row OK or WARN"]
  CPULL -- throws --> CERR["row ERROR (msg cut to 1900 chars)"]
  COK --> P2
  CERR --> P2
  P2 -- no --> TIERC["emit 4 static NO PUBLIC SALE PRICE rows; end"]
  NOTE["Gap: comps failure is log-only. Coverage re-pulls independently so its status can disagree with comps. No retry or backoff anywhere."]
  LOG -.-> NOTE
```
