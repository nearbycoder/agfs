import { browserTaskPool } from "./browser-helpers";
import { exportCsv, parseCsv } from "./csv-tools";
import {
  isJsonObject,
  jsonKind,
  parseExactJson,
  pointerEscape,
  pointerSegments,
  resolvePointer,
  resolvePointerSegments,
  stringifyExactJson,
  utf8Bytes,
  type JsonValue,
} from "./json-tools";
import type { AgentToolId } from "./tool-catalogs";

export const AGENT_TEXT_LIMIT = 262144;
export type ContextFile = { path: string; text: string; etag?: string | null };
export type AgentOutput = { output: string; filename: string; summary: string };

export function boundedAgentText(text: string) {
  if (text.length > AGENT_TEXT_LIMIT || utf8Bytes(text) > AGENT_TEXT_LIMIT)
    throw new Error("Input and generated output are limited to 256 KiB.");
  return text;
}

export function promptVariables(template: string, source: string) {
  const value: unknown = JSON.parse(source);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Variables must be a JSON object of strings.");
  const vars = value as Record<string, unknown>, missing = new Set<string>();
  const output = template.replace(/\{\{\s*([a-zA-Z_][\w.-]*)\s*\}\}/g, (_, key: string) => {
    if (!Object.hasOwn(vars, key)) { missing.add(key); return ""; }
    if (typeof vars[key] !== "string") throw new Error("Variable " + key + " must be a string.");
    return vars[key];
  });
  if (missing.size) throw new Error("Missing variables: " + [...missing].join(", "));
  return boundedAgentText(output);
}

export function chunkContext(source: string, maxCharacters: number, overlapLines: number) {
  boundedAgentText(source);
  if (!Number.isInteger(maxCharacters) || maxCharacters < 100 || maxCharacters > 50000 || !Number.isInteger(overlapLines) || overlapLines < 0 || overlapLines > 20)
    throw new Error("Use a chunk size of 100–50,000 characters and overlap of 0–20 lines.");
  if (!source) return [];
  const lines = source.split(/\r\n|\n|\r/);
  if (lines.some((line) => line.length + 1 > maxCharacters))
    throw new Error("A line exceeds the chunk size. Increase the size to preserve whole lines.");
  const chunks: { index: number; startLine: number; endLine: number; text: string }[] = [];
  let start = 0;
  while (start < lines.length) {
    let end = start, size = 0;
    while (end < lines.length && size + lines[end].length + 1 <= maxCharacters) size += lines[end++].length + 1;
    if (chunks.length >= 500) throw new Error("More than 500 chunks. Increase the chunk size or reduce overlap.");
    chunks.push({ index: chunks.length + 1, startLine: start + 1, endLine: end, text: lines.slice(start, end).join("\n") });
    if (end === lines.length) break;
    start = Math.max(start + 1, end - overlapLines);
  }
  return chunks;
}

export function contextPack(files: ContextFile[], budget: number, instructions: string) {
  if (!files.length || files.length > 20 || new Set(files.map((f) => f.path)).size !== files.length)
    throw new Error("Choose 1–20 distinct files.");
  if (!Number.isInteger(budget) || budget < 100 || budget > 100000)
    throw new Error("Use an estimated token budget of 100–100,000.");
  const output = boundedAgentText(JSON.stringify({ version: 1, instructions, files }, null, 2));
  const estimatedTokens = Math.ceil(utf8Bytes(output) / 3);
  if (estimatedTokens > budget)
    throw new Error(`Pack needs about ${estimatedTokens.toLocaleString()} tokens (UTF-8 bytes ÷ 3). Narrow the files or increase the budget. No content was truncated.`);
  return { output, estimatedTokens };
}

export function readContextFiles(paths: string[], read: (path: string, signal: AbortSignal) => Promise<ContextFile>, signal: AbortSignal) {
  if (!paths.length || paths.length > 20 || new Set(paths).size !== paths.length || paths.some((p) => !p.startsWith("/")))
    throw new Error("Provide 1–20 distinct absolute file paths.");
  let bytes = 0;
  return browserTaskPool(
    paths,
    async (path, sig) => {
      const file = await read(path, sig);
      sig.throwIfAborted();
      bytes += utf8Bytes(file.text);
      if (bytes > 262144) throw new Error("Combined source files exceed 256 KiB. Narrow the selection.");
      return file;
    },
    { signal, shouldStop: () => bytes > 262144 },
  );
}

