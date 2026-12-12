import path from "node:path";
import { createHash } from "node:crypto";
import { AgfsClient, AgfsError, clientIdentity, inside, integer, remotePath, ResourceLimitError, sameIdentity, validateInventory, listBounded, type ClientIdentity, type Inventory } from "@agfs/sdk";
import { assertDurablePlatform, atomicLocal, hashLocal, localPath, openRegular, readLocalJson, withJobLock, writeLocalJson } from "./automation-io";
import { readUploadPart } from "./client";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const parseMaxBytes = (v?: number) => integer(v ?? 1024 ** 3, "maxBytes", 0, 20 * 1024 ** 3);
function assertNoAncestorCollision(allPaths: Iterable<string>, fileSet: Set<string>, msg: string) {
  for (const name of allPaths) for (let s = name.lastIndexOf("/"); s > 0; s = name.lastIndexOf("/", s - 1))
    if (fileSet.has(name.slice(0, s))) throw new TypeError(msg);
}
const UNSAFE_SEG_RE = /[\\\x00-\x1f]/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function relative(root: string, remote: string): string {
  const value = remote.slice(root === "/" ? 1 : root.length + 1);
  if (!value || value.split("/").some(p => !p || p === "." || p === ".." || p.startsWith(".agfs-") || UNSAFE_SEG_RE.test(p)))
    throw new TypeError("Unsafe or reserved automation path");
  return value;
}

interface JobCheckpoint { version: 1; kind: "export" | "bundle"; identity: ClientIdentity; manifest: string; completed: Record<string, { hash: string; size: number; etag: string }> }
async function checkpoint(filename: string, expected: Omit<JobCheckpoint, "completed">): Promise<JobCheckpoint> {
  let value: JobCheckpoint;
  try { value = await readLocalJson(filename); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ...expected, completed: Object.create(null) }; throw e; }
  if (!value || value.version !== 1 || value.kind !== expected.kind || !value.identity || !sameIdentity(value.identity, expected.identity) || value.manifest !== expected.manifest ||
      !value.completed || typeof value.completed !== "object" || Array.isArray(value.completed) || Object.keys(value.completed).length > 10000)
    throw new TypeError("Checkpoint belongs to another manifest, account, workspace, or origin");
  for (const c of Object.values(value.completed))
    if (!c || !SHA256_HEX_RE.test(c.hash) || !Number.isSafeInteger(c.size) || c.size < 0 || typeof c.etag !== "string" || !c.etag)
      throw new TypeError("Invalid completed transfer checkpoint");
  return value;
}

