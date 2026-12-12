import { sql, type SQLWrapper } from "drizzle-orm";
import { createAgfsId, getBaseName, getParentPath, normalizeAgfsPath, type entries } from "@agfs/db";
import type { RequestAuth } from "./authz";
import { errorResponse } from "./http";

export type Permission = "read" | "write" | "delete" | "share" | "manage";
export const ALL_PERMISSIONS: Permission[] = ["read", "write", "delete", "share", "manage"];

export function withinPath(path: string, prefix: string) {
  path = normalizeAgfsPath(path);
  prefix = normalizeAgfsPath(prefix);
  return prefix === "/" || path === prefix || path.startsWith(`${prefix}/`);
}

export function canAccess(auth: RequestAuth, permission: Permission, path = "/") {
  const permissions = auth.permissions ?? (auth.authSource === "session" ? ALL_PERMISSIONS : []);
  if (auth.workspacePaused && (permission === "write" || permission === "delete" || permission === "share")) return false;
  return permissions.includes(permission) && withinPath(path, auth.pathPrefix ?? "/");
}

export function authorize(auth: RequestAuth, permission: Permission, ...paths: string[]) {
  if (!(paths.length ? paths : ["/"]).every((p) => canAccess(auth, permission, p)))
    throw errorResponse(403, "Token does not permit this operation or path");
}

export function pathRange(column: SQLWrapper, path: string, includeSelf = false) {
  const prefix = path === "/" ? "/" : `${path}/`, end = path === "/" ? "0" : `${path}0`;
  if (!includeSelf || path === "/") return sql`(${column} >= ${prefix} AND ${column} < ${end})`;
  return sql`(${column} >= ${path} AND ${column} < ${end} AND (${column} = ${path} OR ${column} >= ${prefix}))`;
}

export function folderChainStatements(ownerId: string, path: string) {
  const folders = [];
  let current = "";
  for (const name of normalizeAgfsPath(path).split("/").filter(Boolean)) {
    const parent = current || "/";
    current += `/${name}`;
    folders.push({ id: createAgfsId("ent"), path: current, parent, name });
  }
  const encoded = JSON.stringify(folders), at = Date.now();
  const conflict = sql`SELECT e.path FROM json_each(${encoded}) f JOIN entries e ON e.owner_id=${ownerId} AND e.path=json_extract(f.value,'$.path') WHERE e.kind!='folder' ORDER BY f.key LIMIT 1`;
  return [
    conflict,
    sql`INSERT INTO entries(id,owner_id,parent_path,path,name,kind,created_at,updated_at) SELECT json_extract(f.value,'$.id'),${ownerId},json_extract(f.value,'$.parent'),json_extract(f.value,'$.path'),json_extract(f.value,'$.name'),'folder',${at},${at} FROM json_each(${encoded}) f WHERE NOT EXISTS(${conflict}) ORDER BY f.key ON CONFLICT(owner_id,path) DO NOTHING`,
  ];
}

export function moveStatement(ownerId: string, source: { id: string; path: string; kind: string }, destination: string) {
  const parent = getParentPath(destination);
  const sourceMatch = source.kind === "folder" ? pathRange(sql`path`, source.path, true) : sql`path=${source.path}`;
  return sql`WITH moving AS MATERIALIZED (
    SELECT id FROM entries WHERE owner_id=${ownerId} AND ${sourceMatch}
      AND EXISTS (SELECT 1 FROM entries root WHERE root.owner_id=${ownerId} AND root.id=${source.id} AND root.path=${source.path} AND root.kind=${source.kind})
      AND NOT EXISTS (SELECT 1 FROM entries occupied WHERE occupied.owner_id=${ownerId} AND ${pathRange(sql`occupied.path`, destination, true)})
      AND (${parent}='/' OR EXISTS (SELECT 1 FROM entries ancestor WHERE ancestor.owner_id=${ownerId} AND ancestor.path=${parent} AND ancestor.kind='folder'))
  ) UPDATE entries SET
    path=${destination} || substr(path,length(${source.path})+1),
    parent_path=CASE WHEN id=${source.id} THEN ${parent} ELSE ${destination} || substr(parent_path,length(${source.path})+1) END,
    name=CASE WHEN id=${source.id} THEN ${getBaseName(destination)} ELSE name END,
    updated_at=${Date.now()}
  WHERE id IN (SELECT id FROM moving) RETURNING id`;
}

