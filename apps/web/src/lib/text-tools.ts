import { utf8Bytes } from "./json-tools";

const README_PRIORITY = new Map([["readme.md", 0], ["readme.markdown", 1], ["readme.txt", 2], ["readme", 3]]);
const CODE_FENCE_RE = /^\s*```/;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const LIST_ITEM_RE = /^\s*[-*+]\s+(.+)$/;
const TRAILING_WS_RE = /[\t ]+(?=\r?$)/gm;
const CLEANUP_LINE_RE = /[^\r\n]*(?:\r\n|\n|\r|$)/g;
const TRAILING_NL_RE = /[\r\n]+$/;
const FIRST_NL_RE = /\r\n|\n|\r/;
const ANY_NL_RE = /\r\n|\r|\n/g;
const HAS_WS_RE = /\s/;
const ALL_WS_RE = /\s+/g;
const UNPAIRED_SURROGATE_RE = /[\uD800-\uDFFF]/u;

export type ReadmeBlock = { kind: "heading" | "paragraph" | "list" | "code"; text: string; level?: number };
export function chooseReadme<T extends { name: string; path: string; kind: string }>(entries: T[]): T | null {
  let best: T | null = null;
  let bestRank = 4;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.kind !== "file") continue;
    const rank = README_PRIORITY.get(e.name.toLowerCase());
    if (rank !== undefined && rank < bestRank) {
      best = e;
      bestRank = rank;
      if (rank === 0) break;
    }
  }
  return best;
}
export function readmeBlocks(text: string): ReadmeBlock[] {
  const lines = text.split("\n");
  if (lines.length > 5000) throw new Error("README preview supports up to 5,000 lines. Download the file to read more.");
  const blocks: ReadmeBlock[] = [];
  let code: string[] | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (CODE_FENCE_RE.test(line)) { if (code) { blocks.push({ kind: "code", text: code.join("\n") }); code = null; } else code = []; continue; }
    if (code) { code.push(line); continue; }
    const h = HEADING_RE.exec(line);
    if (h) { blocks.push({ kind: "heading", level: h[1].length, text: h[2] }); continue; }
    const l = LIST_ITEM_RE.exec(line);
    if (l) blocks.push({ kind: "list", text: l[1] });
    else if (line.trim()) blocks.push({ kind: "paragraph", text: line });
  }
  if (code) blocks.push({ kind: "code", text: code.join("\n") });
  return blocks;
}

export const MAX_TEXT_BYTES = 256 * 1024;
export const LINE_DIFF_PAGE_SIZE = 100;
export type DiffLine = { kind: "same" | "added" | "removed"; text: string; before: number | null; after: number | null };
export type Encoding = "utf8" | "base64" | "hex";
export type CleanupOptions = {
  trimTrailing: boolean;
  tabs: "keep" | "2" | "4";
  blankLines: "keep" | "collapse" | "remove";
  lineEndings: "preserve" | "lf" | "crlf";
  finalNewline: "preserve" | "ensure" | "remove";
};
export type EditorIndex = { readonly text: string; readonly lineStarts: readonly number[]; readonly surrogatePairEnds: readonly number[] };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const HEX_ENC = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const HEX_DEC = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_DEC[48 + i] = i;
for (let i = 0; i < 6; i++) { HEX_DEC[65 + i] = 10 + i; HEX_DEC[97 + i] = 10 + i; }
const B64_DEC = new Int8Array(128).fill(-1);
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
for (let i = 0; i < 64; i++) B64_DEC[B64_CHARS.charCodeAt(i)] = i;

export function decodeEditableText(bytes: ArrayBuffer): string {
  if (bytes.byteLength > MAX_TEXT_BYTES) throw new Error("Text tools support files up to 256 KiB. Download this file instead.");
  const value = decoder.decode(bytes);
  if (value.includes("\0")) throw new Error("Binary files cannot be opened as text.");
  return value;
}

export function textBlob(text: string, contentType = "text/plain") {
  if (text.includes("\0")) throw new Error("Text cannot contain NUL characters.");
  const blob = new Blob([text], { type: contentType });
  if (blob.size > MAX_TEXT_BYTES) throw new Error("Text tools support files up to 256 KiB.");
  return blob;
}

export function compareText(before: string, after: string, ignoreWhitespace = false) {
  const a = before === "" ? [] : before.split("\n"), b = after === "" ? [] : after.split("\n");
  if (a.length > 1500 || b.length > 1500 || a.length * b.length > 1000000)
    throw new Error("Comparison supports up to 1,500 lines per file and one million line pairs.");
  const ak = ignoreWhitespace ? a.map((s) => s.trim().replace(/\s+/g, " ")) : a;
  const bk = ignoreWhitespace ? b.map((s) => s.trim().replace(/\s+/g, " ")) : b;
  const lines: DiffLine[] = [];
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && ak[prefix] === bk[prefix]) {
    lines.push({ kind: "same", text: b[prefix], before: prefix + 1, after: prefix + 1 });
    prefix++;
  }
  const height = a.length - prefix, width = b.length - prefix;
  let added = 0, removed = 0;
  if (height * width > 1024) {
    // Fast bounded Myers O((N+M)*D) path for real edits; falls back to exact bitpacked DP if D > 128.
    let suffix = 0;
    const maxSuffix = Math.min(height, width);
    while (suffix < maxSuffix && ak[a.length - 1 - suffix] === bk[b.length - 1 - suffix]) suffix++;
    const n = height - suffix, m = width - suffix, maxD = Math.min(n + m, 128);
    if (n === 0) {
      for (let j = 0; j < m; j++) { lines.push({ kind: "added", text: b[prefix + j], before: null, after: prefix + j + 1 }); added++; }
      for (let s = 0; s < suffix; s++) lines.push({ kind: "same", text: b[b.length - suffix + s], before: a.length - suffix + s + 1, after: b.length - suffix + s + 1 });
      return { lines, added, removed };
    }
    if (m === 0) {
      for (let i = 0; i < n; i++) { lines.push({ kind: "removed", text: a[prefix + i], before: prefix + i + 1, after: null }); removed++; }
      for (let s = 0; s < suffix; s++) lines.push({ kind: "same", text: b[b.length - suffix + s], before: a.length - suffix + s + 1, after: b.length - suffix + s + 1 });
      return { lines, added, removed };
    }
    const offset = maxD, v = new Int32Array(2 * maxD + 1), trace: Int32Array[] = [];
    let foundD = -1;
    outer: for (let d = 0; d <= maxD; d++) {
      trace.push(v.slice(offset - d, offset + d + 1));
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && ak[prefix + x] === bk[prefix + y]) { x++; y++; }
        v[offset + k] = x;
        if (x >= n && y >= m) { foundD = d; break outer; }
      }
    }
    if (foundD >= 0) {
      const mid: DiffLine[] = [];
      let x = n, y = m;
      for (let d = foundD; d > 0; d--) {
        const prev = trace[d], k = x - y;
        const prevK = k === -d || (k !== d && prev[d + k - 1] < prev[d + k + 1]) ? k + 1 : k - 1;
        const prevX = prev[d + prevK], prevY = prevX - prevK;
        while (x > prevX && y > prevY) { x--; y--; mid.push({ kind: "same", text: b[prefix + y], before: prefix + x + 1, after: prefix + y + 1 }); }
        if (x === prevX) { y--; mid.push({ kind: "added", text: b[prefix + y], before: null, after: prefix + y + 1 }); added++; }
        else { x--; mid.push({ kind: "removed", text: a[prefix + x], before: prefix + x + 1, after: null }); removed++; }
      }
      while (x > 0 && y > 0) { x--; y--; mid.push({ kind: "same", text: b[prefix + y], before: prefix + x + 1, after: prefix + y + 1 }); }
      for (let i = mid.length - 1; i >= 0; i--) lines.push(mid[i]);
      for (let s = 0; s < suffix; s++) lines.push({ kind: "same", text: b[b.length - suffix + s], before: a.length - suffix + s + 1, after: b.length - suffix + s + 1 });
      return { lines, added, removed };
    }
  }
  const decisions = new Uint8Array(Math.ceil((height * width) / 8));
  let below = new Uint16Array(width + 1), row = new Uint16Array(width + 1);
  for (let i = height - 1; i >= 0; i--) {
    row[width] = 0;
    for (let j = width - 1; j >= 0; j--) {
      if (ak[i + prefix] === bk[j + prefix]) row[j] = 1 + below[j + 1];
      else {
        const right = row[j + 1] > below[j];
        row[j] = right ? row[j + 1] : below[j];
        if (right) { const bit = i * width + j; decisions[bit >>> 3] |= 1 << (bit & 7); }
      }
    }
    [row, below] = [below, row];
  }
  let i = prefix, j = prefix;
  while (i < a.length || j < b.length) {
    const bit = (i - prefix) * width + j - prefix;
    if (i < a.length && j < b.length && ak[i] === bk[j]) lines.push({ kind: "same", text: b[j], before: ++i, after: ++j });
    else if (j < b.length && (i === a.length || !!(decisions[bit >>> 3] & (1 << (bit & 7))))) {
      lines.push({ kind: "added", text: b[j], before: null, after: ++j }); added++;
    } else {
      lines.push({ kind: "removed", text: a[i], before: ++i, after: null }); removed++;
    }
  }
  return { lines, added, removed };
}

export function prepareLineDiff(before: string, after: string) {
  const a = before.split("\n"), b = after.split("\n");
  let prefix = 0, suffix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const leading = Math.min(3, prefix), removed = a.length - prefix - suffix, added = b.length - prefix - suffix, trailing = Math.min(3, suffix);
  return { a, b, prefix, suffix, leading, removed, added, trailing, total: leading + removed + added + trailing };
}

export function lineDiffPage(model: ReturnType<typeof prepareLineDiff>, requestedPage: number) {
  const pages = Math.max(1, Math.ceil(model.total / LINE_DIFF_PAGE_SIZE));
  const page = Math.min(pages - 1, Math.max(0, Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 0));
  const start = page * LINE_DIFF_PAGE_SIZE;
  const rows: { text: string; sign: " " | "−" | "+"; line: number }[] = [];
  for (let offset = start; offset < Math.min(start + LINE_DIFF_PAGE_SIZE, model.total); offset++) {
    if (offset < model.leading) { const i = model.prefix - model.leading + offset; rows.push({ text: model.a[i], sign: " ", line: i + 1 }); }
    else if (offset < model.leading + model.removed) { const i = model.prefix + offset - model.leading; rows.push({ text: model.a[i], sign: "−", line: i + 1 }); }
    else if (offset < model.leading + model.removed + model.added) { const i = model.prefix + offset - model.leading - model.removed; rows.push({ text: model.b[i], sign: "+", line: i + 1 }); }
    else { const i = model.b.length - model.suffix + offset - model.leading - model.removed - model.added; rows.push({ text: model.b[i], sign: " ", line: i + 1 }); }
  }
  return { rows, page, pages, start, end: start + rows.length };
}

export function cleanText(text: string, options: CleanupOptions) {
  if (utf8Bytes(text) > 262144) throw new Error("Text exceeds 256 KiB.");
  let output = text;
  if (options.trimTrailing) output = output.replace(TRAILING_WS_RE, "");
  if (options.tabs !== "keep") output = output.replaceAll("\t", options.tabs === "2" ? "  " : "    ");
  if (options.blankLines !== "keep") {
    const lines = output.match(CLEANUP_LINE_RE)?.filter(Boolean) ?? [];
    let blank = false;
    output = lines.filter((line) => {
      const empty = !line.replace(TRAILING_NL_RE, "").trim();
      const keep = !empty || (options.blankLines === "collapse" && !blank);
      blank = empty;
      return keep;
    }).join("");
  }
  const ending = options.lineEndings === "crlf" ? "\r\n" : options.lineEndings === "lf" ? "\n" : (FIRST_NL_RE.exec(text)?.[0] ?? "\n");
  if (options.lineEndings !== "preserve") output = output.replace(ANY_NL_RE, ending);
  if (options.finalNewline !== "preserve") {
    output = output.replace(TRAILING_NL_RE, "");
    if (options.finalNewline === "ensure") output += ending;
  }
  if (utf8Bytes(output) > 262144) throw new Error("Cleanup would exceed the editor’s 256 KiB limit.");
  return output;
}

export function textReplacement(text: string, find: string, replacement: string, matchCase = true, wholeWord = false) {
  if (text.length > 262144 || find.length > 256 || replacement.length > 4096)
    throw new Error("Use text up to 256 KiB, a search up to 256 characters, and a replacement up to 4,096 characters.");
  if (!find) return { output: text, count: 0, samples: [] as { before: string; after: string }[] };
  const escaped = find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(wholeWord ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])` : escaped, matchCase ? "gu" : "giu");
  let count = 0, removed = 0, cursor = 0;
  const chunks: string[] = [], samples: { before: string; after: string }[] = [];
  for (const match of text.matchAll(pattern)) {
    if (++count > 10000) throw new Error("More than 10,000 matches. Narrow the search before replacing.");
    removed += match[0].length;
    if (text.length - removed + count * replacement.length > 262144) throw new Error("Replacement would exceed the editor’s 256 KiB limit.");
    chunks.push(text.slice(cursor, match.index!), replacement);
    cursor = match.index! + match[0].length;
    if (samples.length < 5) {
      const start = match.index!, end = start + match[0].length;
      const left = text.slice(Math.max(0, start - 24), start), right = text.slice(end, end + 24);
      samples.push({ before: left + match[0] + right, after: left + replacement + right });
    }
  }
  chunks.push(text.slice(cursor));
  const output = count ? chunks.join("") : text;
  if (utf8Bytes(output) > 262144) throw new Error("Replacement would exceed the editor’s 256 KiB limit.");
  return { output, count, samples };
}