function csvTable(source: string, delimiter: string) {
  const rows = parseCsv(source, delimiter), header = rows[0];
  if (!header?.length || header.some((h) => !h.trim()) || new Set(header).size !== header.length)
    throw new Error("Provide nonempty, unique column headers.");
  if (rows.some((r) => r.length !== header.length))
    throw new Error("Every row must have the same number of columns as the header.");
  return rows;
}

export function projectCsv(source: string, columns: string[], delimiter = ",") {
  const rows = csvTable(source, delimiter);
  if (!columns.length || new Set(columns).size !== columns.length)
    throw new Error("Choose distinct column names, one per line, in output order.");
  const indices = columns.map((c) => { const i = rows[0].indexOf(c); if (i < 0) throw new Error("Unknown column: " + c); return i; });
  return exportCsv(rows.map((r) => indices.map((i) => r[i])), delimiter);
}

export function joinCsv(left: string, right: string, key: string, mode: string, delimiter = ",") {
  const a = csvTable(left, delimiter), b = csvTable(right, delimiter), ai = a[0].indexOf(key), bi = b[0].indexOf(key);
  if (ai < 0 || bi < 0) throw new Error("The join key must be a column in both tables.");
  if (mode !== "left" && mode !== "inner") throw new Error("Choose left or inner join.");
  const lookup = new Map<string, string[]>();
  for (let r = 1; r < b.length; r++) {
    const row = b[r];
    if (!row[bi] || lookup.has(row[bi])) throw new Error("Right-side keys must be nonempty and unique.");
    lookup.set(row[bi], row);
  }
  const extra = b[0].map((_, i) => i).filter((i) => i !== bi), used = new Set(a[0]);
  const names = extra.map((i) => { let n = b[0][i]; while (used.has(n)) n = "right." + n; used.add(n); return n; });
  const rows = [a[0].concat(names)];
  for (let r = 1; r < a.length; r++) {
    const row = a[r];
    const match = lookup.get(row[ai]);
    if (match || mode === "left") rows.push(row.concat(extra.map((i) => match?.[i] ?? "")));
  }
  return exportCsv(rows, delimiter);
}

export function csvMarkdown(source: string, delimiter = ",") {
  const rows = csvTable(source, delimiter);
  const esc = (s: string) => s.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r\n|\r|\n/g, " ").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const line = (r: string[]) => "| " + r.map(esc).join(" | ") + " |";
  return [line(rows[0]), line(rows[0].map(() => "---")), ...rows.slice(1).map(line)].join("\n") + "\n";
}

export function compareLineSets(left: string, right: string, mode: string, normalize: string) {
  const toLines = (s: string) => {
    if (!s) return [];
    const result = s.split(/\r\n|\n|\r/);
    if (/\r$|\n$/.test(s)) result.pop();
    if (result.length > 10000) throw new Error("Use at most 10,000 lines per input.");
    return normalize === "trim" ? result.map((l) => l.trim()) : result;
  };
  const a = new Set(toLines(left)), b = new Set(toLines(right));
  if (mode === "intersection") return [...a].filter((x) => b.has(x));
  if (mode === "left-only") return [...a].filter((x) => !b.has(x));
  if (mode === "right-only") return [...b].filter((x) => !a.has(x));
  if (mode === "union") return [...new Set([...a, ...b])];
  throw new Error("Unsupported set operation.");
}

export function compilePathGlob(glob: string) {
  if (!glob.startsWith("/") || glob.length > 256) throw new Error("Use absolute paths up to 4,096 characters and patterns up to 256.");
  const tokens: string[] = [];
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") { tokens.push("**/"); i++; } else tokens.push("**");
    } else tokens.push(glob[i]);
  }
  let bufA = new Uint8Array(0), bufB = new Uint8Array(0);
  return (path: string) => {
    if (!path.startsWith("/") || path.length > 4096) throw new Error("Use absolute paths up to 4,096 characters and patterns up to 256.");
    const needed = path.length + 1;
    if (bufA.length < needed) { bufA = new Uint8Array(needed); bufB = new Uint8Array(needed); }
    let prior = bufA, next = bufB;
    prior.fill(0, 0, needed);
    prior[0] = 1;
    for (let t = 0; t < tokens.length; t++) {
      const token = tokens[t];
      next.fill(0, 0, needed);
      if (token === "*" || token === "**" || token === "**/") {
        next[0] = prior[0];
        let reachable = !!prior[0];
        for (let j = 1; j <= path.length; j++) {
          if (token === "**/") { next[j] = +(!!prior[j] || (reachable && path[j - 1] === "/")); reachable ||= !!prior[j]; }
          else next[j] = +(!!prior[j] || (!!next[j - 1] && (token === "**" || path[j - 1] !== "/")));
        }
      } else for (let j = 1; j <= path.length; j++) next[j] = +(!!prior[j - 1] && (token === "?" ? path[j - 1] !== "/" : path[j - 1] === token));
      [prior, next] = [next, prior];
    }
    return !!prior[path.length];
  };
}

