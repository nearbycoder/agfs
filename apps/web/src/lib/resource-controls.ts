import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import * as contracts from "@agfs/contracts";
import { OPERATIONS_CURSOR_MAX_LENGTH } from "@agfs/contracts";
import { hashSecret, normalizeAgfsPath } from "@agfs/db";
import type { RequestAuth } from "./authz";
import { atomicBatch } from "./atomic-batch";
import { queueObject } from "./background";
import { requireStringBindings } from "./bindings";
import { errorResponse, json, parseJson } from "./http";
import { pathRange } from "./sql-helpers";
import { first, rows } from "./platform-db";
import { auditOperation } from "./http";
import { authorize } from "./sql-helpers";
import { actorId } from "./workspaces";

export function requireOwned<T>(row: T, message: string): NonNullable<T> {
  if (row == null) throw errorResponse(404, message);
  return row;
}

export function resourcePath(auth: RequestAuth, path: string) {
  authorize(auth, "manage");
  const normalized = normalizeAgfsPath(path);
  authorize(auth, "read", normalized);
  return normalized;
}

const CURSOR_NUM_RE = /^\d{0,16}$/;
const CURSOR_B64_RE = /^[A-Za-z0-9_-]*$/;
const INDEXABLE_TYPE_RE = /^(text\/|application\/(json|xml|javascript|x-yaml))/;
const TOKEN_PART_RE = /^[A-Za-z0-9_-]+$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ALERT_ROUTE_RE = /^\/alerts\/([\w-]{1,128})\/(acknowledge|snooze)$/;
const NON_AUDIT_PATHS = new Set(["/budgets/preflight", "/index", "/uploads", "/retention/references"]);

export function resourceCursor(cursor: string | undefined, scope: unknown[], base = "") {
  const key = hashSecret(JSON.stringify(scope));
  let value: { key: string; after: string; at?: number; until?: number } | undefined;
  if (cursor) {
    try {
      if (cursor.length > OPERATIONS_CURSOR_MAX_LENGTH) throw new Error();
      const parts = cursor.split(".");
      if (parts.length !== 4 || parts[0] !== key || !CURSOR_NUM_RE.test(parts[1]) || !CURSOR_NUM_RE.test(parts[2]) || !CURSOR_B64_RE.test(parts[3])) throw new Error();
      const bytes = Buffer.from(parts[3], "base64url");
      if (bytes.length % 2 || bytes.toString("base64url") !== parts[3]) throw new Error();
      value = { key, after: base + bytes.toString("utf16le"), ...(parts[1] ? { at: Number(parts[1]) } : {}), ...(parts[2] ? { until: Number(parts[2]) } : {}) };
      if (value.after.length > 4096 || (value.at !== undefined && !Number.isSafeInteger(value.at)) || (value.until !== undefined && !Number.isSafeInteger(value.until))) throw new Error();
    } catch {
      throw errorResponse(400, "Invalid pagination cursor");
    }
  }
  return { key, value };
}

export function resourcePage<T>(items: T[], key: string, position: (last: T) => { after: string; at?: number; until?: number }, base = "") {
  const results = items.slice(0, 50);
  if (items.length <= 50) return { results, nextCursor: null };
  const last = position(results[49]);
  if (!last.after.startsWith(base)) throw new Error("Pagination position outside scope");
  return { results, nextCursor: [key, last.at ?? "", last.until ?? "", Buffer.from(last.after.slice(base.length), "utf16le").toString("base64url")].join(".") };
}

export async function indexingPolicy(auth: RequestAuth, input?: contracts.IndexingPolicy): Promise<contracts.IndexingPolicyResult> {
  authorize(auth, "manage");
  if (input)
    await rows(sql`INSERT INTO resource_policies(owner_id,index_mode,max_text_bytes) VALUES(${auth.user.id},${input.mode},${input.maxTextBytes}) ON CONFLICT(owner_id) DO UPDATE SET index_mode=excluded.index_mode,max_text_bytes=excluded.max_text_bytes`);
  const policy = await first(sql`SELECT index_mode AS mode,max_text_bytes AS maxTextBytes,revision FROM resource_policies WHERE owner_id=${auth.user.id}`);
  return { mode: policy?.mode ?? "content", maxTextBytes: policy?.maxTextBytes ?? 1048576, revision: policy?.revision ?? 0, reindexRequired: !!input };
}

export async function backgroundPolicy(auth: RequestAuth, input?: contracts.BackgroundPolicy) {
  authorize(auth, "manage");
  if (input)
    await rows(sql`INSERT INTO resource_policies(owner_id,indexing_paused,webhooks_paused) VALUES(${auth.user.id},${Number(input.indexingPaused)},${Number(input.webhooksPaused)}) ON CONFLICT(owner_id) DO UPDATE SET indexing_paused=excluded.indexing_paused,webhooks_paused=excluded.webhooks_paused`);
  const policy = await first(sql`SELECT indexing_paused,webhooks_paused FROM resource_policies WHERE owner_id=${auth.user.id}`);
  return { indexingPaused: !!policy?.indexing_paused, webhooksPaused: !!policy?.webhooks_paused, maintenanceContinues: true };
}

