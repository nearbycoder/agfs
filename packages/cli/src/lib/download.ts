import { lstat, mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { FsTreeNode } from "@agfs/contracts";

export interface FlattenedTree { directories: string[]; files: Array<{ path: string; relativePath: string }> }

const UNSAFE_NAME_RE = /[\\/:\u0000-\u001f\u007f]/;

function validateName(name: string): string {
  if (!name || name === "." || name === ".." || UNSAFE_NAME_RE.test(name)) throw new Error("Unsafe remote filename");
  return name;
}

export function getRemoteLeafName(remotePath: string): string {
  const normalized = remotePath.replace(/\/+$/, "");
  if (!normalized || normalized === "/") return "agfs-root";
  return validateName(normalized.slice(normalized.lastIndexOf("/") + 1) || "agfs-root");
}

export function flattenTree(nodes: FsTreeNode[]): FlattenedTree {
  const directories: string[] = [], files: Array<{ path: string; relativePath: string }> = [], seen = new Set<string>();
  const isWin = process.platform === "win32";
  const segments: string[] = [];
  const walk = (items: FsTreeNode[]) => {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      segments.push(validateName(item.name));
      const relativePath = segments.join("/");
      const key = isWin ? relativePath.toLowerCase() : relativePath;
      if (seen.has(key)) throw new Error("Duplicate remote destination");
      seen.add(key);
      if (item.kind === "folder") { directories.push(relativePath); walk((item.children ?? []) as FsTreeNode[]); }
      else files.push({ path: item.path, relativePath });
      segments.pop();
    }
  };
  walk(nodes);
  return { directories, files };
}

export const resolveFolderDestination = (remotePath: string, localPath?: string) => localPath ?? getRemoteLeafName(remotePath);
export const resolveFileDestination = resolveFolderDestination;
export const joinRelativeDestination = (root: string, relativePath: string) => path.join(root, ...relativePath.split("/").map(validateName));

async function inspect(target: string) {
  try { return await lstat(target); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
}

// Remote names must never redirect writes through pre-existing local symlinks.
export async function ensureDownloadDirectory(directory: string) {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const segment of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let entry = await inspect(current);
    if (!entry) {
      try { await mkdir(current, { mode: 0o700 }); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
      entry = await inspect(current);
    }
    if (entry?.isSymbolicLink()) throw new Error("Refusing download through a symlink");
    if (!entry?.isDirectory()) throw new Error("Download parent is not a directory");
  }
}

async function checkFile(destination: string) {
  const entry = await inspect(destination);
  if (entry?.isSymbolicLink()) throw new Error("Refusing to replace a download symlink");
  if (entry && !entry.isFile()) throw new Error("Download destination is not a regular file");
}

export async function writeDownloadFile(
  destination: string, body: ReadableStream<Uint8Array>, progress: (bytes: number) => void,
  expectedSize?: number, beforeReplace?: () => Promise<void>, onChunk?: (bytes: Uint8Array) => void,
) {
  const reader = body.getReader();
  let temporary: string | undefined;
  try {
    await ensureDownloadDirectory(path.dirname(destination));
    await checkFile(destination);
    temporary = await mkdtemp(path.join(path.dirname(path.resolve(destination)), ".agfs-download-"));
    const filePath = path.join(temporary, "content"), file = await open(filePath, "wx", 0o600);
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (expectedSize !== undefined && total > expectedSize) throw new Error("Download size mismatch");
        await file.writeFile(value);
        onChunk?.(value);
        progress(total);
      }
      if (expectedSize !== undefined && total !== expectedSize) throw new Error("Download size mismatch");
    } finally { await file.close(); }
    await ensureDownloadDirectory(path.dirname(destination));
    await checkFile(destination);
    await beforeReplace?.();
    await rename(filePath, destination);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}
