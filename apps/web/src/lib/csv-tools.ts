import { utf8Bytes } from "./json-tools";

const FORMULA = /^[\s]*[=+@-]/;

export function parseCsv(text: string, delimiter = ","): string[][] {
  if (delimiter !== "," && delimiter !== ";" && delimiter !== "\t")
    throw new Error("Unsupported delimiter");
  if (text.length > 262144) throw new Error("CSV exceeds 256 KiB");
  text = text.replace(/^\uFEFF/, "");
  if (!text) return [];
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false, closed = false;
  const cell = () => {
    row.push(field); field = ""; closed = false;
    if (row.length > 200) throw new Error("CSV exceeds 200 columns");
  };
  const record = () => {
    cell(); rows.push(row); row = [];
    if (rows.length > 5000) throw new Error("CSV exceeds 5,000 rows");
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else field += c;
      continue;
    }
    if (c === delimiter) { cell(); continue; }
    if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; record(); continue; }
    if (closed) throw new Error("Unexpected character after a closing quote");
    if (c === '"') { if (field) throw new Error("Quote inside an unquoted field"); quoted = true; }
    else field += c;
  }
  if (quoted) throw new Error("Unclosed quoted field");
  if (field || closed || row.length || (!text.endsWith("\n") && !text.endsWith("\r"))) record();
  return rows;
}

export function prepareCsvSearch(rows: string[][], firstRow: number) {
  return rows.map((cells, index) => ({ cells, index: index + firstRow, search: cells.map((c) => c.toLowerCase()) }));
}

export function filterCsvRows(rows: ReturnType<typeof prepareCsvSearch>, query: string, column: number) {
  const needle = query.toLowerCase();
  if (!needle && column >= 0) return rows;
  return rows.filter((row) => column < 0 ? row.search.some((c) => c.includes(needle)) : (row.search[column] ?? "").includes(needle));
}

export function exportCsv(
  rows: Iterable<string[]>,
  delimiter = ",",
  limits?: { maxRows?: number; maxBytes?: number; rowError?: string; byteError?: string },
) {
  if (delimiter !== "," && delimiter !== ";" && delimiter !== "\t") throw new Error("Unsupported delimiter.");
  const maxRows = limits?.maxRows ?? 5001, maxBytes = limits?.maxBytes ?? 1048576;
  const rowError = limits?.rowError ?? "CSV export supports at most 5,001 rows including headers.";
  const byteError = limits?.byteError ?? "CSV export exceeds 1 MiB. Narrow the selection.";
  const parts: string[] = ["\ufeff"];
  let bytes = 3, count = 0;
  for (const row of rows) {
    if (++count > maxRows) throw new Error(rowError);
    if (row.length > 200) throw new Error("CSV export supports at most 200 columns.");
    const cols = row.length;
    bytes += (cols > 1 ? cols - 1 : 0) + 2;
    for (let i = 0; i < cols; i++) {
      if (i) parts.push(delimiter);
      const value = row[i];
      const safe = FORMULA.test(value) ? "'" + value : value;
      const escaped = safe.includes('"') ? safe.replaceAll('"', '""') : safe;
      bytes += utf8Bytes(escaped) + 2;
      if (bytes > maxBytes) throw new Error(byteError);
      parts.push('"', escaped, '"');
    }
    parts.push("\r\n");
  }
  return parts.join("");
}

export function profileColumn(rows: string[][], column: number, width: number) {
  if (rows.length > 5000 || width > 200 || column < 0 || column >= width)
    throw new Error("Choose a valid column within 5,000 rows and 200 columns.");
  const values = new Map<string, number>();
  let missing = 0, blank = 0, numeric = 0, min = Infinity, max = -Infinity, sum = 0, irregular = 0;
  for (const row of rows) {
    if (row.length !== width) irregular++;
    if (column >= row.length) { missing++; continue; }
    const value = row[column];
    if (!value.trim()) { blank++; continue; }
    values.set(value, (values.get(value) ?? 0) + 1);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
      const n = Number(value);
      if (Number.isFinite(n)) { numeric++; min = Math.min(min, n); max = Math.max(max, n); sum += n; }
    }
  }
  const common: [string, number][] = [];
  const compare = (a: [string, number], b: [string, number]) => b[1] - a[1] || a[0].localeCompare(b[0]);
  for (const entry of values) {
    if (common.length === 5 && compare(entry, common[4]) >= 0) continue;
    let index = 0;
    while (index < common.length && compare(entry, common[index]) >= 0) index++;
    common.splice(index, 0, entry);
    if (common.length > 5) common.pop();
  }
  return { total: rows.length, missing, blank, distinct: values.size, numeric, min: numeric ? min : null, max: numeric ? max : null, mean: numeric && Number.isFinite(sum) ? sum / numeric : null, common, irregular };
}

export function csvToJson(rows: string[][]) {
  if (!rows.length) throw new Error("CSV needs a header row.");
  const headers = rows[0].map((h) => h.trim());
  if (!headers.length || headers.length > 200 || headers.some((h) => !h))
    throw new Error("Headers must be nonempty, with at most 200 columns.");
  if (new Set(headers).size !== headers.length) throw new Error("Headers must be unique after trimming.");
  if (rows.length > 5000) throw new Error("Conversion supports up to 5,000 CSV rows.");
  let bytes = 4;
  const records = rows.slice(1).map((row, i) => {
    if (row.length !== headers.length) throw new Error(`CSV row ${i + 2} has ${row.length} cells; expected ${headers.length}.`);
    const text = JSON.stringify(Object.fromEntries(headers.map((h, j) => [h, row[j]])));
    bytes += utf8Bytes(text) + 4;
    if (bytes > 1048576) throw new Error("JSON output exceeds 1 MiB.");
    return text;
  });
  return { text: "[\n" + records.map((r) => "  " + r).join(",\n") + "\n]", rows: records.length, columns: headers.length };
}