export function indexingReason(entry: { kind: string; size: number; contentType: string | null }, policy: { mode: string; maxTextBytes: number }) {
  if (entry.kind !== "file") return "folder";
  if (policy.mode === "metadata") return "metadata-policy";
  if (entry.size > policy.maxTextBytes) return "size-policy";
  if (!INDEXABLE_TYPE_RE.test(entry.contentType ?? "")) return "unsupported-type";
  return "eligible";
}

export async function indexDiagnostics(auth: RequestAuth, input: { path: string; state: string; cursor?: string }) {
  const path = resourcePath(auth, input.path), { key, value } = resourceCursor(input.cursor, [auth.user.id, "index", path, input.state], path);
  const entries = await rows(sql`SELECT e.id,e.path,e.kind,e.size,e.content_type AS contentType,s.queued_at AS queuedAt,s.attempts,s.last_error AS lastError,s.next_attempt AS nextAttempt,d.indexed_at AS indexedAt,CASE WHEN d.object_key IS e.r2_key AND d.indexed_at>0 THEN 1 ELSE 0 END AS current,coalesce(p.index_mode,'content') AS mode,coalesce(p.max_text_bytes,1048576) AS maxTextBytes FROM entries e LEFT JOIN index_job_status s ON s.entry_id=e.id LEFT JOIN search_documents d ON d.entry_id=e.id LEFT JOIN resource_policies p ON p.owner_id=e.owner_id WHERE e.owner_id=${auth.user.id} AND ${pathRange(sql`e.path`, path, true)} AND e.path>${value?.after ?? ""} ORDER BY e.path LIMIT 51`);
  const page = resourcePage(entries, key, (last) => ({ after: last.path }), path);
  return {
    ...page,
    inspected: page.results.length,
    results: page.results.map(({ mode, maxTextBytes, current, ...e }) => ({
      ...e,
      state: e.queuedAt != null ? (e.attempts > 0 ? "failed" : "pending") : current ? "current" : "missing",
      contentReason: indexingReason(e as any, { mode, maxTextBytes }),
    })).filter((e) => input.state === "all" || e.state === input.state),
  };
}

type Review = { v: 1; scope: string; page: string; expiresAt: number };
const reindexChanged = () => errorResponse(409, "Reindex review changed or expired; refresh and review before applying");
const reindexSig = (payload: string) =>
  createHmac("sha256", requireStringBindings("BETTER_AUTH_SECRET").BETTER_AUTH_SECRET).update("agfs:operations:reindex:v1:" + payload).digest();

function verifyReindexReview(token: string | undefined, scope: string): Review {
  if (!token || token.length > 512) throw reindexChanged();
  const [payload, signed, extra] = token.split(".");
  if (!payload || !signed || extra !== undefined || !TOKEN_PART_RE.test(payload + signed)) throw reindexChanged();
  const supplied = Buffer.from(signed, "base64url"), expected = reindexSig(payload);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw reindexChanged();
  let review: Review;
  try { review = JSON.parse(Buffer.from(payload, "base64url").toString()); } catch { throw reindexChanged(); }
  if (review.v !== 1 || review.scope !== scope || !Number.isSafeInteger(review.expiresAt) || review.expiresAt <= Date.now() || typeof review.page !== "string" || !SHA256_HEX_RE.test(review.page))
    throw reindexChanged();
  return review;
}

