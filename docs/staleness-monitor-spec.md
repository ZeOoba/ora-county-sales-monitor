# Spec (DRAFT, NOT REGISTERED): county coverage staleness monitor

Status: draft for Gabriel. Do not register until approved (register via the supervised
`create_scheduled_task` on the CC/MCP fleet, never by editing registry JSON).
Written 2026-10-13 (architecture-review remediation W3 step 4).

## Purpose

The Worker runs on a 7-day schedule inside Notion, outside the ORA scheduled-task fleet, so nothing
alerts when a county stops advancing. `ora-county-sales-monitor` (monthly, 15th) only READS the
databases and emails a digest; it does not judge freshness. This task does.

## Source of truth

Notion database "County Sales Coverage (Worker)", one row per county per cycle. Fields used:
`County`, `State`, `Run Date`, `Status` (OK / WARN / ERROR / NO PUBLIC SALE PRICE),
`Newest Sale Date`, `Newest Entry Date`, `Transactions`, `Notes`.
Read-only. Never writes the Worker databases (the Worker owns them).

## Checks, per county, using the newest coverage row by `Run Date`

Blank fields: an `ERROR` row carries no `Newest Sale Date` or `Transactions` (`coverageUpsert` passes
only notes, `src/index.ts:473-476`). Checks 3 and 4 therefore read the newest NON-ERROR row for those
fields; checks 1 and 2 read the newest row of any status.

1. **Worker alive:** newest `Run Date` older than 10 days (cycle is 7d) -> ALERT "Worker not running".
2. **Status:** `ERROR` on the newest row -> ALERT; two consecutive `ERROR` -> escalate in subject.
3. **Sale-date staleness:** `today - Newest Sale Date` exceeds the county's lag allowance:

| County | Allowance | Basis |
|---|---|---|
| Baltimore Co MD | **150 days** [PROPOSED, confirm] | README: `TRADATE` lags recording by 4+ months; an expected lag must never alarm |
| Franklin OH | **45 days** [PROPOSED, confirm] | README: Transfer file lags the GIS layer ~1 month |
| Polk IA | **45 days** [PROPOSED, confirm] | County GIS deed table since 2026-12-22, normally days old; the adapter itself warns at 45 days countywide |

The three allowances are proposals, not facts from the repo: Gabriel/Cowork should confirm them
against the last 6 months of coverage rows before this is registered (the task's first run should
print the observed distribution instead of alerting, to calibrate).

4. **Silent collapse:** newest `Transactions` < 50% of the median of the prior 4 cycles for that county
   -> WARN (a count regression with fresh dates still means something broke; README says judge
   regressions by `Newest Sale Date`, so this is WARN, not ALERT).

NO PUBLIC SALE PRICE rows (Tier C lines) are skipped.

## Output

Silent when all clear. On any ALERT/WARN: ONE email to ggoldberg@oxfordra.net ONLY via
`_shared/send-via-outlook.ps1` (retry once on non-zero exit, then flag loudly, do not halt).
Subject: `[ACTION] county sales stale - <date> -- <county list>`. Body: per county, newest Run Date,
Newest Sale Date, allowance, days over. Same double-fire guard and pre-send Sent-Items probe as
`ora-prepush-gate-sweep`.

## Cadence and pause-awareness

Weekly, Wednesday 10:30 ET (clear of the 05:00-09:30 pileup). The Worker's cycle has no fixed weekday:
its syncs use the interval `schedule: "7d"` (`src/index.ts:359`, `:454`), so cycle start drifts with
deploys and manual triggers. Do not assume this runs "after" a cycle; check 1 (newest `Run Date`) is what
ties the monitor to the Worker's actual cadence.
Pause-aware like `ora-full-gate-weekly`: skip silently when the fleet is paused.
Not claim-bearing (read-only). Model tag required at registration.

## Known gaps this does not close

- It cannot see a Worker that was disabled in Notion but whose last rows are recent (check 1 covers
  it after 10 days).
- The monthly digest -> KB comps handoff is unproven end to end (separate gap, tracked in OI-260 text).
