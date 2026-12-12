import { and, asc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { FsEntry, FsTreeNode, ShareLinkRecord } from "@agfs/contracts";
import { buildObjectKey, createAgfsId, createShareTokenValue, createUploadTokenValue, entries, getBaseName, getParentPath, hashSecret, normalizeAgfsPath, now, parseTtl, secretPrefix, shareLinks, shareLinkViews, uploads } from "@agfs/db";
import { getStorageWriteDecisionForUser } from "./account";
import { atomicBatch } from "./atomic-batch";
import { requireResourceBindings, requireStringBindings } from "./bindings";
import { db } from "./db";
import { errorResponse, requestContext } from "./http";
import { createUploadIntentUrl } from "./r2";
import { trashEntry } from "./recovery";
import { commitUploadStatement, folderChainStatements, moveStatement, pathRange, storageUsageSql, tokenStorageSql, usageDay } from "./sql-helpers";

export const descendantPathCondition = (path: string) => pathRange(entries.path, path);

const mapEntry = (row: typeof entries.$inferSelect): FsEntry => ({
  id: row.id, ownerId: row.ownerId, parentPath: row.parentPath, path: row.path, name: row.name, kind: row.kind,
  size: row.size ?? null, contentType: row.contentType ?? null, etag: row.etag ?? null,
  createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
});

const pathCollator = new Intl.Collator();
const sortEntries = (l: { path: string }, r: { path: string }) => pathCollator.compare(l.path, r.path);

export async function getEntryByPath(ownerId: string, path: string) {
  const [row] = await db.select().from(entries).where(and(eq(entries.ownerId, ownerId), eq(entries.path, normalizeAgfsPath(path))));
  return row ?? null;
}

export async function ensureFolderChain(ownerId: string, path: string) {
  const normalized = normalizeAgfsPath(path);
  if (normalized === "/") return;
  const [conflicts] = await atomicBatch(folderChainStatements(ownerId, normalized));
  if (conflicts.results[0]) throw errorResponse(400, `Cannot create folder path through file ${conflicts.results[0].path}`);
}

export async function listEntries(ownerId: string, path: string) {
  const normalized = normalizeAgfsPath(path);
  if (normalized !== "/") {
    const existing = await getEntryByPath(ownerId, normalized);
    if (!existing) throw errorResponse(400, "Folder not found");
    if (existing.kind !== "folder") throw errorResponse(400, "Path is not a folder");
  }
  const rows = await db.select().from(entries).where(and(eq(entries.ownerId, ownerId), eq(entries.parentPath, normalized))).orderBy(asc(entries.kind), asc(entries.name));
  return rows.map(mapEntry);
}

export async function treeEntries(ownerId: string, path: string): Promise<FsTreeNode[]> {
  const normalized = normalizeAgfsPath(path);
  const cond = normalized === "/" ? eq(entries.ownerId, ownerId) : and(eq(entries.ownerId, ownerId), pathRange(entries.path, normalized, true));
  const rows = await db.select().from(entries).where(cond).orderBy(asc(entries.path));
  const source = normalized === "/" ? rows : rows.filter((r) => r.path !== normalized);
  const nodeMap = new Map<string, FsTreeNode>();
  for (const r of source) nodeMap.set(r.path, { id: r.id, path: r.path, name: r.name, kind: r.kind, size: r.size ?? null, children: r.kind === "folder" ? [] : undefined });
  const roots: FsTreeNode[] = [];
  for (const r of source.sort(sortEntries)) {
    const node = nodeMap.get(r.path)!;
    if (r.parentPath === normalized) { roots.push(node); continue; }
    const parent = r.parentPath ? nodeMap.get(r.parentPath) : null;
    if (parent?.children) parent.children.push(node);
  }
  return roots;
}

export const mkdir = (ownerId: string, path: string) => ensureFolderChain(ownerId, normalizeAgfsPath(path));

export async function createUploadIntent(
  user: { id: string; email: string },
  input: { path: string; contentType: string; size: number; resumable?: boolean; prepareParents?: boolean; ifMatch?: string | null },
) {
  const ownerId = user.id, normalized = normalizeAgfsPath(input.path);
  if (normalized === "/") throw errorResponse(400, "Cannot upload to root");
  const tokenId = requestContext.getStore()?.auth?.tokenId ?? null;
  const conditionMode = input.ifMatch === undefined ? "any" : input.ifMatch === null ? "absent" : "match";
  if (input.prepareParents !== false) await ensureFolderChain(ownerId, getParentPath(normalized) ?? "/");
  const existing = await getEntryByPath(ownerId, normalized);
  if (existing && existing.kind !== "file") throw errorResponse(400, "Cannot overwrite a folder");
  if ((conditionMode === "absent" && existing) || (conditionMode === "match" && existing?.etag !== input.ifMatch))
    throw errorResponse(409, "File changed since it was read");
  const decision = await getStorageWriteDecisionForUser({ user, existingFileSizeBytes: existing?.size ?? 0, incomingSizeBytes: input.size });
  if (!decision.allowed) throw errorResponse(403, decision.message);

  const entryId = existing?.id ?? createAgfsId("ent"), versionId = createAgfsId("ver"), uploadId = createAgfsId("upl");
  const uploadToken = createUploadTokenValue(), expiresAt = new Date(Date.now() + (input.resumable ? 24 * 60 : 15) * 60_000);
  const objectKey = buildObjectKey(ownerId, entryId, versionId);
  const [reservation] = await atomicBatch([
    sql`INSERT INTO uploads (id, owner_id, path, content_type, size, object_key, upload_token_hash, status, expires_at, token_id, condition_mode, expected_etag)
      SELECT ${uploadId}, ${ownerId}, ${normalized}, ${input.contentType}, ${input.size}, ${objectKey}, ${hashSecret(uploadToken)}, 'pending', ${expiresAt.getTime()}, ${tokenId}, ${conditionMode}, ${input.ifMatch ?? null}
      WHERE (SELECT count(*) FROM uploads WHERE owner_id = ${ownerId} AND status IN ('pending','completing')) < 32
        AND (SELECT coalesce(sum(size), 0) FROM uploads WHERE owner_id = ${ownerId} AND status IN ('pending','completing')) + ${storageUsageSql(ownerId)} + ${input.size} <= ${decision.storageLimitBytes}
        AND (${tokenId} IS NULL OR EXISTS(SELECT 1 FROM api_tokens t WHERE t.id=${tokenId} AND t.paused=0
          AND (t.storage_limit IS NULL OR ${tokenStorageSql(tokenId ?? "")} + (SELECT coalesce(sum(size),0) FROM uploads WHERE token_id=${tokenId} AND status IN ('pending','completing')) + ${input.size} <= t.storage_limit)
          AND (t.upload_limit IS NULL OR (SELECT coalesce(sum(upload_bytes),0) FROM agent_usage WHERE token_id=${tokenId} AND day=${usageDay()}) + ${input.size} <= t.upload_limit)))
      RETURNING id`,
    sql`INSERT INTO agent_usage(token_id,day,upload_bytes) SELECT ${tokenId},${usageDay()},${input.size} WHERE ${tokenId} IS NOT NULL AND EXISTS(SELECT 1 FROM uploads WHERE id=${uploadId}) ON CONFLICT(token_id,day) DO UPDATE SET upload_bytes=upload_bytes+excluded.upload_bytes`,
  ]);
  if (!reservation.results.length)
    throw errorResponse(409, "Pending uploads exceed available storage; finish uploads or retry after they expire");
  return createUploadIntentUrl({ uploadId, uploadToken, objectKey, contentType: input.contentType, expiresAt });
}

export async function commitUpload(
  user: { id: string; email: string },
  uploadId: string,
  etag: string,
  preloadedUpload?: typeof uploads.$inferSelect,
) {
  const ownerId = user.id;
  const upload = preloadedUpload ?? (await db.select().from(uploads).where(and(eq(uploads.id, uploadId), eq(uploads.ownerId, ownerId))))[0];
  if (!upload) throw errorResponse(400, "Upload not found");
  if (upload.status !== "pending" && upload.status !== "completing") throw errorResponse(409, "Upload is no longer pending");
  if (upload.expiresAt.getTime() <= Date.now()) throw errorResponse(400, "Upload expired");

  const [object, existing] = await Promise.all([
    requireResourceBindings("FILES_BUCKET").FILES_BUCKET.head(upload.objectKey),
    getEntryByPath(ownerId, upload.path),
  ]);
  if (!object) throw errorResponse(400, "Uploaded object not found in R2");
  if (existing && existing.kind !== "file") throw errorResponse(409, "Cannot overwrite a folder");
  await ensureFolderChain(ownerId, getParentPath(upload.path) ?? "/");
  const objectSize = object.size;
  if (objectSize == null || objectSize !== upload.size)
    throw errorResponse(400, "Uploaded object size did not match the approved upload intent");

  const decision = await getStorageWriteDecisionForUser({ user, existingFileSizeBytes: existing?.size ?? 0, incomingSizeBytes: objectSize });
  if (!decision.allowed) {
    await db.update(uploads).set({ status: "expired" }).where(and(eq(uploads.id, upload.id), sql`${uploads.status} in ('pending','completing')`, sql`not exists (select 1 from entries where r2_key=${upload.objectKey})`));
    throw errorResponse(403, decision.message);
  }

  const keyParts = upload.objectKey.split("/");
  const timestamp = now();
  const row = {
    id: existing?.id ?? keyParts[3] ?? createAgfsId("ent"),
    tokenId: upload.tokenId ?? null, ownerId, parentPath: getParentPath(upload.path), path: upload.path, name: getBaseName(upload.path),
    kind: "file" as const, size: objectSize, contentType: upload.contentType, etag: object.etag ?? etag,
    r2Key: upload.objectKey, versionId: keyParts.at(-1) ?? null, createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp,
  };
  const [result] = await atomicBatch([
    commitUploadStatement(row, uploadId, decision.storageLimitBytes, requestContext.getStore()?.auth?.actor?.id ?? ownerId),
    db.update(uploads).set({ status: "committed", committedAt: timestamp }).where(and(eq(uploads.id, upload.id), sql`${uploads.status} in ('pending','completing')`, sql`exists (select 1 from entries where owner_id = ${ownerId} and r2_key = ${upload.objectKey})`)),
    sql`INSERT INTO object_usage(object_key,owner_id,token_id,size) SELECT object_key,owner_id,token_id,size FROM uploads WHERE id=${upload.id} AND status='committed' ON CONFLICT(object_key) DO NOTHING`,
  ]);
  if (!result.results.length) throw errorResponse(409, "Upload could not be committed: quota or destination changed");
  row.id = String(result.results[0].id);
  return mapEntry(existing ? { ...existing, ...row } : row);
}

export async function moveEntry(ownerId: string, from: string, to: string) {
  const sourcePath = normalizeAgfsPath(from), destinationPath = normalizeAgfsPath(to);
  if (sourcePath === "/" || destinationPath === "/") throw errorResponse(400, "Root cannot be moved");
  if (destinationPath === sourcePath || destinationPath.startsWith(`${sourcePath}/`))
    throw errorResponse(400, "Destination cannot be inside the source path");
  const [source, existingDest] = await Promise.all([
    getEntryByPath(ownerId, sourcePath),
    getEntryByPath(ownerId, destinationPath),
  ]);
  if (!source) throw errorResponse(400, "Source entry not found");
  if (existingDest) throw errorResponse(400, "Destination already exists");
  await ensureFolderChain(ownerId, getParentPath(destinationPath) ?? "/");
  const conflicts = await db.select({ path: entries.path }).from(entries).where(and(eq(entries.ownerId, ownerId), or(eq(entries.path, destinationPath), descendantPathCondition(destinationPath)))).limit(1);
  if (conflicts.length > 0) throw errorResponse(400, "Destination subtree already exists");
  const result = await db.run(moveStatement(ownerId, source, destinationPath));
  if (!result.results.length) throw errorResponse(409, "Source or destination changed; retry the move");
}

export async function deleteEntry(ownerId: string, path: string, recursive = false, ifMatch?: string) {
  const normalized = normalizeAgfsPath(path), entry = await getEntryByPath(ownerId, normalized);
  if (!entry) throw errorResponse(400, "Entry not found");
  if (entry.kind === "folder" && !recursive) {
    const children = await db.select({ id: entries.id }).from(entries).where(and(eq(entries.ownerId, ownerId), descendantPathCondition(normalized))).limit(1);
    if (children.length) throw errorResponse(400, "Folder is not empty");
  }
  await trashEntry(ownerId, normalized, recursive, ifMatch);
}

export async function getShareById(ownerId: string, shareId: string): Promise<{ id: string; path: string } | null> {
  const [row] = await db.select({ id: shareLinks.id, path: entries.path })
    .from(shareLinks).innerJoin(entries, eq(entries.id, shareLinks.entryId))
    .where(and(eq(shareLinks.ownerId, ownerId), eq(shareLinks.id, shareId))).limit(1);
  return row ?? null;
}

export async function listShares(ownerId: string): Promise<ShareLinkRecord[]> {
  const rows = await db.select({ id: shareLinks.id, createdAt: shareLinks.createdAt, expiresAt: shareLinks.expiresAt, revokedAt: shareLinks.revokedAt, path: entries.path })
    .from(shareLinks).innerJoin(entries, eq(entries.id, shareLinks.entryId)).where(eq(shareLinks.ownerId, ownerId));
  const { APP_URL } = requireStringBindings("APP_URL");
  return rows.map((r) => ({ id: r.id, path: r.path, url: `${APP_URL}/s/${r.id}`, createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString(), revokedAt: r.revokedAt?.toISOString() ?? null }));
}

export async function createShare(ownerId: string, path: string, ttl: string, reviewedEtag?: string | null): Promise<ShareLinkRecord> {
  const entry = await getEntryByPath(ownerId, path);
  if (!entry || entry.kind !== "file") throw errorResponse(400, "File not found");
  const token = createShareTokenValue(), createdAt = now(), expiresAt = new Date(Date.now() + parseTtl(ttl));
  const inserted = await db.run(sql`INSERT INTO share_links(id,owner_id,entry_id,token_hash,prefix,created_at,expires_at)
    SELECT ${token},${ownerId},id,${hashSecret(token)},${secretPrefix(token)},${createdAt.getTime()},${expiresAt.getTime()} FROM entries WHERE id=${entry.id} AND etag IS ${reviewedEtag ?? entry.etag} RETURNING id`);
  if (!inserted.results.length) throw errorResponse(409, "File changed after sharing review");
  return { id: token, path: entry.path, url: `${requireStringBindings("APP_URL").APP_URL}/s/${token}`, createdAt: createdAt.toISOString(), expiresAt: expiresAt.toISOString(), revokedAt: null };
}

export async function revokeShare(ownerId: string, shareId: string) {
  await db.update(shareLinks).set({ revokedAt: now() }).where(and(eq(shareLinks.ownerId, ownerId), eq(shareLinks.id, shareId)));
}

export async function resolveShare(token: string) {
  const [share] = await db.select({ id: shareLinks.id, ownerId: shareLinks.ownerId, entryId: shareLinks.entryId, expiresAt: shareLinks.expiresAt, revokedAt: shareLinks.revokedAt, path: entries.path, contentType: entries.contentType, r2Key: entries.r2Key, name: entries.name })
    .from(shareLinks).innerJoin(entries, eq(entries.id, shareLinks.entryId))
    .where(and(eq(shareLinks.id, token), isNull(shareLinks.revokedAt), gt(shareLinks.expiresAt, now()), isNotNull(entries.r2Key)));
  if (!share) return null;
  await db.insert(shareLinkViews).values({ id: createAgfsId("view"), shareId: share.id, ipAddress: null, userAgent: null });
  return share;
}
