import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { polk } from "../src/counties/polk.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const serve = (...bodies: string[]) => {
  let i = 0;
  globalThis.fetch = (async () => new Response(bodies[Math.min(i++, bodies.length - 1)])) as typeof fetch;
};
const wait = async () => {};

// Live since 2026-11-29 (read 2026-12-14): both export URLs 302 to the county's HTML landing page, HTTP 200.
const PAGE = "\r\n\r\n<!DOCTYPE html>\r\n<html lang=\"en\"><head><title>County Assessor</title></head></html>";
const HDR = "dp,gp,gps,sale_date,price,occupancy,gross_area,total_full,buyer,seller,quality,instrument,initial_entry_date";

test("a web page in place of the sales export is reported as an unavailable source, not schema drift", async () => {
  serve(PAGE);
  await assert.rejects(polk.pull("2025-12-14", wait), (e: Error) => {
    assert.match(e.message, /Polk sales export unavailable: .*web page, not CSV/);
    assert.doesNotMatch(e.message, /schema drift/);
    return true;
  });
});

test("a web page in place of the inventory export is reported the same way", async () => {
  serve(`${HDR}\nA1,1,"1,2",2026-01-05,900000,46,1000,800000,B LLC,S LLC,Normal,Deed,2026-01-09\n`, PAGE);
  await assert.rejects(polk.pull("2025-12-14", wait), /Polk inventory export unavailable: .*web page, not CSV/);
});

test("a real CSV with renamed columns is still schema drift", async () => {
  serve("dp,saledate\nA1,2026-01-05\n");
  await assert.rejects(polk.pull("2025-12-14", wait), /schema drift/);
});

test("a normal export still parses", async () => {
  serve(`${HDR}\nA1,1,1,2026-01-05,900000,46,1000,800000,B LLC,S LLC,Normal,Deed,2026-01-09\n`);
  const { rows } = await polk.pull("2025-12-14", wait);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].price, 900000);
});
