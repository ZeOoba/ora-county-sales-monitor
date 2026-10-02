import type { ParcelSale } from "../rules.js";
import type { Waiter } from "../http.js";

export interface PullMeta {
  rawCount: number;
  maxSaleDate: string | null;
  maxEntryDate?: string | null;
  notes: string[];
  warn: boolean;
}

export interface CountyAdapter {
  /** Stable county label — part of the upsert key. Never change once deployed. */
  county: string;
  state: string;
  market: string;
  pull(windowStart: string, wait: Waiter): Promise<{ rows: ParcelSale[]; meta: PullMeta }>;
}
