import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  deleteEntryRequestSchema,
  deviceApproveRequestSchema,
  devicePollRequestSchema,
  deviceStartRequestSchema,
  listEntriesRequestSchema,
  mkdirRequestSchema,
  moveEntryRequestSchema,
  pathSchema,
  shareCreateRequestSchema,
  successResponseSchema,
  tokenCreateRequestSchema,
  treeEntriesRequestSchema,
  uploadCommitRequestSchema,
  uploadIntentRequestSchema,
} from "@agfs/contracts";
import { uploads, verifyHash } from "@agfs/db";
import { getAccountSummaryForUser } from "./account";
import { listActivity } from "./platform-api";
import {
  approveDeviceAuthorization,
  createApiTokenForUser,
  listApiTokens,
  pollDeviceAuthorization,
  requireRequestAuth,
  revokeApiToken,
  startDeviceAuthorization,
} from "./authz";
import { db } from "./db";
import {
  commitUpload,
  createShare,
  createUploadIntent,
  deleteEntry,
  getEntryByPath,
  getShareById,
  listEntries,
  listShares,
  mkdir,
  moveEntry,
  revokeShare,
  treeEntries,
} from "./fs";
import {
  createContentDisposition,
  errorResponse,
  handleRouteError,
  json,
  parseJson,
  parseSearch,
} from "./http";
import { createPreview } from "./preview";
import { putObject, streamObject } from "./r2";
import { recordRecentFile } from "./platform-extensions-api";
import { listRecovery, purgeRecovery, restoreRecovery } from "./recovery";
import { auditOperation } from "./http";
import { reconcileDirectUpload } from "./resource-controls";
import { authorize, canAccess } from "./sql-helpers";
import { reviewShare } from "./share-review";
import {
  abortMultipart,
  authorizeUpload,
  completeMultipart,
  MAX_UPLOAD_SIZE,
  multipartStatus,
  putPart,
  startMultipart,
} from "./uploads";

const multipartInput = z.object({
  ifMatch: z.string().max(256).nullable().optional(),
  path: pathSchema,
  contentType: z.string().min(1).max(255),
  size: z.number().int().positive().max(MAX_UPLOAD_SIZE),
  fingerprint: z.string().min(1).max(256),
});
const restoreInput = z.object({
  id: z.string().min(1).max(128),
  path: pathSchema.optional(),
});
const shareInput = shareCreateRequestSchema.extend({
  approvedEtag: z.string().max(256).optional(),
});
const recoveryReasonSchema = z.enum(["trash", "version"]);
const recoveryCursorSchema = z.string().regex(/^\d+:[a-zA-Z0-9_]+$/).max(256).optional();
const recoveryIdSchema = z.string().min(1).max(128);
const previewPathInput = z.object({ path: pathSchema });
const BLOB_ROUTE_RE = /^\/api\/v1\/fs\/uploads\/([^/]+)\/blob$/;
const COMMIT_ROUTE_RE = /^\/api\/v1\/fs\/uploads\/([^/]+)\/commit$/;
const SHARE_ROUTE_RE = /^\/api\/v1\/shares\/([^/]+)$/;
const TOKEN_ROUTE_RE = /^\/api\/v1\/tokens\/([^/]+)$/;
const RESUMABLE_ROUTE_RE = /^\/api\/v1\/fs\/resumable\/([a-zA-Z0-9_-]+)(?:\/(complete|parts\/(\d+)))?$/;
const ok = () => json(successResponseSchema.parse({ ok: true }));

