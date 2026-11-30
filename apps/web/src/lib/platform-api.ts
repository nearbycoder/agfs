import { z } from "zod";
import { pathSchema } from "@agfs/contracts";
import { requireRequestAuth, type RequestAuth } from "./authz";
import { dispatchPlatformExtension } from "./platform-dispatch";
import { auditOperation, errorResponse, json, parseJson } from "./http";
import { searchInputSchema, usageDay } from "./sql-helpers";
import * as drafts from "./drafts";
import * as runs from "./runs";
import * as search from "./search";
import * as webhooks from "./webhooks";
import * as workspaces from "./workspaces";

const name = z.string().trim().min(1).max(100);
const id = z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128);
const limit = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
const WEBHOOK_EVENTS = ["*", "upload.commit", "move", "trash", "mkdir", "file.tag", "run.start", "run.complete", "draft.apply", "recovery.restore"] as const;

export async function platformApi(request: Request): Promise<Response | null> {
  const url = new URL(request.url), prefix = "/api/v1/platform", path = url.pathname.slice(prefix.length), method = request.method;
  if (!url.pathname.startsWith(prefix + "/")) return null;
  const personal = ["/workspaces", "/workspaces/select", "/invites/accept", "/oauth/consent"].includes(path);
  const auth = await requireRequestAuth(request, personal);
  const extension = await dispatchPlatformExtension(request, auth, path);
  if (extension) return extension;

  if (path === "/oauth/consent" && method === "POST") {
    const input = await parseJson(request, z.object({ accept: z.boolean(), oauthQuery: z.string().max(10000), workspace: id.or(z.literal("personal")), path: pathSchema, permissions: z.array(z.enum(["read", "write", "delete", "share"])).max(4) }));
    return (await import("./oauth")).consentOAuth(request, auth, input);
  }
  if (path === "/workspaces") {
    if (method === "GET") return json({ workspaces: await workspaces.listWorkspaces(auth) });
    if (method === "POST") return json(await workspaces.createWorkspace(auth, (await parseJson(request, z.object({ name }))).name), { status: 201 });
  }
  if (path === "/workspaces/select" && method === "POST") {
    if (auth.authSource !== "session") throw errorResponse(403, "Choose a workspace in the browser");
    const { workspace } = await parseJson(request, z.object({ workspace: id }));
    const headers = new Headers(request.headers);
    headers.set("x-agfs-workspace", workspace);
    await workspaces.selectNamespace(new Request(request.url, { headers }), auth);
    return json({ ok: true }, { headers: { "set-cookie": `agfs_workspace=${workspace}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${url.protocol === "https:" ? "; Secure" : ""}` } });
  }
  if (path === "/workspace" && method === "PATCH")
    return json(await workspaces.updateWorkspace(auth, await parseJson(request, z.object({ name, paused: z.boolean(), storageLimit: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }))));
  if (path === "/members") {
    if (method === "GET") return json({ members: await workspaces.members(auth) });
    if (method === "PATCH") {
      const v = await parseJson(request, z.object({ userId: id, role: z.enum(["editor", "viewer"]).nullable() }));
      return json(await workspaces.updateMember(auth, v.userId, v.role));
    }
  }
  if (path === "/invites" && method === "POST") {
    const v = await parseJson(request, z.object({ email: z.email().max(254), role: z.enum(["editor", "viewer"]), sendEmail: z.boolean().default(false) }));
    const invite = await workspaces.inviteMember(auth, v.email, v.role);
    let emailSent = false, emailError: string | undefined;
    if (v.sendEmail) {
      try { await workspaces.emailInvite(auth, v.email, invite.token); emailSent = true; }
      catch { emailError = "Email could not be sent; share the invitation link."; }
    }
    return json({ ...invite, emailSent, emailError }, { status: 201 });
  }
  if (path === "/invites/accept" && method === "POST")
    return json(await workspaces.acceptInvite(auth, (await parseJson(request, z.object({ token: id }))).token));
  if (path === "/search" && method === "GET")
    return json(await search.searchFiles(auth, searchInputSchema.parse(Object.fromEntries(url.searchParams))));
  if (path === "/tags" && method === "PUT") {
    const v = await parseJson(request, z.object({ path: pathSchema, tags: z.array(z.string().trim().min(1).max(40)).max(20) }));
    auditOperation("file.tag", v.path);
    return json(await search.tagFile(auth, v.path, v.tags));
  }
  if (path === "/runs") {
    if (method === "GET") return json(await runs.listRuns(auth, url.searchParams.get("cursor") ?? undefined));
    if (method === "POST") {
      const v = await parseJson(request, z.object({ name, path: pathSchema, metadata: z.record(z.string().max(80), z.string().max(1000)).default({}), retentionDays: z.number().int().min(1).max(90).default(30), inputs: z.array(pathSchema).max(50).default([]) }));
      auditOperation("run.start", v.path);
      return json(await runs.createRun(auth, v), { status: 201 });
    }
  }
  const run = /^\/runs\/([\w-]+)(\/complete)?$/.exec(path);
  if (run) {
    if (!run[2] && method === "GET") return json(await runs.getRun(auth, run[1]));
    if (run[2] && method === "POST") {
      const r = await runs.getRun(auth, run[1]);
      auditOperation("run.complete", r.path_prefix);
      return json(await runs.finishRun(auth, run[1]));
    }
  }
  if (path === "/drafts") {
    if (method === "GET") return json(await drafts.listDrafts(auth, url.searchParams.get("cursor") ?? undefined));
    if (method === "POST") {
      const v = await parseJson(request, z.object({ name, path: pathSchema }));
      auditOperation("draft.create", v.path);
      return json(await drafts.createDraft(auth, v.name, v.path), { status: 201 });
    }
  }
  const draft = /^\/drafts\/([\w-]+)(?:\/(changes|review|apply))?$/.exec(path);
  if (draft) {
    if (!draft[2] && method === "GET") return json(await drafts.draftDetail(auth, draft[1]));
    if (draft[2] === "changes" && method === "PUT") {
      const v = await parseJson(request, z.object({ path: pathSchema, operation: z.enum(["write", "delete"]), content: z.string().max(8192).optional(), contentType: z.string().max(255).default("text/plain") }));
      auditOperation("draft.change", v.path);
      return json(await drafts.changeDraft(auth, draft[1], v));
    }
    if (draft[2] === "review" && method === "POST")
      return json(await drafts.reviewDraft(auth, draft[1], (await parseJson(request, z.object({ accept: z.boolean() }))).accept));
    if (draft[2] === "apply" && method === "POST") {
      const d = await drafts.draft(auth, draft[1]);
      auditOperation("draft.apply", d.path_prefix);
      return json(await drafts.applyDraft(auth, draft[1]));
    }
  }
  if (path === "/webhooks") {
    if (method === "GET") return json({ webhooks: await webhooks.listWebhooks(auth) });
    if (method === "POST") return json(await webhooks.createWebhook(auth, await parseJson(request, z.object({ url: z.url().max(2048), path: pathSchema, events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(12) }))), { status: 201 });
  }
  const hook = /^\/webhooks\/([\w-]+)(\/deliveries)?$/.exec(path);
  if (hook) {
    if (hook[2] && method === "GET") return json({ deliveries: await webhooks.webhookDeliveries(auth, hook[1]) });
    if (!hook[2] && method === "PATCH") return json(await webhooks.setWebhook(auth, hook[1], (await parseJson(request, z.object({ enabled: z.boolean() }))).enabled));
  }
  const delivery = /^\/deliveries\/([\w-]+)\/retry$/.exec(path);
  if (delivery && method === "POST") return json(await webhooks.retryWebhook(auth, delivery[1]));
  if (path === "/budgets" && method === "GET") return json({ agents: await listBudgets(auth), day: usageDay() });
  const budget = /^\/budgets\/([\w-]+)$/.exec(path);
  if (budget && method === "PUT")
    return json(await updateBudget(auth, budget[1], await parseJson(request, z.object({ paused: z.boolean(), storageLimit: limit, uploadLimit: limit, operationLimit: limit }))));
  throw errorResponse(405, "Method or route not supported");
}

