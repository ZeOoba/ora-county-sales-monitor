# County sales on GitHub Actions (design + plan, approved 2026-12-14)

**Why.** Notion now requires a Business plan to run Workers; the workspace is on Plus and the Worker last ran 2026-11-29. The two Worker databases are read-only to everything except the Worker, so the job needs its own two databases.

**Shape.** `src/job/` drives the unchanged sync engine (`worker.run`, as `test/simulate.ts` does) and replaces only the write side.

1. Load both new databases. Rebuild the engine's state from them: `seen` = Comp Key -> First Seen; `countyBaseline` = `SEED_VERIFIED`, else the county's earliest OK/WARN Coverage row with transactions; Hamilton's SF cache = footprint rows (dated by First Seen, so a footprint is looked up again after 180 days).
2. Run both syncs to the end in memory. Nothing is written yet; `dry-run` stops here.
3. Write per county: upserts first, then regroup deletes (moved to Notion's trash, only if every upsert for that county succeeded, at most 50 per run). Then Coverage. A county whose comps failed to save is recorded as ERROR.

**Refusals.** An empty or duplicate-keyed comps database stops the job: it would re-baseline every county. Creates are never retried after a timeout or 5xx (a row could be doubled); the next run repairs the gap.

**Statuses.** As before, plus `SOURCE UNAVAILABLE` (Polk, whose export the county retired). The run exits 1 on any other county error or failed write.

**Logs are public.** Print counts, county names, HTTP status and Notion error codes only. Never row values, Notion error messages or pull error text.

**Migration.** `migrate` copies every row from the Worker databases by key, then compares every field. Safe to repeat. The old databases are never written.

**Workflow.** `weekly.yml`: Mondays 03:17 UTC (Sunday night ET), plus manual `dry-run` / `migrate` / `weekly`. The schedule does nothing until the repository variable `WEEKLY_ENABLED` is `true`. A separate job re-enables the workflow each run, because GitHub switches off schedules after 60 days without repository activity.

**Rollback.** Set `WEEKLY_ENABLED` to `false`. The Worker code still deploys unchanged.
