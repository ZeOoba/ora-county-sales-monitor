export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

export type Waiter = () => Promise<void>;

export async function getText(url: string, wait: Waiter, encoding = "utf-8", timeoutMs = 60_000): Promise<string> {
  await wait();
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "*/*" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} — ${url.slice(0, 160)}`);
  const buf = await res.arrayBuffer();
  return new TextDecoder(encoding).decode(buf);
}

/** ArcGIS REST /query with offset paging. Throws on any ArcGIS error body — never silently returns []. */
export async function arcgisQuery(
  layerUrl: string,
  params: Record<string, string>,
  wait: Waiter,
  pageSize: number,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const qs = new URLSearchParams({
      returnGeometry: "false",
      f: "json",
      resultRecordCount: String(pageSize),
      resultOffset: String(offset),
      ...params,
    });
    const text = await getText(`${layerUrl}/query?${qs}`, wait);
    if (/^\s*</.test(text)) throw new Error(`got a web page, not data (source moved or retired?) — ${layerUrl}`);
    const body = JSON.parse(text) as {
      error?: { message?: string };
      features?: { attributes: Record<string, unknown> }[];
      exceededTransferLimit?: boolean;
    };
    if (body.error) throw new Error(`ArcGIS error: ${body.error.message ?? JSON.stringify(body.error)} — ${layerUrl}`);
    if (!Array.isArray(body.features)) throw new Error(`ArcGIS reply has no features list — ${layerUrl}`);
    const feats = body.features;
    out.push(...feats.map((f) => f.attributes));
    if (feats.length < pageSize && !body.exceededTransferLimit) break;
    if (offset > 50_000) throw new Error(`Paging runaway on ${layerUrl}`);
  }
  return out;
}

/** Far fewer rows than any normal year means a broken or retired source, never a quiet county: fail the pull. */
export function requireRows(count: number, min: number, source: string): void {
  if (count < min) throw new Error(`${source} sale source failed: only ${count} industrial sales, expected at least ${min}`);
}

/** Socrata SODA query with $offset paging. Callers must pass a stable $order. Throws on an error body. */
export async function socrataQuery<T = Record<string, unknown>>(
  resourceUrl: string,
  params: Record<string, string>,
  wait: Waiter,
  pageSize: number,
): Promise<T[]> {
  if (!params.$order) throw new Error(`socrataQuery needs a stable $order — ${resourceUrl}`);
  const out: T[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const qs = new URLSearchParams({ ...params, $limit: String(pageSize), $offset: String(offset) });
    const body = JSON.parse(await getText(`${resourceUrl}?${qs}`, wait)) as T[] | { error?: boolean; message?: string };
    if (!Array.isArray(body)) throw new Error(`Socrata error: ${body.message ?? JSON.stringify(body)} — ${resourceUrl}`);
    out.push(...body);
    if (body.length < pageSize) break;
    if (offset > 200_000) throw new Error(`Paging runaway on ${resourceUrl}`);
  }
  return out;
}

/** RFC 4180 CSV parser (quoted fields, embedded commas/newlines, "" escapes). */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQ = false;
      } else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [hdr, ...data] = rows;
  if (!hdr) return [];
  return data.map((r) => Object.fromEntries(hdr.map((h, j) => [h.trim(), r[j] ?? ""])));
}

export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}

export function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim();
}

/**
 * One ArcGIS REST /query via POST (form body), single page, for requests whose geometry or id list is too long for a
 * GET URL. Throws on any ArcGIS error body. Returns features with optional geometry.
 */
export async function arcgisQueryPost(
  layerUrl: string,
  params: Record<string, string>,
  wait: Waiter,
  timeoutMs = 60_000,
): Promise<{ attributes: Record<string, unknown>; geometry?: { rings?: number[][][] } }[]> {
  await wait();
  const res = await fetch(`${layerUrl}/query`, {
    method: "POST",
    headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", Accept: "*/*" },
    body: new URLSearchParams({ f: "json", ...params }).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} — ${layerUrl.slice(0, 160)}`);
  const body = (await res.json()) as {
    error?: { message?: string };
    features?: { attributes: Record<string, unknown>; geometry?: { rings?: number[][][] } }[];
  };
  if (body.error) throw new Error(`ArcGIS error: ${body.error.message ?? JSON.stringify(body.error)} — ${layerUrl}`);
  if (!Array.isArray(body.features)) throw new Error(`ArcGIS reply has no features list — ${layerUrl}`);
  return body.features;
}