export async function exportInventory(client: AgfsClient, input: Inventory, destination: string, options: { maxBytes?: number; concurrency?: number } = {}) {
  await assertDurablePlatform();
  const manifest = validateInventory(input), root = localPath(destination), identity = await clientIdentity(client);
  if (!sameIdentity(identity, manifest.identity)) throw new TypeError("Inventory belongs to another account, workspace, or origin");
  const maxBytes = parseMaxBytes(options.maxBytes), concurrency = integer(options.concurrency ?? 8, "concurrency", 1, 16);
  const files: Inventory["entries"] = [], paths = new Set<string>(), fileRelPaths = new Set<string>();
  const relByPath = new Map<string, string>();
  let total = 0;
  for (const e of manifest.entries) {
    const rel = relative(manifest.root, e.path);
    paths.add(rel);
    if (e.kind === "file") {
      files.push(e);
      fileRelPaths.add(rel);
      relByPath.set(e.path, rel);
      total += e.size!;
    }
  }
  assertNoAncestorCollision(paths, fileRelPaths, "Inventory has a file-directory collision");
  if (!Number.isSafeInteger(total) || total > maxBytes) throw new ResourceLimitError("Export exceeds maxBytes");
  const stateFile = path.join(root, ".agfs-export.json");
  return withJobLock(path.join(root, ".agfs-export.lock"), async () => {
    const state = await checkpoint(stateFile, { version: 1, kind: "export", identity, manifest: digest(manifest) });
    const allowed = new Map(files.map(e => [e.path, e]));
    for (const [k, r] of Object.entries(state.completed)) { const e = allowed.get(k); if (!e || e.etag !== r.etag || e.size !== r.size) throw new TypeError("Checkpoint entry does not match manifest"); }
    let downloaded = 0, skipped = 0, dirty = 0, nextIndex = 0, failed = false, firstError: unknown, flushing = Promise.resolve(), gate = Promise.resolve();
    const flush = async () => { if (!dirty) return; const snap = { ...state, completed: { ...state.completed } }; dirty = 0; await writeLocalJson(stateFile, snap); };
    const queueFlush = () => (flushing = flushing.then(flush));
    const nextTurn = async <T>(fn: () => Promise<T>): Promise<T> => {
      const prev = gate; let release!: () => void; gate = new Promise<void>(r => { release = r; });
      await prev; try { return await fn(); } finally { release(); }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, async () => {
        while (!failed) {
          try {
            const job = await nextTurn(async () => {
              if (failed) return null;
              const idx = nextIndex++; if (idx >= files.length) return null;
              const entry = files[idx];
              client.signal?.throwIfAborted();
              const target = path.join(root, relByPath.get(entry.path)!);
              const done = Object.hasOwn(state.completed, entry.path) ? state.completed[entry.path] : undefined;
              if (done) {
                const existing = await hashLocal(target, maxBytes, client.signal);
                if (existing?.hash === done.hash && existing.size === done.size) { skipped++; return "skip" as const; }
                if (existing) throw new AgfsError(409, `Local export destination changed or is untracked: ${target}`);
              } else {
                let probe;
                try { probe = await openRegular(target); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
                if (probe) { await probe.close(); throw new AgfsError(409, `Local export destination changed or is untracked: ${target}`); }
              }
              const download = client.download(entry.path, entry.etag!); download.catch(() => {});
              return { entry, target, download };
            });
            if (!job) return;
            if (job === "skip") continue;
            const response = await job.download;
            if (!response.body) throw new TypeError("Missing file body");
            if (response.headers.has("content-encoding")) { await response.body.cancel(); throw new TypeError("Export requires unencoded file bytes"); }
            const result = await atomicLocal(job.target, response.body, job.entry.size!, { expectedSize: job.entry.size!, signal: client.signal, createOnly: true });
            state.completed[job.entry.path] = { ...result, etag: job.entry.etag! }; downloaded++;
            if (++dirty >= 256) await queueFlush();
          } catch (error) { if (!failed) { failed = true; firstError = error; } return; }
        }
      }));
      await flushing; await flush();
    } catch (error) { if (!failed) { failed = true; firstError = error; } }
    finally { if (dirty) try { await flushing; await flush(); } catch (e) { if (!failed) { failed = true; firstError = e; } } }
    if (failed) throw firstError;
    return { downloaded, skipped, files: files.length, bytes: total, checkpoint: stateFile };
  });
}

export interface UploadBundle { version: 1; root: string; files: { source: string; path: string; ifMatch?: string | null; contentType?: string }[] }
export function validateBundle(value: UploadBundle): UploadBundle {
  if (!value || value.version !== 1 || !Array.isArray(value.files) || value.files.length < 1 || value.files.length > 1000) throw new TypeError("Bundle requires 1–1000 files");
  remotePath(value.root); const destinations = new Set<string>();
  for (const f of value.files) {
    remotePath(f.path);
    if (!inside(value.root, f.path) || f.path === value.root || destinations.has(f.path) || typeof f.source !== "string" || !f.source || path.isAbsolute(f.source) ||
        f.source.split(/[\\/]/).some(s => !s || s === "." || s === ".." || s.startsWith(".agfs-")) ||
        !(f.ifMatch === undefined || f.ifMatch === null || (typeof f.ifMatch === "string" && !!f.ifMatch)) ||
        (f.contentType !== undefined && (typeof f.contentType !== "string" || f.contentType.length > 255)))
      throw new TypeError("Invalid or duplicate bundle item");
    destinations.add(f.path);
  }
  assertNoAncestorCollision(destinations, destinations, "Bundle file-directory collision");
  return { version: 1, root: value.root, files: value.files.map(({ source, path, ifMatch, contentType }) => ({ source, path, ifMatch, contentType })) };
}

