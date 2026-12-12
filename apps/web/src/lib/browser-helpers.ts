import { uploadResumable, type FsEntry, type StoragePlanId } from "@agfs/contracts";
import { clsx, type ClassValue } from "clsx";
import { useCallback, useEffect, useState } from "react";
import { twMerge } from "tailwind-merge";
import { z } from "zod";
import { utf8Bytes } from "./json-tools";
import { textBlob } from "./text-tools";

export { chooseReadme, readmeBlocks, type ReadmeBlock } from "./text-tools";

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));

export function formatBytes(value: number | null, options?: { nullLabel?: string }) {
  if (value == null) return options?.nullLabel ?? "0 B";
  if (value < 1024) return `${value} B`;
  if (value < 1048576) return `${Math.round(value / 102.4) / 10} kB`;
  if (value < 1073741824) return `${Math.round(value / 104857.6) / 10} MB`;
  return `${Math.round(value / 107374182.4) / 10} GB`;
}
const usdFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const formatMonthlyPrice = (cents: number) => usdFmt.format(cents / 100);

export const THEME_STORAGE_KEY = "agfs-theme";
export type ThemeMode = "light" | "dark";
export const getSystemTheme = (): ThemeMode => window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
export function resolveTheme(): ThemeMode {
  const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
  return stored === "light" || stored === "dark" ? stored : getSystemTheme();
}
export function applyTheme(theme: ThemeMode) {
  document.documentElement.classList.toggle("dark", theme === "dark");
  document.documentElement.style.colorScheme = theme;
}
export const themeScript = `(()=>{try{const s=localStorage.getItem("${THEME_STORAGE_KEY}"),t=s==="light"||s==="dark"?s:matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.classList.toggle("dark",t==="dark");document.documentElement.style.colorScheme=t}catch{}})();`;

export function downloadText(name: string, text: string, type = "text/plain;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type })), link = document.createElement("a");
  link.href = url; link.download = name; document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function folderTarget(input: string) {
  if (!input.startsWith("/") || input.length > 4096) throw new Error("Enter an absolute folder path, starting with /, up to 4,096 characters.");
  if (/[\\\u0000-\u001f\u007f]/.test(input)) throw new Error("Folder paths cannot contain backslashes or control characters.");
  const parts = input.split("/").map((p) => p.trim()).filter(Boolean);
  if (parts.some((p) => p === "." || p === "..")) throw new Error("Use a full path without . or .. segments.");
  return "/" + parts.join("/");
}

const HEX_LUT = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const SHA256_RE = /^[a-f0-9]{64}$/;
const CSV_FORMULA_RE = /^[\s]*[=+@-]/;
const CSV_CTRL_RE = /^[\t\r\n]/;

export async function sha256(bytes: ArrayBuffer) {
  const buf = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let out = "";
  for (let i = 0; i < buf.length; i++) out += HEX_LUT[buf[i]];
  return out;
}
export function compareDigest(actual: string, expected: string) {
  const normalized = expected.trim().toLowerCase();
  if (!SHA256_RE.test(normalized)) throw new Error("Expected SHA-256 must contain exactly 64 hexadecimal characters.");
  return actual.toLowerCase() === normalized;
}

export type PathCopyFormat = "lines" | "json" | "shell";
export function selectionCopy(paths: string[], format: PathCopyFormat) {
  const unique = [...new Set(paths)];
  if (unique.length > 5000 || unique.some((p) => !p.startsWith("/") || /[\u0000-\u001f\u007f]/.test(p)))
    throw new Error("Choose at most 5,000 valid absolute paths.");
  const value = format === "json" ? JSON.stringify(unique, null, 2)
    : format === "shell" ? unique.map((p) => "'" + p.replace(/'/g, "'\"'\"'") + "'").join(" ") : unique.join("\n");
  if (utf8Bytes(value) > 1048576) throw new Error("This selection exceeds the 1 MiB clipboard limit. Select fewer files.");
  return value;
}

export function fileSearchCommands(items: unknown) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 20).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const { path, kind } = item as Record<string, unknown>;
    if (typeof path !== "string" || !path.startsWith("/") || path.length > 4096 || /[\x00-\x1f\x7f\\]/.test(path) || (kind !== "file" && kind !== "folder")) return [];
    const folder = kind === "folder" ? path : path.slice(0, path.lastIndexOf("/")) || "/";
    return [{ label: (kind === "folder" ? "Open folder: " : "Locate file: ") + path, href: "/app/files?path=" + encodeURIComponent(folder), id: "file:" + path }];
  });
}

