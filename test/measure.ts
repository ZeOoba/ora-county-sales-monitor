/**
 * Live measurement for the Franklin Transfer ingest. Read-only: county GIS + auditor file server only,
 * nothing is written to Notion. Usage: npx tsx test/measure.ts
 *  - runtime and peak memory of the full Franklin pull (GIS + Transfer enrichment)
 *  - join match rate and where misses fall
 *  - comp-key stability: enriched grouping vs the previous inferred grouping (a key change would create
 *    duplicate rows in the managed database, because incremental syncs never delete)
 */
import assert from "node:assert/strict";
import { franklin } from "../src/counties/franklin.js";
import { classify, rollUp, transactionKey, type ParcelSale, type Transaction } from "../src/rules.js";
import { medianBasis } from "../src/index.js";

let peakRss = 0;
let peakHeap = 0;
const sample = () => {
  const m = process.memoryUsage();
  peakRss = Math.max(peakRss, m.rss);
  peakHeap = Math.max(peakHeap, m.heapUsed);
};
const iv = setInterval(sample, 50);
const base = process.memoryUsage().rss;

const t0 = Date.now();
const { rows, meta } = await franklin.pull("2025-10-02", async () => {});
const ms = Date.now() - t0;
clearInterval(iv);
sample();
console.log(`pull: ${rows.length} GIS rows in ${(ms / 1000).toFixed(1)}s | RSS start ${(base / 1e6).toFixed(0)}MB peak ${(peakRss / 1e6).toFixed(0)}MB (+${((peakRss - base) / 1e6).toFixed(0)}MB) | heap peak ${(peakHeap / 1e6).toFixed(0)}MB`);
console.log("warn:", meta.warn);
for (const n of meta.notes) console.log("note:", n);

const run = (rs: ParcelSale[]) =>
  rollUp(rs).map(classify).filter((t): t is Transaction => t !== null);
const enriched = run(rows);
const stripped = run(rows.map((r) => ({ ...r, conveyNumber: undefined, publishedParcelCount: undefined })));

const key = (t: Transaction) => transactionKey("Franklin", t);
const ek = new Set(enriched.map(key));
const sk = new Set(stripped.map(key));
const added = [...ek].filter((k) => !sk.has(k));
const removed = [...sk].filter((k) => !ek.has(k));
console.log(`comp keys: enriched ${ek.size} vs inferred-grouping ${sk.size}; new-only ${added.length}, gone ${removed.length}`);
if (added.length || removed.length) console.log({ added, removed });

const byKey = new Map(stripped.map((t) => [key(t), t]));
let flagDiff = 0;
let psfDiff = 0;
for (const t of enriched) {
  const o = byKey.get(key(t));
  if (!o) continue;
  if (o.flags.join() !== t.flags.join()) flagDiff++;
  if (o.pricePsf !== t.pricePsf) psfDiff++;
}
console.log(`rows whose flags changed: ${flagDiff}; rows whose $/SF changed: ${psfDiff}`);
const inst = new Map<string, number>();
for (const t of enriched) inst.set(t.instrument || "(none)", (inst.get(t.instrument || "(none)") ?? 0) + 1);
console.log("instrument types:", Object.fromEntries([...inst].sort((a, b) => b[1] - a[1])));
console.log(`seller inferred: ${enriched.filter((t) => t.sellerInferred).length}; with convey number: ${enriched.filter((t) => t.conveyNumber).length}`);
const { clean } = medianBasis(enriched);
const { clean: cleanOld } = medianBasis(stripped);
console.log(`clean $/SF rows: ${clean.length} (inferred grouping ${cleanOld.length})`);
assert.equal(new Set([...ek]).size, enriched.length, "duplicate keys");

// ---- migration: what would the first enriched cycle delete, given the previously deployed keys? --------------
import { planRegroup, type DroppedGroup } from "../src/index.js";
const dropped: DroppedGroup[] = [];
for (const r of rollUp(rows)) {
  if (!classify(r) && r.parcelCount > 1) dropped.push({ saleDate: r.saleDate, price: r.price, members: r.memberParcels ?? [r.parcelId] });
}
const seen: Record<string, string> = Object.fromEntries([...sk].map((k) => [k, "2026-10-02"]));
const plans = planRegroup("Franklin", enriched, dropped, seen);
const deletes = plans.flatMap((p) => p.stale);
console.log(`migration: previously deployed keys ${sk.size} -> deletes ${JSON.stringify(deletes.sort())}`);
assert.deepEqual([...deletes].sort(), [...removed].sort(), "deletes must be exactly the superseded keys");
assert.ok(plans.every((p) => p.carry === "2026-10-02"));
const carried = new Set(plans.flatMap((p) => p.carryTo));
assert.ok([...ek].every((k) => k in seen || carried.has(k) || !added.includes(k)), "new regrouped keys must inherit First Seen");
for (const p of plans) console.log("  plan:", JSON.stringify({ stale: p.stale, anchor: p.anchor, carryTo: p.carryTo }));
console.log("MIGRATION ASSERTIONS PASSED");

// Spot check for the out-of-scope groups: member SF as published by the county (double-count guard).
const bySale = new Map<string, ParcelSale[]>();
for (const r of rows) bySale.set(`${r.saleDate}|${r.price}`, [...(bySale.get(`${r.saleDate}|${r.price}`) ?? []), r]);
for (const d of dropped) {
  const ms = (bySale.get(`${d.saleDate}|${d.price}`) ?? []).filter((r) => d.members.includes(r.parcelId));
  console.log(`OVER-CAP ${d.saleDate} $${d.price}:`, ms.map((m) => `${m.parcelId} ${m.address} SF=${m.bldgSf}`).join(" | "));
}