export async function reindexPlan(auth: RequestAuth, input: { path: string; failedOnly: boolean; dryRun: boolean; cursor?: string; reviewToken?: string }): Promise<contracts.ReindexPlanResult> {
  const path = resourcePath(auth, input.path), { key, value } = resourceCursor(input.cursor, [auth.user.id, "reindex", path, input.failedOnly], path);
  const scope = hashSecret(JSON.stringify([key, input.cursor ?? ""]));
  const reviewed = input.dryRun ? null : verifyReindexReview(input.reviewToken, scope);
  const snapshotQuery = sql`WITH candidates AS MATERIALIZED (
    SELECT e.id,e.path,e.kind,e.size,e.content_type,e.r2_key,e.etag,e.updated_at,coalesce(s.attempts,0) AS attempts,s.queued_at,s.next_attempt,w.generation,d.object_key,d.indexed_at,d.content_verified
    FROM entries e LEFT JOIN index_job_status s ON s.entry_id=e.id LEFT JOIN resource_work w ON w.kind='index' AND w.id=e.id LEFT JOIN search_documents d ON d.entry_id=e.id
    WHERE e.owner_id=${auth.user.id} AND ${pathRange(sql`e.path`, path, true)} AND e.path>${value?.after ?? ""} ORDER BY e.path LIMIT 51)
    SELECT json_array(
      json(coalesce((SELECT json_array(revision,index_mode,max_text_bytes,indexing_paused) FROM resource_policies WHERE owner_id=${auth.user.id}),'[0,"content",1048576,0]')),
      json((SELECT json_group_array(json_object('id',id,'path',path,'kind',kind,'size',size,'contentType',content_type,'objectKey',r2_key,'etag',etag,'updatedAt',updated_at,'attempts',attempts,'queuedAt',queued_at,'nextAttempt',next_attempt,'generation',generation,'cachedKey',object_key,'indexedAt',indexed_at,'contentVerified',content_verified)) FROM (SELECT * FROM candidates ORDER BY path)))
    ) AS snapshot`;
  const snapshot = (await first(snapshotQuery))!.snapshot as string;
  const digest = hashSecret(snapshot);
  if (reviewed && digest !== reviewed.page) throw reindexChanged();
  const candidates = (JSON.parse(snapshot) as [unknown, Array<{ id: string; path: string; attempts: number }>])[1];
  const page = resourcePage(candidates, key, (last) => ({ after: last.path }), path);
  const selected = page.results.filter((e) => !input.failedOnly || e.attempts > 0).map(({ id, path, attempts }) => ({ id, path, attempts }));
  let enqueued = 0;
  if (reviewed) {
    const ids = JSON.stringify(selected.map((e) => e.id)), guard = hashSecret(input.reviewToken!);
    try {
      const result = await atomicBatch([
        sql`INSERT INTO resource_reindex_guard(id,valid) SELECT ${guard},CASE WHEN (${snapshotQuery})=${snapshot} AND unixepoch()*1000<${reviewed.expiresAt} THEN 1 ELSE 0 END`,
        sql`INSERT INTO index_jobs(entry_id) SELECT e.id FROM json_each(${ids}) ids JOIN entries e ON e.id=ids.value WHERE e.owner_id=${auth.user.id} AND ${pathRange(sql`e.path`, path, true)} ON CONFLICT(entry_id) DO NOTHING`,
        sql`UPDATE index_job_status SET attempts=0,last_error=NULL,next_attempt=0 WHERE entry_id IN (SELECT e.id FROM json_each(${ids}) ids JOIN entries e ON e.id=ids.value WHERE e.owner_id=${auth.user.id} AND ${pathRange(sql`e.path`, path, true)}) RETURNING entry_id`,
        sql`DELETE FROM resource_reindex_guard WHERE id=${guard}`,
      ]);
      enqueued = result[2].results.length;
    } catch (error) {
      if (error instanceof Error && error.message.includes("resource_reindex_review")) throw reindexChanged();
      throw error;
    }
  }
  const expiresAt = Math.floor(Date.now() / 1000) * 1000 + 300_000;
  const payload = Buffer.from(JSON.stringify({ v: 1, scope, page: digest, expiresAt })).toString("base64url");
  return {
    results: selected, nextCursor: page.nextCursor, inspected: page.results.length, dryRun: input.dryRun, enqueued, maximumR2Reads: selected.length,
    reviewToken: input.dryRun ? payload + "." + reindexSig(payload).toString("base64url") : null,
    reviewExpiresAt: input.dryRun ? expiresAt : null,
  };
}

export async function maintenanceStatus(auth: RequestAuth) {
  authorize(auth, "manage");
  const at = Date.now();
  const [progress, index, webhook, health] = await atomicBatch([
    sql`SELECT last_dispatch_at AS lastDispatchAt,last_health_at AS lastHealthAt,dispatched FROM resource_owner_progress WHERE owner_id=${auth.user.id}`,
    sql`SELECT due_at AS dueAt FROM resource_work WHERE owner_id=${auth.user.id} AND kind='index' ORDER BY due_at,id LIMIT 51`,
    sql`SELECT due_at AS dueAt FROM resource_work WHERE owner_id=${auth.user.id} AND kind='webhook' ORDER BY due_at,id LIMIT 51`,
    sql`SELECT due_at AS dueAt FROM resource_health_queue WHERE owner_id=${auth.user.id}`,
  ]);
  const backlog = (items: Record<string, any>[]) => {
    let dueCount = 0;
    const capped = Math.min(items.length, 50);
    for (let i = 0; i < capped && items[i].dueAt <= at; i++) dueCount++;
    return { pendingAtLeast: capped, hasMore: items.length > 50, dueAtLeast: dueCount, nextDueAt: items[0]?.dueAt ?? null };
  };
  return {
    generatedAt: at, progress: progress.results[0] ?? null, indexing: backlog(index.results), webhooks: backlog(webhook.results),
    health: health.results[0] ?? null, turnLimits: { backgroundCandidates: 50, healthOwners: 100 }, backlogIsLowerBound: true,
    continuation: "Durable background cursor; each scheduled turn examines at most 50 due candidates. Paused work remains queued.",
  };
}

export async function queueFailures(auth: RequestAuth, cursor?: string) {
  authorize(auth, "manage");
  const { key, value } = resourceCursor(cursor, [auth.user.id, "failures"]);
  const items = await rows(sql`SELECT id,kind,path,created_at AS createdAt,last_error AS lastError FROM resource_failures WHERE owner_id=${auth.user.id} AND (created_at,id)>(${value?.at ?? -1},${value?.after ?? ""}) ORDER BY created_at,id LIMIT 51`);
  return resourcePage(items, key, (last) => ({ after: last.id, at: last.createdAt }));
}