export const matchesPathGlob = (path: string, glob: string) => compilePathGlob(glob)(path);

export function testPathScope(source: string, pattern: string) {
  const paths = source.split(/\r\n|\n|\r/).filter(Boolean);
  if (paths.length > 500) throw new Error("Test at most 500 paths at a time.");
  if (paths.reduce((sum, p) => sum + p.length, 0) * pattern.length > 4000000) throw new Error("Scope test is too large. Use fewer paths or a shorter pattern.");
  if (!paths.length) return [];
  const matches = compilePathGlob(pattern);
  return paths.map((path) => ({ path, matches: matches(path) }));
}

export function mergePatch(target: JsonValue, patch: JsonValue): JsonValue {
  if (!isJsonObject(patch)) return patch;
  const output: Record<string, JsonValue> = Object.assign(Object.create(null), isJsonObject(target) ? target : {});
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete output[key];
    else output[key] = mergePatch(output[key] ?? null, value);
  }
  return output;
}

export function redactJson(source: string, pointers: string[]) {
  let root = parseExactJson(source);
  if (!pointers.length || pointers.length > 100) throw new Error("Provide 1–100 JSON Pointers, one per line.");
  const seen = new Set<string>();
  const parsed: { pointer: string; segments: string[] }[] = [];
  for (const pointer of pointers) {
    const segments = pointerSegments(pointer);
    if (!resolvePointerSegments(root, segments).found) throw new Error("Missing redaction path: " + pointer);
    if (!seen.has(pointer)) { seen.add(pointer); parsed.push({ pointer, segments }); }
  }
  parsed.sort((a, b) => b.segments.length - a.segments.length);
  for (const { segments } of parsed) {
    if (!segments.length) { root = "[REDACTED]"; continue; }
    const parent = segments.length === 1 ? { found: true as const, value: root } : resolvePointerSegments(root, segments.slice(0, -1));
    const container = parent.found ? parent.value : null;
    if (Array.isArray(container)) container[Number(segments.at(-1))] = "[REDACTED]";
    else if (container && isJsonObject(container)) container[segments.at(-1)!] = "[REDACTED]";
  }
  return stringifyExactJson(root);
}

export function jsonShape(source: string) {
  const root = parseExactJson(source), counts = new Map<string, { types: Set<string>; occurrences: number }>();
  const visit = (value: JsonValue, path: string) => {
    let info = counts.get(path);
    if (!info) { info = { types: new Set(), occurrences: 0 }; counts.set(path, info); }
    info.types.add(jsonKind(value)); info.occurrences++;
    if (Array.isArray(value)) for (const item of value) visit(item, path + "/*");
    else if (isJsonObject(value)) for (const [key, item] of Object.entries(value)) visit(item, path + "/" + pointerEscape(key));
  };
  visit(root, "");
  return [...counts].map(([path, v]) => ({ path, types: [...v.types].sort(), occurrences: v.occurrences }));
}

export function selectJsonRecords(source: string, pointer: string, expected: string, mode: string) {
  const root = parseExactJson(source);
  if (!Array.isArray(root)) throw new Error("Input must be a JSON array.");
  const segments = pointerSegments(pointer);
  if (!["equals", "contains", "exists", "missing"].includes(mode)) throw new Error("Unsupported record filter.");
  const expectedValue = mode === "equals" ? stringifyExactJson(parseExactJson(expected)) : expected;
  return root.filter((record) => {
    const result = resolvePointerSegments(record, segments);
    if (mode === "exists") return result.found;
    if (mode === "missing") return !result.found;
    if (!result.found) return false;
    return mode === "equals" ? stringifyExactJson(result.value) === expectedValue : (typeof result.value === "string" ? result.value : stringifyExactJson(result.value)).includes(expectedValue);
  });
}

export function arrayToJsonl(source: string) {
  const value = parseExactJson(source);
  if (!Array.isArray(value)) throw new Error("Input must be a JSON array.");
  return value.map(stringifyExactJson).join("\n") + (value.length ? "\n" : "");
}

