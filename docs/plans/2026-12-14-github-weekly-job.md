# County sales on GitHub Actions (design + plan, approved 2026-12-14)

**Why.** Notion now requires a Business plan to run Workers; the workspace is on Plus and the Worker last ran 2026-11-29. The two Worker databases are read-only to everything except the Worker, so the job needs its own two databases.

**Shape.** `src/job/` drives the unchanged sync engine (`worker.run`, as `test/simulate.ts` does) and replaces only the write side.

1. Load both new databases. Rebuild the engine's state from them: `seen` = Comp Key -> First Seen; `countyBaseline` = `SEED_VERIFIED`, else the county's earliest OK/WARN Coverage row with transactions; Hamilton's footprint cache = the `SF Cache` text on its newest Coverage row (first run only: footprints already on single-parcel comps).
2. Run both syncs to the end in memory, sharing ONE pull per county, so Coverage cannot read OK for a county whose comps failed. Nothing is written yet; `dry-run` stops here.
3. Write per county: upserts first, then regroup deletes (moved to Notion's trash, only if every upsert for that county succeeded, at most 50 per run unless `max_removals` is set after review). Then Coverage. A county whose comps failed to save, or were not all emitted, is ERROR; a degraded pull is WARN with no transaction count, so it is never a baseline. Sales sharing a comp key are merged, last one wins. A row Notion rejects costs only that row. After 5 outage errors in a row (no answer, 429, 5xx) the job waits a minute and tries once more; if Notion is still down it stops saving comps and records Coverage. No comps save starts after 35 minutes and no Coverage save after 50, so a run ends inside GitHub's 60-minute limit. A same-day rerun that saves nothing for a county keeps that day's earlier good Coverage row; one whose saves fail marks it WARN (not ERROR) so the day still counts as a baseline. Both fail the run.

**Refusals.** An empty or duplicate-keyed comps database stops the job: it would re-baseline every county. Creates are never retried after a timeout or 5xx (a row could be doubled); the next run repairs the gap.

**Statuses.** As before. The run exits 1 on any county error or failed write. (Until 2026-12-22 a retired source was reported as `SOURCE UNAVAILABLE` and the run still passed. That exception existed for Polk and was removed when Polk moved to the county GIS: a dead source is now always `ERROR`.)

**Logs are public.** Print counts, county names, HTTP status and Notion error codes only. Never row values, Notion error messages or pull error text. The database IDs are secrets because the runner prints variables.

**Migration.** `migrate` copies every row from the Worker databases by key, then compares every field of every row, on every run. Safe to repeat. `weekly` refuses to run until the repository variable `MIGRATION_VERIFIED` is `true`, and `migrate` refuses after that. The old databases are never written.

**Workflow.** `weekly.yml`: Mondays 03:17 UTC (Sunday night ET), plus manual `dry-run` / `migrate` / `weekly`. The schedule does nothing until the repository variable `WEEKLY_ENABLED` is `true`. A separate job re-enables the workflow each run, because GitHub switches off schedules after 60 days without repository activity.

**Known limit.** A row Notion refuses to save gets its First Seen on the week it finally saves, so a 24 to 30 day old sale can read LATE-POSTED.

**Rollback.** Set `WEEKLY_ENABLED` to `false`. The Worker code still deploys unchanged.
