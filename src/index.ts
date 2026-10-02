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
import { franklin } from "./counties/franklin.js";
import { polk } from "./counties/polk.js";
import type { CountyAdapter, PullMeta } from "./counties/types.js";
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

export const COUNTIES: CountyAdapter[] = [franklin, baltimore, polk];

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
      "SF Source": Schema.select(opt(["in-layer", "CAMA extract", "CAMA extract (summed)", "none"])),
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
}
export interface SyncState {
  v: 1;
  /** Date of the first completed baseline cycle. Rows first seen on it are never LATE-POSTED. */
  baselineDate?: string;
  /** comp key → first-seen date. Pruned to the lookback window at cycle end. */
  seen: Record<string, string>;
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

/**
 * Deed numbers can prove a grouping the old buyer-name inference got wrong (singles that were one deed, a
 * group that was really two, a group that grew). The comp key encodes the grouping, so a regroup would leave
 * the old row behind next to the new ones. Per sale bucket (county + date + price): any key already in `seen`
 * that this cycle no longer emits, and whose lead parcel is a member of what it now emits (or of a group that
 * is now out of scope), is the same sale under a stale grouping. It is deleted, and EVERY new key in the bucket
 * inherits the earliest First Seen, so the regroup is never mistaken for a late-posted deed. A row that merely
 * left the feed (parcel re-sold on another date, last-sale overwrite) has no member in the bucket and is
 * history: never touched. Mutates `seen`; returns the keys to delete.
 */
export function planRegroup(county: string, txns: Transaction[], dropped: DroppedGroup[], seen: Record<string, string>): string[] {
  const bucket = (date: string, price: number | null) => `${date}|${price ?? "null"}`;
  const buckets = new Map<string, { newKeys: Set<string>; members: Set<string> }>();
  const slot = (b: string) => {
    let s = buckets.get(b);
    if (!s) buckets.set(b, (s = { newKeys: new Set(), members: new Set() }));
    return s;
  };
  for (const t of txns) {
    const s = slot(bucket(t.saleDate, t.price));
    s.newKeys.add(transactionKey(county, t));
    for (const m of t.memberParcels ?? [t.parcelId]) s.members.add(m);
  }
  for (const d of dropped) for (const m of d.members) slot(bucket(d.saleDate, d.price)).members.add(m);

  const oldByBucket = new Map<string, string[]>();
  for (const k of Object.keys(seen)) {
    const p = k.split("|");
    if (p.length !== 4 || p[0] !== county) continue;
    const b = `${p[2]}|${p[3]}`;
    oldByBucket.set(b, [...(oldByBucket.get(b) ?? []), k]);
  }

  const deletes: string[] = [];
  for (const [b, s] of buckets) {
    const stale = (oldByBucket.get(b) ?? []).filter(
      (k) => !s.newKeys.has(k) && s.members.has(k.split("|")[1].split("+")[0]),
    );
    if (!stale.length) continue;
    const carry = stale.map((k) => seen[k]).sort()[0];
    for (const nk of s.newKeys) if (!(nk in seen)) seen[nk] = carry;
    for (const k of stale) {
      delete seen[k];
      deletes.push(k);
    }
  }
  return deletes;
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
): Promise<CountyPull> {
  const memoKey = `${c.county}|${windowStart}`;
  const hit = pullMemo.get(memoKey);
  if (hit && Date.now() - hit.at < PULL_TTL_MS) return hit.p;
  const p = (async () => {
    const { rows, meta } = await c.pull(windowStart, waiter);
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

function compUpsert(c: CountyAdapter, t: Transaction, st: SyncState, today: string) {
  const key = transactionKey(c.county, t);
  const firstSeen = st.seen[key] ?? today;
  st.seen[key] = firstSeen;
  const postBaseline = !!st.baselineDate && firstSeen > st.baselineDate;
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
    const today = st.cycle?.date ?? new Date().toISOString().slice(0, 10);
    const cyc: CycleState = st.cycle ?? { date: today, countyIdx: 0, page: 0 };
    const windowStart = isoDaysAgo(today, LOOKBACK_DAYS);
    const changes: (ReturnType<typeof compUpsert> | { type: "delete"; key: string })[] = [];

    if (cyc.countyIdx < COUNTIES.length) {
      const c = COUNTIES[cyc.countyIdx];
      let next: CycleState;
      try {
        const { txns, meta, dropped } = await processCounty(c, windowStart, wait);
        if (meta.skipComps) {
          // Degraded pull (e.g. deed data unavailable): grouping would silently revert to the inference and
          // re-create rows the deed numbers already retired. Emit nothing for this county; coverage shows WARN.
          console.error(`[${c.county}] degraded pull - comps not emitted this cycle`);
          return {
            changes,
            hasMore: true,
            nextState: { ...st, cycle: { ...cyc, countyIdx: cyc.countyIdx + 1, page: 0 } },
          };
        }
        if (cyc.page === 0 && c.deedGroups) {
          for (const key of planRegroup(c.county, txns, dropped, st.seen)) changes.push({ type: "delete", key });
        }
        const slice = txns.slice(cyc.page * PAGE, (cyc.page + 1) * PAGE);
        for (const t of slice) changes.push(compUpsert(c, t, st, today));
        const done = (cyc.page + 1) * PAGE >= txns.length;
        next = done ? { ...cyc, countyIdx: cyc.countyIdx + 1, page: 0 } : { ...cyc, page: cyc.page + 1 };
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
    return {
      changes,
      hasMore: false,
      nextState: { v: 1, baselineDate: st.baselineDate ?? today, seen } satisfies SyncState,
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
    const p = prev as { date: string; idx: number } | undefined;
    const today = p?.date ?? new Date().toISOString().slice(0, 10);
    const idx = p?.idx ?? 0;
    const windowStart = isoDaysAgo(today, LOOKBACK_DAYS);

    if (idx < COUNTIES.length) {
      const c = COUNTIES[idx];
      let change;
      try {
        const { txns, meta } = await processCounty(c, windowStart, wait);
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
      return { changes: [change], hasMore: true, nextState: { date: today, idx: idx + 1 } };
    }
    return {
      changes: TIER_C.map((t) =>
        coverageUpsert(t.county, t.state, today, windowStart, "NO PUBLIC SALE PRICE", { notes: t.reason }),
      ),
      hasMore: false,
      nextState: undefined,
    };
  },
});