export type ReviewShare = { id: string; path: string; url: string; expiresAt: string; revokedAt: string | null };
export function shareStatus(share: Pick<ReviewShare, "expiresAt" | "revokedAt">, now = Date.now()) {
  if (share.revokedAt) return "revoked";
  const expiry = new Date(share.expiresAt).getTime();
  return !Number.isFinite(expiry) || expiry <= now ? "expired" : "active";
}
export function filterShares(shares: ReviewShare[], filters: { status: string; path: string; soon: boolean }, now = Date.now()) {
  const needle = filters.path.toLowerCase(), soonCutoff = now + 86400000;
  return shares.filter((s) => {
    const expiry = s.revokedAt ? NaN : Date.parse(s.expiresAt);
    const status = s.revokedAt ? "revoked" : (!Number.isFinite(expiry) || expiry <= now ? "expired" : "active");
    return (!filters.status || status === filters.status)
      && (!needle || s.path.toLowerCase().includes(needle))
      && (!filters.soon || (status === "active" && expiry <= soonCutoff));
  });
}

export function createFrameBatch<K, V extends object>(
  apply: (patches: ReadonlyMap<K, Partial<V>>) => void,
  request: (callback: () => void) => number = requestAnimationFrame,
  cancel: (handle: number) => void = cancelAnimationFrame,
) {
  let handle: number | undefined, pending = new Map<K, Partial<V>>(), disposed = false;
  function flush() {
    if (handle !== undefined) cancel(handle);
    handle = undefined;
    if (!pending.size || disposed) return;
    const patches = pending; pending = new Map(); apply(patches);
  }
  return {
    push(key: K, patch: Partial<V>) {
      if (disposed) return;
      pending.set(key, { ...pending.get(key), ...patch });
      if (handle === undefined) handle = request(flush);
    },
    flush,
    dispose() { disposed = true; if (handle !== undefined) cancel(handle); handle = undefined; pending.clear(); },
  };
}

export function createLatestBrowserRead() {
  let current: AbortController | null = null;
  const cancel = () => { current?.abort(); current = null; };
  async function run<T>(read: (signal: AbortSignal) => Promise<T>, handlers: { success: (v: T) => void; error: (c: unknown) => void; settled: () => void }) {
    cancel();
    const request = new AbortController(); current = request;
    const active = () => current === request && !request.signal.aborted;
    try { const value = await read(request.signal); if (active()) handlers.success(value); }
    catch (cause) { if (active()) handlers.error(cause); }
    finally { if (active()) { current = null; handlers.settled(); } }
  }
  return { run, cancel };
}

export function useBrowserRead() {
  const [reader] = useState(createLatestBrowserRead);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => reader.cancel(), [reader]);
  const run = useCallback(<T>(load: (signal: AbortSignal) => Promise<T>, onLoad: (v: T) => void) => {
    setBusy(true); setError("");
    return reader.run(load, {
      success: onLoad,
      error: (c) => setError(c instanceof Error ? c.message : "Could not load file"),
      settled: () => setBusy(false),
    });
  }, [reader]);
  return { run, cancel: () => { reader.cancel(); setBusy(false); }, busy, error };
}

export const starterTemplates = [
  { id: "starter-note", name: "Markdown note", contentType: "text/markdown", body: "# {{name}}\n\nCreated {{date}}\n\n## Summary\n\n## Next steps\n- [ ] Review\n" },
  { id: "starter-json", name: "JSON manifest", contentType: "application/json", body: '{\n  "name": "{{name}}",\n  "created": "{{date}}",\n  "artifacts": []\n}\n' },
  { id: "starter-csv", name: "CSV table", contentType: "text/csv", body: "name,status,notes\nexample,pending,\n" },
  { id: "starter-handoff", name: "Run handoff", contentType: "text/markdown", body: "# {{name}}\n\nDate: {{date}}\n\n## Inputs\n\n## Outputs\n\n## Verification\n\n## Remaining work\n" },
];
export function renderFileTemplate(body: string, path: string, contentType: string, date = new Date()) {
  const values: Record<string, string> = { name: (path.split("/").pop() || "Untitled").replace(/\.[^.]+$/, ""), date: date.toISOString().slice(0, 10) };
  return body.replace(/\{\{(name|date)\}\}/g, (_, k: string) => contentType === "application/json" ? JSON.stringify(values[k]).slice(1, -1) : values[k]);
}

