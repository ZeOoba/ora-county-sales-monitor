/**
 * ORA county-sales-monitor — Notion Worker (Tier A: Franklin OH, Baltimore Co MD, Polk IA).
 *
 * Implements the pull + filter + format stages of the county-sales-monitor skill (v0.5) as a hosted
 * Notion sync, so the comp feed no longer depends on the Desktop app being open. The monthly
 * digest email is NOT part of this worker (Workers have no Outlook path); it reads these databases.
 *
 * Cycle shape (one cycle per schedule tick, incremental mode, never deletes):
 *   for each county: pull the trailing LOOKBACK_DAYS window → roll up → classify →
 *   emit ≤ PAGE comps per execute → emit one coverage row for that county.
 *   then emit Tier C coverage rows ("no public sale price").
 * Re-pulling the full 12-month window every cycle is what catches late-posted deeds (G1);
 * upserts are idempotent on the comp key.
 */
import { Worker } from "@notionhq/workers";
import * as Builder from "@notionhq/workers/builder";
import * as Schema from "@notionhq/workers/schema";
import { baltimore } from "./counties/baltimore.js";
import { cook } from "./counties/cook.js";
import { hamilton } from "./counties/hamilton.js";
import { indianaCounties } from "./counties/indiana.js";
import { franklin } from "./counties/franklin.js";
import { polk } from "./counties/polk.js";
import type { CountyAdapter, PullContext, PullMeta, SfCache } from "./counties/types.js";
import {
  ALL_FLAGS,
  LATE_DAYS,
  LOOKBACK_DAYS,
  classify,
  daysBetween,
  isoDaysAgo,
  rollUp,
  transactionKey,
  type Transaction,
} from "./rules.js";

const worker = new Worker();
export default worker;

export const COUNTIES: CountyAdapter[] = [franklin, baltimore, polk, cook, ...indianaCounties, hamilton];

/** Tier C — structurally no public sale price. Printed every cycle (skill: never silently omit). */
const TIER_C: { county: string; state: string; market: string; reason: string }[] = [
  { county: "Warren", state: "OH", market: "Cincinnati OH", reason: "No public values, SF, or sales." },
  { county: "Johnson", state: "KS", market: "Kansas City", reason: "Kansas is a non-disclosure state — permanent." },
  { county: "Platte", state: "MO", market: "Kansas City", reason: "Missouri is a non-disclosure state — permanent." },
  { county: "Kent", state: "MI", market: "Grand Rapids MI", reason: "No public sales; Ottawa ECF study is annual only." },
];

const PAGE = 100;

const opt = (names: string[]) => names.map((name) => ({ name }));
const countyOptions = opt([...COUNTIES.map((c) => c.county), ...TIER_C.map((c) => c.county)]);
const stateOptions = opt([...new Set([...COUNTIES.map((c) => c.state), ...TIER_C.map((c) => c.state)])]);
const marketOptions = opt([...new Set([...COUNTIES.map((c) => c.market), ...TIER_C.map((c) => c.market)])]);

const comps = worker.database("countySalesComps", {
  type: "managed",
  initialTitle: "County Sales Comps (Worker)",
  primaryKeyProperty: "Comp Key",
  schema: {
    properties: {
      "Property Address": Schema.title(),
      "Comp Key": Schema.richText(),
      County: Schema.select(countyOptions),
      State: Schema.select(stateOptions),
      Market: Schema.select(marketOptions),
      "Parcel ID": Schema.richText(),
      "Sale Date": Schema.date(),
      "Sale Price": Schema.number("dollar"),
      "Building SF": Schema.number("number_with_commas"),
      "SF Source": Schema.select(opt(["in-layer", "CAMA extract", "CAMA extract (summed)", "footprint", "none"])),
      "Price PSF": Schema.number("dollar"),
      Buyer: Schema.richText(),
      Seller: Schema.richText(),
      "Use Code": Schema.richText(),
      "Use Description": Schema.richText(),
      "Validity Code": Schema.richText(),
      "Convey Number": Schema.richText(),
      "Instrument Type": Schema.richText(),
      "Assessed Value": Schema.number("dollar"),
      "Parcel Count": Schema.number(),
      Flags: Schema.multiSelect(opt(ALL_FLAGS)),
      Source: Schema.richText(),
      "First Seen": Schema.date(),
      "Days to First Seen": Schema.number(),
      "Last Synced": Schema.date(),
    },
  },
});

