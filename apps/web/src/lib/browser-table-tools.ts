import { exportCsv, parseCsv } from "./csv-tools";
import { parseExactJson } from "./json-tools";
import { boundedText, compareDecimal, decimal, FEATURE_BYTES, featureResult, isObject, reportWriter, requireChoice, workBudget, type Decimal } from "./browser-feature-core";

function table(source: string, delimiter: string) {
  boundedText(source);
  const rows = parseCsv(source, delimiter);
  if (!rows.length || rows[0].some((h) => !h.trim()) || new Set(rows[0]).size !== rows[0].length)
    throw new Error("Use a header row with nonempty, unique column names.");
  if (rows.some((r) => r.length !== rows[0].length))
    throw new Error("Every row must have the same number of columns as the header.");
  return { headers: rows[0], rows: rows.slice(1) };
}

function columns(source: string, headers: string[], allowEmpty = false) {
  const names = source === "" ? [] : source.split(/\r\n|\r|\n/);
  if ((!names.length && !allowEmpty) || names.length > 200 || new Set(names).size !== names.length)
    throw new Error("Choose distinct column names, one per line.");
  const headerIdx = new Map<string, number>();
  for (let i = 0; i < headers.length; i++) headerIdx.set(headers[i], i);
  return names.map((name) => {
    const idx = headerIdx.get(name);
    if (idx === undefined) throw new Error(`Unknown column: ${name.slice(0, 100)}. Column names are case-sensitive.`);
    return idx;
  });
}

const exportTable = (rows: Iterable<string[]>, delimiter: string) =>
  exportCsv(rows, delimiter, {
    maxRows: 5000, maxBytes: FEATURE_BYTES,
    rowError: "Output exceeds 5,000 rows including the header. Use fewer records or measures.",
    byteError: "CSV output exceeds 256 KiB. Use fewer rows or columns.",
  });

type Sum = { value: bigint; scale: number };
function add(sum: Sum, value: Decimal): Sum {
  if (value.scale < -1000n || value.scale > 1000n)
    throw new Error("Summation supports decimal exponents from -1,000 to 1,000 after normalization.");
  if (!value.sign) return sum;
  const scale = Math.min(sum.scale, Number(value.scale));
  const lShift = sum.scale - scale, rShift = Number(value.scale) - scale;
  if (lShift + sum.value.toString().length > 2048 || rShift + value.digits.length > 2048)
    throw new Error("Exact sum exceeds the 2,048-digit working limit. Use a narrower numeric range.");
  const total = sum.value * 10n ** BigInt(lShift) + BigInt(value.sign) * BigInt(value.digits) * 10n ** BigInt(rShift);
  if (total.toString().length > 2048) throw new Error("Exact sum exceeds 2,048 digits.");
  return { value: total, scale };
}
function sumText(sum: Sum) {
  if (sum.value === 0n) return "0";
  const neg = sum.value < 0, raw = (neg ? -sum.value : sum.value).toString();
  const digits = sum.scale < 0 ? raw.padStart(-sum.scale + 1, "0") : raw, point = digits.length + sum.scale;
  const res = sum.scale >= 0 ? digits + "0".repeat(sum.scale) : (digits.slice(0, point) + "." + digits.slice(point)).replace(/0+$/, "").replace(/\.$/, "");
  return (neg ? "-" : "") + res;
}

