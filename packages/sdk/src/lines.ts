import type { AgfsClient } from "./index.js";
import { fileEntry, integer, remotePath, ResourceLimitError } from "./automation-core.js";
import { bindReaderAbort, plainFields } from "./workflow-state.js";

export interface LineCheckpoint { version: 1; origin: string; path: string; etag: string; offset: number; line: number }
export interface LineOptions { checkpoint?: LineCheckpoint; maxBytes?: number; maxLineBytes?: number; maxLines?: number }
export interface TextLine { text: string; line: number; checkpoint: LineCheckpoint }

const ETAG_CTRL_RE = /[\x00-\x1f\x7f]/;
const OUTER_QUOTES_RE = /^"|"$/g;
const lineDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Checkpoints are emitted only after a complete UTF-8 line. Resume uses a pinned byte range. */
export async function* readLines(client: AgfsClient, path: string, options: LineOptions = {}): AsyncGenerator<TextLine> {
  remotePath(path);
  const maxBytes = integer(options.maxBytes ?? 8 * 1024 * 1024, "maxBytes", 1, 1024 * 1024 * 1024);
  const maxLine = integer(options.maxLineBytes ?? 65536, "maxLineBytes", 1, 1024 * 1024);
  const maxLines = integer(options.maxLines ?? 100000, "maxLines", 1, 1000000);
  let cp: LineCheckpoint | undefined;
  if (options.checkpoint !== undefined) {
    const s = plainFields(options.checkpoint, ["version", "origin", "path", "etag", "offset", "line"], "Invalid line checkpoint", "Incomplete line checkpoint");
    if (s.version !== 1 || s.origin !== client.baseUrl || s.path !== path || typeof s.etag !== "string" || !s.etag || s.etag.length > 256 || ETAG_CTRL_RE.test(s.etag))
      throw new TypeError("Line checkpoint belongs to another origin or path");
    const offset = integer(s.offset as number, "checkpoint offset", 0, 20 * 1024 ** 3), line = integer(s.line as number, "checkpoint line", 0, Number.MAX_SAFE_INTEGER);
    if ((offset === 0) !== (line === 0) || line > offset) throw new TypeError("Inconsistent line checkpoint offset and line");
    cp = { version: 1, origin: client.baseUrl, path, etag: s.etag, offset, line };
  }
  let offset = cp ? cp.offset : 0, line = cp ? cp.line : 0;
  const entry = await fileEntry(client, path);
  if (!entry) throw Object.assign(new Error("File not found"), { status: 404 });
  if (cp && entry.etag !== cp.etag) throw Object.assign(new Error("Line checkpoint file version changed"), { status: 412 });
  const size = entry.size!, etag = entry.etag!;
  if (offset > size) throw new TypeError("Line checkpoint exceeds file size");
  if (offset === size) return;
  const end = Math.min(size, offset + maxBytes) - 1, rangeStart = Math.max(0, offset - 1);
  const response = await client.request("/api/v1/fs/download?" + new URLSearchParams({ path }), { headers: { range: `bytes=${rangeStart}-${end}`, "if-match": etag } });
  const reader = response.body?.getReader();
  if (!reader) throw new TypeError("Missing ranged response body");
  const release = bindReaderAbort(reader, client.signal);
  try {
    if (response.status !== 206 || response.headers.get("content-range") !== `bytes ${rangeStart}-${end}/${size}` ||
        response.headers.get("etag")?.replace(OUTER_QUOTES_RE, "") !== etag || response.headers.has("content-encoding"))
      throw new TypeError("Invalid or changed ranged response");
    let buffer: Uint8Array | undefined;
    const start = offset;
    let used = 0, consumed = 0, emitted = 0, prefix = offset > 0;
    const emitSlice = (slice: Uint8Array, terminated = true): TextLine => {
      client.signal?.throwIfAborted();
      if (++emitted > maxLines) throw new ResourceLimitError("Line reader exceeds maxLines");
      let text = lineDecoder.decode(slice);
      if (line === 0 && start === 0 && text.startsWith("\uFEFF")) text = text.slice(1);
      if (terminated && text.endsWith("\r")) text = text.slice(0, -1);
      used = 0; line++;
      return { text, line, checkpoint: { version: 1, origin: client.baseUrl, path, etag, offset, line } };
    };
    for (;;) {
      client.signal?.throwIfAborted(); const next = await reader.read(); client.signal?.throwIfAborted();
      if (next.done) break;
      const chunk = next.value;
      if ((consumed += chunk.length) > end - rangeStart + 1) throw new ResourceLimitError("Ranged response exceeds requested byte count");
      let at = 0;
      if (prefix && chunk.length) { if (chunk[0] !== 10) throw new TypeError("Checkpoint is not a complete line boundary"); at = 1; prefix = false; }
      while (at < chunk.length) {
        client.signal?.throwIfAborted();
        const newline = chunk.indexOf(10, at), stop = newline < 0 ? chunk.length : newline, length = stop - at;
        if (used + length > maxLine) throw new ResourceLimitError("Line exceeds maxLineBytes");
        if (used === 0 && newline >= 0) {
          offset += length + 1;
          const view = chunk.subarray(at, stop);
          at = stop + 1;
          yield emitSlice(view);
          client.signal?.throwIfAborted();
          continue;
        }
        buffer ??= new Uint8Array(maxLine);
        buffer.set(chunk.subarray(at, stop), used); used += length; offset += length; at = stop;
        if (newline >= 0) { offset++; at++; yield emitSlice(buffer.subarray(0, used)); client.signal?.throwIfAborted(); }
      }
    }
    if (consumed !== end - rangeStart + 1) throw new TypeError("Truncated ranged response");
    if (end + 1 < size) throw new ResourceLimitError("Line reader reached maxBytes; resume from the last emitted checkpoint");
    if (used) { yield emitSlice(buffer!.subarray(0, used), false); client.signal?.throwIfAborted(); }
  } finally { await release(); }
}

