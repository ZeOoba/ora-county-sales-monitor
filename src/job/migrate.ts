/** One-time copy of a Worker database into a job database. Idempotent by key; the source is only read. */
import type { Store } from "./notion.js";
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
  if (opts.dryRun) return { copied: 0, missing: missing.length, mismatched: 0 };
  let failed = 0;
  for (const [, { props }] of missing) {
    try {
      await store.create(to, writeProps(props, schema));
    } catch {
      failed++;
    }
  }
  if (failed) log(`${failed} row(s) failed to copy; run the migration again`);
  const after = await load(store, to, schema, keyProp);
  let absent = 0;
  let mismatched = 0;
  for (const [k] of missing) {
    const got = after.get(k);
    if (!got) absent++;
    else if (!same(source.get(k)!.props, got.props)) mismatched++;
  }
  log(`copied ${missing.length - absent}, still missing ${absent}, different after copy ${mismatched}`);
  return { copied: missing.length - absent, missing: absent, mismatched };
}
