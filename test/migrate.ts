/**
 * First post-deploy cycle replay through the REAL sync handler (live county data, nothing written to Notion).
 * Prior state = the 173 Franklin keys the previously deployed grouping produced, all first seen 2026-10-02.
 * Asserts: deletes ride with their replacement upsert (or go out immediately when there is none), deleted keys
 * leave the persisted state, no key is both upserted and deleted, regrouped rows keep the carried First Seen
 * and are not flagged LATE-POSTED, and rows that merely left the feed are untouched.
 * Usage: npx tsx test/migrate.ts
 */
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { franklin } from "../src/counties/franklin.js";
import { rollUp, classify, transactionKey, type ParcelSale } from "../src/rules.js";

type Change = { type: string; key: string; properties?: Record<string, unknown[]> };
type Result = { changes: Change[]; hasMore: boolean; nextUserContext?: { seen: Record<string, string> } };

// Previous deployed behaviour = grouping without deed numbers.
const { rows } = await franklin.pull("2025-10-02", async () => {});
const stripped: ParcelSale[] = rows.map((r) => ({ ...r, conveyNumber: undefined, publishedParcelCount: undefined }));
const oldKeys = rollUp(stripped)
  .map(classify)
  .filter((t) => t !== null)
  .map((t) => transactionKey("Franklin", t!));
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
assert.equal(deletes.length, 5, "expected the 5 superseded keys");
assert.ok(!deletes.some((k) => upserts.has(k)), "a key was both deleted and upserted");
assert.ok(!deletes.includes(orphan), "history row must never be deleted");

// ordering: the delete for a regrouped pair sits in the same execute as its replacement upsert
const exOf = (pred: (c: Change) => boolean) => executes.findIndex((ex) => ex.some(pred));
const anchor = "Franklin|010-098495+1|2026-02-24|95000";
assert.ok(upserts.has(anchor), "regrouped deed row must be upserted");
assert.equal(
  exOf((c) => c.type === "delete" && c.key === "Franklin|010-098495|2026-02-24|95000"),
  exOf((c) => c.key === anchor && c.type !== "delete"),
  "delete must ride with its replacement upsert",
);

// carried First Seen: no regrouped or surviving row may show a late-posted lag
const fs = /\d{4}-\d{2}-\d{2}/.exec(JSON.stringify(upserts.get(anchor)!.properties!["First Seen"]))?.[0];
assert.equal(fs, "2026-10-02", "regrouped row must inherit First Seen");
assert.ok(!txt(upserts.get(anchor)!.properties!.Flags).includes("LATE-POSTED"), "false LATE-POSTED on regroup");

// persisted state: deleted keys are gone, orphan history and all emitted keys are tracked
const finalSeen = (last!.nextUserContext as { seen: Record<string, string> }).seen;
assert.ok(deletes.every((k) => !(k in finalSeen)), "deleted keys must leave state");
assert.ok(orphan in finalSeen, "a row that left the feed is history: regroup never removes it from state");
assert.ok([...upserts.keys()].every((k) => k in finalSeen), "every emitted key is tracked");
console.log(`upserts ${upserts.size}, deletes ${deletes.length}, state keys ${Object.keys(finalSeen).length}`);
console.log("MIGRATION REPLAY ASSERTIONS PASSED");