const coverage = worker.database("countySalesCoverage", {
  type: "managed",
  initialTitle: "County Sales Coverage (Worker)",
  primaryKeyProperty: "Coverage Key",
  schema: {
    properties: {
      Name: Schema.title(),
      "Coverage Key": Schema.richText(),
      County: Schema.select(countyOptions),
      State: Schema.select(stateOptions),
      "Run Date": Schema.date(),
      "Window Start": Schema.date(),
      Status: Schema.select(opt(["OK", "WARN", "ERROR", "NO PUBLIC SALE PRICE"])),
      "Raw Rows": Schema.number(),
      Transactions: Schema.number(),
      "Clean $/SF Rows": Schema.number(),
      "NONARMS Rows": Schema.number(),
      "Median PSF": Schema.number("dollar"),
      "Newest Sale Date": Schema.date(),
      "Newest Entry Date": Schema.date(),
      Notes: Schema.richText(),
    },
  },
});

// Public county servers — be polite. One budget shared by every request in the cycle.
const countyApi = worker.pacer("countyGis", { allowedRequests: 4, intervalMs: 1000 });
const wait = () => countyApi.wait();

interface CycleState {
  date: string; // cycle run date (UTC)
  countyIdx: number;
  page: number;
  /** Regroup deletes waiting for the upsert of their replacement key. */
  pending?: Record<string, string[]>;
}
export interface SyncState {
  v: 1;
  /**
   * Date of the sync's first completed cycle. Kept for history only: LATE-POSTED is judged per county
   * against `countyBaseline` (a county appended later, or one that failed on this cycle, has a later one).
   */
  baselineDate?: string;
  /**
   * county -> date of that county's first cycle that emitted comps. Rows first seen on or before it are its
   * backlog and are never LATE-POSTED. Absent: the county has not completed an emitting cycle yet.
   */
  countyBaseline?: Record<string, string>;
  /** Set once `countyBaseline` has been seeded from pre-existing `seen` state (see seedCountyBaselines). */
  baselineSeeded?: true;
  /** comp key → first-seen date. Pruned to the lookback window at cycle end. */
  seen: Record<string, string>;
  /**
   * Regroup carry: new comp key -> First Seen inherited from a retired key, kept until the row is actually
   * upserted (a county left mid-way by a failed page must not lose it). Pruned with the window.
   */
  carry?: Record<string, string>;
  /** Per-county parcel SF cache (county label -> SfCache). Replaced from each pull's meta; survives cycle end. */
  sf?: Record<string, SfCache>;
  cycle?: CycleState;
}

const n = (v: number | null | undefined) => (v === null || v === undefined ? [] : Builder.number(v));
const d = (v: string | null | undefined) => (v ? Builder.date(v) : []);
const rt = (v: string) => Builder.richText(v || "");

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 100) / 100;
}

/**
 * Rows that feed the coverage median / "Clean $/SF Rows". RATIO-REVIEW rows carry a $/SF on the row
 * but stay out of the median until a human validates them; reviewN is surfaced in Coverage Notes.
 */
export function medianBasis(txns: Transaction[]): { clean: Transaction[]; reviewN: number } {
  const withPsf = txns.filter((t) => t.pricePsf !== null);
  const clean = withPsf.filter((t) => !t.flags.includes("RATIO-REVIEW"));
  return { clean, reviewN: withPsf.length - clean.length };
}

/** A multi-parcel sale that classify() put out of scope: its members still retire stale rows (see planRegroup). */
export interface DroppedGroup {
  saleDate: string;
  price: number | null;
  members: string[];
}

/** One regrouped sale: stale keys to delete, where to delete them from, and who inherits First Seen. */
export interface RegroupPlan {
  stale: string[];
  /** Smallest replacement key: the delete is emitted in the same execute that upserts it. null = none (out of scope). */
  anchor: string | null;
  carry: string;
  carryTo: string[];
}

