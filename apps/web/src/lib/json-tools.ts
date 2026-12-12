import { exportCsv } from "./csv-tools";

export class JsonNumber {
  constructor(readonly raw: string) {}
}
export type JsonValue = null | boolean | string | JsonNumber | JsonValue[] | { [key: string]: JsonValue };
export type JsonNode = { path: string; depth: number; label: string; value: string; container: boolean };
export type JsonChange = { path: string; kind: "added" | "removed" | "changed"; before?: string; after?: string };

export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

export function isJsonObject(v: JsonValue): v is Record<string, JsonValue> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof JsonNumber);
}

export function jsonKind(value: JsonValue) {
  return value === null ? "null" : value instanceof JsonNumber ? "number" : Array.isArray(value) ? "array" : typeof value;
}

const JSON_NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const INVALID_POINTER_ESCAPE_RE = /~(?![01])/;
const ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;

export function parseExactJson(source: string): JsonValue {
  if (source.length > 262144 || utf8Bytes(source) > 262144) throw new Error("JSON input exceeds 256 KiB.");
  const len = source.length;
  let cursor = 0, values = 0;
  const whitespace = () => {
    while (cursor < len) {
      const c = source.charCodeAt(cursor);
      if (c === 32 || c === 9 || c === 10 || c === 13) cursor++; else break;
    }
  };
  const invalid = (): never => { throw new Error("Invalid JSON at position " + cursor); };
  const string = (): string => {
    const start = cursor++;
    let escaped = false;
    while (cursor < len) {
      const c = source.charCodeAt(cursor++);
      if (c === 34) return escaped ? JSON.parse(source.slice(start, cursor)) : source.slice(start + 1, cursor - 1);
      if (c === 92) { escaped = true; cursor++; }
      else if (c < 32) return invalid();
    }
    return invalid();
  };
  const parse = (depth: number): JsonValue => {
    if (depth > 40 || ++values > 10000) throw new Error("JSON supports at most 40 nesting levels and 10,000 values.");
    whitespace();
    const code = source.charCodeAt(cursor);
    if (code === 123) {
      cursor++;
      const object: Record<string, JsonValue> = Object.create(null);
      whitespace();
      if (source.charCodeAt(cursor) === 125) { cursor++; return object; }
      for (;;) {
        whitespace();
        if (source.charCodeAt(cursor) !== 34) return invalid();
        const key = string();
        if (Object.hasOwn(object, key)) throw new Error("Duplicate JSON key: " + key.slice(0, 100));
        whitespace();
        if (source.charCodeAt(cursor++) !== 58) return invalid();
        object[key] = parse(depth + 1);
        whitespace();
        const d = source.charCodeAt(cursor++);
        if (d === 125) return object;
        if (d !== 44) return invalid();
      }
    }
    if (code === 91) {
      cursor++;
      const array: JsonValue[] = [];
      whitespace();
      if (source.charCodeAt(cursor) === 93) { cursor++; return array; }
      for (;;) {
        array.push(parse(depth + 1));
        whitespace();
        const d = source.charCodeAt(cursor++);
        if (d === 93) return array;
        if (d !== 44) return invalid();
      }
    }
    if (code === 34) return string();
    if (code === 110 && source.startsWith("null", cursor)) { cursor += 4; return null; }
    if (code === 116 && source.startsWith("true", cursor)) { cursor += 4; return true; }
    if (code === 102 && source.startsWith("false", cursor)) { cursor += 5; return false; }
    JSON_NUMBER_RE.lastIndex = cursor;
    const match = JSON_NUMBER_RE.exec(source);
    if (!match) return invalid();
    if (match[0].length > 1024) throw new Error("JSON number tokens are limited to 1,024 characters.");
    cursor = JSON_NUMBER_RE.lastIndex;
    return new JsonNumber(match[0]);
  };
  const result = parse(0);
  whitespace();
  if (cursor !== len) return invalid();
  return result;
}

export function stringifyExactJson(value: JsonValue): string {
  const out: string[] = [];
  const write = (v: JsonValue) => {
    if (v instanceof JsonNumber) out.push(v.raw);
    else if (Array.isArray(v)) {
      out.push("[");
      for (let i = 0; i < v.length; i++) { if (i) out.push(","); write(v[i]); }
      out.push("]");
    } else if (v !== null && typeof v === "object") {
      out.push("{");
      const keys = Object.keys(v);
      for (let i = 0; i < keys.length; i++) { if (i) out.push(","); out.push(JSON.stringify(keys[i]), ":"); write(v[keys[i]]); }
      out.push("}");
    } else out.push(JSON.stringify(v));
  };
  write(value);
  return out.join("");
}

