# Design: sharing one county pull between the comps and coverage syncs

Status: DESIGN ONLY, not implemented. Written 2026-10-13 (architecture-review remediation W3 step 3).
Decision owner: Gabriel. Implement only if small and approved.

## Problem

`countySalesSync` and `countySalesCoverageSync` each call `processCounty()` for every county, every
7-day cycle (`src/index.ts`). The 15-minute `pullMemo` (`src/index.ts:235`) is in-process only, so it
helps only if both syncs' executes land in the same process, which is not guaranteed. Consequences:

1. Franklin's ~121 MB auditor zip is range-read once per sync, so twice per cycle.
2. The two syncs can disagree for a cycle: a transient failure in one pull and not the other
   (README "Known limits").
3. A comps-pull throw is only `console.error` (`src/index.ts:416`); the Coverage row comes from the
   coverage sync's own, separate pull.

## Constraint that rules out the obvious fix

A Worker sync writes to exactly one database (`worker.sync(..., { database })`). The comps sync cannot
write a Coverage row, and the coverage computation cannot be "folded into the comps execute chain"
without either (a) merging the two databases into one with a `Row Type` column, or (b) a cross-sync
channel. The repo's own sync guide describes two syncs sharing ONE database, never one sync writing
two. No cross-sync state read is documented. [UNVERIFIED beyond the docs read; test with
`ntn workers sync state get` on both keys before relying on this.]

## Options

| # | Option | Removes 2nd Franklin pull | Removes comps/coverage disagreement | Cost / risk |
|---|---|---|---|---|
| A | Persist pulled rows in the comps sync's state; coverage reads them | No (coverage cannot read comps state) | No | Not viable on documented platform behaviour |
| B | Persist pulled rows in the SAME sync's state across its own executes | Only within one sync, which already memoizes in-process | No | Adds state size risk for no gain |
| C | Merge both databases into one (`Row Type` = Comp / Coverage), one sync | Yes | Yes | Schema change; breaks the external monthly digest and KB-comps readers (outside this repo); re-baseline of first-seen dates |
| D | Keep two syncs; make the 2nd pull cheap (cache the Franklin Transfer zip tail/index keyed by the auditor folder date) | Mostly | No | Needs a persistence place; state size unknown (below) |
| E | Do nothing structural; accept one extra pull per week and treat disagreement as a monitoring problem | No | No, but detected | Cheapest; pairs with the staleness monitor spec |

## Platform limits (checked 2026-10-13)

Source: Notion Workers Limits page (https://developers.notion.com/workers/reference/limits) and Syncs
guide (https://developers.notion.com/workers/guides/syncs).

- Documented: sync runs 600/hour, 60/minute burst; database writes 1,000,000/hour, 25,000/minute burst.
- NOT documented: state size, execute duration/timeout, memory, per-execute `changes` size.

So any design that persists pulled rows in state rests on an unpublished limit. Do not guess it.

## What to measure before deciding anything

1. Serialized size of one county's `processCounty()` output (txns) per county: extend `test/measure.ts`
   (read-only, already exercises the Franklin pull) to print `JSON.stringify(txns).length`.
2. Whether the two syncs' executes share a process on the hosted runtime (log `process.pid`/start time
   in both executes for one real cycle).
3. Franklin zip: confirm range-read bytes actually transferred (not 121 MB) with the existing measure
   script's runtime output, so the real cost of the 2nd pull is a number, not an assumption.

## Recommendation

E now, plus the staleness monitor (docs/staleness-monitor-spec.md), then decide on C only if the
measurements show the second Franklin pull is a real cost or the disagreement recurs. C is the only
option that fixes both problems and it is a contract change for the digest, which is Gabriel's call.

## Retry/backoff (proposal only, NOT implemented, needs a yes)

Rate-limit math from what is verifiable: all county requests go through
`worker.pacer("countyGis", { allowedRequests: 4, intervalMs: 1000 })` (`src/index.ts:115`), i.e. a hard
ceiling of 4 requests per second, so a retry cannot exceed that rate by construction; it costs
wall-clock time, not rate-limit headroom. The pacer is SHARED by both syncs and "the server apportions
the budget evenly across all syncs that use it" (`.agents/INSTRUCTIONS.md:166`), so while both are
active each gets about 2 req/s, not 4. Size any retry/backoff wall-clock against ~2 req/s per sync.
(The comment at `src/index.ts:114`, "one budget shared by every request in the cycle", misses this.) The added load of a retry is
(requests per county pull) x (re-attempts), and requests-per-pull is NOT recorded anywhere in the repo.
Measure it first (count paced calls per county in `test/measure.ts`), then size the re-attempt cap and
backoff so a worst-case retry stays well inside the unknown per-execute duration limit above.