export async function saveBrowserText(path: string, text: string, ifMatch: string | null, contentType = "text/plain", request: typeof fetch = fetch) {
  const blob = textBlob(text, contentType);
  const post = async (url: string, body: unknown) => {
    const r = await request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const v = await r.json();
    if (!r.ok) throw new Error(v.error ?? "Save failed");
    return v;
  };
  const intent = await post("/api/v1/fs/upload-intents", { path, size: blob.size, contentType, ifMatch });
  if (!/^[a-zA-Z0-9_-]+$/.test(intent.uploadId)) throw new Error("Invalid upload response");
  const token = intent.headers?.["X-AGFS-Upload-Token"];
  if (typeof token !== "string" || !token) throw new Error("Missing upload authorization");
  const response = await request("/api/v1/fs/uploads/" + intent.uploadId + "/blob", {
    method: "PUT", headers: { "content-type": contentType, "x-agfs-upload-token": token }, body: blob,
  });
  if (!response.ok) throw new Error("File upload failed. Your edits are still available.");
  const etag = response.headers.get("etag");
  if (!etag) throw new Error("Upload did not return a checksum");
  return post("/api/v1/fs/uploads/" + intent.uploadId + "/commit", { etag });
}

export type HandoffArtifact = { path: string; name: string; size: number | null; contentType: string | null; etag: string | null };
const literalMd = (v: string) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/[\\`*_{}[\]()#+.!|~-]/g, "\\$&");
export function releaseHandoff(title: string, notes: string, artifacts: HandoffArtifact[], annotations: Record<string, string>) {
  if (!title.trim() || title.length > 120 || /[\r\n]/.test(title)) throw new Error("Use a one-line title of 1–120 characters.");
  if (notes.length > 8000) throw new Error("Release notes are limited to 8,000 characters.");
  if (!artifacts.length || artifacts.length > 50) throw new Error("Select between 1 and 50 artifacts.");
  const parts = [
    "# " + literalMd(title.trim()), notes.trim() ? literalMd(notes.trim()) : "", `## Artifacts (${artifacts.length})`,
    ...artifacts.map((f) => {
      const ann = annotations[f.path] ?? "";
      if (ann.length > 2000) throw new Error("Artifact notes are limited to 2,000 characters each.");
      return ["### " + literalMd(f.name), "Path: " + literalMd(f.path), `Size: ${f.size ?? "unknown"} bytes`,
        "Content type: " + literalMd(f.contentType ?? "unknown"), "Revision: " + literalMd(f.etag ?? "unavailable"),
        ann.trim() ? literalMd(ann.trim()) : ""].filter(Boolean).join("\n\n");
    }),
  ];
  const text = parts.filter(Boolean).join("\n\n") + "\n";
  if (utf8Bytes(text) > 262144) throw new Error("Handoff exceeds 256 KiB. Shorten the notes or selection.");
  return text;
}

export function csvCell(value: string) {
  const safe = CSV_FORMULA_RE.test(value) || CSV_CTRL_RE.test(value) ? "'" + value : value;
  return '"' + (safe.includes('"') ? safe.replaceAll('"', '""') : safe) + '"';
}

export function directoryExport(entries: FsEntry[], folder: string, format: "json" | "csv", now = new Date().toISOString()) {
  if (entries.length > 10000) throw new Error("Export at most 10,000 entries. Narrow the folder filter first.");
  const rows = entries.map((e) => ({ name: e.name, path: e.path, kind: e.kind, bytes: e.size, contentType: e.contentType, etag: e.etag, createdAt: e.createdAt, updatedAt: e.updatedAt }));
  const value = format === "json"
    ? JSON.stringify({ folder, exportedAt: now, count: rows.length, entries: rows }, null, 2)
    : [["Name", "Path", "Kind", "Bytes", "Content type", "ETag", "Created", "Updated"], ...rows.map((e) => Object.values(e).map((v) => (v === null ? "" : String(v))))]
      .map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
  if (utf8Bytes(value) > 8388608) throw new Error("The inventory exceeds 8 MiB. Narrow the filter and export again.");
  return value;
}

