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
  newestTaxAccountingFolder,
  parseZipDirectory,
  type TransferIndex,
} from "./transfer.js";

const TAIL_BYTES = 65_536;
const REQUEST_TIMEOUT_MS = 120_000;

export interface TransferLoad {
  index: TransferIndex;
  folderDate: string;
  folderUrl: string;
  entries: string[];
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
  let folder: { date: string; url: string } | null = null;
  for (const y of [year, year - 1]) {
    const listing = await getText(`${AUDITOR_ROOT}/${y}/`, wait);
    folder = newestTaxAccountingFolder(listing, y);
    if (folder) break;
  }
  if (!folder) throw new Error("no Tax Accounting folder found in the auditor's current or prior year listing");
  const zipUrl = `${folder.url}Tab-Delimited.zip`;

  const tailRes = await range(zipUrl, `-${TAIL_BYTES}`, wait);
  const total = Number(/\/(\d+)$/.exec(tailRes.headers.get("content-range") ?? "")?.[1]);
  if (!Number.isFinite(total)) throw new Error("zip: no total size in Content-Range");
  const tail = new Uint8Array(await tailRes.arrayBuffer());
  let bytes = tail.length;
  const dir = parseZipDirectory(tail, total);
  const entries = [...dir.values()].filter((e) => isTransferEntry(e.name));
  if (!entries.length) throw new Error("zip contains no Transfer*.txt entries");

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
    rowsScanned: scanner.rows,
    badLines: scanner.badLines,
    maxIso: scanner.maxIso,
    bytesDownloaded: bytes,
    ms: Date.now() - t0,
  };
}