export async function retryFailures(auth: RequestAuth, ids: string[]) {
  authorize(auth, "manage");
  if (!ids.length) return { results: [] };
  const at = Date.now();
  const batch = await atomicBatch(ids.flatMap((id) => [
    sql`UPDATE index_job_status SET attempts=0,last_error=NULL,next_attempt=0 WHERE entry_id=${id} AND attempts>0 AND EXISTS(SELECT 1 FROM resource_failures f JOIN entries e ON e.id=f.id WHERE f.id=${id} AND f.kind='index' AND f.owner_id=${auth.user.id} AND e.owner_id=${auth.user.id}) RETURNING entry_id`,
    sql`UPDATE webhook_deliveries SET status='pending',attempts=0,next_attempt=${at} WHERE id=${id} AND status='failed' AND EXISTS(SELECT 1 FROM resource_failures f JOIN webhooks w ON w.id=webhook_deliveries.webhook_id WHERE f.id=${id} AND f.kind='webhook' AND f.owner_id=${auth.user.id} AND w.owner_id=${auth.user.id} AND w.enabled=1) RETURNING id`,
    sql`DELETE FROM queue_failures WHERE id=${id} AND ((kind='index' AND EXISTS(SELECT 1 FROM index_job_status s JOIN entries e ON e.id=s.entry_id WHERE s.entry_id=${id} AND s.attempts=0 AND e.owner_id=${auth.user.id})) OR (kind='webhook' AND EXISTS(SELECT 1 FROM webhook_deliveries d JOIN webhooks w ON w.id=d.webhook_id WHERE d.id=${id} AND d.status='pending' AND d.attempts=0 AND w.owner_id=${auth.user.id} AND w.enabled=1)))`,
  ]));
  return { results: ids.map((id, i) => ({ id, status: batch[i * 3].results.length || batch[i * 3 + 1].results.length ? "retried" : "unavailable" })) };
}

export async function uploadInventory(auth: RequestAuth, input: { path: string; status: string; tokenId?: string; before?: number; cursor?: string }) {
  const path = resourcePath(auth, input.path), { key, value } = resourceCursor(input.cursor, [auth.user.id, "uploads", path, input.status, input.tokenId, input.before]);
  const items = await rows(sql`SELECT id,path,status,size,created_at AS createdAt,expires_at AS expiresAt,token_id AS tokenId,CASE WHEN multipart_id IS NULL THEN 0 ELSE 1 END AS multipart,coalesce((SELECT uploaded_bytes FROM resource_upload_progress WHERE upload_id=u.id),0) AS uploadedBytes FROM uploads u WHERE owner_id=${auth.user.id} AND (created_at,id)>(${value?.at ?? -1},${value?.after ?? ""}) ORDER BY created_at,id LIMIT 51`);
  const page = resourcePage(items, key, (last) => ({ at: last.createdAt, after: last.id }));
  return {
    ...page,
    inspected: page.results.length,
    results: page.results
      .filter((r) => (path === "/" || r.path === path || r.path.startsWith(path + "/")) && (input.status === "active" ? ["pending", "completing"].includes(r.status) : r.status === input.status) && (!input.tokenId || r.tokenId === input.tokenId) && (input.before === undefined || r.createdAt <= input.before))
      .map((r) => ({ ...r, multipart: !!r.multipart, uploadedBytes: r.multipart ? r.uploadedBytes : null, reservedBytes: ["pending", "completing"].includes(r.status) ? r.size : 0 })),
  };
}

export async function abandonUploads(auth: RequestAuth, ids: string[], dryRun: boolean) {
  authorize(auth, "manage");
  if (!ids.length) return { results: [], dryRun, dailyUploadBudgetRefunded: false };
  const found = await rows(sql`SELECT id,path,status,expires_at AS expiresAt FROM uploads WHERE owner_id=${auth.user.id} AND id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`);
  const byId = new Map(found.map((r) => [r.id as string, r]));
  const results: Array<Record<string, unknown>> = new Array(ids.length);
  const toUpdate: Array<{ index: number; id: string; path: string; expiresAt: unknown }> = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i], row = byId.get(id);
    if (!row) { results[i] = { id, status: "unavailable" }; continue; }
    authorize(auth, "write", row.path);
    if (row.status !== "pending") { results[i] = { id, status: row.status === "expired" ? "already-abandoned" : "not-pending" }; continue; }
    if (dryRun) { results[i] = { id, path: row.path, status: "would-abandon", cleanupAfter: row.expiresAt }; continue; }
    toUpdate.push({ index: i, id, path: row.path, expiresAt: row.expiresAt });
  }
  if (toUpdate.length) {
    const updated = await atomicBatch(toUpdate.map((u) => sql`UPDATE uploads SET status='expired' WHERE id=${u.id} AND owner_id=${auth.user.id} AND path=${u.path} AND status='pending' RETURNING id`));
    toUpdate.forEach((u, j) => { results[u.index] = { id: u.id, status: updated[j].results.length ? "abandoned" : "changed", cleanupAfter: u.expiresAt }; });
  }
  return { results, dryRun, dailyUploadBudgetRefunded: false };
}