export async function recordActivity(auth: RequestAuth, action: string, path?: string) {
  const { db } = await import("./db");
  const { activity, createAgfsId, now } = await import("@agfs/db");
  await db.insert(activity).values({
    id: createAgfsId("evt"), ownerId: auth.user.id, action, path: path ?? null,
    actor: auth.authSource === "session" ? ((auth.actor ?? auth.user).name ?? (auth.actor ?? auth.user).email) : (auth.tokenLabel ?? "API token"),
    tokenId: auth.tokenId ?? null, createdAt: now(),
  });
}

export async function listActivity(auth: RequestAuth, cursor?: string) {
  const { and, desc, eq, sql } = await import("drizzle-orm");
  const { activity } = await import("@agfs/db");
  const { db } = await import("./db");
  const { authorize, pathRange } = await import("./sql-helpers");
  authorize(auth, "read", auth.pathPrefix ?? "/");
  const prefix = auth.pathPrefix ?? "/", [at, id] = cursor?.split(":") ?? [];
  return db.select().from(activity).where(and(
    eq(activity.ownerId, auth.user.id),
    prefix !== "/" ? pathRange(activity.path, prefix, true) : undefined,
    at && id ? sql`(${activity.createdAt}<${Number(at)} OR (${activity.createdAt}=${Number(at)} AND ${activity.id}<${id}))` : undefined,
  )).orderBy(desc(activity.createdAt), desc(activity.id)).limit(100);
}