export function convertEncoding(input: string, from: Encoding, to: Encoding) {
  if (input.length > 262144 || utf8Bytes(input) > 262144) throw new Error("Input is limited to 256 KiB.");
  let bytes: Uint8Array;
  if (from === "utf8") {
    if (UNPAIRED_SURROGATE_RE.test(input)) throw new Error("Input contains an unpaired Unicode surrogate.");
    bytes = encoder.encode(input);
  } else if (from === "hex") {
    const source = HAS_WS_RE.test(input) ? input.replace(ALL_WS_RE, "") : input;
    if ((source.length & 1) !== 0) throw new Error("Hex must contain complete pairs of hexadecimal digits.");
    const n = source.length >>> 1;
    bytes = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 2) {
      const c1 = source.charCodeAt(j), c2 = source.charCodeAt(j + 1);
      const hi = c1 < 128 ? HEX_DEC[c1] : -1, lo = c2 < 128 ? HEX_DEC[c2] : -1;
      if ((hi | lo) < 0) throw new Error("Hex must contain complete pairs of hexadecimal digits.");
      bytes[i] = (hi << 4) | lo;
    }
  } else {
    const source = HAS_WS_RE.test(input) ? input.replace(ALL_WS_RE, "") : input;
    const len = source.length;
    if ((len & 3) !== 0) throw new Error("Use standard padded Base64, with valid characters and padding.");
    if (!len) bytes = new Uint8Array(0);
    else {
      const pad = source.charCodeAt(len - 1) === 61 ? (source.charCodeAt(len - 2) === 61 ? 2 : 1) : 0;
      bytes = new Uint8Array((len >>> 2) * 3 - pad);
      const mainEnd = pad ? len - 4 : len;
      let o = 0;
      for (let i = 0; i < mainEnd; i += 4) {
        const a = source.charCodeAt(i), b = source.charCodeAt(i + 1), c = source.charCodeAt(i + 2), d = source.charCodeAt(i + 3);
        const v0 = a < 128 ? B64_DEC[a] : -1, v1 = b < 128 ? B64_DEC[b] : -1, v2 = c < 128 ? B64_DEC[c] : -1, v3 = d < 128 ? B64_DEC[d] : -1;
        if ((v0 | v1 | v2 | v3) < 0) throw new Error("Use standard padded Base64, with valid characters and padding.");
        const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
        bytes[o++] = triple >>> 16; bytes[o++] = (triple >>> 8) & 0xff; bytes[o++] = triple & 0xff;
      }
      if (pad) {
        const a = source.charCodeAt(mainEnd), b = source.charCodeAt(mainEnd + 1);
        const v0 = a < 128 ? B64_DEC[a] : -1, v1 = b < 128 ? B64_DEC[b] : -1;
        if (pad === 2) {
          if ((v0 | v1) < 0) throw new Error("Use standard padded Base64, with valid characters and padding.");
          if (v1 & 0x0f) throw new Error("Base64 contains noncanonical padding bits.");
          bytes[o] = (v0 << 2) | (v1 >>> 4);
        } else {
          const c = source.charCodeAt(mainEnd + 2), v2 = c < 128 ? B64_DEC[c] : -1;
          if ((v0 | v1 | v2) < 0) throw new Error("Use standard padded Base64, with valid characters and padding.");
          if (v2 & 0x03) throw new Error("Base64 contains noncanonical padding bits.");
          bytes[o++] = (v0 << 2) | (v1 >>> 4); bytes[o] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
        }
      }
    }
  }
  let output: string;
  if (to === "utf8") {
    try { output = decoder.decode(bytes); }
    catch { throw new Error("Decoded bytes are not valid UTF-8. Choose hex or Base64 to inspect binary data."); }
  } else if (to === "hex") {
    const out = new Array<string>(bytes.length);
    for (let i = 0; i < bytes.length; i++) out[i] = HEX_ENC[bytes[i]];
    output = out.join("");
  } else {
    const chunks: string[] = [];
    for (let i = 0; i < bytes.length; i += 8192) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
    output = btoa(chunks.join(""));
  }
  if (utf8Bytes(output) > 1048576) throw new Error("Output exceeds 1 MiB.");
  return { output, bytes: bytes.length };
}

