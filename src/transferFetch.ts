/**
 * Network side of the Franklin Transfer ingest (parsing lives in transfer.ts).
 * Memory is bounded: only the zip directory tail (64 KB), one 30-byte local header per entry and the
 * network chunk currently being inflated are held, plus the filtered rows for the wanted parcels.
 * Every request goes through the shared pacer and carries its own timeout, so a stalled auditor server
 * becomes a catchable error (the county pull then degrades, it does not hang).
 */
import { UA, getText, type Waiter } from "./http.js";
import {
  AUDITOR_ROOT,
  TransferScanner,
  isTransferEntry,
  taxAccountingFolders,
  parseZipDirectory,
  type TransferIndex,
} from "./transfer.js";

const TAIL_BYTES = 65_536;
const REQUEST_TIMEOUT_MS = 120_000;
/** Newest folders examined before giving up (a partial drop is the exception, never several in a row). */
const MAX_FOLDERS = 4;

export interface TransferLoad {
  index: TransferIndex;
  folderDate: string;
  folderUrl: string;
  entries: string[];
  /** Newer folders passed over: no Transfer*.txt in the zip, or no folder for the new year yet (date + reason). */
  skippedFolders: string[];
  rowsScanned: number;
  badLines: number;
  maxIso: string;
  bytesDownloaded: number;
  ms: number;
}

export async function range(url: string, spec: string, wait: Waiter): Promise<Response> {
  await wait();
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "*/*", Range: `bytes=${spec}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  // 206 = ranged. A plain 200 would stream the whole 121 MB zip, which we never want.
  if (res.status !== 206) {
    await res.body?.cancel().catch(() => undefined); // never leave a 121 MB body streaming
    throw new Error(`Range request not honoured (HTTP ${res.status}) — ${url.slice(0, 160)}`);
  }
  return res;
}

export async function loadFranklinTransfers(
  wanted: Set<string>,
  wait: Waiter,
  now: Date = new Date(),
): Promise<TransferLoad> {
  const t0 = Date.now();
  const year = now.getUTCFullYear();
  // The auditor sometimes posts a partial off-cycle folder (2026-11-06: Excel.zip, Tab-Delimited.zip holding only
  // TaxDetail.txt, TaxDetail.xlsx). Walk folders newest-first and use the first whose zip really holds Transfer*.txt.
  const folders: { date: string; url: string }[] = [];
  const skippedFolders: string[] = [];
  for (const y of [year, year - 1]) {
    let listing: string;
    try {
      listing = await getText(`${AUDITOR_ROOT}/${y}/`, wait);
    } catch (err) {
      // The new year's folder answers 404 until the auditor first posts to it (seen 2026-12-24 for 2027). Only that is
      // tolerated, and only when the parent page lists last year but not this one: falling back to older deeds after
      // this year's were used would split deeds already grouped. It is listed as passed over, so staleTransferAlert
      // warns if the new year's files never appear.
      if (y !== year || !/^HTTP 404 /.test((err as Error).message)) throw err;
      const root = await getText(`${AUDITOR_ROOT}/`, wait);
      const listed = (n: number) => root.includes(`/Outside_User_Files/${n}/`);
      if (!listed(year - 1) || listed(year)) throw err;
      skippedFolders.push(`${y} (no folder posted yet)`);
      continue;
    }
    const posted = taxAccountingFolders(listing);
    if (y === year && !posted.length) skippedFolders.push(`${y} (no Tax Accounting folder posted yet)`);
    folders.push(...posted);
    if (folders.length >= MAX_FOLDERS) break;
  }
  if (!folders.length) throw new Error("no Tax Accounting folder found in the auditor's current or prior year listing");
  let folder: { date: string; url: string } | null = null;
  let zipUrl = "";
  let entries: ReturnType<typeof parseZipDirectory> extends Map<string, infer E> ? E[] : never = [];
  let bytes = 0;
  for (const f of folders.slice(0, MAX_FOLDERS)) {
    const url = `${f.url}Tab-Delimited.zip`;
    let found: typeof entries;
    try {
      const tailRes = await range(url, `-${TAIL_BYTES}`, wait);
      const total = Number(/\/(\d+)$/.exec(tailRes.headers.get("content-range") ?? "")?.[1]);
      if (!Number.isFinite(total)) throw new Error("zip: no total size in Content-Range");
      const tail = new Uint8Array(await tailRes.arrayBuffer());
      bytes += tail.length;
      found = [...parseZipDirectory(tail, total).values()].filter((e) => isTransferEntry(e.name));
    } catch (err) {
      skippedFolders.push(`${f.date} (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    if (!found.length) {
      skippedFolders.push(`${f.date} (no Transfer*.txt in Tab-Delimited.zip)`);
      continue;
    }
    folder = f;
    zipUrl = url;
    entries = found;
    break;
  }
  if (!folder) throw new Error(`zip contains no Transfer*.txt entries in the newest ${MAX_FOLDERS} folders: ${skippedFolders.join("; ")}`);

  const scanner = new TransferScanner(wanted);
  for (const e of entries) {
    if (e.method !== 0 && e.method !== 8) throw new Error(`zip: unsupported compression method ${e.method} for ${e.name}`);
    const hdr = new Uint8Array(await (await range(zipUrl, `${e.headerOffset}-${e.headerOffset + 29}`, wait)).arrayBuffer());
    const hv = new DataView(hdr.buffer);
    if (hv.getUint32(0, true) !== 0x04034b50) throw new Error(`zip: bad local header for ${e.name}`);
    const start = e.headerOffset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
    const res = await range(zipUrl, `${start}-${start + e.compSize - 1}`, wait);
    if (!res.body) throw new Error(`zip: empty body for ${e.name}`);
    const raw = res.body;
    const stream = e.method === 8 ? raw.pipeThrough(new DecompressionStream("deflate-raw")) : raw;
    const reader = stream.getReader();
    const dec = new TextDecoder("utf-8");
    scanner.startFile();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      scanner.push(dec.decode(value, { stream: true }));
    }
    scanner.push(dec.decode());
    scanner.finish();
    bytes += e.compSize;
  }
  return {
    index: scanner.index,
    folderDate: folder.date,
    folderUrl: folder.url,
    entries: entries.map((e) => e.name),
    skippedFolders,
    rowsScanned: scanner.rows,
    badLines: scanner.badLines,
    maxIso: scanner.maxIso,
    bytesDownloaded: bytes,
    ms: Date.now() - t0,
  };
}
