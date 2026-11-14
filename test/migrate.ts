/**
 * First post-deploy cycle replay through the REAL sync handler (live county data, nothing written to Notion).
 * Prior state = the Franklin keys the previously deployed (deed-number-less) grouping produces for TODAY's live feed,
 * all first seen 2026-10-02. Expectations are DERIVED from the live feed (old keys minus new keys), never hard-coded,
 * so the replay stays valid as county data moves. If the live window holds no regrouped deed the replay says so and
 * only the generic assertions run.
 * Asserts: deletes ride with their replacement upsert (or go out immediately when there is none), deleted keys
 * leave the persisted state, no key is both upserted and deleted, regrouped rows keep the carried First Seen
 * and are not flagged LATE-POSTED, and rows that merely left the feed are untouched.
 * Usage: npx tsx test/migrate.ts
 */
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { franklin } from "../src/counties/franklin.js";
import { rollUp, classify, transactionKey, isoDaysAgo, LOOKBACK_DAYS, type ParcelSale } from "../src/rules.js";

type Change = { type: string; key: string; properties?: Record<string, unknown[]> };
type Result = { changes: Change[]; hasMore: boolean; nextUserContext?: { seen: Record<string, string> } };

// Previous deployed behaviour = grouping without deed numbers.
// Same trailing window the worker pulls, so the derived expectations match what the handler can retire.
const { rows } = await franklin.pull(isoDaysAgo(new Date().toISOString().slice(0, 10), LOOKBACK_DAYS), async () => {});
const stripped: ParcelSale[] = rows.map((r) => ({ ...r, conveyNumber: undefined, publishedParcelCount: undefined }));
const oldKeys = rollUp(stripped)
  .map(classify)
  .filter((t) => t !== null)
  .map((t) => transactionKey("Franklin", t!));
const newKeys = new Set(
  rollUp(rows)
    .map(classify)
    .filter((t) => t !== null)
    .map((t) => transactionKey("Franklin", t!)),
);
// Keys the old grouping produced that today's grouping retires, each paired with its replacement (same lead
// parcel, "+N" suffix, same date and price).
const expectedDeletes = new Set(oldKeys.filter((k) => !newKeys.has(k)));
const replacementOf = (old: string): string | undefined => {
  const [county, parcel, date, price] = old.split("|");
  return [...newKeys].find((k) => k.startsWith(`${county}|${parcel}+`) && k.endsWith(`|${date}|${price}`));
};
const pair = [...expectedDeletes].map((d) => ({ old: d, repl: replacementOf(d) })).find((p) => p.repl);
console.log(`live regroup: ${expectedDeletes.size} retired key(s)${pair ? `, anchor ${pair.repl}` : ", no anchor pair"}`);
const orphan = "Franklin|999-999999|2026-03-03|777000"; // a sale that left the feed long ago: history
const seen: Record<string, string> = Object.fromEntries([...oldKeys, orphan].map((k) => [k, "2026-10-02"]));
let state: unknown = { v: 1, baselineDate: "2026-10-02", seen };

const txt = (v: unknown[] | undefined) => (v && v.length ? String((v as unknown[][])[0][0]) : "");
const executes: Change[][] = [];
let last: Result | undefined;
for (let i = 0; i < 50; i++) {
  const r = (await worker.run("countySalesSync", { state }, { concreteOutput: true })) as Result;
  executes.push(r.changes);
  state = r.nextUserContext;
  last = r;
  if (!r.hasMore) break;
}
const all = executes.flat();
const franklinChanges = all.filter((c) => c.key.startsWith("Franklin|"));
const deletes = franklinChanges.filter((c) => c.type === "delete").map((c) => c.key);
const upserts = new Map(franklinChanges.filter((c) => c.type !== "delete").map((c) => [c.key, c]));
console.log("deletes:", deletes);
assert.deepEqual([...deletes].sort(), [...expectedDeletes].sort(), "deletes must be exactly the keys the regroup retires");
assert.ok(!deletes.some((k) => upserts.has(k)), "a key was both deleted and upserted");
assert.ok(!deletes.includes(orphan), "history row must never be deleted");