export const pointerEscape = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");

export function pointerSegments(pointer: string) {
  if (pointer.length > 4096) throw new Error("JSON Pointer exceeds 4,096 characters.");
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) throw new Error("Use an empty pointer for root, or start with /.");
  return pointer.slice(1).split("/").map((part) => {
    if (INVALID_POINTER_ESCAPE_RE.test(part)) throw new Error("Only ~0 and ~1 are valid pointer escapes.");
    return part.includes("~") ? part.replaceAll("~1", "/").replaceAll("~0", "~") : part;
  });
}

export function resolvePointerSegments(root: JsonValue, segments: readonly string[]): { found: true; value: JsonValue } | { found: false } {
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (current === null || typeof current !== "object" || current instanceof JsonNumber) return { found: false };
    if (Array.isArray(current)) {
      if (!ARRAY_INDEX_RE.test(segment) || !Object.hasOwn(current, segment)) return { found: false };
      current = current[Number(segment)];
    } else {
      if (!Object.hasOwn(current, segment)) return { found: false };
      current = current[segment];
    }
  }
  return { found: true, value: current };
}

export const resolvePointer = (root: JsonValue, pointer: string) => resolvePointerSegments(root, pointerSegments(pointer));

function formatJsonSource(text: string) {
  const out: string[] = [];
  const indents = ["\n"];
  const indent = (d: number) => (indents[d] ??= "\n" + "  ".repeat(d));
  let depth = 0, i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 34) {
      const start = i++;
      while (i < text.length) { const c = text.charCodeAt(i++); if (c === 34) break; if (c === 92) i++; }
      out.push(text.slice(start, i));
    } else if (code === 123 || code === 91) { out.push(code === 123 ? "{" : "[", indent(++depth)); i++; }
    else if (code === 125 || code === 93) { depth--; out.push(indent(depth), code === 125 ? "}" : "]"); i++; }
    else if (code === 44) { out.push(",", indent(depth)); i++; }
    else if (code === 58) { out.push(": "); i++; }
    else if (code === 32 || code === 9 || code === 10 || code === 13) i++;
    else {
      const start = i++;
      while (i < text.length) { const c = text.charCodeAt(i); if (c === 44 || c === 125 || c === 93 || c === 32 || c === 9 || c === 10 || c === 13) break; i++; }
      out.push(text.slice(start, i));
    }
  }
  return out.join("");
}

export function inspectJson(text: string) {
  if (text.length > 262144) throw new Error("JSON exceeds 256 KiB");
  let value: unknown;
  try { value = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch (e) { throw new Error("Invalid JSON: " + (e instanceof Error ? e.message : "syntax error")); }
  const nodes: JsonNode[] = [];
  const visit = (v: unknown, path: string, depth: number, label: string) => {
    if (depth > 40) throw new Error("JSON exceeds the inspection depth of 40");
    if (nodes.length >= 10000) throw new Error("JSON exceeds 10,000 inspected values");
    const container = v !== null && typeof v === "object";
    nodes.push({
      path, depth, label, container,
      value: container ? (Array.isArray(v) ? `Array (${v.length})` : `Object (${Object.keys(v).length})`) : typeof v === "number" && !Number.isFinite(v) ? String(v) : JSON.stringify(v),
    });
    if (container) for (const [key, child] of Object.entries(v)) visit(child, path + "/" + pointerEscape(key), depth + 1, key);
  };
  visit(value, "", 0, "root");
  let formatted: string | undefined;
  return { nodes, get formatted() { return (formatted ??= formatJsonSource(text.replace(/^\uFEFF/, ""))); } };
}

export function visibleJsonNodes(nodes: JsonNode[], collapsed: ReadonlySet<string>, query = "") {
  const needle = query.toLowerCase();
  if (needle) {
    const matched: JsonNode[] = [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.path.toLowerCase().includes(needle) || n.label.toLowerCase().includes(needle) || n.value.toLowerCase().includes(needle) || (n.path + " " + n.label + " " + n.value).toLowerCase().includes(needle)) {
        matched.push(n);
      }
    }
    return matched;
  }
  const visible: JsonNode[] = [];
  let hiddenBelow = Infinity;
  for (const node of nodes) {
    if (node.depth > hiddenBelow) continue;
    hiddenBelow = Infinity;
    visible.push(node);
    if (node.container && collapsed.has(node.path)) hiddenBelow = node.depth;
  }
  return visible;
}