export type RenameEntry = { id: string; path: string; name: string; etag: string | null };
export function renamePlan(entries: RenameEntry[], options: { prefix: string; suffix: string; find: string; replacement: string; preserveExtension: boolean }) {
  if (!entries.length || entries.length > 50) throw new Error("Select between 1 and 50 files.");
  const changes = entries.map((entry) => {
    const dot = entry.name.lastIndexOf("."), split = options.preserveExtension && dot > 0 ? dot : entry.name.length;
    let stem = entry.name.slice(0, split);
    if (options.find) stem = stem.split(options.find).join(options.replacement);
    const name = options.prefix + stem + options.suffix + entry.name.slice(split);
    if (!name || name.trim() !== name || name === "." || name === ".." || name.length > 255 || /[/\\\x00-\x1f\x7f]/.test(name))
      throw new Error("Every resulting filename must be valid and at most 255 characters.");
    return { from: entry.path, to: entry.path.slice(0, entry.path.lastIndexOf("/") + 1) + name, entryId: entry.id, etag: entry.etag };
  }).filter((c) => c.from !== c.to);
  if (!changes.length) throw new Error("These options do not change any filenames.");
  if (new Set(changes.map((c) => c.to)).size !== changes.length) throw new Error("Two files would have the same name.");
  return changes;
}

export async function browserTaskPool<T, R>(items: readonly T[], work: (item: T, signal: AbortSignal) => Promise<R>, options: { concurrency?: number; signal?: AbortSignal; shouldStop?: () => boolean } = {}): Promise<R[]> {
  const concurrency = options.concurrency ?? 3;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8 || items.length > 500)
    throw new Error("Use 1–8 workers for at most 500 browser tasks.");
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const results: R[] = new Array(items.length);
  let cursor = 0, failed = false, failure: unknown;
  async function worker() {
    while (!controller.signal.aborted && !options.shouldStop?.() && cursor < items.length) {
      const index = cursor++;
      try { results[index] = await work(items[index], controller.signal); }
      catch (error) { if (!failed) { failed = true; failure = error; } controller.abort(error); }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    if (failed) throw failure;
    if (controller.signal.aborted) throw controller.signal.reason ?? new DOMException("Cancelled", "AbortError");
    return results;
  } finally { options.signal?.removeEventListener("abort", abort); }
}

export function folderUploadPlan<T extends { webkitRelativePath: string; size: number; name: string }>(files: T[], destination: string) {
  if (!files.length || files.length > 500) throw new Error("Choose a folder containing between 1 and 500 files.");
  if (!destination.startsWith("/") || (destination !== "/" && destination.endsWith("/"))) throw new Error("Choose a valid destination folder.");
  if (destination !== "/" && destination.slice(1).split("/").some((s) => !s || s === "." || s === ".." || s.trim() !== s || /[\\\x00-\x1f\x7f]/.test(s)))
    throw new Error("Destination must use canonical folder names.");
  const seen = new Set<string>();
  return files.map((file) => {
    const relative = file.webkitRelativePath, segments = relative.split("/");
    if (segments.length < 2 || segments.some((s) => !s || s === "." || s === ".." || s.trim() !== s || s.length > 255 || /[/\\\x00-\x1f\x7f]/.test(s)))
      throw new Error("Folder paths must have valid, unambiguous names (no relative segments, surrounding whitespace or control characters).");
    const path = (destination === "/" ? "" : destination) + "/" + relative;
    if (path.length > 4096 || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 20 * 1024 ** 3)
      throw new Error("A file exceeds the supported path length or 20 GiB size limit.");
    if (seen.has(path)) throw new Error("Multiple files resolve to the same destination.");
    seen.add(path);
    return { file, path };
  });
}

