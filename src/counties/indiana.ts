import { requireRows, type Waiter } from "../http.js";
import {
  CONTACT_FIELDS,
  DISC_FIELDS,
  PARCEL_FIELDS,
  STALE_FILING_DAYS,
  SdfScanner,
  buildIndianaRows,
  emptySdf,
  holdDisc,
  industrialIds,
  mergeDisc,
  sniffEncoding,
  type SdfData,
  type SdfRow,
} from "../sdf.js";
import { parseZipDirectory } from "../transfer.js";
import { range } from "../transferFetch.js";
import { daysBetween } from "../rules.js";
import type { CountyAdapter } from "./types.js";

/**
 * Indianapolis cluster counties from the statewide Indiana sales-disclosure file (STATS Indiana, verified
 * 2026-10-30; see sdf.ts for the format). One download serves all six county adapters: each pull streams the
 * three zip entries over HTTP Range for every year the window touches. Parcels are kept for cluster counties
 * (SDF_ID prefix `C49-` = Marion); disclosures and contacts only for disclosures with an industrial building
 * parcel; every kept row is projected to the columns used. Memory holds the zip tail, one inflating chunk and
 * the kept rows.
 *
 * Price is published only where the filer did not mark Part G confidential (2026 YTD: Marion 25 of 113
 * industrial disclosures, Boone 17/17, Hamilton 8/9, Hendricks/Johnson/Hancock 0). Confidential sales are
 * counted in coverage notes and never emitted. Building SF is not in the file (SF-UNPUBLISHED until a county
 * GIS join exists).
 */
const SDF_URL = (year: number) => `https://www.stats.indiana.edu/sdfdata/SDF_${year}.zip`;
// Parcels first: they decide which disclosures are industrial, so the larger entries keep only those.
const ENTRIES = ["SALEPARCEL.txt", "SALEDISC.txt", "SALECONTAC.txt"] as const;
const TAIL_BYTES = 65_536;

// County label is part of the upsert key: never rename once deployed. "IN" keeps them distinct from
// same-named counties elsewhere (Johnson KS is already a Tier C label).
const CLUSTER = [
  { id: "49", county: "Marion IN" },
  { id: "29", county: "Hamilton IN" },
  { id: "06", county: "Boone IN" },
  { id: "32", county: "Hendricks IN" },
  { id: "41", county: "Johnson IN" },
  { id: "30", county: "Hancock IN" },
];
const WANTED = new Set(CLUSTER.map((c) => c.id));
const keep = (sdfId: string) => WANTED.has(sdfId.slice(1, 3));
const todayIso = () => new Date().toISOString().slice(0, 10);

/** All six counties together: normal is well over 100 a year. Checked as a total, since a small county can have none. */
const MIN_SALES = 25;

interface SdfLoad {
  data: SdfData;
  years: number[];
  bytes: number;
  rows: number;
  kept: number;
  badLines: number;
  notes: string[];
}

/** The year's zip is not published yet (STATS answers a ranged GET with a 200 placeholder page). */
class NotPublished extends Error {}

async function loadYear(year: number, data: SdfData, wait: Waiter): Promise<Omit<SdfLoad, "data" | "years" | "notes">> {
  const url = SDF_URL(year);
  let tailRes: Response;
  try {
    tailRes = await range(url, `-${TAIL_BYTES}`, wait);
  } catch (err) {
    if (/not honoured \(HTTP (200|404)\)/.test((err as Error).message)) throw new NotPublished((err as Error).message);
    throw err;
  }
  const total = Number(/\/(\d+)$/.exec(tailRes.headers.get("content-range") ?? "")?.[1]);
  if (!Number.isFinite(total)) throw new Error(`SDF ${year}: no total size in Content-Range`);
  const tail = new Uint8Array(await tailRes.arrayBuffer());
  const dir = parseZipDirectory(tail, total);
  let bytes = tail.length;
  let rows = 0;
  let kept = 0;
  let badLines = 0;
  const yearParcels = new Map<string, SdfRow[]>();
  const held = new Set<string>();
  let ind = new Set<string>();
  for (const name of ENTRIES) {
    const e = dir.get(name);
    if (!e) throw new Error(`SDF ${year}: zip has no ${name}`);
    if (e.method !== 0 && e.method !== 8) throw new Error(`SDF ${year}: unsupported compression ${e.method} for ${name}`);
    const hdr = new Uint8Array(await (await range(url, `${e.headerOffset}-${e.headerOffset + 29}`, wait)).arrayBuffer());
    const hv = new DataView(hdr.buffer);
    if (hv.getUint32(0, true) !== 0x04034b50) throw new Error(`SDF ${year}: bad local header for ${name}`);
    const start = e.headerOffset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
    const res = await range(url, `${start}-${start + e.compSize - 1}`, wait);
    if (!res.body) throw new Error(`SDF ${year}: empty body for ${name}`);
    const stream = e.method === 8 ? res.body.pipeThrough(new DecompressionStream("deflate-raw")) : res.body;

    // SDF_IDs embed the filing year (C49-2026-...), so the yearly files never share an ID.
    const push = (m: Map<string, SdfRow[]>) => (r: SdfRow) => {
      const list = m.get(r.SDF_ID);
      if (list) list.push(r);
      else m.set(r.SDF_ID, [r]);
    };
    // Disclosures: every cluster row updates its county's newest received date; rows are held only when
    // industrial or one form of a multi-form sale (whose sibling form may carry the industrial parcel).
    const onDisc = (r: SdfRow) => {
      const c = r.County_ID.trim();
      const rec = r.P2_14_Date_Received.trim().slice(0, 10);
      // Typo dates exist (a 5025 receipt was seen), so a future date never counts as fresh.
      if (/^\d{4}-\d{2}-\d{2}$/.test(rec) && rec <= todayIso() && rec > (data.received.get(c) ?? "")) data.received.set(c, rec);
      if (!holdDisc(r, ind)) return;
      held.add(r.SDF_ID);
      data.disc.set(r.SDF_ID, mergeDisc(data.disc.get(r.SDF_ID), r));
    };
    const scanner =
      name === "SALEPARCEL.txt"
        ? new SdfScanner(keep, push(yearParcels), PARCEL_FIELDS)
        : name === "SALEDISC.txt"
          ? new SdfScanner(keep, onDisc, DISC_FIELDS)
          : new SdfScanner((id) => held.has(id), push(data.contacts), CONTACT_FIELDS);
    const reader = stream.getReader();
    let dec: TextDecoder | null = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      dec ??= new TextDecoder(sniffEncoding(value));
      scanner.push(dec.decode(value, { stream: true }));
    }
    if (dec) scanner.push(dec.decode());
    scanner.finish();
    if (scanner.rows === 0) throw new Error(`SDF ${year}: ${name} is empty`);
    if (name === "SALEPARCEL.txt") ind = industrialIds(yearParcels);
    if (name === "SALEDISC.txt") {
      // Keep each parcel row once per disclosure: the file repeats some (same SDF_ID and parcel).
      for (const id of held) {
        const seen = new Set<string>();
        const ps = (yearParcels.get(id) ?? []).filter((p) => !seen.has(p.A1_Parcel_Number) && !!seen.add(p.A1_Parcel_Number));
        if (ps.length) data.parcels.set(id, ps);
      }
      yearParcels.clear();
    }
    rows += scanner.rows;
    kept += scanner.kept;
    badLines += scanner.badLines;
    bytes += e.compSize;
  }
  return { bytes, rows, kept, badLines };
}