export function jsonlToArray(source: string) {
  if (utf8Bytes(source) > 262144) throw new Error("Input exceeds 256 KiB.");
  const lines = source.split(/\r\n|\n|\r/);
  if (lines.length > 5001) throw new Error("JSONL supports at most 5,000 lines.");
  const records: JsonValue[] = [];
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    try { records.push(parseExactJson(line)); }
    catch (e) { throw new Error(`Line ${index + 1}: ${e instanceof Error ? e.message : "Invalid JSON"}`); }
  });
  let count = 0;
  const validate = (value: JsonValue, depth: number) => {
    if (depth > 40 || ++count > 10000) throw new Error("JSON supports at most 40 nesting levels and 10,000 values.");
    if (Array.isArray(value)) for (const child of value) validate(child, depth + 1);
    else if (isJsonObject(value)) for (const child of Object.values(value)) validate(child, depth + 1);
  };
  validate(records, 0);
  const output = stringifyExactJson(records);
  if (utf8Bytes(output) > 262144) throw new Error("JSON input exceeds 256 KiB.");
  return output;
}

const webhookEncoder = new TextEncoder();
const TIMESTAMP_RE = /^\d{1,12}$/;
const SIG_V1_RE = /^v1=[0-9a-f]{64}$/i;

function hexToBytes32(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function verifyAgentWebhook(body: string, secret: string, timestamp: string, signature: string, now = Date.now()) {
  if (!secret || secret.length > 4096) throw new Error("Provide a signing secret up to 4,096 characters.");
  if (!TIMESTAMP_RE.test(timestamp)) throw new Error("Timestamp must be Unix seconds from X-AGFS-Timestamp.");
  const parts = signature.split(",").map((s) => s.trim());
  if (!parts.length || parts.some((s) => !SIG_V1_RE.test(s))) throw new Error("Use the v1=<64 hex characters> signature header.");
  const key = await crypto.subtle.importKey("raw", webhookEncoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const payload = webhookEncoder.encode(timestamp + "." + body);
  const checks = await Promise.all(parts.map((part) => crypto.subtle.verify("HMAC", key, hexToBytes32(part.slice(3)), payload)));
  const ageSeconds = Math.floor(now / 1000) - Number(timestamp);
  const signatureValid = checks.some(Boolean), timestampFresh = ageSeconds >= 0 && ageSeconds <= 300;
  return { signatureValid, timestampFresh, ageSeconds, accepted: signatureValid && timestampFresh, note: "Also deduplicate X-AGFS-Event-ID in your receiver. This tool sends no network request." };
}

export async function runAgentTool(id: AgentToolId, input: string, secondary: string, options: Record<string, string>): Promise<AgentOutput> {
  boundedAgentText(input); boundedAgentText(secondary);
  let output: string, filename = id + ".json";
  const lines = (s: string) => s.split(/\r\n|\n|\r/).filter((v) => v.length > 0);
  switch (id) {
    case "context-chunker": output = JSON.stringify(chunkContext(input, Number(options.size), Number(options.overlap)), null, 2); break;
    case "prompt-variables": output = promptVariables(input, secondary); filename = "rendered-prompt.txt"; break;
    case "json-merge-patch": output = stringifyExactJson(mergePatch(parseExactJson(input), parseExactJson(secondary))); break;
    case "json-redactor": output = redactJson(input, lines(secondary)); break;
    case "json-shape": output = JSON.stringify(jsonShape(input), null, 2); break;
    case "json-records": output = stringifyExactJson(selectJsonRecords(input, options.pointer, options.expected, options.mode)); break;
    case "array-jsonl": output = arrayToJsonl(input); filename = "records.jsonl"; break;
    case "jsonl-array": output = jsonlToArray(input); break;
    case "csv-project": output = projectCsv(input, lines(secondary), options.delimiter); filename = "projected.csv"; break;
    case "csv-join": output = joinCsv(input, secondary, options.key, options.mode, options.delimiter); filename = "joined.csv"; break;
    case "csv-markdown": output = csvMarkdown(input, options.delimiter); filename = "table.md"; break;
    case "line-sets": { const r = compareLineSets(input, secondary, options.mode, options.normalize); output = r.join("\n") + (r.length ? "\n" : ""); filename = "items.txt"; break; }
    case "path-scope": output = JSON.stringify(testPathScope(input, options.pattern), null, 2); break;
    case "webhook-verifier": output = JSON.stringify(await verifyAgentWebhook(input, options.secret, options.timestamp, options.signature), null, 2); break;
    default: throw new Error("Choose a supported agent tool.");
  }
  boundedAgentText(output);
  return { output, filename, summary: `${utf8Bytes(output).toLocaleString()} output bytes · Ready to review` };
}
