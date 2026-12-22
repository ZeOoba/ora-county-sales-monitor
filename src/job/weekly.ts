/**
 * The weekly job. Drives the same sync engine the Notion Worker ran (src/index.ts, unchanged), with state rebuilt
 * from the databases and writes applied only after every pull is finished. See docs/plans/2026-12-14-github-weekly-job.md.
 */
import worker, { COUNTIES, SEED_VERIFIED, type SyncState } from "../index.js";
import type { CountyAdapter, PullMeta, SfCache } from "../counties/types.js";
import { JobError } from "./errors.js";
import { NotionError, sleep, type Store } from "./notion.js";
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
  /** Reviewed override of MAX_TRASH for one run. */
  maxRemovals?: number;
  log?: (line: string) => void;
  /** How long to wait out a Notion outage before the last try. */
  pauseMs?: number;
}

/** More stale rows than this in one run means something is wrong with the grouping, not with the rows. */
const MAX_TRASH = 50;
/** After this many outage errors in a row, wait once; if Notion is still down, stop so Coverage can still be recorded. */
const GIVE_UP = 5;
const PAUSE_MS = 60_000;
/** Minutes into the run after which no new comps save, then no new Coverage save, is started: GitHub kills it at 60. */
const COMPS_DEADLINE_MS = 35 * 60_000;
const COVERAGE_DEADLINE_MS = 50 * 60_000;

type Change = { type: "upsert"; key: string; properties: Record<string, Cell> } | { type: "delete"; key: string };
type Step = { changes: Change[]; hasMore: boolean; nextUserContext?: unknown };

export async function load(store: Store, dataSource: string, schema: Schema, keyProp: string): Promise<Map<string, Loaded>> {
  const out = new Map<string, Loaded>();
  for (const p of await store.queryAll(dataSource, keyProp)) {
    const props = readProps(p.properties, schema);
    const key = props[keyProp] as string;
    if (!key) {
      // The empty row Notion adds when someone clicks "New" is harmless; a row with content but no key is not.
      if (Object.values(props).every((v) => v === null || v === "" || (Array.isArray(v) && !v.length))) continue;
      throw new JobError(`a row in the database has no ${keyProp}`);
    }
    if (out.has(key)) throw new JobError(`duplicate ${keyProp} in the database; resolve it before running`);
    out.set(key, { id: p.id, props });
  }
  return out;
}

/** The cache is only a speed-up, so an unreadable one is skipped, never fatal (and never quoted in an error). */
function parseCache(text: string): SfCache | null {
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
    const good = Object.values(v).every(
      (e) => Array.isArray(e) && e.length === 2 && Number.isFinite(e[0]) && typeof e[1] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e[1]),
    );
    return good ? (v as SfCache) : null;
  } catch {
    return null;
  }
}