export function storageUsageSql(ownerId: string) {
  return sql`(
    coalesce((SELECT bytes FROM resource_owner_storage WHERE owner_id=${ownerId}), 0) +
    coalesce((
      SELECT sum(u.size) FROM (
        SELECT DISTINCT p.object_key FROM object_pins p
        WHERE p.owner_id=${ownerId} AND p.expires_at > unixepoch()*1000
          AND NOT EXISTS(SELECT 1 FROM resource_owner_objects o WHERE o.owner_id=${ownerId} AND o.r2_key=p.object_key AND o.refs>0)
      ) active JOIN object_usage u ON u.owner_id=${ownerId} AND u.object_key=active.object_key
    ), 0)
  )`;
}

export function workspaceWriteSql(ownerId: string, actorId: string, incoming: number) {
  return sql`(substr(${ownerId},1,3)!='ws_' OR EXISTS(SELECT 1 FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
    WHERE w.id=${ownerId} AND m.user_id=${actorId} AND m.role IN ('owner','editor') AND w.paused=0
    AND ${storageUsageSql(ownerId)}+${incoming}<=w.storage_limit))`;
}

export function commitUploadStatement(row: typeof entries.$inferInsert, uploadId: string, limit: number, actorId = row.ownerId) {
  return sql`INSERT INTO entries (id, owner_id, parent_path, path, name, kind, size, content_type, etag, r2_key, version_id, created_at, updated_at, token_id)
    SELECT ${row.id}, ${row.ownerId}, ${row.parentPath}, ${row.path}, ${row.name}, 'file', ${row.size},
      ${row.contentType}, ${row.etag}, ${row.r2Key}, ${row.versionId}, ${row.createdAt!.getTime()}, ${row.updatedAt!.getTime()}, ${row.tokenId ?? null}
    WHERE EXISTS (SELECT 1 FROM uploads WHERE id = ${uploadId} AND owner_id = ${row.ownerId} AND status IN ('pending','completing') AND expires_at > ${Date.now()}
      AND (condition_mode='any' OR (condition_mode='absent' AND NOT EXISTS(SELECT 1 FROM entries e WHERE e.owner_id=${row.ownerId} AND e.path=${row.path}))
        OR (condition_mode='match' AND expected_etag=(SELECT etag FROM entries e WHERE e.owner_id=${row.ownerId} AND e.path=${row.path}))))
      AND NOT EXISTS (SELECT 1 FROM entries WHERE owner_id = ${row.ownerId} AND path = ${row.path} AND kind != 'file')
      AND ${workspaceWriteSql(row.ownerId, actorId, row.size ?? 0)}
      AND ${storageUsageSql(row.ownerId)} + ${row.size} <= ${limit}
      AND (${row.tokenId ?? null} IS NULL OR EXISTS(SELECT 1 FROM api_tokens t WHERE t.id=${row.tokenId ?? null} AND t.paused=0 AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>${Date.now()})
        AND (t.storage_limit IS NULL OR coalesce((SELECT bytes FROM resource_token_storage WHERE token_id=t.id),0)+${row.size}<=t.storage_limit)))
    ON CONFLICT(owner_id, path) DO UPDATE SET
      token_id=excluded.token_id, size = excluded.size, content_type = excluded.content_type, etag = excluded.etag,
      r2_key = excluded.r2_key, version_id = excluded.version_id, updated_at = excluded.updated_at
    RETURNING id`;
}