export async function reconcileDirectUpload(id: string, objectKey: string) {
  const row = await first(sql`SELECT status,object_key FROM uploads WHERE id=${id}`);
  if (!row || row.object_key !== objectKey || !["pending", "completing", "committed"].includes(row.status)) {
    await atomicBatch([queueObject(objectKey)]);
    return false;
  }
  return true;
}

export async function budgetTokens(auth: RequestAuth, cursor?: string): Promise<contracts.BudgetTokensResult> {
  authorize(auth, "manage");
  const { key, value } = resourceCursor(cursor, [auth.user.id, "budget-tokens", "non-revoked"]);
  const items = await rows(sql`SELECT id,label,path_prefix AS pathPrefix,paused,storage_limit AS storageLimit,upload_limit AS uploadLimit,operation_limit AS operationLimit FROM api_tokens WHERE owner_id=${auth.user.id} AND revoked_at IS NULL AND id>${value?.after ?? ""} ORDER BY id LIMIT 51`);
  const page = resourcePage(items, key, (last) => ({ after: last.id }));
  return { ...page, results: page.results.map((r) => ({ id: r.id, label: r.label, pathPrefix: r.pathPrefix, paused: !!r.paused, storageLimit: r.storageLimit, uploadLimit: r.uploadLimit, operationLimit: r.operationLimit })) };
}

export async function budgetHistory(auth: RequestAuth, tokenId: string, days: number) {
  authorize(auth, "manage");
  const at = Date.now(), today = new Date(at).toISOString().slice(0, 10), from = new Date(at - (days - 1) * 86400000).toISOString().slice(0, 10);
  const result = await rows(sql`SELECT t.id,t.label,u.day,coalesce(u.operations,0) AS operations,coalesce(u.upload_bytes,0) AS uploadBytes FROM api_tokens t LEFT JOIN agent_usage u ON u.token_id=t.id AND u.day>=${from} AND u.day<=${today} WHERE t.id=${tokenId} AND t.owner_id=${auth.user.id} ORDER BY u.day LIMIT 90`);
  requireOwned(result[0], "Token not found");
  return { token: { id: tokenId, label: result[0].label }, from, through: today, timezone: "UTC", retentionDays: 90, results: result.filter((r) => r.day != null).map(({ day, operations, uploadBytes }) => ({ day, operations, uploadBytes })) };
}

export async function budgetPreflight(auth: RequestAuth, input: { tokenId: string; operations: number; uploadBytes: number; storageBytes: number }) {
  authorize(auth, "manage");
  const at = Date.now(), day = new Date(at).toISOString().slice(0, 10);
  const t = requireOwned(await first(sql`SELECT t.id,t.paused,t.revoked_at,t.expires_at,t.operation_limit,t.upload_limit,t.storage_limit,coalesce(u.operations,0) AS operations,coalesce(u.upload_bytes,0) AS uploadBytes,coalesce((SELECT bytes FROM resource_token_storage WHERE token_id=t.id),0) AS storageBytes,(SELECT coalesce(sum(size),0) FROM uploads WHERE token_id=t.id AND status IN ('pending','completing')) AS reservedBytes FROM api_tokens t LEFT JOIN agent_usage u ON u.token_id=t.id AND u.day=${day} WHERE t.id=${input.tokenId} AND t.owner_id=${auth.user.id}`), "Token not found");
  const rem = (limit: number | null, used: number) => limit === null ? null : Math.max(0, limit - used);
  const capacity = { operations: rem(t.operation_limit, t.operations), uploadBytes: rem(t.upload_limit, t.uploadBytes), storageBytes: rem(t.storage_limit, t.storageBytes + t.reservedBytes) };
  const blockers: string[] = [];
  if (t.paused) blockers.push("paused");
  if (t.revoked_at != null) blockers.push("revoked");
  if (t.expires_at != null && t.expires_at <= at) blockers.push("expired");
  for (const kind of ["operations", "uploadBytes", "storageBytes"] as const)
    if (capacity[kind] !== null && input[kind] > capacity[kind]) blockers.push(kind);
  return {
    advisory: true, allowedByAgentBudget: !blockers.length, blockers, remaining: capacity,
    used: { operations: t.operations, uploadBytes: t.uploadBytes, storageBytes: t.storageBytes, reservedBytes: t.reservedBytes },
    resetsAt: new Date(Date.parse(day) + 86400000).toISOString(),
    constraints: "Snapshot of agent budgets only; account/workspace quotas, permissions, concurrent reservations, and the request's own operation charge still apply. No capacity is reserved.",
  };
}