/**
 * Deed numbers can prove a grouping the old buyer-name inference got wrong (singles that were one deed, a
 * group that was really two, a group that grew). The comp key encodes the grouping, so a regroup leaves the
 * old row behind next to the new ones. Per sale bucket (county + date + price): a key already in `seen` that
 * this cycle no longer emits, and whose lead parcel is a member of what it now emits (or of a group that is
 * now out of scope), is the same sale under a stale grouping. A row that merely left the feed (parcel re-sold
 * on another date, last-sale overwrite) has no member in the bucket and is history: never touched.
 *
 * First Seen carry: a stale SINGLE carries only to new keys sharing its parcel. A stale GROUP key's other
 * members are unknown (legacy keys carry no membership), so it carries to every new key in the bucket.
 *
 * Pure: `seen` is not mutated. The caller applies a delete (and drops it from `seen`) only when it emits the
 * anchor upsert, so a failed or shifted page can never strand a delete ahead of its replacement.
 */
export function planRegroup(county: string, txns: Transaction[], dropped: DroppedGroup[], seen: Record<string, string>): RegroupPlan[] {
  const bucket = (date: string, price: number | null) => `${date}|${price ?? "null"}`;
  type Slot = { newKeys: Map<string, string[]>; members: Set<string> };
  const buckets = new Map<string, Slot>();
  const slot = (b: string) => {
    let s = buckets.get(b);
    if (!s) buckets.set(b, (s = { newKeys: new Map(), members: new Set() }));
    return s;
  };
  for (const t of txns) {
    const s = slot(bucket(t.saleDate, t.price));
    const members = t.memberParcels ?? [t.parcelId];
    s.newKeys.set(transactionKey(county, t), members);
    for (const m of members) s.members.add(m);
  }
  for (const d of dropped) for (const m of d.members) slot(bucket(d.saleDate, d.price)).members.add(m);

  const oldByBucket = new Map<string, string[]>();
  for (const k of Object.keys(seen)) {
    const p = k.split("|");
    if (p.length !== 4 || p[0] !== county) continue;
    const b = `${p[2]}|${p[3]}`;
    oldByBucket.set(b, [...(oldByBucket.get(b) ?? []), k]);
  }

  const lead = (k: string) => k.split("|")[1].split("+")[0];
  const plans: RegroupPlan[] = [];
  for (const [b, s] of buckets) {
    const stale = (oldByBucket.get(b) ?? []).filter((k) => !s.newKeys.has(k) && s.members.has(lead(k)));
    if (!stale.length) continue;
    const carry = stale.map((k) => seen[k]).sort()[0];
    const staleLeads = new Set(stale.map(lead));
    const hasGroupKey = stale.some((k) => k.split("|")[1].includes("+"));
    const carryTo = [...s.newKeys]
      .filter(([nk, members]) => !(nk in seen) && (hasGroupKey || members.some((m) => staleLeads.has(m))))
      .map(([nk]) => nk)
      .sort();
    const anchor = [...s.newKeys.keys()].sort()[0] ?? null;
    plans.push({ stale: stale.sort(), anchor, carry, carryTo });
  }
  return plans;
}

// A cycle calls processCounty up to three times per county (comps pages + coverage). Executes that share a
// process reuse one pull; a fresh process simply pulls again. Keyed by window start, so it never crosses days.
const PULL_TTL_MS = 15 * 60_000;
type CountyPull = { txns: Transaction[]; meta: PullMeta; dropped: DroppedGroup[] };
const pullMemo = new Map<string, { at: number; p: Promise<CountyPull> }>();

