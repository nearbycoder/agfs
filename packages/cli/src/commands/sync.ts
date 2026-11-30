import { hostname } from "node:os";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, readFile, open, unlink } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { lookup } from "mime-types";
import { AgfsClient as SDK, type Entry, mapConcurrent } from "@agfs/sdk";
import { AgfsClient, readUploadPart } from "../lib/client";
import { ensureDownloadDirectory, writeDownloadFile } from "../lib/download";
import { checkpointWriter, compileIgnoredPath, discoverTogether, hashFile, scanLocalFiles, scanRemoteFiles, syncOperation, type SyncVersion } from "../lib/sync-io";

async function responseHash(response: Response) {
  const hash = createHash("sha256");
  if (response.body) for await (const bytes of response.body as any) hash.update(bytes);
  return hash.digest("hex");
}

async function readRegularFile(file: string, errorMsg: string, allowMissing = true) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(errorMsg);
    return { text: await readFile(file, "utf8"), stat };
  } catch (e) { if (allowMissing && (e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
}

interface State {
  version: 1; namespace: string; remoteRoot: string; files: Record<string, SyncVersion>;
  checkpoint?: number; remoteEntries?: Record<string, Entry>; ignoreSignature?: string;
}

export async function synchronize(
  client: SDK, localRoot: string, remoteRoot: string,
  options: { dryRun?: boolean; delete?: boolean; concurrency?: string; resolve?: string; file?: string; signal?: AbortSignal },
  namespace: string,
) {
  await ensureDownloadDirectory(localRoot);
  const ignoreDoc = await readRegularFile(path.join(localRoot, ".agfsignore"), "Ignore file must be a regular file");
  const patterns = ignoreDoc ? ignoreDoc.text.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#")) : [];
  const ignored = compileIgnoredPath(patterns), concurrency = Number(options.concurrency ?? 3);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("Concurrency must be 1–8");

  const remote = new Map<string, Entry>(), statePath = path.join(localRoot, ".agfs-sync.json");
  let state: State = { version: 1, namespace, remoteRoot, files: {} };
  const stateDoc = await readRegularFile(statePath, "Invalid sync state file");
  if (stateDoc) {
    state = JSON.parse(stateDoc.text);
    if (state.version !== 1 || state.namespace !== namespace || state.remoteRoot !== remoteRoot || !state.files || typeof state.files !== "object")
      throw new Error("Sync state belongs to another workspace or folder");
  }

  const signature = JSON.stringify(patterns);
  async function discoverRemote() {
    let checkpoint: number | undefined;
    if (state.checkpoint !== undefined && state.remoteEntries && state.ignoreSignature === signature) {
      for (const [name, e] of Object.entries(state.remoteEntries)) {
        if (e.path !== (remoteRoot === "/" ? "/" : `${remoteRoot}/`) + name || e.kind !== "file") throw new Error("Invalid cached remote entry");
        remote.set(name, e);
      }
      try {
        for (let since = state.checkpoint, through: number | undefined;;) {
          const result = await client.changes(remoteRoot, since, through); through = result.checkpoint;
          for (const c of result.changes) {
            const name = c.path.slice(remoteRoot === "/" ? 1 : remoteRoot.length + 1);
            if (!name || ignored(name)) continue;
            if (c.operation === "delete") remote.delete(name); else if (c.entry?.kind === "file") remote.set(name, c.entry);
          }
          if (result.nextCursor === null) { checkpoint = through; break; }
          since = result.nextCursor;
        }
      } catch (e) { if ((e as any).status !== 410) throw e; remote.clear(); }
    }
    if (checkpoint === undefined) {
      checkpoint = (await client.changes(remoteRoot)).checkpoint;
      for (const [name, entry] of await scanRemoteFiles(client, remoteRoot, ignored, concurrency, options.signal)) remote.set(name, entry);
    }
    return checkpoint;
  }

  const [versions, checkpoint] = await discoverTogether(() => scanLocalFiles(localRoot, ignored, concurrency, options.signal), discoverRemote);
  const local = new Map([...versions].map(([name, v]) => [name, v.hash]));
  const names = [...new Set([...local.keys(), ...remote.keys(), ...Object.keys(state.files)])].filter((n) => !ignored(n)).sort();

  const plan = await mapConcurrent(names, concurrency, async (name) => {
    if (name.split("/").some((p) => p === ".." || p === "." || !p) || /[\\\x00-\x1f]/.test(name)) throw new Error("Invalid sync state path");
    let operation = syncOperation(local.get(name), remote.get(name)?.etag ?? undefined, state.files[name], options.delete);
    if (operation === "compare" && versions.get(name)?.size !== remote.get(name)?.size && typeof remote.get(name)?.size === "number") operation = "conflict";
    if (operation === "compare") {
      const hash = await responseHash(await client.download(remote.get(name)!.path, remote.get(name)!.etag!));
      operation = hash === local.get(name) ? "unchanged" : "conflict";
    }
    if (operation === "conflict" && options.resolve && options.file === name) {
      if (!["local", "remote", "both"].includes(options.resolve)) throw new Error("Resolution must be local, remote, or both");
      if (options.resolve === "both" && (!remote.get(name) || !local.get(name))) throw new Error("Keep both requires two existing files");
      operation = options.resolve === "remote" ? (remote.has(name) ? "download" : "delete-local") : (local.has(name) ? "upload" : "delete-remote");
    }
    return { name, operation, keepBoth: options.resolve === "both" && options.file === name };
  }, options.signal);

  for (const p of plan) if (p.operation !== "unchanged") {
    const detail = p.operation === "conflict" ? ` local SHA256=${local.get(p.name) ?? "deleted"} remote ETag=${remote.get(p.name)?.etag ?? "deleted"}` : "";
    console.log(`${p.operation.padEnd(14)} ${p.name}${detail}`);
  }
  if (plan.some((p) => p.operation === "conflict")) throw new Error("Sync found conflicts. Resolve both copies before retrying; no files were changed.");
  if (options.dryRun) { console.log("Dry run complete. No files or sync state changed."); return; }

  const next = { ...state, files: { ...state.files }, checkpoint, remoteEntries: Object.fromEntries(remote), ignoreSignature: signature };
  const persist = checkpointWriter(() => writeDownloadFile(statePath, new Blob([JSON.stringify(next, null, 2)]).stream(), () => {}));
  for (const { name, operation } of plan) {
    if (operation !== "unchanged") continue;
    const hash = local.get(name), entry = remote.get(name);
    if (hash && entry) next.files[name] = { local: hash, remote: entry.etag! }; else if (!hash && !entry) delete next.files[name];
  }

  const mutations = plan.filter(({ operation }) => operation !== "unchanged");
  await mapConcurrent(mutations, concurrency, async ({ name, operation, keepBoth }) => {
    if (keepBoth) {
      const backup = `${name}.remote-conflict-${Date.now()}`, r = await client.download(remote.get(name)!.path, remote.get(name)!.etag!);
      if (!r.body) throw new Error("No remote content");
      await writeDownloadFile(path.join(localRoot, backup), r.body, () => {});
      console.log(`Preserved remote copy locally as ${backup}; the next sync uploads it.`);
    }
    const destination = path.join(localRoot, name), remotePath = remoteRoot === "/" ? `/${name}` : `${remoteRoot}/${name}`;
    const originalHash = local.get(name), entry = remote.get(name);
    if ((await hashFile(destination)) !== originalHash) throw new Error(`Local file changed during sync: ${name}`);

    if (operation === "upload") {
      const file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const saved = await client.uploadSource(remotePath, { size: (await file.stat()).size, read: (s, e) => readUploadPart(file, s, e).then((b) => new Uint8Array(b)) }, {
          contentType: lookup(name) || "application/octet-stream", ifMatch: entry?.etag ?? null,
        });
        if ((await hashFile(destination)) !== originalHash) throw new Error(`Local file changed during upload; review before retrying: ${name}`);
        next.files[name] = { local: originalHash!, remote: saved.etag! };
      } finally { await file.close(); }
    } else if (operation === "download") {
      const response = await client.download(remotePath, entry!.etag!);
      if (!response.body) throw new Error("Empty download response");
      const downloadedHash = createHash("sha256");
      await writeDownloadFile(destination, response.body, () => {}, undefined, async () => {
        if ((await hashFile(destination)) !== originalHash) throw new Error(`Local file changed during download: ${name}`);
      }, (bytes) => { downloadedHash.update(bytes); });
      next.files[name] = { local: downloadedHash.digest("hex"), remote: entry!.etag! };
    } else if (operation === "delete-remote") {
      await client.json("/fs/delete", "POST", { path: remotePath, ifMatch: entry!.etag }); delete next.files[name];
    } else if (operation === "delete-local") {
      if ((await client.list(path.posix.dirname(remotePath))).entries.some((e) => e.path === remotePath)) throw new Error(`Remote file reappeared: ${name}`);
      if ((await hashFile(destination)) !== originalHash) throw new Error(`Local file changed before deletion: ${name}`);
      await unlink(destination); delete next.files[name];
    } else if (originalHash && entry) next.files[name] = { local: originalHash, remote: entry.etag! };
    else if (!originalHash && !entry) delete next.files[name];
    await persist();
  }, options.signal);
  if (!mutations.length) await persist();
  console.log("Sync complete.");
}

export function registerSyncCommands(program: Command) {
  program.command("sync-unlock <local>").description("Remove a stale lock only when its local process is gone")
    .action(async (local: string) => {
      const file = path.join(path.resolve(local), ".agfs-sync.lock");
      const { text, stat: before } = (await readRegularFile(file, "Unsafe lock file", false))!;
      const value = JSON.parse(text);
      if (value.host !== hostname() || !Number.isInteger(value.pid) || value.pid <= 0) throw new Error("Cannot verify this lock owner");
      try { process.kill(value.pid, 0); throw new Error("Sync process is still running"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
      const after = await lstat(file);
      if (after.ino !== before.ino || (await readFile(file, "utf8")) !== text) throw new Error("Lock changed; retry");
      await unlink(file); console.log("Stale sync lock removed.");
    });

  for (const watch of [false, true]) {
    program.command(watch ? "watch <local> <remote>" : "sync <local> <remote>")
      .description(watch ? "Continuously synchronize files; stop with Ctrl+C" : "Synchronize local and AGFS files with conflict detection")
      .option("--dry-run", "Print changes without applying them").option("--delete", "Propagate tracked deletions")
      .option("--concurrency <count>", "Concurrent file transfers (1–8)", "3")
      .option("--resolve <choice>", "Resolve one conflicting file: local, remote, or both")
      .option("--file <path>", "Relative conflict path to resolve").option("--interval <seconds>", "Watch polling interval", "5")
      .action(async (local: string, remote: string, options: {
        dryRun?: boolean; delete?: boolean; interval: string; concurrency: string; resolve?: string; file?: string; signal?: AbortSignal;
      }) => {
        if (!remote.startsWith("/") || remote.split("/").includes("..")) throw new Error("Use an absolute remote path without ..");
        remote = path.posix.normalize(remote).replace(/\/$/, "") || "/";
        if (options.resolve && !options.file) throw new Error("--resolve requires --file with one exact relative path");
        const conc = Number(options.concurrency), interval = Number(options.interval);
        if (!Number.isInteger(conc) || conc < 1 || conc > 8) throw new Error("Concurrency must be 1–8");
        if (!Number.isFinite(interval) || interval < 2 || interval > 3600) throw new Error("Interval must be 2–3600 seconds");
        const controller = new AbortController(); options.signal = controller.signal;
        const root = path.resolve(local), resolved = await AgfsClient.fromConfig();
        if (!resolved.token) throw new Error("Sign in first with agfs auth login");
        const client = new SDK({ token: resolved.token, baseUrl: resolved.baseUrl, signal: controller.signal });
        const who = (await client.whoami()) as any, namespace = `${resolved.baseUrl}:${who.user.id}:${who.workspaceId ?? "personal"}`;
        await ensureDownloadDirectory(root);
        const lock = path.join(root, ".agfs-sync.lock"), handle = await open(lock, "wx", 0o600);
        let stopped = false; const stop = () => { stopped = true; controller.abort(); };
        process.on("SIGINT", stop); process.on("SIGTERM", stop);
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, host: hostname(), createdAt: Date.now() }));
          do {
            await synchronize(client, root, remote, options, namespace);
            if (watch && !options.dryRun && !stopped) await new Promise<void>((resolve) => {
              const done = () => { clearTimeout(timer); process.off("SIGINT", done); process.off("SIGTERM", done); resolve(); };
              const timer = setTimeout(done, interval * 1000); process.once("SIGINT", done); process.once("SIGTERM", done);
            });
          } while (watch && !options.dryRun && !stopped);
        } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); await handle.close(); await unlink(lock); }
      });
  }
}