// ordering: the delete for a regrouped pair sits in the same execute as its replacement upsert
const exOf = (pred: (c: Change) => boolean) => executes.findIndex((ex) => ex.some(pred));
const anchor = pair?.repl;
if (anchor && pair) {
  assert.ok(upserts.has(anchor), "regrouped deed row must be upserted");
  assert.equal(
    exOf((c) => c.type === "delete" && c.key === pair.old),
    exOf((c) => c.key === anchor && c.type !== "delete"),
    "delete must ride with its replacement upsert",
  );

  // carried First Seen: no regrouped or surviving row may show a late-posted lag
  const fs = /\d{4}-\d{2}-\d{2}/.exec(JSON.stringify(upserts.get(anchor)!.properties!["First Seen"]))?.[0];
  assert.equal(fs, "2026-10-02", "regrouped row must inherit First Seen");
  assert.ok(!txt(upserts.get(anchor)!.properties!.Flags).includes("LATE-POSTED"), "false LATE-POSTED on regroup");
}

// persisted state: deleted keys are gone, orphan history and all emitted keys are tracked
const finalSeen = (last!.nextUserContext as { seen: Record<string, string> }).seen;
assert.ok(deletes.every((k) => !(k in finalSeen)), "deleted keys must leave state");
assert.ok(orphan in finalSeen, "a row that left the feed is history: regroup never removes it from state");
assert.ok([...upserts.keys()].every((k) => k in finalSeen), "every emitted key is tracked");
console.log(`upserts ${upserts.size}, deletes ${deletes.length}, state keys ${Object.keys(finalSeen).length}`);
console.log("MIGRATION REPLAY ASSERTIONS PASSED");

// ---- Scenario B: Franklin abandoned mid-county by a failed page, then a fresh cycle -------------------------
// Prior First Seen is 2026-09-20 (== baseline) so a wrongly defaulted "today" (> baseline, sale months old)
// would be stamped LATE-POSTED, whereas a correctly carried date is not.
const seenB: Record<string, string> = Object.fromEntries([...oldKeys, orphan].map((k) => [k, "2026-09-20"]));
type StateB = { v: number; baselineDate?: string; seen: Record<string, string>; carry?: Record<string, string>; cycle?: { date: string; countyIdx: number; page: number } };
let stB: StateB = { v: 1, baselineDate: "2026-09-20", seen: seenB };
const changesB: Change[] = [];
// cycle 1: run Franklin page 0 only, then pretend the next Franklin page threw (county advanced, as the catch does)
const first = (await worker.run("countySalesSync", { state: stB }, { concreteOutput: true })) as Result & { nextUserContext: StateB };
changesB.push(...first.changes);
stB = first.nextUserContext;
assert.ok(stB.cycle && stB.cycle.countyIdx === 0, "expected to still be inside Franklin after page 0");
stB.cycle = { date: stB.cycle.date, countyIdx: 1, page: 0 };
for (let i = 0; i < 50; i++) {
  const r = (await worker.run("countySalesSync", { state: stB }, { concreteOutput: true })) as Result & { nextUserContext: StateB };
  changesB.push(...r.changes);
  stB = r.nextUserContext;
  if (!r.hasMore) break;
}
// cycle 2: a fresh full cycle from the persisted state
for (let i = 0; i < 50; i++) {
  const r = (await worker.run("countySalesSync", { state: stB }, { concreteOutput: true })) as Result & { nextUserContext: StateB };
  changesB.push(...r.changes);
  stB = r.nextUserContext;
  if (!r.hasMore) break;
}
const delB = new Set(changesB.filter((c) => c.type === "delete").map((c) => c.key));
const upB = changesB.filter((c) => c.type !== "delete" && c.key.startsWith("Franklin|"));
const anchorB = anchor ? upB.filter((c) => c.key === anchor).at(-1) : undefined;
console.log(`scenario B: deletes ${delB.size}, anchor First Seen ${anchorB ? /\d{4}-\d{2}-\d{2}/.exec(JSON.stringify(anchorB.properties!["First Seen"]))?.[0] : "n/a"}, carry left ${JSON.stringify(stB.carry ?? {})}`);
assert.deepEqual([...delB].sort(), [...expectedDeletes].sort(), "all stale rows must be retired across the two cycles");
if (anchorB) {
  assert.equal(/\d{4}-\d{2}-\d{2}/.exec(JSON.stringify(anchorB.properties!["First Seen"]))?.[0], "2026-09-20", "carry must survive an abandoned county");
}
assert.ok(!upB.some((c) => txt(c.properties!.Flags).includes("LATE-POSTED")), "no false LATE-POSTED after an abandoned county");
assert.deepEqual(Object.keys(stB.carry ?? {}), [], "carry is consumed once every row is written");
console.log("SCENARIO B ASSERTIONS PASSED");