export const encodeCursor = (value: unknown) => btoa(unescape(encodeURIComponent(JSON.stringify(value))));
export function decodeCursor<T>(value: string | undefined, valid: (v: any) => boolean): T | undefined {
  if (!value) return undefined;
  try {
    if (value.length > 4096) throw new Error();
    const v = JSON.parse(decodeURIComponent(escape(atob(value))));
    if (!valid(v)) throw new Error();
    return v;
  } catch { throw errorResponse(400, "Invalid pagination cursor"); }
}
export const timeCursor = (value?: string) => decodeCursor<{ at: number; id: string }>(value, (v) => v && Number.isSafeInteger(v.at) && typeof v.id === "string" && v.id.length < 128);
export function page<T extends Record<string, any>>(items: T[], limit = 50) {
  const results = items.slice(0, limit), last = results.at(-1);
  return { results, nextCursor: items.length > limit && last ? encodeCursor({ at: last.created_at, id: last.id }) : null };
}

export async function forEachConcurrent<T>(items: readonly T[], concurrency: number, task: (item: T) => Promise<void>) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 3) throw new RangeError("Server concurrency must be between one and three");
  let next = 0, failed = false, firstError: unknown;
  async function worker() {
    while (!failed && next < items.length) {
      const item = items[next++];
      try { await task(item); } catch (e) { if (!failed) { failed = true; firstError = e; } }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failed) throw firstError;
}

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { pathSchema } from "@agfs/contracts";

export const usageDay = () => new Date().toISOString().slice(0, 10);
export const tokenStorageSql = (tokenId: string) => sql`coalesce((SELECT bytes FROM resource_token_storage WHERE token_id=${tokenId}),0)`;

const searchBound = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional();
export const searchInputSchema = z.object({
  q: z.string().max(200).default(""), path: pathSchema.optional(), type: z.string().max(255).optional(),
  tag: z.string().max(40).optional(), kind: z.enum(["file", "folder"]).optional(),
  minSize: searchBound, maxSize: searchBound, modifiedAfter: searchBound, modifiedBefore: searchBound,
  cursor: z.string().max(4096).optional(), offset: z.coerce.number().int().min(0).max(100000).optional(),
}).refine((v) => v.minSize === undefined || v.maxSize === undefined || v.minSize <= v.maxSize, { message: "Minimum size exceeds maximum" })
  .refine((v) => v.modifiedAfter === undefined || v.modifiedBefore === undefined || v.modifiedAfter <= v.modifiedBefore, { message: "Start date exceeds end date" });

const HEX_LUT = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX_LUT[bytes[i]];
  return out;
}

let cachedDeviceSecret = "";
let cachedDeviceKey: Buffer | null = null;
const deviceKey = (secret: string) => {
  if (secret === cachedDeviceSecret && cachedDeviceKey) return cachedDeviceKey;
  cachedDeviceSecret = secret;
  cachedDeviceKey = createHash("sha256").update(`agfs-device-token:${secret}`).digest();
  return cachedDeviceKey;
};
export function sealDeviceToken(token: string, secret: string): string {
  const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", deviceKey(secret), nonce);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
}
export function openDeviceToken(value: string, secret: string): string {
  if (value.startsWith("agfs_")) return value;
  if (!value.startsWith("v1.")) throw new Error("Invalid device token");
  const bytes = Buffer.from(value.slice(3), "base64url"), cipher = createDecipheriv("aes-256-gcm", deviceKey(secret), bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
}

export type SecretFinding = { type: string; line: number };
const secretPatterns: [string, RegExp][] = [
  ["Private key", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["Service credential", /\b(?:sk_live_|sk_test_|xox[baprs]-|npm_)[A-Za-z0-9_-]{16,}/],
  ["Assigned secret", /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["']?[A-Za-z0-9_+\/=.-]{16,}/i],
];
export function scanSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  let lineNum = 1;
  let pos = 0;
  const len = text.length;
  while (pos <= len && findings.length < 100) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? len : nl;
    const line = text.slice(pos, end);
    for (let j = 0; j < secretPatterns.length; j++) {
      const [type, re] = secretPatterns[j];
      if (re.test(line)) {
        findings.push({ type, line: lineNum });
        if (findings.length >= 100) break;
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
    lineNum++;
  }
  return findings;
}
