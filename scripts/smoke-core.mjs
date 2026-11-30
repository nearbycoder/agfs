// Disposable local fixtures only. Covers core features/MCP, platform, CLI sync, and reliability/backup.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { Client, StreamableHTTPClientTransport } from "../apps/web/node_modules/@modelcontextprotocol/client/dist/index.mjs";
import { AgfsClient } from "../packages/sdk/dist/index.js";
import { ALICE_TOKEN, BASE, BOB_TOKEN, assertStatus, cookie, createHttp, dbHelpers, runCli, sha256 } from "./smoke-helpers.mjs";

const { db, run: sqlRun, one: sqlOne } = dbHelpers(), alice = cookie(), bob = cookie("bob");
const aliceClient = new AgfsClient({ token: ALICE_TOKEN, baseUrl: BASE });

// 1. Core features, resumable multipart, preview isolation, and MCP (legacy + 2026-07-28)
{
  const { req, json, write, checks } = createHttp({ token: ALICE_TOKEN });
  const root = `/features-${Date.now()}`;
  await write(`${root}/file.txt`, "original");
  const scoped = await json("/api/v1/tokens", { body: { label: "Local reader", pathPrefix: root, permissions: ["read"] } });
  assert(scoped.record.expiresAt);
  await req(`/api/v1/fs/list?path=${root}`, { token: scoped.token });
  for (const p of ["/", `${root}-outside`]) await req(`/api/v1/fs/list?path=${p}`, { token: scoped.token, status: 403 });
  await req("/api/v1/fs/mkdir", { token: scoped.token, body: { path: `${root}/forbidden` }, status: 403 });
  await req("/api/v1/tokens", { token: scoped.token, body: { label: "Escalate", permissions: ["manage"] }, status: 403 });
  await req("/api/v1/shares", { token: scoped.token, body: { path: `${root}/file.txt`, ttl: "15m" }, status: 403 });
  await req("/api/v1/tokens", { body: { label: "Too long", ttl: "91d" }, status: 400 });
  const mover = await json("/api/v1/tokens", { body: { label: "Local mover", pathPrefix: root, permissions: ["read", "write", "delete"] } });
  await req("/api/v1/fs/mkdir", { body: { path: `${root}/move_from/nested` } });
  await req("/api/v1/fs/move", { token: mover.token, body: { from: `${root}/move_from`, to: `${root}-outside` }, status: 403 });
  await req("/api/v1/fs/move", { token: mover.token, body: { from: `${root}/move_from`, to: `${root}/$&` } });
  await req(`/api/v1/fs/list?path=${encodeURIComponent(`${root}/$&/nested`)}`, { token: mover.token });
  await req(`/api/v1/tokens/${mover.record.id}`, { method: "DELETE" });
  const share = await json("/api/v1/shares", { body: { path: `${root}/file.txt`, ttl: "15m" } });
  await write(`${root}/file.txt`, "replacement");
  const history = await json(`/api/v1/recovery?reason=version&path=${root}`); assert.equal(history.items.length, 1);
  await req("/api/v1/recovery/restore", { body: { id: history.items[0].id }, status: 409 });
  await req("/api/v1/recovery/restore", { token: BOB_TOKEN, body: { id: history.items[0].id, path: `${root}/stolen` }, status: 404 });
  await req("/api/v1/recovery/restore", { body: { id: history.items[0].id, path: `${root}/restored.txt` } });
  assert.equal(await (await req(`/api/v1/fs/download?path=${root}/restored.txt`)).text(), "original");
  const pv = await assertStatus(await fetch((await json("/api/v1/fs/preview", { body: { path: `${root}/file.txt`, ttl: "15m" } })).url), 200, "preview");
  assert(/sandbox/.test(pv.headers.get("content-security-policy")) && await pv.text() === "replacement");
  await assertStatus(await fetch(`${pv.url}tampered`), 403, "tampered preview");
  await req("/api/v1/fs/delete", { body: { path: root, recursive: true } });
  await req(new URL(share.share.url).pathname, { status: 404 });
  const folder = (await json(`/api/v1/recovery?reason=trash&path=${root}`)).items.find((i) => i.path === root); assert(folder);
  await req("/api/v1/recovery/restore", { body: { id: folder.id, path: `${root}-restored` } });
  assert.equal(await (await req(`/api/v1/fs/download?path=${root}-restored/file.txt`)).text(), "replacement");
  const partSize = 8 * 1024 * 1024, bytes = Buffer.alloc(partSize + 137, 97);
  const input = { path: `${root}/large.bin`, contentType: "application/octet-stream", size: bytes.length, fingerprint: "local-smoke" };
  const upload = await json("/api/v1/fs/resumable", { body: input });
  const putPart = async (n, body) => assertStatus(await fetch(`${BASE}/api/v1/fs/resumable/${upload.uploadId}/parts/${n}`, { method: "PUT", headers: { authorization: `Bearer ${ALICE_TOKEN}` }, body }), 200, `part ${n}`);
  await putPart(1, bytes.subarray(0, partSize));
  const resumed = await json("/api/v1/fs/resumable", { body: input });
  assert(resumed.uploadId === upload.uploadId && resumed.parts.length === 1 && resumed.parts[0].digest === sha256(bytes.subarray(0, partSize)));
  await req(`/api/v1/fs/resumable/${upload.uploadId}`, { token: BOB_TOKEN, status: 404 });
  await req(`/api/v1/fs/resumable/${upload.uploadId}/complete`, { body: {}, status: 409 });
  await putPart(2, bytes.subarray(partSize));
  await req(`/api/v1/fs/resumable/${upload.uploadId}/complete`, { body: {} });
  await req(`/api/v1/fs/resumable/${upload.uploadId}/complete`, { body: {} });
  assert.deepEqual(Buffer.from(await (await req(`/api/v1/fs/download?path=${root}/large.bin`)).arrayBuffer()), bytes);
  for (const mode of ["legacy", { pin: "2026-07-28" }]) {
    const c = new Client({ name: "agfs-smoke", version: "1" }, { versionNegotiation: { mode } });
    const t = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${ALICE_TOKEN}` } } });
    await c.connect(t); assert.equal(t.sessionId, undefined);
    assert((await c.listTools()).tools.some((x) => x.name === "fs_write"));
    assert(!(await c.callTool({ name: "fs_write", arguments: { path: `${root}/mcp.txt`, text: "MCP content" } })).isError);
    assert.match((await c.callTool({ name: "fs_read", arguments: { path: `${root}/mcp.txt` } })).content[0].text, /MCP content/);
    await c.close();
  }
  const rest = new Client({ name: "restricted", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await rest.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${scoped.token}` } } }));
  assert.equal((await rest.callTool({ name: "fs_write", arguments: { path: `${root}/forbidden.txt`, text: "no" } })).isError, true);
  await rest.close();
  assert((await json("/api/v1/activity")).events.some((e) => e.action === "upload.commit" && e.tokenId));
  await req(`/api/v1/tokens/${scoped.record.id}`, { method: "DELETE" });
  await req(`/api/v1/fs/list?path=${root}`, { token: scoped.token, status: 401 });
  console.log(`Core features & MCP smoke passed (${checks()} requests).`);
}

