/**
 * Discriminating test for the First Seen carry (reviewer round 3). Synthetic deed-publishing county, no network.
 * Old inferred group {A,B,C} is now two deeds: {A,B} (sorts onto page 0) and C (sorts onto page 1). Page 0
 * deletes the old group key and writes A+1; then the county is abandoned (a failed page). C must still get the
 * carried First Seen on the next cycle, not "today" (which would stamp LATE-POSTED). Usage: npx tsx test/carry.ts
 */
import assert from "node:assert/strict";
import worker, { COUNTIES } from "../src/index.js";
import type { ParcelSale } from "../src/rules.js";

const R = (o: Partial<ParcelSale>): ParcelSale => ({
  parcelId: "X", address: "1 TEST ST", saleDate: "2026-01-15", price: 1_000_000, bldgSf: 10_000, assessed: 800_000,
  buyer: "ACME LLC", seller: "not published", useCode: "340", useDescription: "", validityCode: "", instrument: "",
  sfSource: "in-layer", source: "synthetic", ...o,
});
const rows: ParcelSale[] = [
  R({ parcelId: "A", conveyNumber: "X", publishedParcelCount: 2, buyer: "ALPHA LLC" }),
  R({ parcelId: "B", conveyNumber: "X", publishedParcelCount: 2, buyer: "BETA LLC" }),
  R({ parcelId: "Z-LAST", conveyNumber: "Y", publishedParcelCount: 1, buyer: "GAMMA LLC" }),
  ...Array.from({ length: 130 }, (_, i) =>
    R({ parcelId: `M${String(i).padStart(3, "0")}`, saleDate: "2026-02-01", price: 2_000_000 + i * 1000, buyer: `FILL${i} LLC` }),
  ),
];
COUNTIES.splice(0, COUNTIES.length, {
  county: "TestCo", state: "OH", market: "Columbus OH", deedGroups: true,
  async pull() {
    return { rows, meta: { rawCount: rows.length, maxSaleDate: "2026-02-01", notes: [], warn: false } };
  },
});

type Change = { type: string; key: string; properties?: Record<string, unknown[]> };
type State = { v: number; baselineDate?: string; seen: Record<string, string>; carry?: Record<string, string>; cycle?: { date: string; countyIdx: number; page: number } };
type Res = { changes: Change[]; hasMore: boolean; nextUserContext: State };
const date = (c: Change) => /\d{4}-\d{2}-\d{2}/.exec(JSON.stringify(c.properties!["First Seen"]))?.[0];
const flags = (c: Change) => JSON.stringify(c.properties!.Flags ?? "");

const oldGroup = "TestCo|A+2|2026-01-15|1000000";
let st: State = { v: 1, baselineDate: "2026-09-20", seen: { [oldGroup]: "2026-09-20" } };
const all: Change[] = [];
const step = async () => {
  const r = (await worker.run("countySalesSync", { state: st }, { concreteOutput: true })) as Res;
  all.push(...r.changes);
  st = r.nextUserContext;
  return r;
};

const p0 = await step(); // county page 0: plan + A+1 + delete of the old group
assert.ok(p0.changes.some((c) => c.type === "delete" && c.key === oldGroup), "old group retired on page 0");
assert.ok(p0.changes.some((c) => c.key === "TestCo|A+1|2026-01-15|1000000"), "A+1 written on page 0");
assert.ok(!p0.changes.some((c) => c.key.startsWith("TestCo|Z-LAST")), "C must sort onto a later page");
st.cycle = { date: st.cycle!.date, countyIdx: 1, page: 0 }; // failed page: county abandoned mid-way
for (let i = 0; i < 20; i++) if (!(await step()).hasMore) break; // finish cycle 1
for (let i = 0; i < 20; i++) if (!(await step()).hasMore) break; // cycle 2: fresh run from persisted state

const c = all.filter((x) => x.key === "TestCo|Z-LAST|2026-01-15|1000000" && x.type !== "delete").at(-1);
assert.ok(c, "C written on the next cycle");
console.log("C First Seen:", date(c!), "| flags:", flags(c!));
assert.equal(date(c!), "2026-09-20", "carry must survive an abandoned county");
assert.ok(!flags(c!).includes("LATE-POSTED"), "no false LATE-POSTED");
console.log("CARRY TEST PASSED");
