/**
 * One-time copy of a Worker database into a job database. Idempotent by key; the source is only read. EVERY source row
 * is compared on every run, so a row that was already there but differs is reported. Meaningful until the first weekly
 * run, which refreshes rows and so makes them differ from the old copy.
 */
import { NotionError, type Store } from "./notion.js";
import { load, type RunOptions } from "./weekly.js";
import { COMPS, writeProps, type Row, type Schema } from "./values.js";

const same = (a: Row, b: Row) =>
  Object.keys(a).every((k) => {
    const [x, y] = [a[k], b[k]];
    return Array.isArray(x) && Array.isArray(y) ? [...x].sort().join() === [...y].sort().join() : x === y;
  });

export async function migrate(store: Store, from: string, to: string, schema: Schema, opts: RunOptions) {
  const log = opts.log ?? console.log;
  const keyProp = schema === COMPS ? "Comp Key" : "Coverage Key";
  const source = await load(store, from, schema, keyProp);
  const target = await load(store, to, schema, keyProp);
  const missing = [...source].filter(([k]) => !target.has(k));
  log(`${keyProp}: ${source.size} in the old database, ${target.size} in the new, ${missing.length} to copy`);
  let failed = 0;
  if (!opts.dryRun) {
    for (const [, { props }] of missing) {
      try {
        await store.create(to, writeProps(props, schema));
      } catch (e) {
        if (!failed++) log(`copy failed (${e instanceof NotionError ? e.message : "unexpected error"})`);
      }
    }
    if (failed) log(`${failed} row(s) failed to copy; run the migration again`);
  }
  const after = opts.dryRun ? target : await load(store, to, schema, keyProp);
  let absent = 0;
  let mismatched = 0;
  for (const [k, { props }] of source) {
    const got = after.get(k);
    if (!got) absent++;
    else if (!same(props, got.props)) mismatched++;
  }
  log(`compared ${source.size}: ${absent} missing, ${mismatched} different`);
  return { copied: missing.length - (opts.dryRun ? missing.length : absent), missing: absent, mismatched };
}