// 2. Collaborative platform
{
  const { req, json, api, post, put, patch, write, checks } = createHttp({ session: alice });
  const root = `/platform-${Date.now()}`;
  await req("/api/v1/whoami");
  const ws = await post("/workspaces", { name: `Platform smoke ${Date.now()}` }, { status: 201 });
  await req("/api/v1/fs/list", { workspace: ws.id, session: bob, status: 403 });
  const invite = await post("/invites", { email: "bob@example.test", role: "viewer" }, { workspace: ws.id, status: 201 });
  await post("/invites/accept", { token: invite.token }, { status: 404 });
  await post("/invites/accept", { token: invite.token }, { session: bob });
  await post("/invites/accept", { token: invite.token }, { session: bob, status: 404 });
  await write(`${root}/one.txt`, "searchable nebula", { workspace: ws.id, ifMatch: null });
  await req(`/api/v1/fs/list?path=${root}`, { workspace: ws.id, session: bob });
  await req("/api/v1/fs/mkdir", { workspace: ws.id, session: bob, body: { path: `${root}/forbidden` }, status: 403 });
  const tok = await json("/api/v1/tokens", { workspace: ws.id, body: { label: "Scoped agent", pathPrefix: root, permissions: ["read", "write", "delete"] } });
  await req(`/api/v1/fs/list?path=${root}`, { token: tok.token });
  await req("/api/v1/fs/list?path=/", { token: tok.token, status: 403 });
  await req(`/api/v1/fs/list?path=${root}`, { token: tok.token, workspace: "personal", status: 403 });
  const cur = (await json(`/api/v1/fs/list?path=${root}`, { token: tok.token })).entries[0];
  await write(`${root}/one.txt`, "changed", { token: tok.token, ifMatch: cur.etag });
  await req("/api/v1/fs/upload-intents", { token: tok.token, body: { path: `${root}/one.txt`, size: 3, contentType: "text/plain", ifMatch: cur.etag }, status: 409 });
  const file = await write(`${root}/race.txt`, "base", { token: tok.token, ifMatch: null });
  const intents = await Promise.all([1, 2].map(() => json("/api/v1/fs/upload-intents", { token: tok.token, body: { path: file.path, size: 3, contentType: "text/plain", ifMatch: file.etag } })));
  for (const i of intents) await assertStatus(await fetch(i.url, { method: "PUT", headers: i.headers, body: "new" }), 200, "race PUT");
  const race = await Promise.all(intents.map((i) => fetch(`${BASE}/api/v1/fs/uploads/${i.uploadId}/commit`, { method: "POST", headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json" }, body: '{"etag":"uploaded"}' })));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
  await put("/tags", { path: `${root}/race.txt`, tags: ["approved", "release"] }, { token: tok.token });
  await write(`${root}/indexed.txt`, "quasar constellation", { token: tok.token, ifMatch: null });
  sqlRun("DELETE FROM index_jobs WHERE entry_id NOT IN (SELECT id FROM entries WHERE owner_id=?)", ws.id);
  db.exec("UPDATE webhooks SET enabled=0");
  await assertStatus(await fetch(`${BASE}/cdn-cgi/local/scheduled`), 200, "scheduled");
  assert((await api("/search?q=quasar", { token: tok.token })).results.some((f) => f.path.endsWith("indexed.txt")));
  assert((await api("/search?tag=approved", { token: tok.token })).results.some((f) => f.path.endsWith("race.txt")));
  assert.equal((await api("/search?q=quasar", { session: bob })).results.length, 0);
  const run = await post("/runs", { name: "Build", path: root, inputs: [`${root}/indexed.txt`], metadata: { revision: "abc123" } }, { token: tok.token, status: 201 });
  const done = await post(`/runs/${run.id}/complete`, {}, { token: tok.token });
  assert(done.manifest.artifacts.length >= 3 && done.manifest.inputs.length === 1);
  await api(`/runs/${run.id}`, { session: bob, status: 404 });
  const draft = await post("/drafts", { name: "Proposed edit", path: root }, { token: tok.token, status: 201 });
  await put(`/drafts/${draft.id}/changes`, { path: `${root}/indexed.txt`, operation: "write", content: "reviewed quasar" }, { token: tok.token });
  await post(`/drafts/${draft.id}/review`, { accept: true }, { token: tok.token, status: 403 });
  await post(`/drafts/${draft.id}/apply`, {}, { token: tok.token, status: 409 });
  await post(`/drafts/${draft.id}/review`, { accept: true }, { workspace: ws.id });
  await put(`/drafts/${draft.id}/changes`, { path: `${root}/indexed.txt`, operation: "write", content: "bypass approval" }, { token: tok.token, status: 409 });
  await post(`/drafts/${draft.id}/apply`, {}, { token: tok.token });
  assert.equal(await (await req(`/api/v1/fs/download?path=${root}/indexed.txt`, { token: tok.token })).text(), "reviewed quasar");
  const conflict = await post("/drafts", { name: "Conflicting edit", path: root }, { token: tok.token, status: 201 });
  for (const name of ["indexed.txt", "one.txt"]) await put(`/drafts/${conflict.id}/changes`, { path: `${root}/${name}`, operation: "write", content: "should not apply" }, { token: tok.token });
  await post(`/drafts/${conflict.id}/review`, { accept: true }, { workspace: ws.id });
  await write(`${root}/one.txt`, "independent edit", { token: tok.token });
  await post(`/drafts/${conflict.id}/apply`, {}, { token: tok.token, status: 409 });
  assert.equal(await (await req(`/api/v1/fs/download?path=${root}/indexed.txt`, { token: tok.token })).text(), "reviewed quasar");
  for (const url of ["http://example.com", "https://127.0.0.1", "https://[::1]", "https://service.internal"])
    await post("/webhooks", { url, path: root, events: ["*"] }, { workspace: ws.id, status: 400 });
  const hook = await post("/webhooks", { url: "https://hooks.agfs.dev/test", path: root, events: ["upload.commit"] }, { workspace: ws.id, status: 201 });
  assert(hook.secret);
  await write(`${root}/event.txt`, "webhook event", { token: tok.token });
  assert.equal((await api(`/webhooks/${hook.id}/deliveries`, { workspace: ws.id })).deliveries.length, 1);
  await patch(`/webhooks/${hook.id}`, { enabled: false }, { workspace: ws.id });
  await api(`/webhooks/${hook.id}/deliveries`, { session: bob });
  const usage = (await api("/budgets", { workspace: ws.id })).agents.find((t) => t.id === tok.record.id);
  assert(usage.operations > 0 && usage.upload_bytes > 0 && usage.storage_bytes > 0);
  const setB = (b) => put(`/budgets/${tok.record.id}`, { paused: false, storageLimit: null, uploadLimit: null, operationLimit: null, ...b }, { workspace: ws.id });
  await setB({ operationLimit: usage.operations + 1 });
  await req(`/api/v1/fs/list?path=${root}`, { token: tok.token });
  await req(`/api/v1/fs/list?path=${root}`, { token: tok.token, status: 429 });
  await setB({ paused: true }); await req(`/api/v1/fs/list?path=${root}`, { token: tok.token, status: 401 });
  await setB({ uploadLimit: 0 }); await req("/api/v1/fs/upload-intents", { token: tok.token, body: { path: `${root}/budget`, size: 1, contentType: "text/plain" }, status: 409 });
  await patch("/members", { userId: "bob", role: null }, { workspace: ws.id });
  await req(`/api/v1/fs/list?path=${root}`, { workspace: ws.id, session: bob, status: 403 });
  await patch("/members", { userId: "alice", role: null }, { workspace: ws.id, status: 409 });
  await patch("/workspace", { name: ws.name, paused: true, storageLimit: 1073741824 }, { workspace: ws.id });
  await req("/api/v1/fs/mkdir", { workspace: ws.id, body: { path: "/paused" }, status: 403 });
  await req(`/api/v1/fs/list?path=${root}`, { workspace: ws.id });
  console.log(`Platform smoke passed (${checks()} requests).`);
}

// 3. CLI sync, conflict resolution, unlock, and symlink refusal
{
  const local = await mkdtemp("/tmp/agfs-sync-smoke-"), remote = `/sync-${Date.now()}`;
  const sync = (...a) => runCli(["sync", local, remote, ...a]);
  try {
    await aliceClient.mkdir(remote);
    await writeFile(`${local}/local.txt`, "first"); await writeFile(`${local}/.env`, "never upload");
    assert(sync("--dry-run").includes("upload") && (await aliceClient.list(remote)).entries.length === 0);
    sync();
    assert(await aliceClient.readText(`${remote}/local.txt`) === "first" && !(await aliceClient.list(remote)).entries.some((e) => e.name === ".env"));
    await aliceClient.upload(`${remote}/remote.txt`, new Blob(["from remote"]), { ifMatch: null });
    sync(); assert.equal(await readFile(`${local}/remote.txt`, "utf8"), "from remote");
    await writeFile(`${local}/local.txt`, "second"); sync(); assert.equal(await aliceClient.readText(`${remote}/local.txt`), "second");
    await writeFile(`${local}/local.txt`, "local conflict"); await aliceClient.upload(`${remote}/local.txt`, new Blob(["remote conflict"]));
    assert.throws(() => sync(), /Sync found conflicts/);
    assert(await readFile(`${local}/local.txt`, "utf8") === "local conflict" && await aliceClient.readText(`${remote}/local.txt`) === "remote conflict");
    await writeFile(`${local}/local.txt`, "second"); sync(); assert.equal(await readFile(`${local}/local.txt`, "utf8"), "remote conflict");
    await unlink(`${local}/remote.txt`); sync(); assert.equal(await aliceClient.readText(`${remote}/remote.txt`), "from remote");
    sync("--delete"); assert(!(await aliceClient.list(remote)).entries.some((e) => e.name === "remote.txt"));
    for (const choice of ["local", "remote", "both"]) {
      await writeFile(`${local}/local.txt`, `chosen local ${choice}`);
      await aliceClient.upload(`${remote}/local.txt`, new Blob([`chosen remote ${choice}`]));
      sync("--resolve", choice, "--file", "local.txt");
      const exp = choice === "remote" ? `chosen remote ${choice}` : `chosen local ${choice}`;
      assert(await readFile(`${local}/local.txt`, "utf8") === exp && await aliceClient.readText(`${remote}/local.txt`) === exp);
      if (choice === "both") assert((await Promise.all((await readdir(local)).filter((f) => !f.startsWith(".")).map((f) => readFile(`${local}/${f}`, "utf8")))).includes("chosen remote both"));
    }
    const unlock = () => runCli(["sync-unlock", local]);
    await writeFile(`${local}/.agfs-sync.lock`, JSON.stringify({ host: hostname(), pid: process.pid }));
    assert.throws(unlock, /still running/); await access(`${local}/.agfs-sync.lock`);
    await writeFile(`${local}/.agfs-sync.lock`, JSON.stringify({ host: hostname(), pid: 2147483647 }));
    unlock(); await assert.rejects(access(`${local}/.agfs-sync.lock`));
    await symlink("/tmp", `${local}/unsafe`); assert.throws(() => sync(), /refuses symlinks/);
    console.log("Sync + SDK smoke passed.");
  } finally { await rm(local, { recursive: true, force: true }); await aliceClient.remove(remote, true); }
}

// 4. Reliability & portable backup
{
  const { req, json, api, post, put, del, checks } = createHttp({ session: alice });
  const root = `/reliability-${Date.now()}`, dir = await mkdtemp("/tmp/agfs-backup-check-");
  try {
    await aliceClient.mkdir(root);
    await aliceClient.upload(`${root}/file.txt`, new Blob(["first"]), { ifMatch: null });
    const cp = await api(`/changes?path=${root}`), snap = await post("/snapshots", { name: "Recovery check", path: root, days: 1 }, { status: 201 });
    await api(`/snapshots/${snap.id}/manifest`, { session: bob, status: 404 });
    await aliceClient.upload(`${root}/file.txt`, new Blob(["second"]));
    assert((await api(`/changes?path=${root}&since=${cp.checkpoint}`)).changes.some((c) => c.path === `${root}/file.txt`));
    await post(`/snapshots/${snap.id}/restore`, {}); assert.equal(await aliceClient.readText(`${root}/file.txt`), "first");
    const hdrs = { "idempotency-key": `create-draft-${Date.now()}` }, body = { name: "Retry safe", path: root };
    const first = await post("/drafts", body, { headers: hdrs, status: 201 });
    assert.equal((await post("/drafts", body, { headers: hdrs, status: 201 })).id, first.id);
    await post("/drafts", { ...body, name: "Different" }, { headers: hdrs, status: 409 });
    const created = await json("/api/v1/tokens", { body: { label: "Rotation check", pathPrefix: root, permissions: ["read"], ttl: "1d" } });
    const rotated = await post(`/tokens/${created.record.id}/rotate`, {});
    for (const token of [created.token, rotated.token]) await json(`/api/v1/fs/list?path=${root}`, { token });
    await json(`/api/v1/tokens/${created.record.id}`, { method: "DELETE" });
    for (const token of [rotated.token, created.token]) await req("/api/v1/whoami", { token, status: 401 });
    await aliceClient.upload(`${root}/secret.txt`, new Blob(["-----BEGIN PRIVATE KEY-----\nfake-test-fixture"]), { ifMatch: null });
    const scan = await json("/api/v1/shares", { body: { path: `${root}/secret.txt`, ttl: "15m" }, status: 409 });
    assert.equal(scan.code, "secret_review_required");
    await json("/api/v1/shares", { token: ALICE_TOKEN, body: { path: `${root}/secret.txt`, ttl: "15m", approvedEtag: scan.etag }, status: 409 });
    const shared = await json("/api/v1/shares", { body: { path: `${root}/secret.txt`, ttl: "15m", approvedEtag: scan.etag } });
    await assertStatus(await fetch(shared.share.url), 200, "approved secret share");
    await aliceClient.upload(`${root}/secret.txt`, new Blob(["changed"]));
    await assertStatus(await fetch(shared.share.url), 404, "revoked after edit");
    const ws = await post("/workspaces", { name: "Review team" }, { status: 201 });
    const invite = await post("/invites", { email: "bob@example.test", role: "editor" }, { workspace: ws.id, status: 201 });
    await post("/invites/accept", { token: invite.token }, { session: bob });
    await put("/review-policy", { independentReview: true }, { workspace: ws.id });
    const draft = await post("/drafts", { name: "Independent review", path: "/" }, { workspace: ws.id, status: 201 });
    await put(`/drafts/${draft.id}/changes`, { path: "/new.txt", operation: "write", content: "proposal" }, { workspace: ws.id });
    await post(`/drafts/${draft.id}/review`, { accept: true }, { workspace: ws.id, status: 403 });
    await post(`/drafts/${draft.id}/request-changes`, { body: "Please clarify the wording." }, { workspace: ws.id });
    await put(`/drafts/${draft.id}/changes`, { path: "/new.txt", operation: "write", content: "revised" }, { workspace: ws.id });
    await post(`/drafts/${draft.id}/resubmit`, {}, { workspace: ws.id });
    await post("/ownership", { userId: "bob" }, { workspace: ws.id });
    await post("/ownership/accept", {}, { workspace: ws.id, status: 404 });
    await post("/ownership/accept", {}, { workspace: ws.id, session: bob });
    await post(`/drafts/${draft.id}/review`, { accept: true }, { workspace: ws.id, session: bob });
    await api("/members", { workspace: ws.id, status: 403 });
    const pending = await post("/invites", { email: "alice@example.test", role: "viewer" }, { workspace: ws.id, session: bob, status: 201 });
    await del(`/invites/${pending.id}`, undefined, { workspace: ws.id, session: bob });
    await post("/invites/accept", { token: pending.token }, { status: 404 });
    const run = await post("/runs", { name: "Pinned run", path: root, inputs: [`${root}/file.txt`], retentionDays: 1 }, { status: 201 });
    await post(`/runs/${run.id}/complete`, {});
    assert(sqlOne("SELECT count(*) AS n FROM object_pins WHERE reference_id=?", run.id).n >= 2);
    await aliceClient.upload(`${root}/file.txt`, new Blob(["changed after run"]));
    assert.equal(await (await req(`/api/v1/platform/runs/${run.id}/file?${new URLSearchParams({ path: `${root}/file.txt`, kind: "input" })}`)).text(), "first");
    await req(`/api/v1/platform/runs/${run.id}/file?${new URLSearchParams({ path: `${root}/file.txt`, kind: "output" })}`, { session: bob, status: 404 });
    await aliceClient.upload(`${root}/file.txt`, new Blob(["first"]));
    await post("/search/reindex", {}); await api("/health"); await api("/health", { session: bob });
    const backup = (args) => execFileSync(process.execPath, ["scripts/backup.mjs", ...args], { env: { ...process.env, AGFS_BASE_URL: BASE, AGFS_TOKEN: ALICE_TOKEN }, stdio: "inherit" });
    backup(["export", dir, root]); backup(["verify", dir]); backup(["restore", dir, `${root}-restored`]);
    assert.equal(await aliceClient.readText(`${root}-restored/file.txt`), "first");
    await del(`/snapshots/${snap.id}`);
    console.log(`Reliability & backup smoke passed (${checks()} requests).`);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