export function runTableTool(id: string, input: string, secondary: string, options: Record<string, string>) {
  boundedText(secondary, "Additional input");
  const delimiter = options.delimiter ?? ",", source = table(input, delimiter), tick = workBudget();
  let rows: Iterable<string[]> = [], summary = "";
  if (id === "table-sort") {
    const [col] = columns(options.column ?? "", source.headers);
    requireChoice(options.type, ["text", "number"], "sort type");
    requireChoice(options.direction, ["asc", "desc"], "sort direction");
    const ordered = source.rows.map((row, index) => ({ row, index, number: options.type === "number" ? decimal(row[col]) : null }));
    ordered.sort((a, b) => {
      tick();
      const cmp = a.number && b.number ? compareDecimal(a.number, b.number) : a.row[col] === b.row[col] ? 0 : a.row[col] < b.row[col] ? -1 : 1;
      return (options.direction === "desc" ? -cmp : cmp) || a.index - b.index;
    });
    rows = [source.headers, ...ordered.map((r) => r.row)];
    summary = `${source.rows.length} rows sorted; equal keys keep source order.`;
  } else if (id === "table-dedupe") {
    const keys = columns(options.columns ?? "", source.headers);
    requireChoice(options.keep, ["first", "last"], "survivor policy");
    const selected = new Map<string, number>();
    const singleKey = keys.length === 1 ? keys[0] : -1;
    const keepLast = options.keep === "last";
    source.rows.forEach((row, i) => {
      tick(keys.length);
      const key = singleKey >= 0 ? row[singleKey] : JSON.stringify(keys.map((k) => row[k]));
      if (keepLast || !selected.has(key)) selected.set(key, i);
    });
    const indices = new Set(selected.values());
    rows = [source.headers, ...source.rows.filter((_, i) => indices.has(i))];
    summary = `${source.rows.length - indices.size} duplicate rows removed; ${indices.size} survivors remain in source order.`;
  } else if (id === "table-group") {
    const keys = columns(options.columns ?? "", source.headers, true);
    const sumCol = options.sum ? columns(options.sum, source.headers)[0] : -1;
    const headers = keys.map((i) => source.headers[i]).concat("row_count", ...(sumCol >= 0 ? ["sum:" + source.headers[sumCol]] : []));
    if (new Set(headers).size !== headers.length)
      throw new Error("A grouping column conflicts with row_count or the generated sum header. Rename it first.");
    const groups = new Map<string, { key: string[]; count: number; sum: Sum }>();
    const singleKey = keys.length === 1 ? keys[0] : -1;
    for (const row of source.rows) {
      tick(keys.length + 1);
      const identity = singleKey >= 0 ? row[singleKey] : JSON.stringify(keys.map((i) => row[i]));
      let g = groups.get(identity);
      if (!g) {
        g = { key: singleKey >= 0 ? [row[singleKey]] : keys.map((i) => row[i]), count: 0, sum: { value: 0n, scale: 0 } };
        groups.set(identity, g);
      }
      g.count++;
      if (sumCol >= 0) g.sum = add(g.sum, decimal(row[sumCol]));
    }
    rows = (function* () {
      yield headers;
      for (const g of groups.values()) yield [...g.key, String(g.count), ...(sumCol >= 0 ? [sumText(g.sum)] : [])];
    })();
    summary = `${source.rows.length} rows summarized into ${groups.size} groups${sumCol >= 0 ? " with exact decimal sums" : ""}.`;
  } else if (id === "table-unpivot") {
    const ids = columns(options.columns ?? "", source.headers, true), measures = columns(options.measures ?? "", source.headers);
    const idSet = new Set(ids);
    if (measures.some((m) => idSet.has(m))) throw new Error("Identity and measure columns must be disjoint.");
    const headers = ids.map((i) => source.headers[i]).concat("field", "value");
    if (new Set(headers).size !== headers.length) throw new Error("Identity columns cannot be named field or value. Rename them first.");
    if (source.rows.length * measures.length + 1 > 5000) throw new Error("Reshaping would exceed 5,000 rows. Select fewer rows or measures.");
    rows = (function* () {
      yield headers;
      for (const row of source.rows) {
        const idVals = ids.map((i) => row[i]);
        for (const m of measures) { tick(ids.length + 1); yield [...idVals, source.headers[m], row[m]]; }
      }
    })();
    summary = `${source.rows.length} wide rows become ${source.rows.length * measures.length} field/value rows.`;
  } else if (id === "table-append") {
    const additional = table(secondary, delimiter);
    requireChoice(options.mode, ["strict", "union"], "schema policy");
    if (source.rows.length + additional.rows.length + 1 > 5000) throw new Error("Combined table exceeds 5,000 rows including the header.");
    const headers = [...source.headers], headerSet = new Set(headers);
    for (const h of additional.headers) if (!headerSet.has(h)) { headerSet.add(h); headers.push(h); }
    if (options.mode === "strict" && (headers.length !== source.headers.length || headers.length !== additional.headers.length))
      throw new Error("Strict append requires the same header names in both tables; their order may differ.");
    if (headers.length > 200) throw new Error("Combined schema exceeds 200 columns.");
    rows = (function* () {
      yield headers;
      for (const data of [source, additional]) {
        const dataHeaderIdx = new Map<string, number>();
        for (let j = 0; j < data.headers.length; j++) dataHeaderIdx.set(data.headers[j], j);
        const idx = headers.map((h) => dataHeaderIdx.get(h) ?? -1);
        for (const row of data.rows) { tick(idx.length); yield idx.map((i) => (i < 0 ? "" : row[i])); }
      }
    })();
    summary = `${source.rows.length + additional.rows.length} rows aligned by header name. Missing union columns become empty cells.`;
  } else if (id === "table-rename") {
    const mapping = parseExactJson(secondary);
    if (!isObject(mapping) || !Object.keys(mapping).length || Object.keys(mapping).length > 200)
      throw new Error("Provide an object mapping 1–200 existing headers to new names.");
    const sourceHeaderSet = new Set(source.headers);
    for (const [name, next] of Object.entries(mapping)) {
      if (!sourceHeaderSet.has(name)) throw new Error(`Unknown header: ${name.slice(0, 100)}.`);
      if (typeof next !== "string" || !next.trim()) throw new Error("New header names must be nonempty strings.");
    }
    const headers = source.headers.map((n) => (Object.hasOwn(mapping, n) ? (mapping[n] as string) : n));
    if (new Set(headers).size !== headers.length) throw new Error("The mapping creates duplicate headers. Choose distinct destinations.");
    rows = [headers, ...source.rows];
    summary = `${Object.keys(mapping).length} headers renamed. Row values are unchanged before CSV formula protection.`;
  } else if (id === "table-reconcile") {
    const after = table(secondary, delimiter), [lKey] = columns(options.column ?? "", source.headers), [rKey] = columns(options.column ?? "", after.headers);
    const afterHeaderIdx = new Map<string, number>();
    for (let j = 0; j < after.headers.length; j++) afterHeaderIdx.set(after.headers[j], j);
    if (source.headers.length !== after.headers.length || source.headers.some((h) => !afterHeaderIdx.has(h)))
      throw new Error("Reconciliation requires matching header names; order may differ. Align schemas first.");
    const reorder = source.headers.map((h) => afterHeaderIdx.get(h)!);
    const index = (data: typeof source, key: number) => {
      const m = new Map<string, { row: string[]; line: number }>();
      data.rows.forEach((row, i) => {
        if (!row[key] || m.has(row[key])) throw new Error(`Row ${i + 2}: reconciliation keys must be nonempty and unique in each input.`);
        m.set(row[key], { row, line: i + 2 });
      });
      return m;
    };
    const beforeIdx = index(source, lKey), afterIdx = index(after, rKey), review: string[][] = [], writer = reportWriter();
    writer.raw('{"columns":'); writer.json(source.headers); writer.raw(',"changes":[');
    let added = 0, removed = 0, changed = 0;
    for (const key of new Set([...beforeIdx.keys(), ...afterIdx.keys()])) {
      tick(source.headers.length);
      const before = beforeIdx.get(key), next = afterIdx.get(key), nextRow = next ? reorder.map((i) => next.row[i]) : null;
      const diff = source.headers.filter((_, i) => !before || !nextRow || before.row[i] !== nextRow[i]);
      if (!diff.length) continue;
      const status = !before ? "added" : !next ? "removed" : "changed";
      if (status === "added") added++; else if (status === "removed") removed++; else changed++;
      if (review.length) writer.raw(",");
      writer.json({ key, status, beforeRow: before?.line ?? null, afterRow: next?.line ?? null, before: before?.row ?? null, after: nextRow, changedColumns: diff });
      review.push([key, status, before ? String(before.line) : "—", next ? String(next.line) : "—", diff.join(", ")]);
    }
    writer.raw("]}");
    return featureResult(writer.finish(), "table-reconciliation.json", `${added} added · ${removed} removed · ${changed} changed. Row numbers count parsed records, including the header.`, {
      columns: ["Key", "Change", "Before row", "After row", "Changed columns"], rows: review,
    });
  } else throw new Error("Choose a table preparation task.");
  return featureResult(exportTable(rows, delimiter), id + ".csv", summary + " CSV export protects spreadsheet formulas.");
}
