import { sql } from "drizzle-orm";
import { createAgfsId, hashSecret } from "@agfs/db";
import { atomicBatch } from "./atomic-batch";
import type { RequestAuth } from "./authz";
import { errorResponse } from "./http";
import { first, rows } from "./platform-db";
import { ALL_PERMISSIONS, authorize, type Permission } from "./sql-helpers";

export const rolePermissions: Record<string, Permission[]> = { owner: ALL_PERMISSIONS, editor: ["read", "write", "delete", "share"], viewer: ["read"] };
const rolePermissionSets: Record<string, Set<Permission>> = {
  owner: new Set(ALL_PERMISSIONS),
  editor: new Set(["read", "write", "delete", "share"]),
  viewer: new Set(["read"]),
};
export const actorId = (auth: RequestAuth) => auth.actor?.id ?? auth.user.id;

function readCookieValue(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  const needle = `${name}=`;
  let pos = 0;
  while (pos < header.length) {
    while (pos < header.length && header.charCodeAt(pos) <= 32) pos++;
    const semi = header.indexOf(";", pos);
    const end = semi === -1 ? header.length : semi;
    if (header.startsWith(needle, pos)) return header.slice(pos + needle.length, end).trim();
    if (semi === -1) break;
    pos = semi + 1;
  }
  return undefined;
}

export async function selectNamespace(request: Request, auth: RequestAuth): Promise<RequestAuth> {
  const actor = auth.actor ?? auth.user, explicit = request.headers.get("x-agfs-workspace");
  const selectedCookie = auth.authSource === "api-token" || explicit ? undefined : readCookieValue(request.headers.get("cookie"), "agfs_workspace");
  const workspaceId = auth.authSource === "api-token" ? auth.workspaceId : (explicit ?? selectedCookie);
  if (auth.authSource === "api-token" && explicit && explicit !== (workspaceId ?? "personal"))
    throw errorResponse(403, "This token belongs to a different workspace");
  if (!workspaceId || workspaceId === "personal") return { ...auth, actor };
  const member = await first(sql`SELECT w.*, m.role, u.email AS billing_email FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id JOIN user u ON u.id=w.created_by WHERE w.id=${workspaceId} AND m.user_id=${actor.id}`);
  if (!member) throw errorResponse(403, "Workspace membership required");
  const allowed = rolePermissionSets[member.role];
  return {
    ...auth, actor, workspaceId, workspaceRole: member.role, workspacePaused: !!member.paused,
    permissions: allowed ? (auth.permissions ?? ALL_PERMISSIONS).filter((p) => allowed.has(p)) : [],
    user: { ...actor, id: workspaceId, email: member.billing_email },
  };
}

export async function listWorkspaces(auth: RequestAuth) {
  if (auth.authSource !== "session") throw errorResponse(403, "Sign in to list your workspaces");
  return rows(sql`SELECT w.id,w.name,w.paused,w.storage_limit,m.role FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id WHERE m.user_id=${actorId(auth)} ORDER BY w.created_at`);
}

export async function createWorkspace(auth: RequestAuth, name: string) {
  if (auth.authSource !== "session") throw errorResponse(403, "Create workspaces in the browser");
  const creator = actorId(auth), id = createAgfsId("ws"), at = Date.now();
  const result = await atomicBatch([
    sql`INSERT INTO user(id,name,email) SELECT ${id},${name},${id + "@workspaces.invalid"} WHERE (SELECT count(*) FROM workspaces WHERE created_by=${creator})<10 RETURNING id`,
    sql`INSERT INTO workspaces(id,name,created_by,created_at) SELECT ${id},${name},${creator},${at} WHERE EXISTS(SELECT 1 FROM user WHERE id=${id})`,
    sql`INSERT INTO workspace_members SELECT ${id},${creator},'owner',${at} WHERE EXISTS(SELECT 1 FROM workspaces WHERE id=${id})`,
  ]);
  if (!result[0].results.length) throw errorResponse(409, "Workspace limit reached");
  return { id, name, role: "owner" };
}

export async function requireWorkspaceOwner(auth: RequestAuth) {
  authorize(auth, "manage");
  if (!auth.workspaceId || auth.workspaceRole !== "owner") throw errorResponse(403, "Workspace owner required");
}