/** Pull + process one county. Pure apart from the network; exported for the local harness. */
export async function processCounty(
  c: CountyAdapter,
  windowStart: string,
  waiter: () => Promise<void>,
  ctx?: PullContext,
): Promise<CountyPull> {
  const memoKey = `${c.county}|${windowStart}`;
  const hit = pullMemo.get(memoKey);
  if (hit && Date.now() - hit.at < PULL_TTL_MS) return hit.p;
  const p = (async () => {
    const { rows, meta } = await c.pull(windowStart, waiter, ctx);
    const txns: Transaction[] = [];
    const dropped: DroppedGroup[] = [];
    for (const r of rollUp(rows)) {
      const t = classify(r);
      if (t) txns.push(t);
      else if (r.parcelCount > 1) dropped.push({ saleDate: r.saleDate, price: r.price, members: r.memberParcels ?? [r.parcelId] });
    }
    txns.sort((a, b) => transactionKey(c.county, a).localeCompare(transactionKey(c.county, b)));
    return { txns, meta, dropped };
  })();
  pullMemo.set(memoKey, { at: Date.now(), p });
  p.catch(() => pullMemo.delete(memoKey)); // never cache a failure
  return p;
}

/**
 * A county's LATE-POSTED baseline: the date of its first cycle that completed and emitted comps. null: no such
 * cycle yet, so the cycle now running is its baseline (no flags). Audit 2026-11-23: one global baseline
 * stamped the whole backlog of every county added later (or failed on the first cycle) LATE-POSTED.
 */
export function countyBaselineOf(st: SyncState, county: string): string | null {
  return st.countyBaseline?.[county] ?? null;
}

/**
 * The deploy gate for the one-time seed, as data: county -> the date of a cycle verified (against the Coverage
 * database) to have COMPLETED with comps for that county. `seen` alone cannot tell a completed cycle from a
 * partial one, so a derived seed date is trusted only when it equals the reviewed date here.
 *
 * Verified 2026-11-27 from live state (no cycle in progress) + Coverage rows: 2026-10-02 OK for Baltimore County
 * (38), Franklin (169), Polk (64); 2026-11-14 OK/WARN with comps for Cook (256), Boone IN (13), Hamilton IN (9),
 * Hancock IN (1, WARN), Marion IN (11). Hamilton: the 11-14 Coverage row is ERROR (its own pull failed) but the
 * comps sync wrote 194 keys that day, not page-aligned, against 193 transactions on the 11-15 Coverage rerun, so
 * its comps cycle completed. Inert once `baselineSeeded` is set.
 *
 * Polk was removed 2026-12-22 when its source changed: a reviewed date here outranks Coverage, and the old one would
 * flag the new source's whole backlog LATE-POSTED. Its baseline is now its first run on the new source (`sourceSince`).
 */
export const SEED_VERIFIED: Record<string, string> = {
  "Baltimore County": "2026-10-02",
  Franklin: "2026-10-02",
  Cook: "2026-11-14",
  Hamilton: "2026-11-14",
  "Boone IN": "2026-11-14",
  "Hamilton IN": "2026-11-14",
  "Hancock IN": "2026-11-14",
  "Marion IN": "2026-11-14",
};

/**
 * One-time seed for state written before per-county baselines existed. A county with keys gets its reviewed date
 * from `verified`: that is a cycle known to have completed, so it is right whether the derived date (earliest
 * First Seen) is earlier (keys left by a partial cycle before it: backlog, never LATE-POSTED) or later (its
 * cohort pruned since review). A mismatch is logged. A county with keys but NO reviewed date is refused: it stays
 * unseeded and its next fully emitted cycle pins its baseline. That cost is PERMANENT for its existing rows: any
 * row first seen before the re-baseline date is never LATE-POSTED again (until pruned), so keep the map complete.
 * Deferred while a cycle is in progress (a deploy that lands mid-cycle): seeding then could pin a partial cycle,
 * so it waits for the next cycle's first execute. During that deferred cycle every county's baseline is null, so
 * existing LATE-POSTED flags are cleared for one cycle and restored by the next. Returns the refused counties.
 */