// One load per window per process; the six adapters (and the coverage sync) share it.
const LOAD_TTL_MS = 15 * 60_000;
const loads = new Map<string, { at: number; p: Promise<SdfLoad> }>();

function loadIndiana(windowStart: string, today: string, wait: Waiter): Promise<SdfLoad> {
  const key = `${windowStart}|${today}`;
  const hit = loads.get(key);
  if (hit && Date.now() - hit.at < LOAD_TTL_MS) return hit.p;
  for (const [k, v] of loads) if (Date.now() - v.at >= LOAD_TTL_MS) loads.delete(k);
  const p = (async () => {
    const data = emptySdf();
    const years: number[] = [];
    const notes: string[] = [];
    let bytes = 0;
    let rows = 0;
    let kept = 0;
    let badLines = 0;
    const current = Number(today.slice(0, 4));
    for (let y = current; y >= Number(windowStart.slice(0, 4)); y--) {
      try {
        const r = await loadYear(y, data, wait);
        years.push(y);
        bytes += r.bytes;
        rows += r.rows;
        kept += r.kept;
        badLines += r.badLines;
      } catch (err) {
        // Only "not published yet" for the current year is tolerated (January, before STATS posts the file):
        // it fails on the first request, before anything is written into `data`. A failure mid-stream leaves
        // partial rows behind, so it — like any other error — fails the pull.
        if (!(err instanceof NotPublished) || y !== current) throw err;
        notes.push(`SDF_${y}.zip not published yet; window covered by the prior year only.`);
      }
    }
    requireRows(industrialIds(data.parcels).size, MIN_SALES, "Indiana (six counties)");
    return { data, years, bytes, rows, kept, badLines, notes };
  })();
  loads.set(key, { at: Date.now(), p });
  p.catch(() => loads.delete(key)); // never cache a failure
  return p;
}

function indianaCounty(id: string, county: string): CountyAdapter {
  return {
    county,
    state: "IN",
    market: "Indianapolis IN",
    deedGroups: true,
    async pull(windowStart, wait) {
      const today = new Date().toISOString().slice(0, 10);
      const load = await loadIndiana(windowStart, today, wait);
      const { rows, stats } = buildIndianaRows(load.data, id, windowStart, today);
      const received = load.data.received.get(id) ?? null;
      const staleDays = received ? daysBetween(received, today) : null;
      return {
        rows,
        meta: {
          rawCount: stats.industrial,
          maxSaleDate: stats.maxDate,
          maxEntryDate: received,
          notes: [
            `${stats.confidential} of ${stats.industrial} industrial sale(s) withheld price (Part G confidential) — not emitted.`,
            `Newest filing received from the county (any property class): ${received ?? "none"}.`,
            `SDF ${load.years.join("+")}: ${(load.bytes / 1e6).toFixed(1)} MB streamed, ${load.badLines} malformed of ${load.kept} kept line(s).`,
            "No building SF in the SDF file — rows carry SF-UNPUBLISHED and no $/SF.",
            ...load.notes,
          ],
          // A county whose filings stop arriving, any malformed kept line (it may be an industrial sale that was
          // dropped; the live baseline is 0) or a missing current-year file needs a look.
          warn: staleDays === null || staleDays > STALE_FILING_DAYS || load.badLines > 0 || load.notes.length > 0,
        },
      };
    },
  };
}

export const indianaCounties: CountyAdapter[] = CLUSTER.map((c) => indianaCounty(c.id, c.county));
