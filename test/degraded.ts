/**
 * Failure injection: the county auditor's file server is down. The comps sync must not throw, must emit NO
 * Franklin rows (grouping would revert to the inference and re-create rows the deed numbers retired), must
 * still emit the other counties, and the coverage sync must report Franklin as WARN with the reason.
 * Reads county GIS only; writes nothing to Notion. Usage: npx tsx test/degraded.ts
 */
import assert from "node:assert/strict";
import worker from "../src/index.js";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("franklincountyauditor.com")) throw new Error("simulated auditor outage");
  return realFetch(input, init);
}) as typeof fetch;

type Change = { type: string; key: string; properties?: Record<string, unknown[]> };
type Result = { changes: Change[]; hasMore: boolean; nextUserContext?: unknown };

async function cycle(key: string) {
  const all: Change[] = [];
  let state: unknown;
  for (let i = 0; i < 50; i++) {
    const r = (await worker.run(key, { state }, { concreteOutput: true })) as Result;
    all.push(...r.changes);
    state = r.nextUserContext;
    if (!r.hasMore) return all;
  }
  throw new Error("runaway cycle");
}

const comps = await cycle("countySalesSync");
const byCounty = new Map<string, number>();
for (const c of comps) byCounty.set(c.key.split("|")[0], (byCounty.get(c.key.split("|")[0]) ?? 0) + 1);
console.log("comps emitted per county:", Object.fromEntries(byCounty));
assert.equal(byCounty.get("Franklin") ?? 0, 0, "Franklin must emit nothing while degraded");
assert.ok((byCounty.get("Baltimore County") ?? 0) > 0 && (byCounty.get("Polk") ?? 0) > 0, "other counties unaffected");
assert.ok(!comps.some((c) => c.type === "delete"), "a degraded cycle must not delete anything");

const cov = await cycle("countySalesCoverageSync");
const fr = cov.find((c) => c.key.startsWith("Franklin|"));
assert.ok(fr?.properties, "Franklin coverage row present");
const flat = JSON.stringify(fr.properties);
assert.ok(/WARN/.test(flat) && /simulated auditor outage/.test(flat), "coverage row must carry WARN and the reason");
console.log("coverage Franklin status/notes carry WARN + reason: OK");
console.log("DEGRADED-MODE ASSERTIONS PASSED");
