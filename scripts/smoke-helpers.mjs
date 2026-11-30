// Shared local-only helpers for integration smoke suites. Never target production.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const BASE = "http://localhost:8787";
export const ALICE_TOKEN = "agfs_local_test_alice";
export const BOB_TOKEN = "agfs_local_test_bob";
export const SIGNING_SECRET = "local-audit-only-secret-at-least-32-characters";
export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

let cachedDb;
export function openDb() {
  if (cachedDb) return cachedDb;
  const dir = `${process.env.AGFS_TEST_STATE ?? "/tmp/agfs-audit-state"}/v3/d1/miniflare-D1DatabaseObject`;
  cachedDb = new DatabaseSync(`${dir}/${readdirSync(dir).find((n) => n.endsWith(".sqlite") && n !== "metadata.sqlite")}`);
  cachedDb.exec("PRAGMA busy_timeout=5000");
  return cachedDb;
}
export const dbHelpers = (db = openDb()) => ({
  db,
  run: (q, ...a) => db.prepare(q).run(...a),
  one: (q, ...a) => db.prepare(q).get(...a),
  all: (q, ...a) => db.prepare(q).all(...a),
});

export function cookie(user = "alice", db = openDb()) {
  const at = Date.now(), token = `platform-local-session-${user}`;
  db.prepare("INSERT OR REPLACE INTO session(id,token,user_id,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?)").run(token, token, user, at + 86400000, at, at);
  return `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", SIGNING_SECRET).update(token).digest("base64")}`)}`;
}

export async function assertStatus(res, expected, label = res.url) {
  assert.equal(res.status, expected, `${label}: expected ${expected}, got ${res.status}: ${await res.clone().text()}`);
  return res;
}

export function createHttp(defaults = {}) {
  let count = 0;
  async function req(path, opts = {}) {
    const base = opts.base ?? defaults.base ?? BASE, url = path.startsWith("http") ? path : base + path;
    const hasBody = opts.body !== undefined || opts.rawBody !== undefined;
    const method = opts.method ?? (hasBody ? "POST" : "GET");
    const token = "token" in opts ? opts.token : ("session" in opts ? null : defaults.token);
    const session = "session" in opts ? opts.session : (token ? null : defaults.session);
    const headers = {
      ...(token ? { authorization: `Bearer ${token}` } : session ? { cookie: session } : {}),
      ...(opts.workspace ? { "x-agfs-workspace": opts.workspace } : {}),
      ...(hasBody ? { "content-type": "application/json", ...(session ? { origin: base } : {}) } : session && method !== "GET" ? { origin: base } : {}),
      ...opts.headers,
    };
    const res = await fetch(url, { method, headers, redirect: opts.redirect ?? "manual", body: opts.rawBody !== undefined ? opts.rawBody : opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    await assertStatus(res, opts.status ?? 200, `${method} ${path}`);
    count++;
    return res;
  }
  const json = async (path, opts) => (await req(path, opts)).json();
  const api = (path, opts) => json(`/api/v1/platform${path}`, opts);
  const put = (path, body, opts) => api(path, { ...opts, method: "PUT", body });
  const post = (path, body, opts) => api(path, { ...opts, method: "POST", body });
  const patch = (path, body, opts) => api(path, { ...opts, method: "PATCH", body });
  const del = (path, body, opts) => api(path, { ...opts, method: "DELETE", ...(body === undefined ? {} : { body }) });
  async function write(path, text, opts = {}) {
    const { ifMatch, ...rest } = opts;
    const intent = await json("/api/v1/fs/upload-intents", { ...rest, body: { path, contentType: "text/plain", size: Buffer.byteLength(text), ...("ifMatch" in opts ? { ifMatch } : {}) } });
    await assertStatus(await fetch(intent.url, { method: "PUT", headers: intent.headers, body: text }), 200, `PUT ${path}`);
    count++;
    return (await json(`/api/v1/fs/uploads/${intent.uploadId}/commit`, { ...rest, body: { etag: "uploaded" } })).entry;
  }
  return { req, json, api, post, put, patch, del, write, checks: () => count };
}

export async function oauthConsentUrl(url, session) {
  const res = await assertStatus(await fetch(url, { headers: { cookie: session, accept: "text/html", "sec-fetch-mode": "navigate" }, redirect: "manual" }), 200, `authorize ${url}`);
  return new URL((await res.json()).url, BASE);
}

export async function oauthApprove(url, session, { path = "/", permissions = ["read"], workspace = "personal" } = {}) {
  const consent = await oauthConsentUrl(url, session);
  const res = await assertStatus(await fetch(`${BASE}/api/v1/platform/oauth/consent`, {
    method: "POST", headers: { cookie: session, origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ accept: true, oauthQuery: consent.search.slice(1), workspace, path, permissions }),
  }), 200, "oauth consent");
  return (await res.json()).url;
}

export const runCli = (args, { baseUrl = BASE, token = ALICE_TOKEN, env = {}, timeout = 120000 } = {}) =>
  execFileSync(process.execPath, ["packages/cli/dist/index.js", ...args], { encoding: "utf8", timeout, env: { ...process.env, AGFS_BASE_URL: baseUrl, AGFS_TOKEN: token, ...env } });