export function markdownDocument(text: string) {
  if (utf8Bytes(text) > 262144) throw new Error("Markdown is limited to 256 KiB.");
  const blocks = readmeBlocks(text);
  if (blocks.length > 1500) throw new Error("Preview is limited to 1,500 blocks.");
  const headings: { index: number; level: number; text: string }[] = [];
  let words = 0, codeBlocks = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.kind === "code") { codeBlocks++; continue; }
    if (block.kind === "heading") headings.push({ index: i, level: block.level ?? 1, text: block.text });
    const t = block.text;
    let inWord = false;
    for (let j = 0; j < t.length; j++) {
      const ws = HAS_WS_RE.test(t[j]);
      if (!ws && !inWord) { words++; inWord = true; }
      else if (ws) inWord = false;
    }
  }
  return { blocks, headings, words, minutes: Math.max(1, Math.ceil(words / 200)), codeBlocks };
}

export function createEditorIndex(text: string): EditorIndex {
  const lineStarts = [0], surrogatePairEnds: number[] = [];
  for (let offset = 0; offset < text.length; offset++) {
    const code = text.charCodeAt(offset);
    if (code === 10) lineStarts.push(offset + 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(offset + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { surrogatePairEnds.push(offset + 2); offset++; }
    }
  }
  return { text, lineStarts, surrogatePairEnds };
}

function upperBound(offsets: readonly number[], offset: number) {
  let low = 0, high = offsets.length;
  while (low < high) { const mid = (low + high) >>> 1; if (offsets[mid] <= offset) low = mid + 1; else high = mid; }
  return low;
}

const codePointCount = (index: EditorIndex, start: number, end: number) =>
  end <= start ? 0 : end - start - (upperBound(index.surrogatePairEnds, end) - upperBound(index.surrogatePairEnds, start + 1));

export function lineRange(document: string | EditorIndex, line: number) {
  if (!Number.isInteger(line) || line < 1) throw new Error("Enter a whole line number starting at 1.");
  const index = typeof document === "string" ? createEditorIndex(document) : document;
  if (line > index.lineStarts.length) throw new Error("That line is outside this document.");
  const start = index.lineStarts[line - 1];
  let end = line < index.lineStarts.length ? index.lineStarts[line] - 1 : index.text.length;
  if (index.text[end - 1] === "\r") end--;
  return { start, end: Math.max(start, end) };
}

export function editorPosition(document: string | EditorIndex, start: number, end: number) {
  const index = typeof document === "string" ? createEditorIndex(document) : document;
  const clampedStart = Math.max(0, Math.min(start, index.text.length));
  const cursor = Math.trunc(clampedStart) || 0;
  const selectionEnd = Math.trunc(Math.max(clampedStart, Math.min(end, index.text.length))) || 0;
  const line = upperBound(index.lineStarts, cursor);
  return { line, column: codePointCount(index, index.lineStarts[line - 1], cursor) + 1, selected: codePointCount(index, cursor, selectionEnd) };
}