export async function batchBudgets(auth: RequestAuth, updates: Array<z.infer<typeof contracts.budgetUpdateSchema>>) {
  authorize(auth, "manage");
  const payload = JSON.stringify(updates);
  const result = await rows(sql`UPDATE api_tokens SET paused=(SELECT json_extract(value,'$.paused') FROM json_each(${payload}) WHERE json_extract(value,'$.id')=api_tokens.id),storage_limit=(SELECT json_extract(value,'$.storageLimit') FROM json_each(${payload}) WHERE json_extract(value,'$.id')=api_tokens.id),upload_limit=(SELECT json_extract(value,'$.uploadLimit') FROM json_each(${payload}) WHERE json_extract(value,'$.id')=api_tokens.id),operation_limit=(SELECT json_extract(value,'$.operationLimit') FROM json_each(${payload}) WHERE json_extract(value,'$.id')=api_tokens.id) WHERE owner_id=${auth.user.id} AND id IN (SELECT json_extract(value,'$.id') FROM json_each(${payload})) AND (SELECT count(*) FROM json_each(${payload}) j JOIN api_tokens t ON t.id=json_extract(j.value,'$.id') WHERE t.owner_id=${auth.user.id})=${updates.length} RETURNING id`);
  if (result.length !== updates.length) throw errorResponse(409, "Every token must still belong to this namespace; no budgets changed");
  return { updated: result.map((r) => r.id) };
}

export async function operationSeries(auth: RequestAuth, input: { hours: number; bucketMinutes: number; route?: string }) {
  authorize(auth, "manage");
  const until = (Math.floor(Date.now() / 60000 / input.bucketMinutes) + 1) * input.bucketMinutes, since = until - input.hours * 60;
  const result = await rows(sql`SELECT CAST(minute/${input.bucketMinutes} AS INTEGER)*${input.bucketMinutes} AS minute,sum(requests) AS requests,sum(errors) AS errors,sum(rejections) AS rejections,sum(duration_ms) AS durationMs FROM operation_metrics WHERE owner_id=${auth.user.id} AND minute>=${since} AND minute<${until} AND (${input.route ?? null} IS NULL OR route=${input.route ?? null}) GROUP BY CAST(minute/${input.bucketMinutes} AS INTEGER) ORDER BY minute LIMIT 168`);
  const byMinute = new Map(result.map((r) => [r.minute, r]));
  const results = [];
  for (let minute = since; minute < until; minute += input.bucketMinutes) {
    const r = byMinute.get(minute) ?? { requests: 0, errors: 0, rejections: 0, durationMs: 0 };
    results.push({ at: minute * 60000, requests: r.requests, errors: r.errors, rejections: r.rejections, averageMs: r.requests ? Math.round(r.durationMs / r.requests) : null });
  }
  return { from: since * 60000, through: until * 60000, bucketMinutes: input.bucketMinutes, retentionDays: 7, results };
}

export async function acknowledgeAlert(auth: RequestAuth, id: string, note: string | null) {
  authorize(auth, "manage");
  const result = await rows(sql`INSERT INTO resource_alert_state(alert_id,acknowledged_at,acknowledged_by,note) SELECT id,${note === null ? null : Date.now()},${note === null ? null : actorId(auth)},${note ?? ""} FROM health_alerts WHERE id=${id} AND owner_id=${auth.user.id} ON CONFLICT(alert_id) DO UPDATE SET acknowledged_at=excluded.acknowledged_at,acknowledged_by=excluded.acknowledged_by,note=excluded.note RETURNING alert_id`);
  if (!result.length) throw errorResponse(404, "Alert not found");
  return { ok: true, acknowledged: note !== null };
}

export async function snoozeAlert(auth: RequestAuth, id: string, minutes: number) {
  authorize(auth, "manage");
  const until = minutes ? Date.now() + minutes * 60000 : null;
  const result = await rows(sql`INSERT INTO resource_alert_state(alert_id,snoozed_until) SELECT id,${until} FROM health_alerts WHERE id=${id} AND owner_id=${auth.user.id} ON CONFLICT(alert_id) DO UPDATE SET snoozed_until=excluded.snoozed_until RETURNING alert_id`);
  if (!result.length) throw errorResponse(404, "Alert not found");
  return { ok: true, snoozedUntil: until, evaluationContinues: true };
}