export async function uploadBundle(client: AgfsClient, input: UploadBundle, localRoot: string, options: { maxBytes?: number; dryRun?: boolean } = {}) {
  await assertDurablePlatform();
  const manifest = validateBundle(input), root = localPath(localRoot), maxBytes = parseMaxBytes(options.maxBytes);
  const prepared: { item: UploadBundle["files"][number]; source: string; hash: string; size: number }[] = []; let total = 0;
  for (const item of manifest.files) {
    const source = path.join(root, item.source), version = await hashLocal(source, maxBytes - total, client.signal);
    if (!version) throw new TypeError("Bundle source not found: " + item.source);
    if ((total += version.size) > maxBytes) throw new ResourceLimitError("Bundle exceeds maxBytes");
    prepared.push({ item, source, ...version });
  }
  if (options.dryRun)
    return { dryRun: true, files: prepared.map(p => ({ source: p.item.source, path: p.item.path, size: p.size, sha256: p.hash, ifMatch: p.item.ifMatch ?? null })), bytes: total };
  const identity = await clientIdentity(client), stateFile = path.join(root, ".agfs-bundle.json");
  return withJobLock(path.join(root, ".agfs-bundle.lock"), async () => {
    const state = await checkpoint(stateFile, { version: 1, kind: "bundle", identity, manifest: digest({ manifest, sources: prepared.map(p => ({ hash: p.hash, size: p.size })) }) });
    const known = new Set(prepared.map(p => p.item.path));
    for (const key of Object.keys(state.completed)) if (!known.has(key)) throw new TypeError("Unknown completed bundle item");
    const parents = new Map<string, Set<string>>();
    for (const { item } of prepared) {
      const parent = item.path.slice(0, item.path.lastIndexOf("/")) || "/";
      (parents.get(parent) ?? parents.set(parent, new Set()).get(parent)!).add(item.path);
    }
    const destinations = new Map<string, { etag: string | null; kind: string }>();
    for (const [parent, selected] of parents) for (const [p, entry] of await selectedDestinations(client, parent, selected)) destinations.set(p, entry);
    for (const item of prepared) {
      const present = destinations.get(item.item.path), done = Object.hasOwn(state.completed, item.item.path) ? state.completed[item.item.path] : undefined;
      if (done ? done.hash !== item.hash || done.size !== item.size || present?.etag !== done.etag || present.kind !== "file"
        : item.item.ifMatch == null ? !!present : present?.etag !== item.item.ifMatch || present.kind !== "file")
        throw new AgfsError(409, "Bundle destination changed: " + item.item.path);
    }
    let uploaded = 0, skipped = 0, dirty = 0;
    try {
      for (const item of prepared) {
        client.signal?.throwIfAborted(); if (Object.hasOwn(state.completed, item.item.path)) { skipped++; continue; }
        const file = await openRegular(item.source);
        try {
          const before = await file.stat();
          const verify = async () => {
            const after = await file.stat();
            if (before.size !== item.size || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
              throw new AgfsError(409, "Bundle source changed");
            const cur = await hashLocal(item.source, item.size, client.signal);
            if (cur?.hash !== item.hash || cur.size !== item.size) throw new AgfsError(409, "Bundle source changed");
          };
          const entry = await client.uploadSource(item.item.path, { size: item.size, read: (s, e) => readUploadPart(file, s, e).then(b => new Uint8Array(b)) }, {
            ifMatch: item.item.ifMatch ?? null, contentType: item.item.contentType, concurrency: 1, verifySource: verify,
          });
          if (!entry || entry.path !== item.item.path || typeof entry.etag !== "string" || !entry.etag) throw new TypeError("Invalid committed bundle entry");
          state.completed[item.item.path] = { hash: item.hash, size: item.size, etag: entry.etag }; uploaded++;
          if (++dirty >= 256) { await writeLocalJson(stateFile, state); dirty = 0; }
        } finally { await file.close(); }
      }
    } finally { if (dirty) await writeLocalJson(stateFile, state); }
    return { uploaded, skipped, files: prepared.length, bytes: total, checkpoint: stateFile };
  });
}

// Keep full bounded listing isolated to this frame so GC frees it before the next parent.
async function selectedDestinations(client: AgfsClient, parent: string, selected: Set<string>) {
  const result = new Map<string, { etag: string | null; kind: string }>();
  for (const e of await listBounded(client, parent)) if (selected.has(e.path)) result.set(e.path, { etag: e.etag, kind: e.kind });
  return result;
}
