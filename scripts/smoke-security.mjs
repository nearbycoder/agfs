// Disposable local fixtures only. Covers HTTP security, boundaries, OAuth 2.1, SDK OAuth, and CIMD.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "../apps/web/node_modules/@modelcontextprotocol/client/dist/index.mjs";
import { AgfsClient } from "../packages/sdk/dist/index.js";
import { OAuthSession } from "../packages/sdk/dist/oauth.js";
import { ALICE_TOKEN, BASE, BOB_TOKEN, assertStatus, cookie, createHttp, dbHelpers, oauthApprove, oauthConsentUrl, sha256 } from "./smoke-helpers.mjs";

const { run: sqlRun, one: sqlOne } = dbHelpers(), aliceSession = cookie(), bobSession = cookie("bob");
const pkce = () => { const v = randomBytes(32).toString("base64url"); return { v, c: createHash("sha256").update(v).digest("base64url") }; };

// 1. Core HTTP security
{
  const { req, json, checks } = createHttp({ token: ALICE_TOKEN });
  const prefix = `/security-${Date.now()}`;
  await req("/api/v1/whoami", { token: null, status: 401 });
  await req("/api/v1/whoami");
  await req("/api/v1/tokens", { method: "DELETE", headers: { origin: "https://evil.example" }, status: 403 });
  for (const name of ["a_b", "axb", "a%b", "AB", "ab", "😀"]) await req("/api/v1/fs/mkdir", { body: { path: `${prefix}/${name}/child` } });
  await req("/api/v1/fs/delete", { body: { path: `${prefix}/a_b`, recursive: true } });
  await req(`/api/v1/fs/list?path=${encodeURIComponent(`${prefix}/axb`)}`);
  const html = '<script>document.body.dataset.executed="yes"</script>';
  const intent = await json("/api/v1/fs/upload-intents", { body: { path: `${prefix}/artifact.html`, contentType: "text/html", size: Buffer.byteLength(html) } });
  await assertStatus(await fetch(intent.url, { method: "PUT", headers: intent.headers, body: html }), 200, "PUT html");
  await assertStatus(await fetch(intent.url, { method: "PUT", headers: intent.headers, body: html }), 409, "PUT replay");
  await req(`/api/v1/fs/uploads/${intent.uploadId}/commit`, { token: BOB_TOKEN, body: { etag: "etag" }, status: 404 });
  await req(`/api/v1/fs/uploads/${intent.uploadId}/commit`, { body: { etag: "etag" } });
  await req(`/api/v1/fs/uploads/${intent.uploadId}/commit`, { body: { etag: "etag" }, status: 409 });
  const dl = await req(`/api/v1/fs/download?path=${encodeURIComponent(`${prefix}/artifact.html`)}`);
  assert(await dl.text() === html && dl.headers.get("cache-control") === "private, no-store");
  await req(`/api/v1/fs/download?path=${encodeURIComponent(`${prefix}/artifact.html`)}`, { token: BOB_TOKEN, status: 404 });
  const { share } = await json("/api/v1/shares", { body: { path: `${prefix}/artifact.html`, ttl: "15m" } });
  const sh = await assertStatus(await fetch(share.url), 200, "GET share");
  assert(/^attachment;/.test(sh.headers.get("content-disposition")) && /sandbox;/.test(sh.headers.get("content-security-policy")) && sh.headers.get("cache-control") === "private, no-store");
  await req(`/api/v1/shares/${share.id}`, { method: "DELETE" });
  await req(new URL(share.url).pathname, { token: null, status: 404 });
  const dev = await json("/api/v1/device/start", { token: null, body: { clientName: "local security smoke" } });
  await req("/api/v1/device/approve", { body: { userCode: dev.userCode, label: "local audit" } });
  await req("/api/v1/device/approve", { body: { userCode: dev.userCode, label: "duplicate" }, status: 400 });
  const ok = await json("/api/v1/device/poll", { token: null, body: { deviceCode: dev.deviceCode } });
  assert.equal(ok.status, "approved");
  await req("/api/v1/whoami", { token: ok.accessToken });
  assert.equal((await json("/api/v1/device/poll", { token: null, body: { deviceCode: dev.deviceCode } })).status, "expired");
  await req("/api/v1/fs/delete", { body: { path: prefix, recursive: true } });
  console.log(`Security HTTP smoke passed (${checks()} requests).`);
}