export function compareJson(before: JsonValue, after: JsonValue) {
  const changes: JsonChange[] = [];
  let bytes = 0;
  const add = (change: JsonChange) => {
    bytes += utf8Bytes(JSON.stringify(change));
    if (changes.length >= 2000 || bytes > 1048576) throw new Error("Comparison exceeds 2,000 changes or 1 MiB. Compare a smaller subtree.");
    changes.push(change);
  };
  const visit = (a: JsonValue, b: JsonValue, path: string) => {
    if (a === b) return;
    if (a instanceof JsonNumber && b instanceof JsonNumber) { if (a.raw !== b.raw) add({ path, kind: "changed", before: a.raw, after: b.raw }); return; }
    const kind = jsonKind(a);
    if (kind !== jsonKind(b)) { add({ path, kind: "changed", before: stringifyExactJson(a), after: stringifyExactJson(b) }); return; }
    if (Array.isArray(a)) {
      const right = b as JsonValue[], maxLen = Math.max(a.length, right.length);
      for (let i = 0; i < maxLen; i++) {
        const child = path + "/" + i;
        if (i >= a.length) add({ path: child, kind: "added", after: stringifyExactJson(right[i]) });
        else if (i >= right.length) add({ path: child, kind: "removed", before: stringifyExactJson(a[i]) });
        else visit(a[i], right[i], child);
      }
      return;
    }
    if (kind === "object") {
      const left = a as Record<string, JsonValue>, right = b as Record<string, JsonValue>;
      for (const key of Object.keys(left)) {
        const child = path + "/" + pointerEscape(key);
        if (!Object.hasOwn(right, key)) add({ path: child, kind: "removed", before: stringifyExactJson(left[key]) });
        else visit(left[key], right[key], child);
      }
      for (const key of Object.keys(right)) if (!Object.hasOwn(left, key)) add({ path: path + "/" + pointerEscape(key), kind: "added", after: stringifyExactJson(right[key]) });
      return;
    }
    const x = stringifyExactJson(a), y = stringifyExactJson(b);
    if (x !== y) add({ path, kind: "changed", before: x, after: y });
  };
  visit(before, after, "");
  return changes;
}

export function jsonToCsv(value: JsonValue, delimiter = ",") {
  if (!Array.isArray(value) || value.length > 5000) throw new Error("Choose a JSON array with at most 5,000 objects.");
  const headers: string[] = [], seen = new Set<string>();
  for (const record of value) {
    if (!isJsonObject(record)) throw new Error("Every array item must be an object.");
    for (const key of Object.keys(record)) if (!seen.has(key)) {
      seen.add(key); headers.push(key);
      if (headers.length > 200) throw new Error("JSON conversion supports at most 200 distinct columns.");
    }
  }
  if (!headers.length) throw new Error("No object fields are available to export.");
  let cells = 0;
  function* rows() {
    yield headers;
    const width = headers.length;
    for (const record of value as Record<string, JsonValue>[]) {
      const row = new Array<string>(width);
      for (let i = 0; i < width; i++) {
        const v = record[headers[i]];
        const text = v === undefined ? "" : typeof v === "string" ? v : stringifyExactJson(v);
        cells += utf8Bytes(text) + 3;
        if (cells > 1048576) throw new Error("CSV output exceeds 1 MiB.");
        row[i] = text;
      }
      yield row;
    }
  }
  return { text: exportCsv(rows(), delimiter), rows: value.length, headers };
}

export function jsonlRecords(text: string, retainValues = true) {
  if (text.length > 262144 || utf8Bytes(text) > 262144) throw new Error("JSONL input exceeds 256 KiB.");
  const lines = text.split(/\r?\n/);
  if (lines.length > 5000) throw new Error("JSONL supports up to 5,000 lines.");
  const out: { line: number; raw: string; search: string; level: string; error: string; value: JsonValue | null }[] = [];
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index];
    if (!raw.trim()) continue;
    try {
      const value = parseExactJson(raw);
      let level = "unclassified";
      if (isJsonObject(value)) {
        const candidate = value.level ?? value.severity;
        if (typeof candidate === "string") level = candidate.trim().toLowerCase().slice(0, 80) || "unclassified";
      }
      out.push({ line: index + 1, raw, search: raw.toLowerCase(), level, error: "", value: retainValues ? value : null });
    } catch (e) {
      out.push({ line: index + 1, raw, search: raw.toLowerCase(), level: "invalid", error: e instanceof Error ? e.message : "Invalid JSON", value: null });
    }
  }
  return out;
}

export function filterJsonl(records: ReturnType<typeof jsonlRecords>, query: string, level: string | null) {
  const needle = query.trim().toLowerCase();
  return records.filter((r) => (level === null || r.level === level) && r.search.includes(needle));
}