export async function retentionReferences(auth: RequestAuth, input: { path: string; cursor?: string }) {
  const path = resourcePath(auth, input.path), { key, value } = resourceCursor(input.cursor, [auth.user.id, "references", path]);
  const entry = requireOwned(await first(sql`SELECT r2_key,etag FROM entries WHERE owner_id=${auth.user.id} AND path=${path} AND kind='file'`), "File not found");
  const after = (prefix: string) => !value || prefix + ":" > value.after ? "" : value.after.startsWith(prefix + ":") ? value.after.slice(prefix.length + 1) : null;
  const liveAfter = after("live"), recoveryAfter = after("recovery"), pinAfter = after("pin");
  const items = await rows(sql`WITH live AS MATERIALIZED (SELECT 'live:'||id AS position,'live' AS kind,id AS referenceId,path AS name,NULL AS expiresAt,1 AS protecting FROM entries WHERE owner_id=${auth.user.id} AND r2_key=${entry.r2_key} AND ${liveAfter} IS NOT NULL AND id>${liveAfter ?? ""} ORDER BY id LIMIT 51), recovered AS MATERIALIZED (SELECT 'recovery:'||id AS position,reason AS kind,id AS referenceId,path AS name,expires_at AS expiresAt,1 AS protecting FROM recovery WHERE owner_id=${auth.user.id} AND r2_key=${entry.r2_key} AND ${recoveryAfter} IS NOT NULL AND id>${recoveryAfter ?? ""} ORDER BY id LIMIT 51), pinned AS MATERIALIZED (SELECT 'pin:'||p.reference_id AS position,CASE WHEN s.id IS NOT NULL THEN 'snapshot' WHEN r.id IS NOT NULL THEN 'run' ELSE 'pin' END AS kind,p.reference_id AS referenceId,coalesce(s.name,r.name,'Retained object') AS name,p.expires_at AS expiresAt,p.expires_at>unixepoch()*1000 AS protecting FROM object_pins p LEFT JOIN snapshots s ON s.id=p.reference_id AND s.owner_id=p.owner_id LEFT JOIN agent_runs r ON r.id=p.reference_id AND r.owner_id=p.owner_id WHERE p.owner_id=${auth.user.id} AND p.object_key=${entry.r2_key} AND ${pinAfter} IS NOT NULL AND p.reference_id>${pinAfter ?? ""} ORDER BY p.reference_id LIMIT 51) SELECT * FROM live UNION ALL SELECT * FROM recovered UNION ALL SELECT * FROM pinned ORDER BY position LIMIT 51`);
  const page = resourcePage(items, key, (last) => ({ after: last.position }));
  return { ...page, path, etag: entry.etag, results: page.results.filter((r) => r.protecting).map(({ position: _, protecting: __, ...r }) => r), generatedAt: Date.now() };
}

export async function retentionExpiring(auth: RequestAuth, input: { days: number; cursor?: string }) {
  authorize(auth, "manage");
  const { key, value } = resourceCursor(input.cursor, [auth.user.id, "expiry", input.days]);
  if (value && (!Number.isSafeInteger(Number(value.after)) || Number(value.after) < 0)) throw errorResponse(400, "Invalid pagination cursor");
  const until = value?.until ?? Date.now() + input.days * 86400000, start = until - input.days * 86400000;
  const afterAt = value?.at ?? start - 1, afterId = Number(value?.after ?? 0);
  const items = await rows(sql`WITH same_expiry AS MATERIALIZED (SELECT rowid AS position,expires_at FROM object_pins INDEXED BY pins_owner_expiry WHERE owner_id=${auth.user.id} AND expires_at=${afterAt} AND rowid>${afterId} AND expires_at>=${start} AND expires_at<=${until} ORDER BY rowid LIMIT 51), later_expiry AS MATERIALIZED (SELECT rowid AS position,expires_at FROM object_pins INDEXED BY pins_owner_expiry WHERE owner_id=${auth.user.id} AND expires_at>${Math.max(afterAt, start - 1)} AND expires_at<=${until} ORDER BY expires_at,rowid LIMIT 51), selected AS MATERIALIZED (SELECT * FROM same_expiry UNION ALL SELECT * FROM later_expiry ORDER BY expires_at,position LIMIT 51) SELECT p.rowid AS position,p.reference_id AS referenceId,p.expires_at AS expiresAt,CASE WHEN s.id IS NOT NULL THEN 'snapshot' WHEN r.id IS NOT NULL THEN 'run' ELSE 'pin' END AS kind,coalesce(s.name,r.name,'Retained object') AS name,u.size AS bytes FROM selected c CROSS JOIN object_pins p ON p.rowid=c.position LEFT JOIN snapshots s ON s.id=p.reference_id AND s.owner_id=p.owner_id LEFT JOIN agent_runs r ON r.id=p.reference_id AND r.owner_id=p.owner_id LEFT JOIN object_usage u ON u.object_key=p.object_key AND u.owner_id=p.owner_id WHERE p.owner_id=${auth.user.id} ORDER BY p.expires_at,p.rowid`);
  const page = resourcePage(items, key, (last) => ({ at: last.expiresAt, after: String(last.position), until }));
  return { ...page, from: start, through: until, results: page.results.map(({ position: _, ...r }) => r), semantics: "One row per object pin. Expiry removes this retention reference; live files or other pins can still retain the same bytes." };
}