export function seedCountyBaselines(st: SyncState, verified: Record<string, string> = SEED_VERIFIED): string[] {
  if (st.baselineSeeded) return [];
  if (st.cycle && (st.cycle.countyIdx > 0 || st.cycle.page > 0)) return [];
  const derived: Record<string, string> = {};
  for (const [k, v] of Object.entries(st.seen)) {
    const bar = k.indexOf("|");
    if (bar < 1) continue;
    const county = k.slice(0, bar);
    if (st.countyBaseline?.[county]) continue;
    if (!derived[county] || v < derived[county]) derived[county] = v;
  }
  const seeded: Record<string, string> = { ...st.countyBaseline };
  const refused: string[] = [];
  for (const [county, date] of Object.entries(derived)) {
    const ok = verified[county];
    if (!ok) {
      refused.push(county);
      continue;
    }
    if (ok !== date) console.error(`[baseline] ${county}: derived ${date} differs from reviewed ${ok}; seeding the reviewed date`);
    seeded[county] = ok;
  }
  if (refused.length) {
    console.error(
      `[baseline] seed refused (no reviewed date) for ${refused.map((c) => `${c} (derived ${derived[c]})`).join(", ")}: ` +
        "each re-baselines on its next fully emitted cycle; its existing rows lose LATE-POSTED permanently",
    );
  }
  st.countyBaseline = Object.keys(seeded).length ? seeded : undefined;
  st.baselineSeeded = true;
  return refused;
}

function compUpsert(c: CountyAdapter, t: Transaction, st: SyncState, today: string, baseline: string | null) {
  const key = transactionKey(c.county, t);
  const firstSeen = st.seen[key] ?? st.carry?.[key] ?? today;
  if (st.carry) delete st.carry[key];
  st.seen[key] = firstSeen;
  const postBaseline = baseline !== null && firstSeen > baseline;
  const lag = postBaseline ? daysBetween(t.saleDate, firstSeen) : null;
  const flags = [...t.flags];
  if (lag !== null && lag > LATE_DAYS) flags.push("LATE-POSTED");
  const parcels = t.memberParcels && t.memberParcels.length > 1 ? t.memberParcels.join(", ") : t.parcelId;
  return {
    type: "upsert" as const,
    key,
    properties: {
      "Property Address": Builder.title(t.address),
      "Comp Key": rt(key),
      County: Builder.select(c.county),
      State: Builder.select(c.state),
      Market: Builder.select(c.market),
      "Parcel ID": rt(parcels),
      "Sale Date": Builder.date(t.saleDate),
      "Sale Price": n(t.price),
      "Building SF": n(t.bldgSf),
      "SF Source": Builder.select(t.sfSource),
      "Price PSF": n(t.pricePsf),
      Buyer: rt(t.buyer),
      Seller: rt(t.seller),
      "Use Code": rt(t.useCode),
      "Use Description": rt(t.useDescription),
      "Validity Code": rt(t.validityCode),
      "Convey Number": rt(t.conveyNumber ?? ""),
      "Instrument Type": rt(t.instrument),
      "Assessed Value": n(t.assessed),
      "Parcel Count": Builder.number(t.parcelCount),
      Flags: ALL_FLAGS.filter((f) => flags.includes(f)).length
        ? Builder.multiSelect(...ALL_FLAGS.filter((f) => flags.includes(f)))
        : [],
      Source: rt(t.source),
      "First Seen": Builder.date(firstSeen),
      "Days to First Seen": n(lag),
      "Last Synced": Builder.date(today),
    },
    upstreamUpdatedAt: `${today}T00:00:00Z`,
  };
}

function coverageUpsert(
  county: string,
  state: string,
  today: string,
  windowStart: string,
  status: "OK" | "WARN" | "ERROR" | "NO PUBLIC SALE PRICE",
  stats: {
    raw?: number;
    txns?: Transaction[];
    maxSale?: string | null;
    maxEntry?: string | null;
    notes: string;
  },
) {
  const key = `${county}|${state}|${today}`;
  const txns = stats.txns;
  const { clean, reviewN } = txns ? medianBasis(txns) : { clean: [], reviewN: 0 };
  const notes = reviewN
    ? `${stats.notes} ${reviewN} RATIO-REVIEW row(s) show $/SF but are excluded from the median.`.trim()
    : stats.notes;
  return {
    type: "upsert" as const,
    key,
    properties: {
      Name: Builder.title(`${county} ${state} — ${today}`),
      "Coverage Key": rt(key),
      County: Builder.select(county),
      State: Builder.select(state),
      "Run Date": Builder.date(today),
      "Window Start": Builder.date(windowStart),
      Status: Builder.select(status),
      "Raw Rows": n(stats.raw),
      Transactions: n(txns?.length),
      "Clean $/SF Rows": txns ? Builder.number(clean.length) : [],
      "NONARMS Rows": txns ? Builder.number(txns.filter((t) => t.flags.includes("NONARMS")).length) : [],
      "Median PSF": n(median(clean.map((t) => t.pricePsf!))),
      "Newest Sale Date": d(stats.maxSale),
      "Newest Entry Date": d(stats.maxEntry),
      Notes: rt(notes),
    },
  };
}