// 2. Security boundaries
{
  const { req, json, api, post, patch, checks } = createHttp({ session: aliceSession });
  const cred = (owner, issuer) => {
    const id = `tok_${randomUUID().replaceAll("-", "")}`, token = `agfs_audit_${randomUUID().replaceAll("-", "")}`;
    sqlRun("INSERT INTO api_tokens(id,owner_id,issued_by,label,token_hash,prefix,path_prefix,permissions,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)", id, owner, issuer, "Security regression", sha256(token), "agfs_audit", "/", '["read","write","manage"]', Date.now(), Date.now() + 3600000);
    return { id, token };
  };
  const ws = await post("/workspaces", { name: `Security boundary ${Date.now()}` }, { status: 201 });
  const own = cred(ws.id, "alice"), limited = cred("alice", "alice");
  sqlRun("UPDATE api_tokens SET path_prefix='/limited',permissions='[\"read\"]' WHERE id=?", limited.id);
  assert((await api("/workspaces")).workspaces.some((w) => w.id === ws.id));
  for (const token of [limited.token, own.token]) await req("/api/v1/platform/workspaces", { token, status: 403 });
  const invite = async () => {
    const i = await post("/invites", { email: "bob@example.test", role: "editor" }, { workspace: ws.id, status: 201 });
    await post("/invites/accept", { token: i.token }, { session: bobSession });
  };
  await invite();
  const member = cred(ws.id, "bob"), alias = `agfs_alias_${randomUUID().replaceAll("-", "")}`;
  sqlRun("INSERT INTO token_rotation_aliases(token_hash,token_id,expires_at) VALUES(?,?,?)", sha256(alias), member.id, Date.now() + 600000);
  for (const token of [member.token, alias]) await req("/api/v1/fs/list?path=/", { token });
  await patch("/members", { userId: "alice", role: null }, { workspace: ws.id, status: 409 });
  await req("/api/v1/fs/list?path=/", { token: own.token });
  await post("/ownership", { userId: "bob" }, { workspace: ws.id });
  await patch("/members", { userId: "bob", role: null }, { workspace: ws.id });
  assert(sqlOne("SELECT revoked_at FROM api_tokens WHERE id=?", member.id).revoked_at);
  for (const token of [member.token, alias]) await req("/api/v1/fs/list?path=/", { token, status: 401 });
  await invite();
  await post("/ownership/accept", {}, { workspace: ws.id, session: bobSession, status: 404 });
  for (const token of [member.token, alias]) await req("/api/v1/fs/list?path=/", { token, status: 401 });
  await req("/api/v1/platform/workspaces", { token: member.token, status: 401 });
  for (const token of [cred(ws.id, "bob").token, own.token]) await req("/api/v1/fs/list?path=/", { token });
  const count = () => sqlOne("SELECT count(*) AS n FROM idempotency").n, before = count();
  for (let n = 0; n < 3; n++)
    for (const type of ["Application/JSON; charset=utf-8", "text/plain"])
      await req("/api/v1/platform/runs", { body: { path: "/", name: "oversized", padding: "x".repeat(20000) }, headers: { "content-type": type, "idempotency-key": randomUUID() }, status: 413 });
  await req("/api/v1/platform/runs", { body: { path: "/" }, headers: { "content-type": "text/plain", "idempotency-key": randomUUID() }, status: 415 });
  await req("/api/v1/platform/runs", { body: null, headers: { "idempotency-key": randomUUID() }, status: 400 });
  assert.equal(count(), before);
  for (const p of ["/api/v1/%", "/api/v1/%FF", "/%E0%A4"]) {
    const r = await req(p, { status: 400 });
    assert(r.headers.get("x-content-type-options") === "nosniff" && (await r.json()).error === "Invalid request path");
  }
  const input = { name: "Bounded replay", path: "/" }, hdrs = { "content-type": "Application/JSON", "idempotency-key": randomUUID() };
  const first = await json("/api/v1/platform/runs", { body: input, headers: hdrs, status: 201 });
  const replay = await req("/api/v1/platform/runs", { body: input, headers: hdrs, status: 201 });
  assert.equal(replay.headers.get("idempotency-replayed"), "true"); assert.deepEqual(await replay.json(), first);
  console.log(`Security boundary smoke passed (${checks()} requests).`);
}