export async function inviteMember(auth: RequestAuth, email: string, role: "editor" | "viewer") {
  await requireWorkspaceOwner(auth);
  const token = createAgfsId("invite"), id = createAgfsId("inv");
  const inserted = await rows(sql`INSERT INTO workspace_invites SELECT ${id},${auth.workspaceId},${email.toLowerCase()},${role},${hashSecret(token)},${actorId(auth)},${Date.now() + 7 * 86400000} WHERE (SELECT count(*) FROM workspace_invites WHERE workspace_id=${auth.workspaceId})<100 RETURNING id`);
  if (!inserted.length) throw errorResponse(409, "Invitation limit reached; revoke old invitations first");
  return { id, token };
}

export async function acceptInvite(auth: RequestAuth, token: string) {
  if (auth.authSource !== "session") throw errorResponse(403, "Sign in to accept the invitation");
  const actor = auth.actor ?? auth.user;
  const invite = await first(sql`SELECT * FROM workspace_invites WHERE token_hash=${hashSecret(token)} AND email=${actor.email.toLowerCase()} AND expires_at>${Date.now()}`);
  if (!invite) throw errorResponse(404, "Invitation missing, expired, or issued to a different email");
  const accepted = await atomicBatch([
    sql`INSERT INTO workspace_members(workspace_id,user_id,role,created_at) SELECT workspace_id,${actor.id},role,${Date.now()} FROM workspace_invites WHERE id=${invite.id} AND expires_at>${Date.now()} ON CONFLICT(workspace_id,user_id) DO NOTHING`,
    sql`DELETE FROM workspace_invites WHERE id=${invite.id}`,
  ]);
  if (!accepted[1].meta.changes) throw errorResponse(409, "Invitation expired or was revoked");
  return { workspaceId: invite.workspace_id };
}

export async function members(auth: RequestAuth) {
  await requireWorkspaceOwner(auth);
  return rows(sql`SELECT m.user_id,m.role,u.name,u.email FROM workspace_members m JOIN user u ON u.id=m.user_id WHERE workspace_id=${auth.workspaceId} ORDER BY m.created_at`);
}

export async function updateMember(auth: RequestAuth, userId: string, role: "editor" | "viewer" | null) {
  await requireWorkspaceOwner(auth);
  const guard = sql`workspace_id=${auth.workspaceId} AND user_id=${userId} AND role!='owner'`;
  const result = role
    ? await rows(sql`UPDATE workspace_members SET role=${role} WHERE ${guard} RETURNING user_id`)
    : (await atomicBatch([
      sql`UPDATE api_tokens SET revoked_at=coalesce(revoked_at,${Date.now()}) WHERE owner_id=${auth.workspaceId} AND issued_by=${userId} AND EXISTS(SELECT 1 FROM workspace_members WHERE ${guard})`,
      sql`DELETE FROM ownership_transfers WHERE workspace_id=${auth.workspaceId} AND to_id=${userId} AND EXISTS(SELECT 1 FROM workspace_members WHERE ${guard})`,
      sql`DELETE FROM workspace_members WHERE ${guard} RETURNING user_id`,
    ]))[2].results;
  if (!result.length) throw errorResponse(409, "Member missing or is the workspace owner");
  return { ok: true };
}

async function resolveOwnerStorageLimit(user: { id: string; email: string }): Promise<number> {
  const account = await import("./account");
  if (Object.hasOwn(account, "getStoragePlanLimitForUser")) return account.getStoragePlanLimitForUser(user);
  return (await account.getAccountSummaryForUser(user)).storageLimitBytes;
}

export async function updateWorkspace(auth: RequestAuth, input: { name: string; paused: boolean; storageLimit: number }) {
  await requireWorkspaceOwner(auth);
  const storageLimitBytes = await resolveOwnerStorageLimit({ ...auth.user, id: actorId(auth) });
  if (input.storageLimit > storageLimitBytes) throw errorResponse(400, "Workspace budget cannot exceed the account plan");
  await rows(sql`UPDATE workspaces SET name=${input.name},paused=${input.paused ? 1 : 0},storage_limit=${input.storageLimit} WHERE id=${auth.workspaceId}`);
  return { ok: true };
}

