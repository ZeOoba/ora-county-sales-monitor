/** Entry point: `tsx src/job/main.ts <dry-run|migrate-check|migrate|weekly>`. Configuration comes from the environment. */
import { migrate } from "./migrate.js";
import { NotionClient } from "./notion.js";
import { COMPS, COVERAGE } from "./values.js";
import { runWeekly } from "./weekly.js";

const env = (name: string): string => {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
};

async function main(): Promise<boolean> {
  const mode = process.argv[2];
  const store = new NotionClient(env("NOTION_TOKEN"));
  const ds = { comps: env("NOTION_COMPS_DS"), coverage: env("NOTION_COVERAGE_DS") };
  if (mode === "migrate" || mode === "migrate-check") {
    const opts = { dryRun: mode === "migrate-check" };
    const a = await migrate(store, env("NOTION_OLD_COMPS_DS"), ds.comps, COMPS, opts);
    const b = await migrate(store, env("NOTION_OLD_COVERAGE_DS"), ds.coverage, COVERAGE, opts);
    return a.missing + a.mismatched + b.missing + b.mismatched === 0;
  }
  if (mode === "weekly" || mode === "dry-run") {
    // Run before the copy is complete and every missing row would be recreated with today's First Seen.
    if (mode === "weekly" && process.env.MIGRATION_VERIFIED !== "true") throw new Error("MIGRATION_VERIFIED is not true");
    const raw = process.env.MAX_REMOVALS?.trim();
    if (raw && !/^\d{1,4}$/.test(raw)) throw new Error("MAX_REMOVALS must be a whole number");
    return (await runWeekly(store, ds, { dryRun: mode === "dry-run", maxRemovals: raw ? Number(raw) : undefined })).ok;
  }
  throw new Error("usage: main.ts <dry-run|migrate-check|migrate|weekly>");
}

main().then(
  (ok) => {
    process.exitCode = ok ? 0 : 1;
  },
  (e: unknown) => {
    console.log(`stopped: ${e instanceof Error ? e.message : "unknown error"}`);
    process.exitCode = 1;
  },
);