export async function cleanupWebhookHistory(auth: RequestAuth, ids: string[], dryRun: boolean) {
  authorize(auth, "manage");
  const encoded = JSON.stringify(ids);
  const eligible = await rows(sql`SELECT d.id,d.status,length(CAST(d.payload AS BLOB)) AS payloadBytes FROM json_each(${encoded}) j JOIN webhook_deliveries d ON d.id=j.value JOIN webhooks w ON w.id=d.webhook_id WHERE w.owner_id=${auth.user.id} AND d.status IN ('delivered','failed')`);
  const deleted = dryRun || !eligible.length ? [] : await rows(sql`DELETE FROM webhook_deliveries WHERE id IN (SELECT value FROM json_each(${encoded})) AND status IN ('delivered','failed') AND webhook_id IN (SELECT id FROM webhooks WHERE owner_id=${auth.user.id}) RETURNING id`);
  return { dryRun, eligible: eligible.map((r) => ({ id: r.id, status: r.status })), payloadBytes: eligible.reduce((n, r) => n + r.payloadBytes, 0), deleted: deleted.map((r) => r.id), note: "Failed terminal deliveries removed here cannot be retried." };
}

export async function resourceControlsApi(request: Request, auth: RequestAuth, route: string): Promise<Response | null> {
  authorize(auth, "manage");
  const path = route.slice("/operations".length), method = request.method;
  let cachedQuery: Record<string, string> | undefined;
  const getQuery = () => (cachedQuery ??= Object.fromEntries(new URL(request.url).searchParams));
  const bodyOrQuery = async <T>(schema: z.ZodType<T>) => method === "GET" ? schema.parse(getQuery()) : parseJson(request, schema);
  let output: unknown = null;
  if (path === "/search-policy" && (method === "GET" || method === "PUT"))
    output = await indexingPolicy(auth, method === "PUT" ? await parseJson(request, contracts.indexingPolicySchema) : undefined);
  else if (path === "/index" && (method === "GET" || method === "POST"))
    output = await indexDiagnostics(auth, await bodyOrQuery(contracts.indexDiagnosticsSchema));
  else if (path === "/reindex" && method === "POST")
    output = await reindexPlan(auth, await parseJson(request, contracts.reindexPlanSchema));
  else if (path === "/background" && (method === "GET" || method === "PUT"))
    output = await backgroundPolicy(auth, method === "PUT" ? await parseJson(request, contracts.backgroundPolicySchema) : undefined);
  else if (path === "/failures" && method === "GET")
    output = await queueFailures(auth, contracts.operationsPageSchema.parse(getQuery()).cursor);
  else if (path === "/failures/retry" && method === "POST")
    output = await retryFailures(auth, (await parseJson(request, contracts.failureRetrySchema)).ids);
  else if (path === "/maintenance" && method === "GET")
    output = await maintenanceStatus(auth);
  else if (path === "/uploads" && (method === "GET" || method === "POST"))
    output = await uploadInventory(auth, await bodyOrQuery(contracts.uploadInventorySchema));
  else if (path === "/uploads/abandon" && method === "POST") {
    const v = await parseJson(request, contracts.abandonUploadsSchema);
    output = await abandonUploads(auth, v.ids, v.dryRun);
  } else if (path === "/budgets/history" && method === "GET") {
    const v = contracts.budgetHistorySchema.parse(getQuery());
    output = await budgetHistory(auth, v.tokenId, v.days);
  } else if (path === "/budgets/tokens" && method === "GET")
    output = await budgetTokens(auth, contracts.budgetTokensSchema.parse(getQuery()).cursor);
  else if (path === "/budgets/preflight" && method === "POST")
    output = await budgetPreflight(auth, await parseJson(request, contracts.budgetPreflightSchema));
  else if (path === "/budgets/batch" && method === "PUT")
    output = await batchBudgets(auth, (await parseJson(request, contracts.budgetBatchSchema)).updates);
  else if (path === "/metrics" && method === "GET")
    output = await operationSeries(auth, contracts.operationMetricsSchema.parse(getQuery()));
  else if (path === "/retention/references" && (method === "GET" || method === "POST"))
    output = await retentionReferences(auth, await bodyOrQuery(contracts.retentionReferencesSchema));
  else if (path === "/retention/expiring" && method === "GET")
    output = await retentionExpiring(auth, contracts.retentionExpirySchema.parse(getQuery()));
  else if (path === "/webhooks/cleanup" && method === "POST") {
    const v = await parseJson(request, contracts.webhookCleanupSchema);
    output = await cleanupWebhookHistory(auth, v.ids, v.dryRun);
  } else {
    const alert = ALERT_ROUTE_RE.exec(path);
    if (alert) {
      if (alert[2] === "acknowledge" && method === "DELETE") output = await acknowledgeAlert(auth, alert[1], null);
      else if (alert[2] === "acknowledge" && method === "PUT") output = await acknowledgeAlert(auth, alert[1], (await parseJson(request, contracts.alertAcknowledgementSchema)).note);
      else if (alert[2] === "snooze" && method === "PUT") output = await snoozeAlert(auth, alert[1], (await parseJson(request, contracts.alertSnoozeSchema)).minutes);
    }
  }
  if (output === null) return null;
  if (method !== "GET" && method !== "HEAD" && !(output && typeof output === "object" && "dryRun" in output && (output as { dryRun?: unknown }).dryRun) && !NON_AUDIT_PATHS.has(path))
    auditOperation("operations" + path);
  const response = json(output);
  response.headers.set("cache-control", "private, no-store");
  return response;
}