// 3. OAuth 2.1 DCR + PKCE + MCP + revocation
const discovery = await (await assertStatus(await fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`), 200)).json();
{
  const { req, json } = createHttp();
  assert.equal((await json("/.well-known/oauth-protected-resource/mcp")).resource, `${BASE}/mcp`);
  const client = await json(discovery.registration_endpoint, { body: { client_name: "Local MCP smoke", application_type: "native", redirect_uris: ["http://127.0.0.1:9876/callback"], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope: "openid profile offline_access agfs:read agfs:write" }, status: 201 });
  const { v, c } = pkce(), query = new URLSearchParams({ client_id: client.client_id, redirect_uri: client.redirect_uris[0], response_type: "code", scope: "openid profile offline_access agfs:read agfs:write", state: "local-test-state", code_challenge: c, code_challenge_method: "S256", resource: `${BASE}/mcp` });
  const consentUrl = await oauthConsentUrl(`${discovery.authorization_endpoint}?${query}`, aliceSession);
  assert.equal(consentUrl.pathname, "/oauth/consent");
  const signedQuery = consentUrl.search.slice(1), body = { accept: true, oauthQuery: signedQuery, workspace: "personal", path: "/oauth-test", permissions: ["read"] };
  await req("/api/v1/platform/oauth/consent", { session: aliceSession, body: { ...body, oauthQuery: signedQuery.replace("local-test-state", "tampered-state") }, status: 400 });
  const cb = new URL((await json("/api/v1/platform/oauth/consent", { session: aliceSession, body })).url), code = cb.searchParams.get("code");
  assert(cb.searchParams.get("state") === "local-test-state" && code);
  const tokenBody = new URLSearchParams({ grant_type: "authorization_code", client_id: client.client_id, redirect_uri: client.redirect_uris[0], code, code_verifier: v, resource: `${BASE}/mcp` });
  const form = (rawBody) => json(discovery.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, rawBody });
  const tok = await form(tokenBody);
  assert(tok.access_token && tok.refresh_token && !tok.scope.includes("agfs:write"));
  await req("/api/v1/fs/mkdir", { token: ALICE_TOKEN, body: { path: "/oauth-test" } });
  await req("/api/v1/fs/list?path=/oauth-test", { token: tok.access_token });
  await req("/api/v1/fs/list?path=/", { token: tok.access_token, status: 403 });
  await req("/api/v1/fs/mkdir", { token: tok.access_token, body: { path: "/oauth-test/no" }, status: 403 });
  const ref = await form(new URLSearchParams({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: tok.refresh_token, resource: `${BASE}/mcp` }));
  await req("/api/v1/fs/list?path=/oauth-test", { token: ref.access_token });
  const mcp = new Client({ name: "oauth-smoke", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  const tx = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${ref.access_token}` } } });
  await mcp.connect(tx);
  assert(tx.sessionId === undefined && (await mcp.listTools()).tools.some((t) => t.name === "draft_create") && !(await mcp.callTool({ name: "fs_list", arguments: { path: "/oauth-test" } })).isError);
  await mcp.close();
  sqlRun("UPDATE api_tokens SET revoked_at=? WHERE id=?", Date.now(), JSON.parse(Buffer.from(ref.access_token.split(".")[1], "base64url")).agfs_grant);
  await req("/api/v1/fs/list?path=/oauth-test", { token: ref.access_token, status: 401 });
  await req(discovery.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, rawBody: tokenBody, status: 400 });
  console.log("OAuth 2.1 + MCP + revocation smoke passed.");
}

// 4. TS & Python SDK browser loopback OAuth
{
  const approve = async (u) => { await fetch(await oauthApprove(u, aliceSession)); };
  const oauth = await OAuthSession.login({ baseUrl: BASE, onAuthorizationUrl: approve });
  assert((await new AgfsClient({ baseUrl: BASE, token: oauth.token }).whoami()).user);
  const py = spawn("python3", ["-u", "-c", `from agfs_sdk.oauth import OAuthSession\nfrom agfs_sdk import AgfsClient\ns=OAuthSession.login(lambda u: print(u,flush=True),base_url='${BASE}')\nassert AgfsClient(s.token,base_url='${BASE}').json('/whoami')['user']\nprint('Python OAuth passed',flush=True)`],
    { env: { ...process.env, PYTHONPATH: "packages/python-sdk" }, stdio: ["ignore", "pipe", "inherit"] });
  let pending = "", approval;
  py.stdout.on("data", (chunk) => {
    pending += chunk;
    for (let i; (i = pending.indexOf("\n")) >= 0;) {
      const line = pending.slice(0, i); pending = pending.slice(i + 1);
      if (line.startsWith(BASE)) approval = approve(line).catch((e) => { py.kill(); throw e; }); else console.log(line);
    }
  });
  await new Promise((res, rej) => { py.on("error", rej); py.on("exit", (c) => (c === 0 ? res() : rej(new Error("Python OAuth failed")))); });
  await approval;
  console.log("SDK TS + Python OAuth loopback smoke passed.");
}

// 5. CIMD discovery, consent, token exchange, and authenticated API check
{
  const clientId = "https://client.example.com/client.json", redirect = "http://127.0.0.1:9876/callback", { v, c } = pkce(), state = randomBytes(16).toString("hex");
  assert(discovery.client_id_metadata_document_supported === true && sqlOne("SELECT count(*) AS n FROM oauth_client WHERE client_id=?", clientId).n === 0);
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: "code", scope: "openid offline_access agfs:read", resource: `${BASE}/mcp`, state, code_challenge: c, code_challenge_method: "S256" });
  const cb = new URL(await oauthApprove(`${discovery.authorization_endpoint}?${query}`, aliceSession));
  assert(cb.searchParams.get("state") === state && cb.searchParams.get("code"));
  const ex = await assertStatus(await fetch(discovery.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, redirect_uri: redirect, code: cb.searchParams.get("code"), code_verifier: v, resource: `${BASE}/mcp` }) }), 200, "CIMD exchange");
  const who = await assertStatus(await fetch(`${BASE}/api/v1/whoami`, { headers: { authorization: `Bearer ${(await ex.json()).access_token}` } }), 200, "CIMD whoami");
  await who.body?.cancel();
  console.log("CIMD smoke passed.");
}
