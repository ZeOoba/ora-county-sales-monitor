import type { ParcelSale } from "../rules.js";
import type { Waiter } from "../http.js";

/** Parcel id -> [building SF (0 = looked up, no clean footprint), ISO date resolved]. Kept in sync state per county. */
export type SfCache = Record<string, [number, string]>;

/** Optional per-pull inputs from the sync (state that outlives one execute chain). */
export interface PullContext {
  sfCache?: SfCache;
  /** `Source` text of the county's saved comps that have a price (GitHub job only). Polk skips those deeds. */
  pricedSources?: string[];
}

export interface PullMeta {
  rawCount: number;
  maxSaleDate: string | null;
  maxEntryDate?: string | null;
  notes: string[];
  warn: boolean;
  /** Pull succeeded but is degraded in a way that would corrupt grouping: emit no comps this cycle. */
  skipComps?: boolean;
  /** Full SF cache after this pull (reused + newly resolved entries for parcels still in scope). Replaces the stored one. */
  sfCache?: SfCache;
}

export interface CountyAdapter {
  /** Stable county label — part of the upsert key. Never change once deployed. */
  county: string;
  state: string;
  market: string;
  /** Adapter publishes deed numbers, so a regroup can retire stale rows (planRegroup). */
  deedGroups?: boolean;
  /** ISO date the adapter moved to its present source. Coverage rows before it never count as the county's baseline. */
  sourceSince?: string;
  pull(windowStart: string, wait: Waiter, ctx?: PullContext): Promise<{ rows: ParcelSale[]; meta: PullMeta }>;
}