worker.sync("countySalesSync", {
  database: comps,
  mode: "incremental",
  // Weekly. The ratified digest cadence is monthly; the store refreshes faster so the digest always
  // reads current rows. 7d is the platform maximum interval.
  schedule: "7d",
  execute: async (prev) => {
    const st: SyncState = (prev as SyncState | undefined)?.v === 1 ? (prev as SyncState) : { v: 1, seen: {} };
    seedCountyBaselines(st);
    const today = st.cycle?.date ?? new Date().toISOString().slice(0, 10);
    const cyc: CycleState = st.cycle ?? { date: today, countyIdx: 0, page: 0 };
    const windowStart = isoDaysAgo(today, LOOKBACK_DAYS);
    const changes: (ReturnType<typeof compUpsert> | { type: "delete"; key: string })[] = [];

    if (cyc.countyIdx < COUNTIES.length) {
      const c = COUNTIES[cyc.countyIdx];
      let next: CycleState;
      // Read before this execute writes any key: on a county's first emitting cycle it is null (no flags).
      const baseline = countyBaselineOf(st, c.county);
      try {
        const { txns, meta, dropped } = await processCounty(c, windowStart, wait, { sfCache: st.sf?.[c.county] });
        if (meta.sfCache) st.sf = { ...(st.sf ?? {}), [c.county]: meta.sfCache };
        if (meta.skipComps) {
          // Degraded pull (e.g. deed data unavailable): grouping would silently revert to the inference and
          // re-create rows the deed numbers already retired. Emit nothing for this county; coverage shows WARN.
          console.error(`[${c.county}] degraded pull - comps not emitted this cycle`);
          return {
            changes,
            hasMore: true,
            nextState: { ...st, cycle: { date: cyc.date, countyIdx: cyc.countyIdx + 1, page: 0 } },
          };
        }
        if (cyc.page === 0 && c.deedGroups) {
          // Plan once per county. Stale keys stay in `seen` (they still exist in Notion) until their delete is
          // emitted: with the replacement's upsert, or right now when there is no replacement (out of scope).
          st.carry ??= {};
          cyc.pending = {};
          for (const plan of planRegroup(c.county, txns, dropped, st.seen)) {
            for (const nk of plan.carryTo) st.carry[nk] ??= plan.carry;
            if (plan.anchor === null) {
              for (const key of plan.stale) {
                changes.push({ type: "delete", key });
                delete st.seen[key];
              }
            } else cyc.pending[plan.anchor] = [...(cyc.pending[plan.anchor] ?? []), ...plan.stale];
          }
        }
        const slice = txns.slice(cyc.page * PAGE, (cyc.page + 1) * PAGE);
        for (const t of slice) {
          const key = transactionKey(c.county, t);
          for (const stale of cyc.pending?.[key] ?? []) {
            changes.push({ type: "delete", key: stale });
            delete st.seen[stale];
          }
          if (cyc.pending) delete cyc.pending[key];
          changes.push(compUpsert(c, t, st, today, baseline));
        }
        const done = (cyc.page + 1) * PAGE >= txns.length;
        if (done && txns.length > 0 && st.baselineSeeded && !st.countyBaseline?.[c.county]) {
          // The county's whole window was emitted: this cycle is its baseline. Pinned only here, so a cycle that
          // throws on a later page, is degraded (skipComps) or returns nothing never becomes the baseline.
          // Never before the seed has run: a deferred (mid-cycle deploy) cycle must not pre-empt a verified seed.
          st.countyBaseline = { ...st.countyBaseline, [c.county]: today };
        }
        // Anything still pending at the end of the county (replacement never emitted) is simply replanned next
        // cycle: its stale keys are still in `seen`.
        next = done
          ? { date: cyc.date, countyIdx: cyc.countyIdx + 1, page: 0 }
          : { ...cyc, page: cyc.page + 1 };
      } catch (err) {
        // The county is skipped for this cycle; countySalesCoverageSync records the failure as ERROR.
        // Existing rows are untouched (incremental mode never deletes).
        console.error(`[${c.county}] pull failed: ${err instanceof Error ? err.message : String(err)}`);
        next = { ...cyc, countyIdx: cyc.countyIdx + 1, page: 0 };
      }
      return { changes, hasMore: true, nextState: { ...st, cycle: next } };
    }

    // Close the cycle: prune first-seen state to the window.
    const pruneBefore = isoDaysAgo(windowStart, LATE_DAYS);
    const seen: Record<string, string> = {};
    for (const [k, v] of Object.entries(st.seen)) {
      const saleDate = k.split("|")[2] ?? "";
      if (saleDate >= pruneBefore) seen[k] = v;
    }
    const carry: Record<string, string> = {};
    for (const [k, v] of Object.entries(st.carry ?? {})) {
      if ((k.split("|")[2] ?? "") >= pruneBefore) carry[k] = v;
    }
    return {
      changes,
      hasMore: false,
      nextState: {
        v: 1,
        baselineDate: st.baselineDate ?? today,
        countyBaseline: st.countyBaseline,
        // Carried, never stamped: a seed deferred by a mid-cycle deploy is still owed at the next cycle start.
        baselineSeeded: st.baselineSeeded,
        seen,
        carry: Object.keys(carry).length ? carry : undefined,
        sf: st.sf && Object.keys(st.sf).length ? st.sf : undefined,
      } satisfies SyncState,
    };
  },
});

