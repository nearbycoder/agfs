import { and, desc, eq, gt, sql } from "drizzle-orm";
import { createAgfsId, getBaseName, getParentPath, normalizeAgfsPath, now, recovery } from "@agfs/db";
import { atomicBatch } from "./atomic-batch";
import type { RequestAuth } from "./authz";
import { collectGarbage, queueObject } from "./background";
import { db } from "./db";
import { errorResponse } from "./http";
import { authorize, canAccess, folderChainStatements, pathRange } from "./sql-helpers";

export async function trashEntry(ownerId: string, path: string, recursive = false, ifMatch?: string) {
  const group = createAgfsId("trash"), at = Date.now();
  const where = sql`(${ifMatch ?? null} IS NULL OR (kind='file' AND path=${path} AND etag=${ifMatch ?? null})) AND owner_id=${ownerId} AND ${pathRange(sql`path`, path, true)} AND (${recursive ? 1 : 0}=1 OR NOT EXISTS (SELECT 1 FROM entries child WHERE child.owner_id=${ownerId} AND ${pathRange(sql`child.path`, path)}))`;
  const [snapshot] = await atomicBatch([
    sql`INSERT INTO recovery(id,owner_id,group_id,reason,path,kind,size,content_type,etag,r2_key,created_at,retained_at,expires_at) SELECT lower(hex(randomblob(16))),owner_id,${group},'trash',path,kind,size,content_type,etag,r2_key,created_at,${at},${at + 30 * 86_400_000} FROM entries WHERE ${where}`,
    sql`DELETE FROM entries WHERE ${where}`,
  ]);
  if (!snapshot.meta.changes) throw errorResponse(409, "Entry changed or folder is not empty");
}

export async function listRecovery(auth: RequestAuth, reason: "trash" | "version", path?: string, cursor?: string) {
  authorize(auth, "read", path ?? auth.pathPrefix ?? "/");
  const prefix = normalizeAgfsPath(path ?? auth.pathPrefix ?? "/"), [before, beforeId] = cursor?.split(":") ?? [];
  const rows = await db.select().from(recovery).where(and(
    eq(recovery.ownerId, auth.user.id), eq(recovery.reason, reason), gt(recovery.expiresAt, now()),
    pathRange(recovery.path, prefix, true),
    before && beforeId ? sql`(${recovery.retainedAt}<${Number(before)} OR (${recovery.retainedAt}=${Number(before)} AND ${recovery.id}<${beforeId}))` : undefined,
  )).orderBy(desc(recovery.retainedAt), desc(recovery.id)).limit(200);
  return rows.filter((r) => canAccess(auth, "read", r.path)).map(({ r2Key, ...row }) => row);
}

export async function restoreRecovery(auth: RequestAuth, id: string, destination?: string) {
  const [record] = await db.select().from(recovery).where(and(eq(recovery.id, id), eq(recovery.ownerId, auth.user.id), gt(recovery.expiresAt, now())));
  if (!record) throw errorResponse(404, "Recovery item not found");
  authorize(auth, "read", record.path);
  const target = normalizeAgfsPath(destination ?? record.path);
  if (target === "/") throw errorResponse(400, "Cannot restore to root");
  authorize(auth, "write", target);
  const rows = record.reason === "trash" && record.kind === "folder"
    ? await db.select().from(recovery).where(and(eq(recovery.ownerId, auth.user.id), eq(recovery.groupId, record.groupId), gt(recovery.expiresAt, now())))
    : [record];
  const selected = rows.filter((r) => r.path === record.path || r.path.startsWith(`${record.path}/`));
  if (!selected.length) throw errorResponse(404, "Recovery item not found");
  selected.sort((a, b) => a.path.length - b.path.length);
  for (const r of selected) { authorize(auth, "read", r.path); authorize(auth, "write", `${target}${r.path.slice(record.path.length)}`); }
  const parentTarget = getParentPath(target) ?? "/";
  const ancestors = parentTarget === "/" ? [] : folderChainStatements(auth.user.id, parentTarget);
  const ancestorConflict = ancestors[0];
  try {
    const at = Date.now();
    const availableAt = sql`max(${at}, CAST(round((julianday('now') - 2440587.5) * 86400000) AS INTEGER))`;
    const conflictGuard = ancestorConflict ? sql`AND NOT EXISTS(${ancestorConflict})` : sql``;
    const results = await atomicBatch([
      ...ancestors,
      ...selected.flatMap((row) => {
        const path = `${target}${row.path.slice(record.path.length)}`, parent = getParentPath(path) ?? "/";
        return [
          sql`INSERT INTO entries(id,owner_id,path,parent_path,name,kind,size,content_type,etag,r2_key,created_at,updated_at) VALUES (${createAgfsId("ent")},(SELECT owner_id FROM recovery WHERE id=${row.id} AND owner_id=${auth.user.id} AND expires_at>${availableAt} ${conflictGuard} AND (${parent}='/' OR EXISTS(SELECT 1 FROM entries p WHERE p.owner_id=${auth.user.id} AND p.path=${parent} AND p.kind='folder'))),${path},${parent},${getBaseName(path)},${row.kind},${row.size},${row.contentType},${row.etag},${row.r2Key},${row.createdAt.getTime()},${at}) RETURNING id`,
          db.delete(recovery).where(and(eq(recovery.ownerId, auth.user.id), eq(recovery.id, row.id))),
        ];
      }),
    ]);
    if (!(results[ancestors.length] as { results?: unknown[] }).results?.length) throw errorResponse(409, "Recovery item changed or expired");
  } catch (error) {
    if (/UNIQUE|NOT NULL/.test(String(error))) throw errorResponse(409, "Destination exists. Choose a new restore path.");
    throw error;
  }
  return { path: target, count: selected.length };
}

export async function purgeRecovery(auth: RequestAuth, id: string) {
  const [row] = await db.select().from(recovery).where(and(eq(recovery.id, id), eq(recovery.ownerId, auth.user.id)));
  if (!row) throw errorResponse(404, "Recovery item not found");
  authorize(auth, "delete", row.path);
  const range = row.kind === "folder" && row.reason === "trash"
    ? sql`owner_id=${auth.user.id} AND group_id=${row.groupId} AND ${pathRange(sql`path`, row.path, true)}`
    : sql`id=${id} AND owner_id=${auth.user.id}`;
  const at = Date.now();
  await atomicBatch([
    sql`INSERT OR IGNORE INTO object_gc(r2_key,created_at) SELECT r2_key,${at} FROM recovery WHERE ${range} AND r2_key IS NOT NULL`,
    sql`DELETE FROM recovery WHERE ${range}`,
  ]);
  await collectGarbage();
  return row.path;
}

export async function removeExpiredRecovery(row: typeof recovery.$inferSelect) {
  const removal = db.delete(recovery).where(and(eq(recovery.id, row.id), sql`${recovery.expiresAt}<=${Date.now()}`));
  await atomicBatch(row.r2Key ? [queueObject(row.r2Key), removal] : [removal]);
}
