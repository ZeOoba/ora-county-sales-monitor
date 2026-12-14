/**
 * The weekly job. Drives the same sync engine the Notion Worker ran (src/index.ts, unchanged), with state rebuilt
 * from the databases and writes applied only after every pull is finished. See docs/plans/2026-12-14-github-weekly-job.md.
 */
import worker, { COUNTIES, SEED_VERIFIED, type SyncState } from "../index.js";
import type { SfCache } from "../counties/types.js";
import type { Store } from "./notion.js";
import { COMPS, COVERAGE, plainFromCells, readProps, writeProps, type Cell, type Row, type Schema } from "./values.js";

export interface DataSources {
  comps: string;
  coverage: string;
}
export interface Loaded {
  id: string;
  props: Row;
}
export interface RunOptions {
  dryRun: boolean;
  log?: (line: string) => void;
}

/** More stale rows than this in one run means something is wrong with the grouping, not with the rows. */
const MAX_TRASH = 50;
const RETIRED = /^Pull failed: .*export unavailable:/;

type Change = { type: "upsert"; key: string; properties: Record<string, Cell> } | { type: "delete"; key: string };
type Step = { changes: Change[]; hasMore: boolean; nextUserContext?: unknown };

export async function load(store: Store, dataSource: string, schema: Schema, keyProp: string): Promise<Map<string, Loaded>> {
  const out = new Map<string, Loaded>();
  for (const p of await store.queryAll(dataSource)) {
    const props = readProps(p.properties, schema);
    const key = props[keyProp] as string;
    if (!key) throw new Error(`a row in the database has no ${keyProp}`);
    if (out.has(key)) throw new Error(`duplicate ${keyProp} in the database; resolve it before running`);
    out.set(key, { id: p.id, props });
  }
  return out;
}

/** The engine's sync state, derived from what is already saved. */
export function rebuildState(comps: Loaded[], coverage: Loaded[]): SyncState {
  const seen: Record<string, string> = {};
  const hamilton: SfCache = {};
  for (const { props: p } of comps) {
    const first = p["First Seen"] as string | null;
    if (!first) throw new Error("a comps row has no First Seen date");
    seen[p["Comp Key"] as string] = first;
    if (p.County === "Hamilton" && p["SF Source"] === "footprint" && p["Parcel Count"] === 1 && p["Building SF"]) {
      // Dated by First Seen, not Last Synced: Last Synced moves every week, so the entry would never expire.
      hamilton[p["Parcel ID"] as string] = [p["Building SF"] as number, first];
    }
  }
  const countyBaseline: Record<string, string> = {};
  for (const { props: p } of coverage) {
    if (!["OK", "WARN"].includes(p.Status as string) || !((p.Transactions as number | null) ?? 0)) continue;
    const [county, date] = [p.County as string, p["Run Date"] as string];
    if (!countyBaseline[county] || date < countyBaseline[county]) countyBaseline[county] = date;
  }
  return {
    v: 1,
    seen,
    countyBaseline: { ...countyBaseline, ...SEED_VERIFIED },
    baselineSeeded: true,
    sf: Object.keys(hamilton).length ? { Hamilton: hamilton } : undefined,
  };
}

async function drive(sync: string, start: unknown): Promise<Change[]> {
  const out: Change[] = [];
  let state = start;
  // The engine logs pull errors, which can quote a request; this job's log is public. Coverage keeps the detail.
  const real = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < 1000; i++) {
      const r = (await worker.run(sync, { state }, { concreteOutput: true })) as Step;
      out.push(...r.changes);
      if (!r.hasMore) return out;
      state = r.nextUserContext;
    }
  } finally {
    console.error = real;
  }
  throw new Error(`${sync} did not finish`);
}

export async function runWeekly(store: Store, ds: DataSources, opts: RunOptions) {
  const log = opts.log ?? console.log;
  const comps = await load(store, ds.comps, COMPS, "Comp Key");
  const coverage = await load(store, ds.coverage, COVERAGE, "Coverage Key");
  if (!comps.size) throw new Error("the comps database is empty; run the migration first");
  log(`loaded ${comps.size} comps, ${coverage.size} coverage rows`);

  const state = rebuildState([...comps.values()], [...coverage.values()]);
  const sf = state.sf;
  const compChanges = await drive("countySalesSync", state);
  const covChanges = await drive("countySalesCoverageSync", sf ? { sf } : undefined);

  const planned = { creates: 0, updates: 0, deletes: 0 };
  const perCounty = new Map<string, { ups: { key: string; row: Row }[]; dels: string[] }>();
  for (const c of COUNTIES) perCounty.set(c.county, { ups: [], dels: [] });
  for (const c of compChanges) {
    const slot = perCounty.get(c.key.split("|")[0])!;
    if (c.type === "delete") {
      slot.dels.push(c.key);
      planned.deletes++;
    } else {
      slot.ups.push({ key: c.key, row: plainFromCells(c.properties, COMPS) });
      planned[comps.has(c.key) ? "updates" : "creates"]++;
    }
  }
  log(`planned: ${planned.creates} new, ${planned.updates} refreshed, ${planned.deletes} regrouped away`);
  const tooMany = planned.deletes > MAX_TRASH;
  if (tooMany) log(`refusing to remove ${planned.deletes} rows (limit ${MAX_TRASH}); nothing will be removed`);

  const failed = new Map<string, number>();
  if (!opts.dryRun) {
    for (const [county, { ups, dels }] of perCounty) {
      let bad = 0;
      for (const u of ups) {
        const old = comps.get(u.key);
        const props = writeProps(u.row, COMPS);
        try {
          await (old ? store.update(old.id, props) : store.create(ds.comps, props));
        } catch (e) {
          if (!bad++) log(`${county}: save failed (${e instanceof Error ? e.message : "unknown"})`);
        }
      }
      // Only once every replacement is saved: a stale row left behind is replanned next run, a lost one is not.
      if (!bad && !tooMany) {
        for (const key of dels) {
          try {
            await store.trash(comps.get(key)!.id);
          } catch (e) {
            if (!bad++) log(`${county}: removal failed (${e instanceof Error ? e.message : "unknown"})`);
          }
        }
      }
      if (bad) failed.set(county, bad);
    }
  }

  let ok = !tooMany && !failed.size;
  for (const c of covChanges) {
    if (c.type !== "upsert") continue;
    const row = plainFromCells(c.properties, COVERAGE);
    const county = row.County as string;
    const bad = failed.get(county);
    if (bad) {
      row.Status = "ERROR";
      row.Notes = `${bad} comps row(s) failed to save this run. ${row.Notes}`;
    } else if (row.Status === "ERROR") {
      if (RETIRED.test(row.Notes as string)) row.Status = "SOURCE UNAVAILABLE";
      else ok = false;
    }
    log(`${county}: ${row.Status}, ${row.Transactions ?? 0} transactions`);
    if (opts.dryRun) continue;
    const old = coverage.get(c.key);
    const props = writeProps(row, COVERAGE);
    try {
      await (old ? store.update(old.id, props) : store.create(ds.coverage, props));
    } catch (e) {
      ok = false;
      log(`${county}: coverage save failed (${e instanceof Error ? e.message : "unknown"})`);
    }
  }
  return { ok, planned };
}
