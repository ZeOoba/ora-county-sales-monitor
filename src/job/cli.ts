/** Modes, gates and configuration for the job; separate from main.ts so they can be tested. */
import { JobError } from "./errors.js";
import { migrate } from "./migrate.js";
import { NotionError, type Store } from "./notion.js";
import { COMPS, COVERAGE } from "./values.js";
import { runWeekly, type RunOptions } from "./weekly.js";

type Env = Record<string, string | undefined>;

export function need(env: Env, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new JobError(`${name} is not set`);
  return v;
}

/** What may be printed about a failure. Any other message could quote a row, a request or a saved value. */
export const describe = (e: unknown): string =>
  e instanceof JobError || e instanceof NotionError ? e.message : "unexpected error";

/** Returns true when the run is good (exit 0). */
export async function cli(mode: string | undefined, env: Env, store: Store, opts: Omit<RunOptions, "dryRun"> = {}): Promise<boolean> {
  const verified = env.MIGRATION_VERIFIED === "true";
  if (mode === "migrate" || mode === "migrate-check") {
    // After weekly runs the old copy holds rows since regrouped away; copying again would bring them back.
    if (mode === "migrate" && verified) throw new JobError("the migration is already verified; not copying again");
    const ds = { comps: need(env, "NOTION_COMPS_DS"), coverage: need(env, "NOTION_COVERAGE_DS") };
    const old = { comps: need(env, "NOTION_OLD_COMPS_DS"), coverage: need(env, "NOTION_OLD_COVERAGE_DS") };
    const o = { ...opts, dryRun: mode === "migrate-check" };
    const a = await migrate(store, old.comps, ds.comps, COMPS, o);
    const b = await migrate(store, old.coverage, ds.coverage, COVERAGE, o);
    return a.missing + a.mismatched + b.missing + b.mismatched === 0;
  }
  if (mode === "weekly" || mode === "dry-run") {
    // Run before the copy is complete and every missing row would be recreated with today's First Seen.
    if (mode === "weekly" && !verified) throw new JobError("MIGRATION_VERIFIED is not true");
    const raw = env.MAX_REMOVALS?.trim();
    if (raw && !/^\d{1,4}$/.test(raw)) throw new JobError("MAX_REMOVALS must be a whole number");
    const ds = { comps: need(env, "NOTION_COMPS_DS"), coverage: need(env, "NOTION_COVERAGE_DS") };
    return (await runWeekly(store, ds, { ...opts, dryRun: mode === "dry-run", maxRemovals: raw ? Number(raw) : undefined })).ok;
  }
  throw new JobError("usage: main.ts <dry-run|migrate-check|migrate|weekly>");
}