/** The engine's sync state, derived from what is already saved. */
export function rebuildState(comps: Loaded[], coverage: Loaded[]): SyncState {
  const seen: Record<string, string> = {};
  // Until a run has saved the cache itself, start from the footprints already on single-parcel comps.
  let hamilton: SfCache = {};
  for (const { props: p } of comps) {
    const first = p["First Seen"] as string | null;
    if (!first) throw new JobError("a comps row has no First Seen date");
    seen[p["Comp Key"] as string] = first;
    if (p.County === "Hamilton" && p["SF Source"] === "footprint" && p["Parcel Count"] === 1 && p["Building SF"]) {
      // Dated by First Seen, not Last Synced: Last Synced moves every week, so the entry would never expire.
      hamilton[p["Parcel ID"] as string] = [p["Building SF"] as number, first];
    }
  }
  const cached = coverage
    .filter(({ props: p }) => p.County === "Hamilton" && p["SF Cache"])
    .sort((a, b) => String(b.props["Run Date"]).localeCompare(String(a.props["Run Date"])));
  for (const { props: p } of cached) {
    const c = parseCache(p["SF Cache"] as string);
    if (!c) continue;
    hamilton = c;
    break;
  }
  const countyBaseline: Record<string, string> = {};
  for (const { props: p } of coverage) {
    if (!["OK", "WARN"].includes(p.Status as string) || !((p.Transactions as number | null) ?? 0)) continue;
    const [county, date] = [p.County as string, p["Run Date"] as string];
    // A county that moved to a new source starts a new backlog: runs on the old source are not its baseline.
    if (date < (COUNTIES.find((c) => c.county === county)?.sourceSince ?? "")) continue;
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

/**
 * One pull per county per run, shared by both syncs: without this the Coverage sync pulls a failed (or expired)
 * county again and can record OK for a county whose comps were never saved.
 */
async function withSharedPulls<T>(comps: Loaded[], run: (outcome: Map<string, PullMeta>) => Promise<T>): Promise<T> {
  const originals = COUNTIES.map((c) => c.pull);
  const outcome = new Map<string, PullMeta>();
  COUNTIES.forEach((c, i) => {
    let once: ReturnType<CountyAdapter["pull"]> | undefined;
    c.pull = (windowStart, wait, ctx) => {
      const pricedSources = comps
        .filter(({ props: p }) => p.County === c.county && p["Sale Price"] !== null)
        .map(({ props: p }) => p.Source as string);
      once ??= originals[i].call(c, windowStart, wait, { ...ctx, pricedSources }).then((r) => {
        outcome.set(c.county, r.meta);
        return r;
      });
      return once;
    };
  });
  try {
    return await run(outcome);
  } finally {
    COUNTIES.forEach((c, i) => {
      c.pull = originals[i];
    });
  }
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
  throw new JobError(`${sync} did not finish`);
}

export async function runWeekly(store: Store, ds: DataSources, opts: RunOptions) {
  const log = opts.log ?? console.log;
  const started = Date.now();
  const comps = await load(store, ds.comps, COMPS, "Comp Key");
  const coverage = await load(store, ds.coverage, COVERAGE, "Coverage Key");
  if (!comps.size) throw new JobError("the comps database is empty; run the migration first");
  log(`loaded ${comps.size} comps, ${coverage.size} coverage rows`);

  const state = rebuildState([...comps.values()], [...coverage.values()]);
  const sf = state.sf;
  const { compChanges, covChanges, outcome } = await withSharedPulls([...comps.values()], async (outcome) => ({
    compChanges: await drive("countySalesSync", state),
    covChanges: await drive("countySalesCoverageSync", sf ? { sf } : undefined),
    outcome,
  }));

  const planned = { creates: 0, updates: 0, deletes: 0 };
  // `ups` is keyed: two deeds can share a comp key (same parcel, date and price), and the Worker merged them, last one wins.
  const perCounty = new Map<string, { ups: Map<string, Row>; emitted: number; dels: string[] }>();
  for (const c of COUNTIES) perCounty.set(c.county, { ups: new Map(), emitted: 0, dels: [] });
  for (const c of compChanges) {
    const slot = perCounty.get(c.key.split("|")[0])!;
    if (c.type === "delete") {
      slot.dels.push(c.key);
      planned.deletes++;
    } else {
      slot.emitted++;
      if (!slot.ups.has(c.key)) planned[comps.has(c.key) ? "updates" : "creates"]++;
      slot.ups.set(c.key, plainFromCells(c.properties, COMPS));
    }
  }
  log(`planned: ${planned.creates} new, ${planned.updates} refreshed, ${planned.deletes} regrouped away`);
  for (const [county, { ups, emitted }] of perCounty) {
    if (emitted > ups.size) log(`${county}: ${emitted - ups.size} sale(s) share a key with another and were merged`);
  }
  const limit = opts.maxRemovals ?? MAX_TRASH;
  const tooMany = planned.deletes > limit;
  if (tooMany) log(`refusing to remove ${planned.deletes} rows (limit ${limit}); nothing will be removed`);

  const failed = new Map<string, number>();
  let streak = 0;
  let paused = false;
  let deadline = started + COMPS_DEADLINE_MS;
  /** True when saved. A row Notion rejects costs only that row; an outage ends the saving after one pause. */
  const attempt = async (county: string, what: string, op: () => Promise<void>): Promise<boolean> => {
    let why = "skipped: Notion is not accepting saves";
    if (Date.now() >= deadline) why = "skipped: out of time";
    else if (streak < GIVE_UP) {
      try {
        await op();
        streak = 0;
        return true;
      } catch (e) {
        why = e instanceof NotionError ? e.message : "unexpected error";
        streak = e instanceof NotionError && e.outage ? streak + 1 : 0;
        if (streak === GIVE_UP && !paused) {
          paused = true;
          streak = GIVE_UP - 1; // one more try after the wait
          await sleep(opts.pauseMs ?? PAUSE_MS);
        }
      }
    }
    if (!failed.has(county)) log(`${county}: ${what} failed (${why})`);
    failed.set(county, (failed.get(county) ?? 0) + 1);
    return false;
  };
  if (!opts.dryRun) {
    for (const [county, { ups, dels }] of perCounty) {
      for (const [key, row] of ups) {
        const old = comps.get(key);
        const props = writeProps(row, COMPS);
        await attempt(county, "save", () => (old ? store.update(old.id, props) : store.create(ds.comps, props)));
      }
      // Only once every replacement is saved: a stale row left behind is replanned next run, a lost one is not.
      if (!failed.has(county) && !tooMany) {
        for (const key of dels) await attempt(county, "removal", () => store.trash(comps.get(key)!.id));
      }
    }
  }

  let ok = !tooMany && !failed.size;
  streak = 0; // Coverage is always attempted: it is where a failure is recorded.
  deadline = started + COVERAGE_DEADLINE_MS;
  for (const c of covChanges) {
    if (c.type !== "upsert") continue;
    const row = plainFromCells(c.properties, COVERAGE);
    const county = row.County as string;
    const bad = failed.get(county);
    const slot = perCounty.get(county);
    const meta = outcome.get(county);
    const error = (why: string) => {
      row.Status = "ERROR";
      row.Notes = `${why} ${row.Notes}`;
      ok = false;
    };
    if (county === "Hamilton" && meta?.sfCache) row["SF Cache"] = JSON.stringify(meta.sfCache);
    if (bad) error(`${bad} comps row(s) failed to save this run.`);
    else if (tooMany && slot?.dels.length) error(`${slot.dels.length} stale row(s) were not removed: over the removal limit.`);
    else if (meta?.skipComps) {
      // Nothing was saved for this county. No transaction count, so this run can never become its baseline.
      if (row.Status === "OK") row.Status = "WARN";
      row.Transactions = null;
      row.Notes = `Degraded pull: no comps saved this run. ${row.Notes}`;
    } else if (slot && meta && row.Status !== "ERROR" && slot.emitted !== row.Transactions) {
      error("Not every sale reached the save step.");
    } else if (row.Status === "ERROR") ok = false; // Any dead source fails the run: a county is never quietly skipped.
    const old = coverage.get(c.key);
    const goodToday = !!old && ["OK", "WARN"].includes(old.props.Status as string) && !!old.props.Transactions;
    // An earlier run today saved this county, so today is still a valid baseline: WARN keeps it, ERROR would erase it.
    if (bad && goodToday) row.Status = "WARN";
    log(`${county}: ${row.Status}, ${row.Transactions ?? 0} transactions`);
    if (opts.dryRun) continue;
    if (goodToday && !bad && !row.Transactions && slot) {
      // A rerun the same day that saved nothing for this county: the earlier run's row is still the true one.
      log(`${county}: kept the row from an earlier run today`);
      continue;
    }
    const props = writeProps(row, COVERAGE);
    failed.delete(county);
    if (!(await attempt(county, "coverage save", () => (old ? store.update(old.id, props) : store.create(ds.coverage, props))))) ok = false;
  }
  return { ok, planned };
}
