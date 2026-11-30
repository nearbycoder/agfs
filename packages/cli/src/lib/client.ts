import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { lookup as lookupMime } from "mime-types";
import { AgfsClient as SdkClient, AgfsError, mapConcurrent } from "@agfs/sdk";
import {
  accountSummarySchema, devicePollResponseSchema, deviceStartResponseSchema, listEntriesResponseSchema,
  shareCreateResponseSchema, shareListResponseSchema, successResponseSchema, tokenCreateResponseSchema,
  tokenListResponseSchema, treeEntriesResponseSchema, uploadResumable, whoAmIResponseSchema,
} from "@agfs/contracts";
import {
  ensureDownloadDirectory, flattenTree, getRemoteLeafName, joinRelativeDestination,
  resolveFileDestination, resolveFolderDestination, writeDownloadFile,
} from "./download";
import { summarizeFolderDownload, TransferProgress } from "./format";

export interface CliConfig { baseUrl?: string; token?: string }

export const getConfigPath = () => path.join(
  process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, "agfs") : path.join(os.homedir(), ".config", "agfs"),
  "config.json",
);
export async function readConfig(): Promise<CliConfig> {
  try { return JSON.parse(await readFile(getConfigPath(), "utf8")) as CliConfig; } catch { return {}; }
}
export async function writeConfig(config: CliConfig) {
  const filePath = getConfigPath(), dir = path.dirname(filePath), temporary = `${filePath}.${randomUUID()}.tmp`;
  await mkdir(dir, { recursive: true, mode: 0o700 }); await chmod(dir, 0o700);
  try {
    await writeFile(temporary, JSON.stringify(config, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, filePath);
  } finally { await rm(temporary, { force: true }); }
}
export const getResolvedBaseUrl = (config: CliConfig) => (process.env.AGFS_BASE_URL ?? config.baseUrl ?? "https://agfs.dev").replace(/\/+$/, "");
export function getResolvedToken(config: CliConfig) {
  if (process.env.AGFS_TOKEN) return process.env.AGFS_TOKEN;
  if (config.token && new URL(getResolvedBaseUrl(config)).origin !== new URL(config.baseUrl ?? "https://agfs.dev").origin)
    throw new Error("Stored token belongs to a different server; log in to this server or set AGFS_TOKEN explicitly");
  return config.token ?? null;
}

/** Each read owns its buffer; complete parts need no second full-sized allocation. */
export async function readUploadPart(file: Pick<FileHandle, "read">, start: number, end: number) {
  const buffer = new Uint8Array(end - start), { bytesRead } = await file.read(buffer, 0, buffer.length, start);
  return bytesRead === buffer.length ? buffer.buffer : buffer.buffer.slice(0, bytesRead);
}

export class AgfsClient {
  readonly baseUrl: string;
  constructor(baseUrl: string, readonly token: string | null) {
    this.baseUrl = new SdkClient({ baseUrl, token: token ?? "" }).baseUrl;
  }
  static async fromConfig() {
    const config = await readConfig();
    return new AgfsClient(getResolvedBaseUrl(config), getResolvedToken(config));
  }

  async request(pathname: string, init?: RequestInit) {
    const target = new URL(pathname, this.baseUrl);
    if (!pathname.startsWith("/api/v1/") || target.origin !== this.baseUrl || !target.pathname.startsWith("/api/v1/") || pathname.includes("\\") || target.hash)
      throw new Error("Invalid AGFS API path");
    const headers = new Headers(init?.headers);
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    const response = await fetch(`${this.baseUrl}${pathname}`, { ...init, headers, redirect: "error" });
    if (!response.ok) {
      let message = response.statusText;
      try { message = (await response.json()).error ?? message; } catch {}
      throw new AgfsError(response.status, message);
    }
    return response;
  }

  async json<T = any>(pathname: string, schema?: { parse: (value: unknown) => T }, body?: unknown): Promise<T> {
    const init = body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const data = await (await this.request(pathname, init)).json();
    return schema ? schema.parse(data) : data;
  }

  whoAmI() { return this.json("/api/v1/whoami", whoAmIResponseSchema); }
  account() { return this.json("/api/v1/account", accountSummarySchema); }
  startDeviceLogin(clientName = "agfs cli") { return this.json("/api/v1/device/start", deviceStartResponseSchema, { clientName }); }
  pollDeviceLogin(deviceCode: string) { return this.json("/api/v1/device/poll", devicePollResponseSchema, { deviceCode }); }
  list(pathname: string) { return this.json(`/api/v1/fs/list?path=${encodeURIComponent(pathname)}`, listEntriesResponseSchema); }
  tree(pathname: string) { return this.json(`/api/v1/fs/tree?path=${encodeURIComponent(pathname)}`, treeEntriesResponseSchema); }
  mkdir(pathname: string) { return this.json("/api/v1/fs/mkdir", successResponseSchema, { path: pathname }); }
  move(from: string, to: string) { return this.json("/api/v1/fs/move", successResponseSchema, { from, to }); }
  remove(pathname: string, recursive = false) { return this.json("/api/v1/fs/delete", successResponseSchema, { path: pathname, recursive }); }
  share(pathname: string, ttl = "15m") { return this.json("/api/v1/shares", shareCreateResponseSchema, { path: pathname, ttl }); }
  listTokens() { return this.json("/api/v1/tokens", tokenListResponseSchema); }
  createToken(label: string, ttl?: string, pathPrefix = "/", permissions = ["read", "write", "delete", "share"]) {
    return this.json("/api/v1/tokens", tokenCreateResponseSchema, { label, ttl, pathPrefix, permissions });
  }
  listShares() { return this.json("/api/v1/shares", shareListResponseSchema); }

  async upload(localPath: string, remotePath: string) {
    const fileStat = await stat(localPath), fileSize = fileStat.size;
    const contentType = lookupMime(localPath) || "application/octet-stream";
    const progress = new TransferProgress(`Upload ${path.basename(localPath)}`, fileSize);
    if (fileSize === 0) {
      try {
        const entry = await new SdkClient({ baseUrl: this.baseUrl, token: this.token ?? "", retries: 0 }).upload(remotePath, new Uint8Array(0), { contentType });
        progress.complete(); return { entry };
      } catch (error) { progress.fail(); throw error; }
    }
    const file = await open(localPath, "r");
    try {
      const result = await uploadResumable({
        path: remotePath, contentType, size: fileSize, fingerprint: `${fileSize}:${fileStat.mtimeMs}:${path.basename(localPath)}`,
        request: (url, init) => this.request(url, init), read: (s, e) => readUploadPart(file, s, e), progress: (b) => progress.update(b),
      });
      progress.complete(); return result;
    } catch (error) { progress.fail(); throw error; }
    finally { await file.close(); }
  }

  private async writeRemoteFile(remotePath: string, localPath?: string) {
    const response = await this.request(`/api/v1/fs/download?path=${encodeURIComponent(remotePath)}`);
    let destination = resolveFileDestination(remotePath, localPath);
    if (localPath) try { if ((await lstat(localPath)).isDirectory()) destination = path.join(localPath, getRemoteLeafName(remotePath)); } catch {}
    const totalBytes = Number(response.headers.get("content-length") ?? 0);
    const progress = new TransferProgress(`Download ${path.basename(destination)}`, totalBytes || 0);
    if (!response.body) { progress.fail(); throw new Error(`No response body returned for ${remotePath}`); }
    try {
      const encoding = response.headers.get("content-encoding");
      const expectedSize = response.headers.has("content-length") && (!encoding || encoding === "identity") ? totalBytes : undefined;
      await writeDownloadFile(destination, response.body, (b) => progress.update(b), expectedSize);
      progress.complete();
    } catch (error) { progress.fail(); throw error; }
    return destination;
  }

  async download(remotePath: string, localPath?: string, options: { concurrency?: number } = {}) {
    const concurrency = options.concurrency ?? 4;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("Concurrency must be 1–8");
    let isFolder = false;
    try { await this.list(remotePath); isFolder = true; } catch {}
    if (!isFolder) return this.writeRemoteFile(remotePath, localPath);
    const destinationRoot = resolveFolderDestination(remotePath, localPath);
    await ensureDownloadDirectory(destinationRoot);
    const flattened = flattenTree((await this.tree(remotePath)).tree);
    for (const dir of flattened.directories) await ensureDownloadDirectory(joinRelativeDestination(destinationRoot, dir));
    await mapConcurrent(flattened.files, concurrency, (f) => this.writeRemoteFile(f.path, joinRelativeDestination(destinationRoot, f.relativePath)));
    console.error(summarizeFolderDownload(flattened.files.length, destinationRoot));
    return destinationRoot;
  }
}
