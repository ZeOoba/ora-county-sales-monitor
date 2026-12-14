/** Property types of the two job databases, and conversion between SDK cell values, plain values and Notion REST. */
export type Kind = "title" | "rich_text" | "number" | "select" | "multi_select" | "date";
export type Schema = Record<string, Kind>;
export type Plain = string | number | string[] | null;
export type Row = Record<string, Plain>;

export const COMPS: Schema = {
  "Property Address": "title",
  "Comp Key": "rich_text",
  County: "select",
  State: "select",
  Market: "select",
  "Parcel ID": "rich_text",
  "Sale Date": "date",
  "Sale Price": "number",
  "Building SF": "number",
  "SF Source": "select",
  "Price PSF": "number",
  Buyer: "rich_text",
  Seller: "rich_text",
  "Use Code": "rich_text",
  "Use Description": "rich_text",
  "Validity Code": "rich_text",
  "Convey Number": "rich_text",
  "Instrument Type": "rich_text",
  "Assessed Value": "number",
  "Parcel Count": "number",
  Flags: "multi_select",
  Source: "rich_text",
  "First Seen": "date",
  "Days to First Seen": "number",
  "Last Synced": "date",
};

export const COVERAGE: Schema = {
  Name: "title",
  "Coverage Key": "rich_text",
  County: "select",
  State: "select",
  "Run Date": "date",
  "Window Start": "date",
  Status: "select",
  "Raw Rows": "number",
  Transactions: "number",
  "Clean $/SF Rows": "number",
  "NONARMS Rows": "number",
  "Median PSF": "number",
  "Newest Sale Date": "date",
  "Newest Entry Date": "date",
  Notes: "rich_text",
  /** Job memory, Hamilton's rows only: parcel -> [footprint SF or 0, date looked up], as JSON. */
  "SF Cache": "rich_text",
};

/** The Workers SDK's cell value: [] for blank, [["text"]], or a date mention. */
export type Cell = unknown[];

function cellToPlain(kind: Kind, cell: Cell, name: string): Plain {
  if (kind === "date") {
    if (!cell.length) return null;
    const start = /"start_date":"(\d{4}-\d{2}-\d{2})"/.exec(JSON.stringify(cell))?.[1];
    if (!start) throw new Error(`no date in ${name}`);
    return start;
  }
  const text = cell.map((c) => String((c as unknown[])[0])).join("");
  if (kind === "number") {
    if (text === "") return null;
    const n = Number(text);
    if (!Number.isFinite(n)) throw new Error(`not a number in ${name}`);
    return n;
  }
  if (kind === "select") return text || null;
  if (kind === "multi_select") return text ? text.split(",") : [];
  return text;
}

/** Notion accepts at most 2,000 characters per text object; split on whole code points, with room to spare. */
const chunks = (s: string) => (s.match(/[\s\S]{1,1900}/gu) ?? []).map((content) => ({ text: { content } }));

/** Plain row -> REST `properties`. Blank values are sent explicitly, so an update clears them. */
export function writeProps(row: Row, schema: Schema): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(row)) {
    const kind = schema[name];
    if (!kind) throw new Error(`unknown property: ${name}`);
    if (kind === "title" || kind === "rich_text") out[name] = { [kind]: chunks((v as string | null) ?? "") };
    else if (kind === "number") out[name] = { number: v };
    else if (kind === "select") out[name] = { select: v ? { name: v } : null };
    else if (kind === "multi_select") out[name] = { multi_select: ((v as string[] | null) ?? []).map((n) => ({ name: n })) };
    else out[name] = { date: v ? { start: v } : null };
  }
  return out;
}

export function plainFromCells(cells: Record<string, Cell>, schema: Schema): Row {
  return Object.fromEntries(
    Object.entries(cells).map(([name, cell]) => {
      const kind = schema[name];
      if (!kind) throw new Error(`unknown property: ${name}`);
      return [name, cellToPlain(kind, cell, name)];
    }),
  );
}

export const toNotion = (cells: Record<string, Cell>, schema: Schema) => writeProps(plainFromCells(cells, schema), schema);

/** REST response `properties` -> plain row, every schema property present. */
export function readProps(props: Record<string, unknown>, schema: Schema): Row {
  const out: Row = {};
  for (const [name, kind] of Object.entries(schema)) {
    const v = (props[name] as Record<string, unknown> | undefined)?.[kind];
    if (kind === "title" || kind === "rich_text") {
      out[name] = ((v as { plain_text: string }[] | undefined) ?? []).map((t) => t.plain_text).join("");
    } else if (kind === "number") out[name] = (v as number | null | undefined) ?? null;
    else if (kind === "select") out[name] = (v as { name: string } | null | undefined)?.name ?? null;
    else if (kind === "multi_select") out[name] = ((v as { name: string }[] | undefined) ?? []).map((o) => o.name);
    else out[name] = (v as { start: string } | null | undefined)?.start.slice(0, 10) ?? null;
  }
  return out;
}