export type FolderTransferItem = { file: File; path: string; status: "queued" | "uploading" | "done" | "failed"; bytes: number; error?: string };
export function uploadFolderItems(
  items: readonly FolderTransferItem[],
  options: { signal: AbortSignal; shouldStop: () => boolean; pause: (reason: string) => void; update: (path: string, patch: Partial<FolderTransferItem>) => void; request?: typeof fetch },
) {
  const request: typeof fetch = async (input, init) => {
    options.signal.throwIfAborted();
    const response = await (options.request ?? fetch)(input, { ...init, signal: options.signal });
    if ([401, 403, 429, 507].includes(response.status))
      options.pause("Paused after an authentication, permission, rate-limit or storage response. Resolve the reported error before retrying.");
    return response;
  };
  return browserTaskPool(items.filter((i) => i.status !== "done"), async (item) => {
    options.update(item.path, { status: "uploading", error: undefined, bytes: 0 });
    try {
      if (item.file.size === 0) await saveBrowserText(item.path, "", null, item.file.type || "application/octet-stream", request);
      else await uploadResumable({
        path: item.path, contentType: item.file.type || "application/octet-stream", size: item.file.size, ifMatch: null,
        fingerprint: `${item.file.size}:${item.file.lastModified}:${item.path}`, request,
        read: async (s, e) => { options.signal.throwIfAborted(); const b = await item.file.slice(s, e).arrayBuffer(); options.signal.throwIfAborted(); return b; },
        progress: (bytes) => options.update(item.path, { bytes }),
      });
      options.update(item.path, { status: "done", bytes: item.file.size });
    } catch (error) {
      if (options.signal.aborted) throw error;
      options.update(item.path, { status: "failed", error: error instanceof Error ? error.message : "Upload failed" });
    }
  }, { signal: options.signal, shouldStop: options.shouldStop });
}

