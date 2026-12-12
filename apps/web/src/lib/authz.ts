import { and, desc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import type { ApiTokenRecord, SessionUser } from "@agfs/contracts";
import { apiTokens, createAgfsId, createApiTokenValue, createDeviceCode, createUserCode, deviceCodes, hashSecret, normalizeAgfsPath, now, parseTtl, secretPrefix, verifyHash } from "@agfs/db";
import { auth } from "./auth";
import { requireStringBindings } from "./bindings";
import { db } from "./db";
import { errorResponse, getBearerToken, requestContext, requireSameOriginMutation } from "./http";
import { first } from "./platform-db";
import { ALL_PERMISSIONS, openDeviceToken, sealDeviceToken, type Permission } from "./sql-helpers";

export interface RequestAuth {
  authSource: "session" | "api-token";
  tokenId?: string;
  tokenLabel?: string;
  pathPrefix?: string;
  permissions?: Permission[];
  user: SessionUser;
  actor?: SessionUser;
  workspaceId?: string;
  workspaceRole?: "owner" | "editor" | "viewer";
  workspacePaused?: boolean;
}

const mapUser = (row: { id: string; name: string | null; email: string; image?: string | null }): SessionUser => ({
  id: row.id, name: row.name, email: row.email, image: row.image ?? null,
});

export async function resolveRequestAuth(request: Request): Promise<RequestAuth | null> {
  const bearer = getBearerToken(request);
  const session = bearer ? null : await auth.api.getSession({ headers: request.headers });
  if (session?.user) {
    requireSameOriginMutation(request, requireStringBindings("APP_URL").APP_URL);
    return { authSource: "session", user: mapUser(session.user) };
  }
  if (!bearer) return null;
  if (bearer.includes(".")) return (await import("./oauth")).resolveOAuth(request, bearer);
  if (request.headers.get("authorization")?.toLowerCase().startsWith("dpop ")) return null;

  const tokenHash = hashSecret(bearer), nowMs = Date.now();
  const record = await first(sql`SELECT t.id, t.owner_id AS ownerId, t.label, t.prefix, t.path_prefix AS pathPrefix,
    t.issued_by AS issuedBy, t.paused, t.permissions, t.token_hash AS tokenHash, t.last_used_at AS lastUsedAt,
    u.id AS userId, u.name AS userName, u.email AS userEmail, u.image AS userImage, a.token_hash AS aliasHash,
    iu.id AS issuerId, iu.name AS issuerName, iu.email AS issuerEmail, iu.image AS issuerImage
    FROM api_tokens t JOIN user u ON u.id = t.owner_id
    LEFT JOIN user iu ON iu.id = t.issued_by AND t.issued_by != t.owner_id
    LEFT JOIN token_rotation_aliases a ON a.token_id = t.id AND a.token_hash = ${tokenHash} AND a.expires_at > ${nowMs}
    WHERE (t.token_hash = ${tokenHash} OR a.token_id IS NOT NULL) AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ${nowMs}) LIMIT 1`);
  if (!record || record.paused || !(verifyHash(bearer, record.tokenHash) || (record.aliasHash && verifyHash(bearer, record.aliasHash))))
    return null;

  if (record.lastUsedAt == null || Number(record.lastUsedAt) <= nowMs - 60000) {
    await db.update(apiTokens).set({ lastUsedAt: new Date(nowMs) }).where(and(eq(apiTokens.id, record.id), or(isNull(apiTokens.lastUsedAt), lte(apiTokens.lastUsedAt, new Date(nowMs - 60000)))));
  }
  const user = mapUser({ id: record.userId, name: record.userName, email: record.userEmail, image: record.userImage });
  const issuer = !record.issuedBy
    ? null
    : record.issuedBy === record.userId
      ? user
      : record.issuerId
        ? mapUser({ id: record.issuerId, name: record.issuerName, email: record.issuerEmail, image: record.issuerImage })
        : null;
  return {
    actor: issuer ?? undefined, workspaceId: record.userId.startsWith("ws_") ? record.userId : undefined,
    authSource: "api-token", tokenId: record.id, tokenLabel: record.label, pathPrefix: record.pathPrefix,
    permissions: JSON.parse(record.permissions), user,
  };
}

export async function requireRequestAuth(request: Request, personal = false, charge = true): Promise<RequestAuth> {
  let result = await resolveRequestAuth(request);
  if (!result) throw new Response(JSON.stringify({ error: "Authentication required" }), { status: 401, headers: { "content-type": "application/json" } });
  if (!personal) result = await (await import("./workspaces")).selectNamespace(request, result);
  const context = requestContext.getStore();
  if (charge && result.tokenId && !context?.budgetCharged) {
    await (await import("./platform-api")).chargeOperation(result);
    if (context) context.budgetCharged = true;
  }
  if (context) context.auth = result;
  if (!context?.burstCharged) {
    await (await import("./operations")).limitOperation(request, result);
    if (context) context.burstCharged = true;
  }
  return result;
}

export async function listApiTokens(ownerId: string): Promise<ApiTokenRecord[]> {
  const rows = await db.select().from(apiTokens).where(eq(apiTokens.ownerId, ownerId)).orderBy(desc(apiTokens.createdAt));
  return rows.map((r) => ({
    id: r.id, label: r.label, pathPrefix: r.pathPrefix, permissions: JSON.parse(r.permissions), prefix: r.prefix,
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null, expiresAt: r.expiresAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(), revokedAt: r.revokedAt?.toISOString() ?? null,
  }));
}

export async function createApiTokenForUser(ownerId: string, input: { label: string; ttl?: string; pathPrefix?: string; permissions?: Permission[]; issuedBy?: string }) {
  const token = createApiTokenValue(), createdAt = now(), expiresAt = new Date(createdAt.getTime() + parseTtl(input.ttl ?? "30d", { maxDays: 90 }));
  const record = {
    id: createAgfsId("tok"), ownerId, label: input.label, issuedBy: input.issuedBy ?? ownerId,
    pathPrefix: normalizeAgfsPath(input.pathPrefix ?? "/"), permissions: JSON.stringify(input.permissions ?? ALL_PERMISSIONS),
    prefix: secretPrefix(token), tokenHash: hashSecret(token), createdAt, expiresAt, revokedAt: null, lastUsedAt: null,
  };
  await db.insert(apiTokens).values(record);
  return {
    token,
    record: { id: record.id, label: record.label, pathPrefix: record.pathPrefix, permissions: JSON.parse(record.permissions), prefix: record.prefix, lastUsedAt: null, expiresAt: expiresAt.toISOString(), createdAt: createdAt.toISOString(), revokedAt: null } satisfies ApiTokenRecord,
  };
}

export async function revokeApiToken(ownerId: string, tokenId: string) {
  await db.update(apiTokens).set({ revokedAt: now() }).where(and(eq(apiTokens.ownerId, ownerId), eq(apiTokens.id, tokenId)));
}

export async function startDeviceAuthorization(clientName: string) {
  const { APP_URL } = requireStringBindings("APP_URL");
  await db.update(deviceCodes).set({ accessTokenPlaintext: null }).where(lte(deviceCodes.expiresAt, now()));
  const deviceCode = createDeviceCode(), userCode = createUserCode(), expiresAt = new Date(Date.now() + 10 * 60_000);
  await db.insert(deviceCodes).values({ deviceCode, userCode, label: clientName, intervalSeconds: 5, expiresAt });
  return { deviceCode, userCode, verificationUri: `${APP_URL}/device`, verificationUriComplete: `${APP_URL}/device?user_code=${encodeURIComponent(userCode)}`, intervalSeconds: 5, expiresAt: expiresAt.toISOString() };
}

export async function approveDeviceAuthorization(ownerId: string, input: { label: string; userCode: string }) {
  const [record] = await db.select().from(deviceCodes).where(eq(deviceCodes.userCode, input.userCode));
  if (!record) throw errorResponse(400, "Device code not found");
  if (record.expiresAt.getTime() <= Date.now()) throw errorResponse(400, "Device code expired");
  if (record.approvedAt) throw errorResponse(400, "Device code already approved");
  const [claimed] = await db.update(deviceCodes).set({ approvedAt: now(), ownerId }).where(and(eq(deviceCodes.deviceCode, record.deviceCode), isNull(deviceCodes.approvedAt), gt(deviceCodes.expiresAt, now()))).returning({ deviceCode: deviceCodes.deviceCode });
  if (!claimed) throw errorResponse(409, "Device code already approved or expired");
  const created = await createApiTokenForUser(ownerId, { label: input.label });
  await db.update(deviceCodes).set({
    ownerId, apiTokenId: created.record.id, approvedAt: now(), label: input.label,
    accessTokenPlaintext: sealDeviceToken(created.token, requireStringBindings("BETTER_AUTH_SECRET").BETTER_AUTH_SECRET),
  }).where(eq(deviceCodes.deviceCode, record.deviceCode));
  return created.record;
}

export async function pollDeviceAuthorization(deviceCode: string) {
  const [record] = await db.select().from(deviceCodes).where(eq(deviceCodes.deviceCode, deviceCode));
  if (!record) throw errorResponse(400, "Device code not found");
  if (record.consumedAt || record.expiresAt.getTime() <= Date.now()) return { status: "expired" as const };
  if (record.approvedAt && record.accessTokenPlaintext && !record.consumedAt) {
    const [consumed] = await db.update(deviceCodes).set({ accessTokenPlaintext: null, consumedAt: now() }).where(and(eq(deviceCodes.deviceCode, deviceCode), isNull(deviceCodes.consumedAt), gt(deviceCodes.expiresAt, now()))).returning({ deviceCode: deviceCodes.deviceCode });
    if (!consumed) return { status: "expired" as const };
    return {
      status: "approved" as const,
      accessToken: openDeviceToken(record.accessTokenPlaintext, requireStringBindings("BETTER_AUTH_SECRET").BETTER_AUTH_SECRET),
      tokenType: "Bearer" as const,
      expiresAt: new Date(record.approvedAt.getTime() + 30 * 86_400_000).toISOString(),
    };
  }
  return { status: "pending" as const, intervalSeconds: record.intervalSeconds, expiresAt: record.expiresAt.toISOString() };
}

export async function rotateToken(auth: RequestAuth, id: string) {
  const { authorize } = await import("./sql-helpers");
  const { atomicBatch } = await import("./atomic-batch");
  authorize(auth, "manage");
  if (auth.authSource !== "session") throw errorResponse(403, "Rotate credentials in the browser");
  const token = createApiTokenValue(), until = Date.now() + 15 * 60000;
  const old = await first(sql`SELECT * FROM api_tokens WHERE id=${id} AND owner_id=${auth.user.id} AND revoked_at IS NULL AND expires_at>${Date.now()}`);
  if (!old || (await first(sql`SELECT id FROM oauth_consent WHERE reference_id=${id} LIMIT 1`)))
    throw errorResponse(409, "Token missing, expired, or managed through OAuth");
  const guard = sql`id=${id} AND owner_id=${auth.user.id} AND token_hash=${old.token_hash} AND revoked_at IS NULL AND expires_at>${Date.now()}`;
  const result = await atomicBatch([
    sql`DELETE FROM token_rotation_aliases WHERE token_id=${id} AND EXISTS(SELECT 1 FROM api_tokens WHERE ${guard})`,
    sql`INSERT INTO token_rotation_aliases SELECT token_hash,id,min(expires_at,${until}) FROM api_tokens WHERE ${guard}`,
    sql`UPDATE api_tokens SET token_hash=${hashSecret(token)},prefix=${secretPrefix(token)} WHERE ${guard} RETURNING id`,
  ]);
  if (!result[2].results.length) throw errorResponse(409, "Token changed; retry rotation");
  return { token, overlapUntil: Math.min(until, old.expires_at), expiresAt: old.expires_at };
}

export async function rotateWebhook(auth: RequestAuth, id: string) {
  const { authorize } = await import("./sql-helpers");
  const { rows } = await import("./platform-db");
  authorize(auth, "manage");
  if (auth.authSource !== "session") throw errorResponse(403, "Rotate secrets in the browser");
  const secret = createAgfsId("whsec"), until = Date.now() + 15 * 60000;
  const result = await rows(sql`UPDATE webhooks SET previous_secret=secret,previous_secret_until=${until},secret=${secret} WHERE id=${id} AND owner_id=${auth.user.id} RETURNING id`);
  if (!result.length) throw errorResponse(404, "Webhook not found");
  return { secret, overlapUntil: until };
}