export async function putDirectUploadBlob(id: string, request: Request) {
  try {
    const [upload] = await db
      .select()
      .from(uploads)
      .where(and(eq(uploads.id, id), eq(uploads.status, "pending")));
    if (!upload || upload.multipartId || upload.size > 100_000_000)
      return new Response("Upload not found", { status: 404 });
    if (upload.expiresAt.getTime() <= Date.now())
      return new Response("Upload expired", { status: 410 });
    const uploadToken = request.headers.get("x-agfs-upload-token");
    if (!uploadToken || !verifyHash(uploadToken, upload.uploadTokenHash))
      return new Response("Upload not found", { status: 404 });
    const contentLength = request.headers.get("content-length");
    if (contentLength === null || !/^\d+$/.test(contentLength) || Number(contentLength) !== upload.size)
      return new Response("Content-Length must match upload intent", { status: 400 });
    const body = request.body ?? (await request.arrayBuffer());
    let result, stillAvailable = true;
    try {
      result = await putObject(upload.objectKey, body, upload.contentType);
    } finally {
      stillAvailable = await reconcileDirectUpload(upload.id, upload.objectKey);
    }
    if (!stillAvailable) return new Response("Upload abandoned or expired", { status: 409 });
    if (!result) return new Response("Upload already received", { status: 409 });
    const headers = new Headers({ "cache-control": "no-store" });
    if (result.etag) headers.set("etag", result.etag);
    return new Response(null, { status: 200, headers });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function apiV1(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith("/api/v1/") || path.startsWith("/api/v1/platform/")) return null;
  const method = request.method;
  try {
    // Unauthenticated endpoints
    if (path === "/api/v1/device/start" && method === "POST") {
      const body = await parseJson(request, deviceStartRequestSchema);
      return json(await startDeviceAuthorization(body.clientName));
    }
    if (path === "/api/v1/device/poll" && method === "POST") {
      const body = await parseJson(request, devicePollRequestSchema);
      return json(await pollDeviceAuthorization(body.deviceCode));
    }
    const blobMatch = BLOB_ROUTE_RE.exec(path);
    if (blobMatch) {
      if (method !== "PUT") return new Response(null, { status: 405 });
      return putDirectUploadBlob(decodeURIComponent(blobMatch[1]), request);
    }

    // Authenticated endpoints
    if (path === "/api/v1/device/approve" && method === "POST") {
      const auth = await requireRequestAuth(request, true);
      authorize(auth, "manage");
      auditOperation("device.approve");
      await approveDeviceAuthorization(auth.user.id, await parseJson(request, deviceApproveRequestSchema));
      return ok();
    }
    const auth = await requireRequestAuth(request);

    if (path === "/api/v1/whoami" && method === "GET")
      return json({ user: auth.actor ?? auth.user, workspaceId: auth.workspaceId ?? null, authSource: auth.authSource });
    if (path === "/api/v1/account" && method === "GET") {
      authorize(auth, "manage");
      return json(await getAccountSummaryForUser(auth.user));
    }
    if (path === "/api/v1/fs/list" && method === "GET") {
      const q = parseSearch(request, listEntriesRequestSchema);
      authorize(auth, "read", q.path);
      return json({ path: q.path, entries: await listEntries(auth.user.id, q.path) });
    }
    if (path === "/api/v1/fs/tree" && method === "GET") {
      const q = parseSearch(request, treeEntriesRequestSchema);
      authorize(auth, "read", q.path);
      return json({ path: q.path, tree: await treeEntries(auth.user.id, q.path) });
    }
    if (path === "/api/v1/fs/download" && method === "GET") {
      const q = parseSearch(request, listEntriesRequestSchema);
      authorize(auth, "read", q.path);
      auditOperation("download", q.path);
      const entry = await getEntryByPath(auth.user.id, q.path);
      if (!entry || entry.kind !== "file" || !entry.r2Key) return errorResponse(404, "File not found");
      const expected = request.headers.get("if-match");
      if (expected && expected.replace(/^"|"$/g, "") !== entry.etag) return errorResponse(412, "File changed");
      await recordRecentFile(auth, entry.id);
      return streamObject(entry.r2Key, { headers: { "content-disposition": createContentDisposition("attachment", entry.name) } }, request);
    }
    if (path === "/api/v1/fs/mkdir" && method === "POST") {
      const body = await parseJson(request, mkdirRequestSchema);
      authorize(auth, "write", body.path);
      auditOperation("mkdir", body.path);
      await mkdir(auth.user.id, body.path);
      return ok();
    }
    if (path === "/api/v1/fs/move" && method === "POST") {
      const body = await parseJson(request, moveEntryRequestSchema);
      authorize(auth, "write", body.from, body.to);
      authorize(auth, "delete", body.from);
      auditOperation("move", body.from);
      await moveEntry(auth.user.id, body.from, body.to);
      return ok();
    }
    if (path === "/api/v1/fs/delete" && method === "POST") {
      const body = await parseJson(request, deleteEntryRequestSchema);
      authorize(auth, "delete", body.path);
      auditOperation("trash", body.path);
      await deleteEntry(auth.user.id, body.path, body.recursive, body.ifMatch);
      return ok();
    }
    if (path === "/api/v1/fs/upload-intents" && method === "POST") {
      const body = await parseJson(request, uploadIntentRequestSchema);
      authorize(auth, "write", body.path);
      auditOperation("upload.start", body.path);
      return json(await createUploadIntent(auth.user, body));
    }
    const commitMatch = COMMIT_ROUTE_RE.exec(path);
    if (commitMatch && method === "POST") {
      const id = decodeURIComponent(commitMatch[1]);
      const body = await parseJson(request, uploadCommitRequestSchema);
      const upload = await authorizeUpload(auth, id);
      auditOperation("upload.commit", upload.path);
      return json({ entry: await commitUpload(auth.user, id, body.etag, upload) });
    }
    if (path === "/api/v1/shares") {
      if (method === "GET")
        return json({ shares: (await listShares(auth.user.id)).filter((s) => canAccess(auth, "share", s.path)) });
      if (method === "POST") {
        const body = await parseJson(request, shareInput);
        authorize(auth, "share", body.path);
        const reviewedEtag = await reviewShare(auth, body.path, body.approvedEtag);
        auditOperation("share.create", body.path);
        return json({ share: await createShare(auth.user.id, body.path, body.ttl, reviewedEtag) });
      }
    }
    const shareMatch = SHARE_ROUTE_RE.exec(path);
    if (shareMatch && method === "DELETE") {
      const id = decodeURIComponent(shareMatch[1]);
      const share = await getShareById(auth.user.id, id);
      if (!share) return new Response(null, { status: 404 });
      authorize(auth, "share", share.path);
      auditOperation("share.revoke", share.path);
      await revokeShare(auth.user.id, id);
      return ok();
    }
    if (path === "/api/v1/tokens") {
      authorize(auth, "manage");
      if (method === "GET") return json({ tokens: await listApiTokens(auth.user.id) });
      if (method === "POST") {
        const body = await parseJson(request, tokenCreateRequestSchema);
        auditOperation("token.create");
        return json(await createApiTokenForUser(auth.user.id, { ...body, issuedBy: auth.actor?.id ?? auth.user.id }));
      }
    }
    const tokenMatch = TOKEN_ROUTE_RE.exec(path);
    if (tokenMatch && method === "DELETE") {
      authorize(auth, "manage");
      auditOperation("token.revoke");
      await revokeApiToken(auth.user.id, decodeURIComponent(tokenMatch[1]));
      return ok();
    }
    if (path === "/api/v1/activity" && method === "GET") {
      const rows = await listActivity(auth, url.searchParams.get("cursor") ?? undefined);
      const last = rows.at(-1);
      return json({ events: rows, nextCursor: rows.length === 100 && last ? `${last.createdAt.getTime()}:${last.id}` : null });
    }
    if (path === "/api/v1/recovery" && method === "GET") {
      const reason = recoveryReasonSchema.parse(url.searchParams.get("reason") ?? "trash");
      const cursor = recoveryCursorSchema.parse(url.searchParams.get("cursor") ?? undefined);
      const items = await listRecovery(auth, reason, url.searchParams.get("path") ?? undefined, cursor);
      const last = items.at(-1);
      return json({ items, nextCursor: items.length === 200 && last ? `${last.retainedAt.getTime()}:${last.id}` : null });
    }
    if (path === "/api/v1/recovery" && method === "DELETE") {
      const removedPath = await purgeRecovery(auth, recoveryIdSchema.parse(url.searchParams.get("id")));
      auditOperation("recovery.purge", removedPath);
      return json({ ok: true });
    }
    if (path === "/api/v1/recovery/restore" && method === "POST") {
      const input = await parseJson(request, restoreInput);
      const result = await restoreRecovery(auth, input.id, input.path);
      auditOperation("recovery.restore", result.path);
      return json(result);
    }
    if (path === "/api/v1/fs/preview" && method === "POST") {
      const input = await parseJson(request, previewPathInput);
      const result = await createPreview(auth, input.path);
      auditOperation("preview", input.path);
      return json(result);
    }
    if (path === "/api/v1/fs/resumable" && method === "POST") {
      const input = await parseJson(request, multipartInput);
      const result = await startMultipart(auth, input);
      auditOperation("upload.start", input.path);
      return json(result);
    }
    const resMatch = RESUMABLE_ROUTE_RE.exec(path);
    if (resMatch) {
      const id = resMatch[1];
      if (!resMatch[2] && method === "GET") return json(await multipartStatus(auth, id));
      if (!resMatch[2] && method === "DELETE") { await abortMultipart(auth, id); return json({ ok: true }); }
      if (resMatch[2] === "complete" && method === "POST") {
        const upload = await authorizeUpload(auth, id);
        const result = await completeMultipart(auth, id, upload);
        auditOperation("upload.commit", upload.path);
        return json(result);
      }
      if (resMatch[3] && method === "PUT") return json(await putPart(auth, id, Number(resMatch[3]), request));
    }
    return json({ error: "Method or route not supported" }, { status: 405 });
  } catch (error) {
    return handleRouteError(error);
  }
}