export async function changes(auth: RequestAuth, input: { path?: string; since?: number; through?: number }) {
  const { sql } = await import("drizzle-orm");
  const { normalizeAgfsPath } = await import("@agfs/db");
  const { first, rows } = await import("./platform-db");
  const { authorize, pathRange } = await import("./sql-helpers");
  const path = normalizeAgfsPath(input.path ?? auth.pathPrefix ?? "/");
  authorize(auth, "read", path);
  const { latest, floor } = (await first(sql`SELECT coalesce((SELECT max(seq) FROM change_log WHERE owner_id=${auth.user.id}),0) AS latest, coalesce((SELECT floor FROM change_watermarks WHERE owner_id=${auth.user.id}),0) AS floor`))!;
  const max = Math.max(latest, floor);
  if (input.since === undefined) return { checkpoint: max, changes: [], nextCursor: null };
  if (input.since < floor) throw errorResponse(410, "Change history expired; perform a full sync");
  const through = input.through ?? max;
  if (through > max || input.since > through) throw errorResponse(400, "Invalid change checkpoint");
  const result = await rows(sql`SELECT seq,path,operation,entry FROM change_log WHERE owner_id=${auth.user.id} AND seq>${input.since} AND seq<=${through} AND ${pathRange(sql`path`, path, true)} ORDER BY seq LIMIT 501`);
  const slice = result.slice(0, 500);
  return { checkpoint: through, changes: slice.map((r) => ({ ...r, entry: r.entry ? JSON.parse(r.entry) : null })), nextCursor: result.length > 500 ? slice.at(-1)!.seq : null };
}

export async function chargeOperation(auth: RequestAuth) {
  if (!auth.tokenId) return;
  const { sql } = await import("drizzle-orm");
  const { rows } = await import("./platform-db");
  const used = await rows(sql`INSERT INTO agent_usage(token_id,day,operations) SELECT ${auth.tokenId},${usageDay()},1 WHERE EXISTS(SELECT 1 FROM api_tokens WHERE id=${auth.tokenId} AND paused=0 AND (operation_limit IS NULL OR operation_limit>0)) ON CONFLICT(token_id,day) DO UPDATE SET operations=operations+1 WHERE operations<coalesce((SELECT operation_limit FROM api_tokens WHERE id=${auth.tokenId}),9223372036854775807) RETURNING operations`);
  if (!used.length) throw errorResponse(429, "Agent daily operation budget reached or agent paused");
}

export async function listBudgets(auth: RequestAuth) {
  const { sql } = await import("drizzle-orm");
  const { rows } = await import("./platform-db");
  const { authorize } = await import("./sql-helpers");
  authorize(auth, "manage");
  return rows(sql`SELECT t.id,t.label,t.path_prefix,t.paused,t.storage_limit,t.upload_limit,t.operation_limit, coalesce(u.operations,0) AS operations,coalesce(u.upload_bytes,0) AS upload_bytes, coalesce(s.bytes,0) AS storage_bytes FROM api_tokens t LEFT JOIN agent_usage u ON u.token_id=t.id AND u.day=${usageDay()} LEFT JOIN resource_token_storage s ON s.token_id=t.id WHERE t.owner_id=${auth.user.id} AND t.revoked_at IS NULL ORDER BY t.created_at DESC`);
}

export async function updateBudget(auth: RequestAuth, id: string, input: { paused: boolean; storageLimit: number | null; uploadLimit: number | null; operationLimit: number | null }) {
  const { sql } = await import("drizzle-orm");
  const { first } = await import("./platform-db");
  const { authorize } = await import("./sql-helpers");
  authorize(auth, "manage");
  const row = await first(sql`UPDATE api_tokens SET paused=${input.paused ? 1 : 0},storage_limit=${input.storageLimit},upload_limit=${input.uploadLimit},operation_limit=${input.operationLimit} WHERE id=${id} AND owner_id=${auth.user.id} RETURNING id`);
  if (!row) throw errorResponse(404, "Token not found");
  return row;
}