export class JsonLineError extends SyntaxError {
  constructor(public path: string, public line: number, cause: unknown) { super(`Invalid JSON record at ${path}:${line}`, { cause }); this.name = "JsonLineError"; }
}
function validateParsedJson(value: unknown, depth = 0): void {
  if (depth > 64) throw new TypeError("JSON nesting exceeds 64 levels");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") { if (!Number.isFinite(value)) throw new TypeError("Value cannot be represented exactly as JSON"); return; }
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) validateParsedJson(value[i], depth + 1); return; }
  if (typeof value === "object") { for (const k in value as Record<string, unknown>) validateParsedJson((value as Record<string, unknown>)[k], depth + 1); return; }
  throw new TypeError("Value cannot be represented exactly as JSON");
}
export async function* readJsonLines<T = unknown>(
  client: AgfsClient, path: string, options: LineOptions & { maxRecords?: number; validate?: (value: unknown) => T } = {},
): AsyncGenerator<{ value: T; line: number; checkpoint: LineCheckpoint }> {
  const maxRecords = integer(options.maxRecords ?? 10000, "maxRecords", 1, 1000000); let count = 0;
  for await (const row of readLines(client, path, options)) {
    client.signal?.throwIfAborted();
    if (++count > maxRecords) throw new ResourceLimitError("JSONL reader exceeds maxRecords");
    let value: T;
    try { const parsed: unknown = JSON.parse(row.text); validateParsedJson(parsed); value = options.validate ? options.validate(parsed) : parsed as T; }
    catch (error) { client.signal?.throwIfAborted(); throw new JsonLineError(path, row.line, error); }
    client.signal?.throwIfAborted(); yield { value, line: row.line, checkpoint: row.checkpoint }; client.signal?.throwIfAborted();
  }
}
