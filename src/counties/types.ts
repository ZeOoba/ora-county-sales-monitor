import type { ParcelSale } from "../rules.js";
import type { Waiter } from "../http.js";

export interface PullMeta {
  rawCount: number;
  maxSaleDate: string | null;
  maxEntryDate?: string | null;
  notes: string[];
  warn: boolean;
  /** Pull succeeded but is degraded in a way that would corrupt grouping: emit no comps this cycle. */
  skipComps?: boolean;
}

export interface CountyAdapter {
  /** Stable county label — part of the upsert key. Never change once deployed. */
  county: string;
  state: string;
  market: string;
  /** Adapter publishes deed numbers, so a regroup can retire stale rows (planRegroup). */
  deedGroups?: boolean;
  pull(windowStart: string, wait: Waiter): Promise<{ rows: ParcelSale[]; meta: PullMeta }>;
}