export async function invites(auth: RequestAuth) {
  await requireWorkspaceOwner(auth);
  return rows(sql`SELECT id,email,role,expires_at FROM workspace_invites WHERE workspace_id=${auth.workspaceId} ORDER BY expires_at DESC LIMIT 100`);
}
export async function revokeInvite(auth: RequestAuth, id: string) {
  await requireWorkspaceOwner(auth);
  await rows(sql`DELETE FROM workspace_invites WHERE id=${id} AND workspace_id=${auth.workspaceId}`);
  return { ok: true };
}
export async function emailInvite(auth: RequestAuth, email: string, token: string) {
  await requireWorkspaceOwner(auth);
  const b = (await import("./bindings")).getBindings();
  if (!b.RESEND_API_KEY || !b.INVITE_FROM_EMAIL) throw errorResponse(503, "Invitation email is not configured; use the invitation link");
  const link = new URL("/app/workspaces", b.APP_URL); link.searchParams.set("invite", token);
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(10000),
    headers: { authorization: `Bearer ${b.RESEND_API_KEY}`, "content-type": "application/json", "idempotency-key": token },
    body: JSON.stringify({ from: b.INVITE_FROM_EMAIL, to: [email], subject: "Your AGFS workspace invitation", text: `You have been invited to an AGFS workspace. Sign in with this email address to accept:\n\n${link}\n\nThis invitation expires in seven days.` }),
  });
  await response.body?.cancel();
  if (!response.ok) throw errorResponse(502, "Invitation email could not be delivered; use the invitation link");
  return { sent: true };
}
export async function transferStatus(auth: RequestAuth) {
  if (!auth.workspaceId) throw errorResponse(400, "Choose a team workspace");
  return { transfer: (await first(sql`SELECT t.*,u.email AS recipient FROM ownership_transfers t JOIN user u ON u.id=t.to_id WHERE workspace_id=${auth.workspaceId} AND expires_at>${Date.now()}`)) ?? null };
}
export async function proposeTransfer(auth: RequestAuth, to: string) {
  await requireWorkspaceOwner(auth);
  if (auth.authSource !== "session" || to === actorId(auth)) throw errorResponse(403, "An owner must select another member in the browser");
  const result = await rows(sql`INSERT INTO ownership_transfers SELECT ${auth.workspaceId},${actorId(auth)},user_id,${Date.now() + 86400000} FROM workspace_members WHERE workspace_id=${auth.workspaceId} AND user_id=${to} AND role!='owner' AND EXISTS(SELECT 1 FROM workspaces WHERE id=${auth.workspaceId} AND created_by=${actorId(auth)}) ON CONFLICT(workspace_id) DO UPDATE SET from_id=excluded.from_id,to_id=excluded.to_id,expires_at=excluded.expires_at RETURNING workspace_id`);
  if (!result.length) throw errorResponse(400, "Select an existing workspace member");
  return { ok: true };
}
export async function acceptTransfer(auth: RequestAuth) {
  if (auth.authSource !== "session" || !auth.workspaceId) throw errorResponse(403, "Accept ownership in the browser");
  const actor = actorId(auth);
  const t = await first(sql`SELECT * FROM ownership_transfers WHERE workspace_id=${auth.workspaceId} AND to_id=${actor} AND expires_at>${Date.now()}`);
  if (!t) throw errorResponse(404, "Transfer missing or expired");
  const storageLimitBytes = await resolveOwnerStorageLimit(auth.actor ?? auth.user);
  const guard = sql`EXISTS(SELECT 1 FROM ownership_transfers t JOIN workspaces w ON w.id=t.workspace_id WHERE t.workspace_id=${auth.workspaceId} AND t.from_id=${t.from_id} AND t.to_id=${actor} AND t.expires_at>${Date.now()} AND w.created_by=t.from_id) AND (SELECT count(*) FROM workspace_members WHERE workspace_id=${auth.workspaceId} AND user_id IN (${actor},${t.from_id}))=2 AND (SELECT count(*) FROM workspaces WHERE created_by=${actor})<10 AND (SELECT coalesce(sum(size),0) FROM object_usage WHERE owner_id=${auth.workspaceId})<=${storageLimitBytes}`;
  const result = await atomicBatch([
    sql`UPDATE workspace_members SET role=CASE WHEN user_id=${actor} THEN 'owner' ELSE 'editor' END WHERE workspace_id=${auth.workspaceId} AND user_id IN (${actor},${t.from_id}) AND ${guard} RETURNING user_id`,
    sql`UPDATE workspaces SET created_by=${actor},storage_limit=min(storage_limit,${storageLimitBytes}) WHERE id=${auth.workspaceId} AND ${guard}`,
    sql`DELETE FROM ownership_transfers WHERE workspace_id=${auth.workspaceId} AND EXISTS(SELECT 1 FROM workspaces WHERE id=${auth.workspaceId} AND created_by=${actor})`,
  ]);
  if (result[0].results.length !== 2) throw errorResponse(409, "Transfer changed or exceeds your account limits");
  return { ok: true };
}