/**
 * Per-county coverage line every cycle — including counties that returned nothing, failed, or
 * structurally cannot return a sale price (skill §Coverage: never silently omit). Separate sync so a
 * failed county is recorded as ERROR rather than vanishing. One execute per county.
 */
worker.sync("countySalesCoverageSync", {
  database: coverage,
  mode: "incremental",
  schedule: "7d",
  execute: async (prev) => {
    const p = prev as { date?: string; idx?: number; sf?: Record<string, SfCache> } | undefined;
    const today = p?.date ?? new Date().toISOString().slice(0, 10);
    const idx = p?.idx ?? 0;
    let sf: Record<string, SfCache> = p?.sf ?? {};
    const windowStart = isoDaysAgo(today, LOOKBACK_DAYS);

    if (idx < COUNTIES.length) {
      const c = COUNTIES[idx];
      let change;
      try {
        const { txns, meta } = await processCounty(c, windowStart, wait, { sfCache: sf[c.county] });
        if (meta.sfCache) sf = { ...sf, [c.county]: meta.sfCache };
        change = coverageUpsert(c.county, c.state, today, windowStart, meta.warn ? "WARN" : "OK", {
          raw: meta.rawCount,
          txns,
          maxSale: meta.maxSaleDate,
          maxEntry: meta.maxEntryDate,
          notes: meta.notes.join(" "),
        });
      } catch (err) {
        change = coverageUpsert(c.county, c.state, today, windowStart, "ERROR", {
          notes: `Pull failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1900),
        });
      }
      return { changes: [change], hasMore: true, nextState: { date: today, idx: idx + 1, sf } };
    }
    return {
      changes: TIER_C.map((t) =>
        coverageUpsert(t.county, t.state, today, windowStart, "NO PUBLIC SALE PRICE", { notes: t.reason }),
      ),
      hasMore: false,
      // Only the SF cache outlives the cycle (no date/idx, so the next run starts a fresh cycle).
      nextState: Object.keys(sf).length ? { sf } : undefined,
    };
  },
});