export type ActivityEvent = { id: string; action: string; path: string | null; actor: string; tokenId: string | null; createdAt: string };
export type ActivityFilters = { action: string; path: string; actor: string; from: string; to: string };
export function filterActivity(events: ActivityEvent[], filters: ActivityFilters) {
  const hasRange = Boolean(filters.from || filters.to);
  const start = filters.from ? Date.parse(filters.from + "T00:00:00") : -Infinity;
  const end = filters.to ? Date.parse(filters.to + "T23:59:59.999") : Infinity;
  const pathNeedle = filters.path.toLowerCase(), actorNeedle = filters.actor.toLowerCase();
  return events.filter((e) => {
    if (filters.action && e.action !== filters.action) return false;
    if (pathNeedle && !(e.path ?? "").toLowerCase().includes(pathNeedle)) return false;
    if (actorNeedle && !e.actor.toLowerCase().includes(actorNeedle) && !(e.tokenId ?? "").toLowerCase().includes(actorNeedle)) return false;
    if (!hasRange) return true;
    const at = Date.parse(e.createdAt);
    return at >= start && at <= end;
  });
}
export function activityCsv(events: ActivityEvent[]) {
  return [["Time", "Action", "Path", "Actor", "Token"], ...events.map((e) => [e.createdAt, e.action, e.path ?? "", e.actor, e.tokenId ?? ""])]
    .map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

type Artifact = { path: string; size?: number; etag?: string | null; checksum?: string | null; contentType?: string; content_type?: string };
export function runSnapshot(run: any) {
  const manifest = run.manifest ? JSON.parse(run.manifest) : null;
  return {
    id: run.id, name: run.name, status: run.status, path: run.path_prefix, createdAt: run.created_at, completedAt: run.completed_at,
    retainedUntil: manifest?.retainedUntil ?? null, metadata: manifest?.metadata ?? JSON.parse(run.metadata ?? "{}"),
    inputs: (manifest?.inputs ?? JSON.parse(run.inputs ?? "[]")) as Artifact[], outputs: (manifest?.artifacts ?? []) as Artifact[], hasOutputs: !!manifest,
  };
}
export function compareArtifacts(left: Artifact[], right: Artifact[], leftRoot?: string, rightRoot?: string) {
  const rel = (p: string, r?: string) => (r && (r === "/" || p.startsWith(r + "/")) ? p.slice(r === "/" ? 1 : r.length + 1) : p);
  const a = new Map(left.map((f) => [rel(f.path, leftRoot), f])), b = new Map(right.map((f) => [rel(f.path, rightRoot), f]));
  return Array.from(new Set([...a.keys(), ...b.keys()])).sort().map((path) => {
    const before = a.get(path), after = b.get(path);
    const same = before && after && before.etag === after.etag && before.size === after.size && (before.contentType ?? before.content_type) === (after.contentType ?? after.content_type);
    return { path, before, after, status: !before ? "added" : !after ? "removed" : same ? "unchanged" : "changed" };
  });
}

export type DirectoryEntry = { name: string; path: string; kind: string; size?: number | null; updatedAt?: string };
export type DirectorySort = "name" | "name-desc" | "size" | "updated";
const dirCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export const directoryView = <T extends DirectoryEntry>(entries: T[], query: string, kind: string, sort: DirectorySort): T[] =>
  filterDirectory(prepareDirectory(entries, sort), query, kind);
export function prepareDirectory<T extends DirectoryEntry>(entries: T[], sort: DirectorySort) {
  let folderCount = 0, fileCount = 0, totalBytes = 0;
  const byPath = new Map<string, T>();
  const ordered = entries.map((entry) => {
    if (entry.kind === "folder") folderCount++;
    if (entry.kind === "file") fileCount++;
    totalBytes += entry.size ?? 0;
    byPath.set(entry.path, entry);
    return { entry, searchText: (entry.name + " " + entry.path).toLowerCase(), updated: sort === "updated" ? Date.parse(entry.updatedAt ?? "") || 0 : 0 };
  });
  ordered.sort((a, b) => {
    if (a.entry.kind !== b.entry.kind) return a.entry.kind === "folder" ? -1 : 1;
    if (sort === "size") return (b.entry.size ?? 0) - (a.entry.size ?? 0) || dirCollator.compare(a.entry.name, b.entry.name);
    if (sort === "updated") return b.updated - a.updated || dirCollator.compare(a.entry.name, b.entry.name);
    return dirCollator.compare(a.entry.name, b.entry.name) * (sort === "name-desc" ? -1 : 1);
  });
  return { ordered, byPath, folderCount, fileCount, totalBytes };
}
export function filterDirectory<T extends DirectoryEntry>(prepared: ReturnType<typeof prepareDirectory<T>>, query: string, kind: string): T[] {
  const needle = query.trim().toLowerCase(), matches: T[] = [];
  for (const { entry, searchText } of prepared.ordered) if ((!kind || entry.kind === kind) && (!needle || searchText.includes(needle))) matches.push(entry);
  return matches;
}

export const runMetadataSchema = z.record(z.string().min(1).max(80), z.string().max(1000));
export function parseRunMetadata(source: string) {
  const value = runMetadataSchema.parse(JSON.parse(source));
  if (Object.keys(value).length > 30 || utf8Bytes(JSON.stringify(value)) > 8192) throw new Error("Use up to 30 metadata fields and 8 KiB of metadata.");
  return value;
}
export type RunListItem = { id: string; name: string; path_prefix: string; status: string; created_at: number; completed_at?: number | null; metadata: string };
export function filterRuns<T extends RunListItem>(runs: T[], query: string, status: string) {
  const needle = query.trim().toLowerCase();
  return runs.filter((r) => (!status || r.status === status) && `${r.name} ${r.path_prefix} ${r.id} ${r.metadata}`.toLowerCase().includes(needle));
}
const artifactSchema = z.object({ path: z.string(), size: z.number().nonnegative().nullable().optional(), etag: z.string().nullable().optional(), checksum: z.string().nullable().optional() });
const manifestSchema = z.object({ runId: z.string(), name: z.string(), completedAt: z.string(), retainedUntil: z.string(), metadata: runMetadataSchema.default({}), inputs: z.array(artifactSchema).max(50), artifacts: z.array(artifactSchema).max(200) });
const escMd = (v: string) => v.replace(/[\\`*_{}\[\]()#+.!|<>~-]/g, "\\$&").replace(/\r\n|\r|\n/g, " ");
export function runReport(input: unknown) {
  const m = manifestSchema.parse(input);
  const table = (files: z.infer<typeof artifactSchema>[]) => ["| Path | Bytes | Version ETag | SHA-256 |", "| --- | ---: | --- | --- |", ...files.map((f) => `| ${escMd(f.path)} | ${f.size ?? "—"} | ${escMd(f.etag ?? "—")} | ${escMd(f.checksum ?? "Unavailable")} |`)].join("\n");
  return ["# " + escMd(m.name), "", "Run: " + escMd(m.runId), "Completed: " + escMd(m.completedAt), "Retained until: " + escMd(m.retainedUntil), "", "## Metadata", "", ...Object.entries(m.metadata).map(([k, v]) => "- " + escMd(k) + ": " + escMd(v)), "", "## Inputs", "", table(m.inputs), "", "## Outputs", "", table(m.artifacts), ""].join("\n");
}
export function runInputSelection(paths: string[]) {
  if (!paths.length || paths.length > 50 || new Set(paths).size !== paths.length || paths.some((p) => !p.startsWith("/") || p.length > 4096))
    throw new Error("Select 1–50 distinct file paths.");
  const result = JSON.stringify(paths);
  if (result.length > 12000) throw new Error("Selected paths are too long for a run shortcut. Use fewer files.");
  return result;
}
export function decodeRunSelection(source?: string) {
  if (!source) return [];
  if (source.length > 12000) throw new Error("Run input shortcut is too large.");
  const paths = z.array(z.string().startsWith("/").max(4096)).min(1).max(50).parse(JSON.parse(source));
  runInputSelection(paths);
  return paths;
}
export const normalizeRunSelection = (v: unknown): string | undefined => typeof v === "string" ? v : Array.isArray(v) ? JSON.stringify(v) : undefined;
export function replayRun(input: { name: string; id: string; inputs: string; metadata: string }, at = Date.now()) {
  const inputs = z.array(artifactSchema).max(50).parse(JSON.parse(input.inputs)).map((v) => v.path);
  if (inputs.length) runInputSelection(inputs);
  return { name: (input.name + " · rerun").slice(0, 100), path: "/runs/" + input.id.replace(/[^a-zA-Z0-9_-]/g, "") + "-" + at, inputs: inputs.join("\n"), metadata: JSON.stringify(parseRunMetadata(input.metadata), null, 2) };
}

export interface StoragePlan { id: StoragePlanId; name: string; storageLimitBytes: number; priceMonthlyCents: number | null; comingSoon: boolean }
export interface StorageWriteDecision { allowed: boolean; currentUsageBytes: number; projectedUsageBytes: number; storageLimitBytes: number; isOverLimit: boolean; message: string }
const GIB = 1024 ** 3, DEFAULT_PLAN_OVERRIDES: Record<string, StoragePlanId> = {};
export const STORAGE_PLANS: Record<StoragePlanId, StoragePlan> = {
  free: { id: "free", name: "Free", storageLimitBytes: GIB, priceMonthlyCents: null, comingSoon: false },
  paid: { id: "paid", name: "Paid", storageLimitBytes: 20 * GIB, priceMonthlyCents: 799, comingSoon: true },
};
export const ORDERED_STORAGE_PLANS = [STORAGE_PLANS.free, STORAGE_PLANS.paid] as const;
export const normalizePlanOverrideEmail = (email: string) => email.trim().toLowerCase();
export function parsePaidPlanEmails(value: string | null | undefined): Record<string, StoragePlanId> {
  if (typeof value !== "string" || !value.trim()) return DEFAULT_PLAN_OVERRIDES;
  return Object.fromEntries(value.split(",").map(normalizePlanOverrideEmail).filter(Boolean).map((e) => [e, "paid" satisfies StoragePlanId]));
}
export const resolveStoragePlanIdForEmail = (email: string, overrides = DEFAULT_PLAN_OVERRIDES): StoragePlanId => overrides[normalizePlanOverrideEmail(email)] ?? "free";
export const resolveStoragePlanForEmail = (email: string, overrides = DEFAULT_PLAN_OVERRIDES) => STORAGE_PLANS[resolveStoragePlanIdForEmail(email, overrides)];
export function evaluateStorageWrite(input: { plan: StoragePlan; usedBytes: number; existingFileSizeBytes?: number | null; incomingSizeBytes: number }): StorageWriteDecision {
  const currentUsageBytes = Math.max(input.usedBytes, 0), existing = Math.max(input.existingFileSizeBytes ?? 0, 0), incoming = Math.max(input.incomingSizeBytes, 0);
  const projectedUsageBytes = Math.max(currentUsageBytes - existing, 0) + incoming, storageLimitBytes = input.plan.storageLimitBytes, isOverLimit = currentUsageBytes > storageLimitBytes;
  const allowed = isOverLimit ? projectedUsageBytes <= currentUsageBytes : projectedUsageBytes <= storageLimitBytes;
  return { allowed, currentUsageBytes, projectedUsageBytes, storageLimitBytes, isOverLimit, message: allowed ? "" : `Storage limit reached for the ${input.plan.name} plan (${formatBytes(storageLimitBytes)}). Current usage is ${formatBytes(currentUsageBytes)} and this upload would use ${formatBytes(projectedUsageBytes)}.` };
}
