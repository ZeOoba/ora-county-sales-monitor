/** Minimal Notion REST client. Paced, retries only what is safe to repeat, never surfaces response text. */
import { JobError } from "./errors.js";

const VERSION = "2026-03-11";
const MAX_TRIES = 5;

export interface NotionPage {
  id: string;
  properties: Record<string, unknown>;
}
/** What the job needs from Notion; the tests supply an in-memory one. */
export interface Store {
  /** Every row, ordered by `sortBy`, which must be unique: ties have no stable order between pages. */
  queryAll(dataSource: string, sortBy: string): Promise<NotionPage[]>;
  create(dataSource: string, properties: Record<string, unknown>): Promise<void>;
  update(pageId: string, properties: Record<string, unknown>): Promise<void>;
  trash(pageId: string): Promise<void>;
}

/** Status and code only: Notion's `message` can quote row values, and this job's logs are public. */
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class NotionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Notion ${status} ${code}`);
  }
  /** Notion is down or overloaded, as opposed to refusing this one request. */
  get outage(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export class NotionClient implements Store {
  private next = 0;
  constructor(
    private readonly token: string,
    private readonly opts: { gapMs: number; backoffMs: number } = { gapMs: 350, backoffMs: 1000 },
  ) {}

  /** `repeatable`: safe to send again when the outcome is unknown (timeout, 5xx). A create is not: it could double a row. */
  private async call(method: string, path: string, body: unknown, repeatable: boolean): Promise<Record<string, unknown>> {
    for (let attempt = 1; ; attempt++) {
      const gap = this.next - Date.now();
      if (gap > 0) await sleep(gap);
      this.next = Date.now() + this.opts.gapMs;
      let err: NotionError;
      let waitMs = this.opts.backoffMs * 2 ** (attempt - 1);
      let retry = repeatable;
      try {
        const res = await fetch(`https://api.notion.com/v1/${path}`, {
          method,
          headers: { Authorization: `Bearer ${this.token}`, "Notion-Version": VERSION, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
        if (res.ok) return (await res.json()) as Record<string, unknown>;
        const raw = (await res.json().catch(() => ({}))) as { code?: unknown };
        const code = typeof raw.code === "string" && /^[a-z_]{1,60}$/.test(raw.code) ? raw.code : "unknown";
        err = new NotionError(res.status, code);
        if (res.status === 429 || res.status === 529) {
          retry = true; // refused before any work was done
          const after = Number(res.headers.get("retry-after") ?? NaN);
          if (Number.isFinite(after)) waitMs = Math.min(after, 120) * 1000;
        } else if (res.status < 500) retry = false;
      } catch {
        err = new NotionError(0, "no_response");
      }
      if (!retry || attempt >= MAX_TRIES) throw err;
      await sleep(waitMs);
    }
  }

  async queryAll(dataSource: string, sortBy: string): Promise<NotionPage[]> {
    const out = new Map<string, NotionPage>();
    let cursor: string | undefined;
    for (;;) {
      const r = (await this.call(
        "POST",
        `data_sources/${dataSource}/query`,
        // Archived rows still count as saved. (Rows in the trash are never returned.)
        {
          page_size: 100,
          sorts: [{ property: sortBy, direction: "ascending" }],
          archive_status: "all",
          ...(cursor ? { start_cursor: cursor } : {}),
        },
        true,
      )) as { results: NotionPage[]; has_more: boolean; next_cursor: string | null; request_status?: { type: string } };
      if (r.request_status?.type === "incomplete") throw new JobError("Notion query result is incomplete (10,000-row limit)");
      for (const p of r.results) out.set(p.id, p);
      if (!r.has_more) return [...out.values()];
      if (!r.next_cursor) throw new JobError("Notion query result is incomplete (no cursor)");
      cursor = r.next_cursor;
    }
  }
  async create(dataSource: string, properties: Record<string, unknown>) {
    await this.call("POST", "pages", { parent: { type: "data_source_id", data_source_id: dataSource }, properties }, false);
  }
  async update(pageId: string, properties: Record<string, unknown>) {
    await this.call("PATCH", `pages/${pageId}`, { properties }, true);
  }
  async trash(pageId: string) {
    await this.call("PATCH", `pages/${pageId}`, { in_trash: true }, true);
  }
}
