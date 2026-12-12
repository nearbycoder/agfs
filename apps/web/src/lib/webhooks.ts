import { sql } from "drizzle-orm";
import { createAgfsId, normalizeAgfsPath } from "@agfs/db";
import type { RequestAuth } from "./authz";
import { errorResponse } from "./http";
import { first, rows } from "./platform-db";
import { authorize, bytesToHex, forEachConcurrent } from "./sql-helpers";

const HOSTNAME_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const IPV4_RE = /^\d+(\.\d+)*$/;
const PRIVATE_DOMAIN_RE = /(?:^|\.)(localhost|local|internal|invalid|test|example)$/i;

export function webhookUrl(input: string) {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || (url.port && url.port !== "443")
    || !HOSTNAME_RE.test(url.hostname) || IPV4_RE.test(url.hostname)
    || PRIVATE_DOMAIN_RE.test(url.hostname))
    throw errorResponse(400, "Use a public HTTPS webhook URL on port 443");
  return url.toString();
}

const enc = new TextEncoder();
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();
function getHmacKey(secret: string): Promise<CryptoKey> {
  let cached = hmacKeyCache.get(secret);
  if (!cached) {
    if (hmacKeyCache.size >= 64) hmacKeyCache.clear();
    cached = crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    hmacKeyCache.set(secret, cached);
  }
  return cached;
}

export async function webhookSignature(secret: string, timestamp: string, payload: string) {
  const key = await getHmacKey(secret);
  const digest = await crypto.subtle.sign("HMAC", key, enc.encode(timestamp + "." + payload));
  return bytesToHex(new Uint8Array(digest));
}

export async function createWebhook(auth: RequestAuth, input: { url: string; path: string; events: string[] }) {
  authorize(auth, "manage");
  const path = normalizeAgfsPath(input.path), url = webhookUrl(input.url), secret = createAgfsId("whsec"), id = createAgfsId("wh");
  const inserted = await rows(sql`INSERT INTO webhooks(id,owner_id,url,path_prefix,events,secret,created_at) SELECT ${id},${auth.user.id},${url},${path},${JSON.stringify(input.events)},${secret},${Date.now()} WHERE (SELECT count(*) FROM webhooks WHERE owner_id=${auth.user.id})<10 RETURNING id`);
  if (!inserted.length) throw errorResponse(409, "Workspace webhook limit reached");
  return { id, secret, url };
}

export async function listWebhooks(auth: RequestAuth) {
  authorize(auth, "manage");
  return rows(sql`SELECT id,url,path_prefix,events,enabled,created_at,last_used_at,previous_secret_until FROM webhooks WHERE owner_id=${auth.user.id} ORDER BY created_at DESC`);
}

export async function webhookDeliveries(auth: RequestAuth, id: string) {
  authorize(auth, "manage");
  return rows(sql`SELECT d.id,d.event_id,d.attempts,d.status,d.last_status,d.last_error,d.created_at,d.next_attempt FROM webhook_deliveries d JOIN webhooks w ON w.id=d.webhook_id WHERE w.id=${id} AND w.owner_id=${auth.user.id} ORDER BY d.created_at DESC LIMIT 100`);
}

export async function setWebhook(auth: RequestAuth, id: string, enabled: boolean) {
  authorize(auth, "manage");
  await rows(sql`UPDATE webhooks SET enabled=${enabled ? 1 : 0} WHERE id=${id} AND owner_id=${auth.user.id}`);
  return { ok: true };
}

export async function deliverWebhooks(id?: string, generation?: number) {
  const at = Date.now();
  const pending = await rows(sql`SELECT d.id,r.generation FROM webhook_deliveries d JOIN webhooks w ON w.id=d.webhook_id JOIN resource_work r ON r.kind='webhook' AND r.id=d.id
    WHERE ${id ? sql`d.id=${id}` : sql`true`} AND d.status IN ('pending','sending') AND d.next_attempt<=${at} AND w.enabled=1 AND (${generation ?? null} IS NULL OR r.generation=${generation ?? null})
      AND NOT EXISTS(SELECT 1 FROM resource_policies p WHERE p.owner_id=w.owner_id AND p.webhooks_paused=1) ORDER BY d.next_attempt LIMIT 20`);
  await forEachConcurrent(pending, 3, async (item) => {
    const claimed = await first(sql`UPDATE webhook_deliveries SET status='sending',attempts=attempts+1,next_attempt=${Date.now() + 60000}
      WHERE id=${item.id} AND status IN ('pending','sending') AND next_attempt<=${at} AND EXISTS(SELECT 1 FROM resource_work WHERE kind='webhook' AND id=${item.id} AND generation=${item.generation})
        AND NOT EXISTS(SELECT 1 FROM webhooks w JOIN resource_policies p ON p.owner_id=w.owner_id WHERE w.id=webhook_deliveries.webhook_id AND p.webhooks_paused=1) RETURNING *`);
    if (!claimed) return;
    const hook = await first(sql`SELECT * FROM webhooks WHERE id=${claimed.webhook_id} AND enabled=1 AND EXISTS(SELECT 1 FROM resource_work WHERE kind='webhook' AND id=${item.id} AND generation=${item.generation}) AND NOT EXISTS(SELECT 1 FROM resource_policies p WHERE p.owner_id=webhooks.owner_id AND p.webhooks_paused=1)`);
    if (!hook) return;
    let status: number | null = null, error: string | null = null;
    try {
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await webhookSignature(hook.secret, ts, claimed.payload);
      const oldSig = hook.previous_secret && hook.previous_secret_until > Date.now() ? await webhookSignature(hook.previous_secret, ts, claimed.payload) : null;
      const response = await fetch(webhookUrl(hook.url), {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(10000),
        headers: { "content-type": "application/json", "x-agfs-event-id": claimed.event_id, "x-agfs-timestamp": ts, "x-agfs-signature": "v1=" + sig + (oldSig ? ",v1=" + oldSig : "") },
        body: claimed.payload,
      });
      try {
        await rows(sql`UPDATE webhooks SET last_used_at=${Date.now()} WHERE id=${hook.id}`);
        status = response.status;
        if (!response.ok) error = "Endpoint returned HTTP " + status;
      } finally { await response.body?.cancel(); }
    } catch { error = "Delivery failed or timed out"; }
    await rows(sql`UPDATE webhook_deliveries SET status=${!error ? "delivered" : claimed.attempts >= 8 ? "failed" : "pending"},last_status=${status},last_error=${error},next_attempt=${Date.now() + Math.min(86400000, 60000 * 2 ** claimed.attempts)} WHERE id=${item.id} AND status='sending' AND attempts=${claimed.attempts} AND EXISTS(SELECT 1 FROM resource_work WHERE kind='webhook' AND id=${item.id} AND generation=${item.generation})`);
  });
  return pending.length;
}

export async function retryWebhook(auth: RequestAuth, id: string) {
  authorize(auth, "manage");
  const item = await first(sql`UPDATE webhook_deliveries SET status='pending',attempts=0,next_attempt=${Date.now()} WHERE id=${id} AND status='failed' AND webhook_id IN (SELECT id FROM webhooks WHERE owner_id=${auth.user.id} AND enabled=1) RETURNING id`);
  if (!item) throw errorResponse(409, "Delivery missing, still pending, or webhook disabled");
  return { ok: true };
}
