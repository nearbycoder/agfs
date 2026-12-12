import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { mapConcurrent, mapConcurrentIterable, type Entry } from "@agfs/sdk";

export interface SyncVersion { local: string; remote: string }
export type SyncOperation = "upload" | "download" | "delete-local" | "delete-remote" | "compare" | "conflict" | "unchanged";

export function syncOperation(local: string | undefined, remote: string | undefined, base: SyncVersion | undefined, propagateDeletes = false): SyncOperation {
  if (!base) return local && remote ? "compare" : local ? "upload" : remote ? "download" : "unchanged";
  const localChanged = local !== base.local, remoteChanged = remote !== base.remote;
  if (!localChanged && !remoteChanged) return "unchanged";
  if (localChanged && remoteChanged) return !local && !remote ? "unchanged" : "conflict";
  if (!local) return propagateDeletes ? "delete-remote" : "unchanged";
  if (!remote) return propagateDeletes ? "delete-local" : "unchanged";
  return localChanged ? "upload" : "download";
}

export const ignoredPath = (relative: string, patterns: string[]) => compileIgnoredPath(patterns)(relative);

const UNSAFE_REMOTE_NAME_RE = /[\\/\x00-\x1f]/;

function hasDefaultIgnoredSegment(relative: string): boolean {
  let start = 0;
  for (let i = 0; i <= relative.length; i++) {
    if (i === relative.length || relative.charCodeAt(i) === 47) {
      const seg = relative.slice(start, i);
      if (seg === ".git" || seg === "node_modules" || seg === ".agfsignore" || seg.startsWith(".agfs-") || seg === ".env" || seg.startsWith(".env."))
        return true;
      start = i + 1;
    }
  }
  return false;
}

/** Compile once per cycle; changes to the ignore file take effect next cycle. */
export function compileIgnoredPath(patterns: string[]) {
  const expressions = patterns.map((p) => {
    const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\0/g, ".*");
    return new RegExp(`^(?:${p.includes("/") ? "" : "(?:.*/)?"}${escaped.replace(/\/$/, "")})(?:/.*)?$`);
  });
  return (relative: string) =>
    hasDefaultIgnoredSegment(relative) ||
    expressions.some((e) => e.test(relative));
}

export async function localVersion(file: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let before;
  try { before = await lstat(file); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
  if (!before.isFile() || before.isSymbolicLink()) throw new Error("Sync refuses non-regular files: " + file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) throw new Error("Local file changed during sync: " + file);
    const hash = createHash("sha256");
    for await (const bytes of handle.createReadStream({ autoClose: false, highWaterMark: 262144, signal })) hash.update(bytes);
    const after = await handle.stat();
    if (opened.size !== after.size || opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs)
      throw new Error("Local file changed during sync: " + file);
    return { hash: hash.digest("hex"), size: after.size };
  } finally { await handle.close(); }
}

export const hashFile = async (file: string, signal?: AbortSignal) => (await localVersion(file, signal))?.hash;

export async function scanLocalFiles(
  root: string, ignored: (name: string) => boolean, concurrency: number, signal?: AbortSignal, readVersion = localVersion,
) {
  async function* walk(directory: string, relative = ""): AsyncGenerator<string> {
    signal?.throwIfAborted();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (ignored(name)) continue;
      if (entry.isSymbolicLink()) throw new Error("Sync refuses symlinks: " + name);
      if (entry.isDirectory()) yield* walk(path.join(directory, entry.name), name);
      else if (entry.isFile()) yield name;
      else throw new Error("Sync refuses special files: " + name);
    }
  }
  const versions = new Map<string, { hash: string; size: number }>();
  for await (const [name, version] of mapConcurrentIterable(walk(root), concurrency, async (name) => {
    const version = await readVersion(path.join(root, name), signal);
    if (!version) throw new Error("Local file disappeared during sync: " + name);
    return [name, version] as const;
  }, signal)) versions.set(name, version);
  return versions;
}

export async function scanRemoteFiles(
  client: { list: (folder: string) => Promise<{ entries: Entry[] }> },
  root: string, ignored: (name: string) => boolean, concurrency: number, signal?: AbortSignal,
) {
  const files = new Map<string, Entry>(), folders = [{ folder: root, relative: "" }], seen = new Set<string>();
  for (let i = 0; i < folders.length;) {
    const batch = folders.slice(i, i + concurrency);
    i += batch.length;
    await mapConcurrent(batch, concurrency, async ({ folder, relative }) => {
      for (const entry of (await client.list(folder)).entries) {
        if (!entry.name || entry.name === "." || entry.name === ".." || UNSAFE_REMOTE_NAME_RE.test(entry.name) ||
            (process.platform === "win32" && entry.name.includes(":"))) throw new Error("Unsafe remote filename");
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        const expected = (folder === "/" ? "/" : `${folder}/`) + entry.name;
        if (entry.path !== expected || seen.has(name)) throw new Error("Invalid remote entry path");
        seen.add(name);
        if (ignored(name)) continue;
        if (entry.kind === "folder") folders.push({ folder: entry.path, relative: name });
        else if (entry.kind === "file") files.set(name, entry);
        else throw new Error("Invalid remote entry kind");
      }
    }, signal);
  }
  return files;
}

/** Start both lanes immediately, drain both, preserve the first observed failure. */
export async function discoverTogether<A, B>(local: () => Promise<A>, remote: () => Promise<B>): Promise<[A, B]> {
  let failed = false, failure: unknown;
  const capture = <T>(work: () => Promise<T>) => Promise.resolve().then(work).catch((e) => { if (!failed) failure = e; failed = true; throw e; });
  const results = await Promise.allSettled([capture(local), capture(remote)]);
  if (failed) throw failure;
  return [(results[0] as PromiseFulfilledResult<A>).value, (results[1] as PromiseFulfilledResult<B>).value];
}

/** All callers wait until the snapshot containing their update has been saved. */
export function checkpointWriter(write: () => Promise<void>) {
  let requested = 0, running: Promise<void> | undefined;
  return () => {
    requested++;
    if (running) return running;
    return (running = new Promise<void>((resolve, reject) => {
      queueMicrotask(async () => {
        try {
          for (;;) {
            const version = requested;
            await write();
            if (version === requested) { running = undefined; resolve(); return; }
          }
        } catch (error) { running = undefined; reject(error); }
      });
    }));
  };
}
