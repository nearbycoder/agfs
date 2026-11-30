// Disposable local fixtures only. Covers features #88-#120 (operations, SDK/CLI/Python clients, and --queue mode).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgfsClient, captureInventory, changeBatches, compareInventories, copyFile, diagnoseError, mergeJsonPatch,
  publishText, readJsonLines, readLines, stageDraft, transformJson, verifyWebhook, walk, withRun } from "../packages/sdk/dist/index.js";
import { assertNoPrivateFields, assertUnchangedInventoryDiff, createFixture, eventually, fixtureSigningSecret,
  requirePythonAssertions, sha256, suite } from "./feature-expansion-fixtures.mjs";

const post = (body, opts = {}) => ({ method: "POST", body, ...opts });
const put = (body, opts = {}) => ({ method: "PUT", body, ...opts });
const pauseAll = async (f) => { for (const actor of [f.session, f.otherSession]) await f.ops("/background", put({ indexingPaused: true, webhooksPaused: true }, { actor })); };

if (process.argv.includes("--queue")) {
  // Part C: Real local Cloudflare Queue consumer & bounded cleanup continuations (port 8790)
  const f = await createFixture("http://localhost:8790"), { id, root, client, sqlRun, sqlOne, sqlAll } = f;
  const s = suite("Feature queue integration");
  const ops = (p, o = {}) => f.ops(p, { ...o, bearer: f.credential.value, headers: { origin: "http://localhost:8787", ...o.headers } });
  const pause = (indexingPaused) => ops("/background", put({ indexingPaused, webhooksPaused: true }));
  const scheduled = async (cron) => { const r = await fetch(`${f.base}/cdn-cgi/local/scheduled?${new URLSearchParams({ cron })}`); assert.equal(r.status, 200); await r.text(); };
  const indexed = (eid, text) => sqlOne("SELECT content FROM search_documents WHERE entry_id=? AND indexed_at>0", eid)?.content === text && !sqlOne("SELECT 1 FROM index_jobs WHERE entry_id=?", eid);

  await s.test("#89/#90/#91 read-only POST and previews never dispatch due work; explicit reviewed apply does", async () => {
    sqlRun("INSERT INTO resource_policies(owner_id,indexing_paused,webhooks_paused) VALUES(?,1,1)", id);
    const writer = new AgfsClient({ baseUrl: "http://localhost:8787", token: f.credential.value, retries: 0 });
    await writer.mkdir(root);
    const content = "Real queue integration 雪\n", entry = await writer.upload(`${root}/queue.txt`, Buffer.from(content), { contentType: "text/plain" });
    assert(sqlOne("SELECT 1 FROM index_jobs WHERE entry_id=?", entry.id));
    sqlRun("UPDATE resource_policies SET indexing_paused=0 WHERE owner_id=?", id);
    const work = () => sqlAll("SELECT id,generation,due_at FROM resource_work WHERE owner_id=? ORDER BY kind,id", id);
    const audit = () => sqlOne("SELECT count(*) AS n FROM activity WHERE owner_id=? AND action LIKE 'operations%'", id).n;
    const before = work(), auditBefore = audit();
    await ops("/index", post({ path: root }, { headers: { origin: f.base }, status: 403 }));
    await ops("/index", post({ path: root })); await ops("/uploads", post({ path: root }));
    await ops("/retention/references", post({ path: `${root}/queue.txt` }));
    const preview = await ops("/reindex", post({ path: `${root}/queue.txt` }));
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(work(), before); assert.equal(audit(), auditBefore); assert(sqlOne("SELECT 1 FROM index_jobs WHERE entry_id=?", entry.id));
    await ops("/reindex", post({ path: `${root}/queue.txt`, dryRun: false, reviewToken: preview.reviewToken }));
    await eventually(() => indexed(entry.id, content), "Reviewed apply did not dispatch/index real R2 bytes");
    assert((await ops("/maintenance")).progress.dispatched >= 1);
  });

  await s.test("#88/#91/#92 real queue honors metadata policy, keeps paused failures and retries selected live work", async () => {
    await pause(true);
    await ops("/search-policy", put({ mode: "metadata", maxTextBytes: 0 }));
    const path = `${root}/metadata.txt`, entry = await client.upload(path, Buffer.from("body must be omitted"), { contentType: "text/plain" });
    sqlRun("UPDATE index_job_status SET attempts=2,last_error='Synthetic source failure',next_attempt=? WHERE entry_id=?", Date.now() + 3600000, entry.id);
    assert((await ops("/failures")).results.some((r) => r.id === entry.id));
    assert.equal((await ops("/failures/retry", post({ ids: [entry.id] }))).results[0].status, "retried");
    await new Promise((r) => setTimeout(r, 300));
    assert(sqlOne("SELECT 1 FROM index_jobs WHERE entry_id=?", entry.id) && !(await ops("/failures")).results.some((r) => r.id === entry.id));
    await pause(false);
    await eventually(() => indexed(entry.id, ""), "Resumed metadata job did not finish without indexed body");
    assert.equal(await client.readText(path), "body must be omitted");
    const diag = (await ops("/index", post({ path }))).results[0];
    assert.equal(diag.state, "current"); assert.equal(diag.contentReason, "metadata-policy");
  });

  await s.test("scheduled cleanup advances multiple bounded pages while preserving live bytes and active references", async () => {
    await pause(true);
    const at = Date.now(), path = `${root}/retained.txt`, data = Buffer.from("preserve through cleanup 雪\n");
    const entry = await client.upload(path, data, { contentType: "text/plain" });
    const key = sqlOne("SELECT r2_key FROM entries WHERE id=?", entry.id).r2_key;
    const activePin = `active-pin-${randomUUID()}`, expiredSnap = `expired-snapshot-${randomUUID()}`;
    sqlRun("INSERT INTO object_pins(owner_id,reference_id,object_key,expires_at) VALUES(?,?,?,?)", id, activePin, key, at + 86400000);
    sqlRun("INSERT INTO object_gc(r2_key,created_at) VALUES(?,?) ON CONFLICT(r2_key) DO UPDATE SET created_at=excluded.created_at", key, at - 86400000);
    sqlRun("INSERT INTO snapshots(id,owner_id,name,path_prefix,created_at,expires_at,actor_id) VALUES(?,?,?,?,?,?,?)", expiredSnap, id, "Expired local parent", root, 0, 1, id);
    for (let n = 0; n < 65; n++) sqlRun("INSERT INTO snapshot_entries(snapshot_id,path,entry) VALUES(?,?,?)", expiredSnap, `${root}/expired-child-${n}`, "{}");
    sqlRun("INSERT INTO object_pins(owner_id,reference_id,object_key,expires_at) VALUES(?,?,?,1)", id, expiredSnap, key);
    const oldMin = Math.floor(at / 60000) - 20 * 1440;
    for (let n = 0; n < 75; n++) sqlRun("INSERT INTO operation_metrics(owner_id,minute,route,requests,errors,rejections,duration_ms) VALUES(?,?,'mcp',1,0,0,1)", id, oldMin - n);
    const countOld = () => sqlOne("SELECT count(*) AS n FROM operation_metrics WHERE owner_id=? AND minute<=?", id, oldMin).n;
    const parent = () => sqlOne("SELECT 1 FROM snapshots WHERE id=?", expiredSnap);
    const children = () => sqlOne("SELECT count(*) AS n FROM snapshot_entries WHERE snapshot_id=?", expiredSnap).n;
    await scheduled("17 * * * *");
    await eventually(() => countOld() < 75, "Hourly cleanup did not begin bounded metric retirement");
    assert(countOld() > 0);
    if (children() > 0) assert(parent());
    let turns = 1;
    while ((countOld() || parent()) && turns < 40) {
      await scheduled("* * * * *"); turns++; await new Promise((r) => setTimeout(r, 200));
      if (children() > 0) assert(parent());
    }
    assert.equal(countOld(), 0); assert.equal(parent(), undefined); assert.equal(children(), 0);
    assert(sqlOne("SELECT 1 FROM object_pins WHERE owner_id=? AND reference_id=?", id, activePin) && sqlOne("SELECT 1 FROM entries WHERE id=?", entry.id));
    assert.deepEqual(Buffer.from(await (await client.download(path, entry.etag)).arrayBuffer()), data);
    assert(sqlOne("SELECT count(*) AS n FROM operation_metrics WHERE owner_id=? AND minute>?", id, oldMin).n > 0);
    console.log(JSON.stringify({ cleanupContinuationTurns: turns, oldFixtureMetricRows: 75, expiredSnapshotChildren: 65, preservedBytes: data.length }));
  });
  s.finish({ owner: id, namespace: root });
  process.exit(0);
}

// Part A: Features #88-#104 server operations
{
  const f = await createFixture(), { id, other, root, client, request, api, ops, sqlRun, sqlOne, sqlAll } = f;
  const s = suite("Feature operations integration");
  const jobs = () => sqlAll("SELECT s.* FROM index_job_status s JOIN entries e ON e.id=s.entry_id WHERE e.owner_id=? ORDER BY s.entry_id", id);
  const controlState = () => ({
    jobs: jobs(), activity: sqlOne("SELECT count(*) AS n FROM activity WHERE owner_id=? AND action LIKE 'operations%'", id).n,
    policy: sqlOne("SELECT * FROM resource_policies WHERE owner_id=?", id),
    work: sqlAll("SELECT * FROM resource_work WHERE owner_id=? ORDER BY kind,id", id),
    progress: sqlOne("SELECT * FROM resource_owner_progress WHERE owner_id=?", id),
  });
  await client.mkdir(root);
  const file = `${root}/original.txt`, bytes = Buffer.from("Exact local bytes: 雪 🌱\r\nsecond line\n");
  const original = await client.upload(file, bytes, { contentType: "text/plain" });

  await s.test("#88 content policy, isolation, and 17-family root authorization", async () => {
    const init = await ops("/search-policy");
    assert.equal(init.mode, "content"); assert.equal(init.maxTextBytes, 1048576); assert.equal(init.reindexRequired, false);
    const chg = await ops("/search-policy", put({ mode: "metadata", maxTextBytes: 0 }));
    assert(chg.revision > init.revision && chg.reindexRequired === true);
    assert.equal((await ops("/search-policy", { actor: f.otherSession })).mode, "content");
    const ws = await api("/workspaces", post({ name: `Feature integration ${randomUUID()}` }, { status: 201 }));
    assert.equal((await ops("/search-policy", { workspace: ws.id })).mode, "content");
    await ops("/search-policy", put({ mode: "content", maxTextBytes: 1048577 }, { status: 400 }));
    assert.equal((await ops("/search-policy")).maxTextBytes, 0);

    const reader = f.token(id, { permissions: ["read"] }), subtree = f.token(id, { pathPrefix: root });
    const routes = [
      ["/search-policy", {}], ["/index", post({ path: root })], ["/reindex", post({ path: root })], ["/background", {}],
      ["/failures", {}], ["/failures/retry", post({ ids: [original.id] })], ["/maintenance", {}],
      ["/uploads", post({ path: root })], ["/uploads/abandon", post({ ids: ["missing"] })],
      [`/budgets/history?tokenId=${reader.id}`, {}], ["/budgets/preflight", post({ tokenId: reader.id })],
      ["/budgets/batch", put({ updates: [{ id: reader.id, paused: false, storageLimit: null, uploadLimit: null, operationLimit: null }] })],
      ["/budgets/tokens", {}], ["/metrics", {}], ["/alerts/missing/acknowledge", put({ note: "test" })],
      ["/alerts/missing/snooze", put({ minutes: 1 })], ["/retention/references", post({ path: file })],
      ["/retention/expiring", {}], ["/webhooks/cleanup", post({ ids: ["missing"] })],
    ];
    const before = controlState();
    for (const bearer of [reader.value, subtree.value]) for (const [p, o] of routes) await ops(p, { ...o, bearer, status: 403 });
    await ops("/search-policy", { actor: null, status: 401 });
    assert.deepEqual(controlState(), before);
  });

  await s.test("#89 literal subtree pagination, cursor bounds, 4096-unit Unicode paths and 413/400 caps", async () => {
    const scope = `${root}/literal_%`;
    for (let n = 0; n < 52; n++) f.entry(`${scope}/${String(n).padStart(3, "0")}.txt`);
    f.entry(`${root}/literalXQ/foreign-match.txt`); f.entry(`${scope}/foreign.txt`, { owner: other });
    const page = await ops("/index", post({ path: scope, state: "all" }));
    assert.equal(page.inspected, 50); assert.equal(page.results.length, 50); assert(page.nextCursor);
    assert(page.results.every((r) => r.path.startsWith(`${scope}/`) && r.contentReason === "metadata-policy"));
    const next = await ops("/index", post({ path: scope, state: "all", cursor: page.nextCursor }));
    assert.equal(next.results.length, 2); assert.equal(next.nextCursor, null);
    assert.equal(new Set([...page.results, ...next.results].map((r) => r.id)).size, 52);
    const empty = await ops("/index", post({ path: scope, state: "failed" }));
    assert.deepEqual(empty.results, []); assert.equal(empty.inspected, 50); assert(empty.nextCursor);
    await ops("/index", post({ path: scope, state: "failed", cursor: page.nextCursor }, { status: 400 }));
    await ops("/index", post({ path: root, cursor: page.nextCursor }, { status: 400 }));
    await ops("/index", post({ path: scope, cursor: page.nextCursor }, { actor: f.otherSession, status: 400 }));
    assert.deepEqual(await ops(`/index?${new URLSearchParams({ path: scope })}`), page);
    assertNoPrivateFields(page);

    const prefix = `/${"雪".repeat(4088)}`, longPath = `${prefix}/000000`;
    assert.equal(longPath.length, 4096);
    for (let n = 0; n < 51; n++) f.entry(`${prefix}/${String(n).padStart(6, "0")}`);
    const before = controlState(), first = await ops("/index", post({ path: prefix }));
    assert.equal(first.results.length, 50); assert(first.nextCursor);
    const payload = { path: prefix, cursor: first.nextCursor };
    assert(Buffer.byteLength(JSON.stringify(payload)) <= 16384);
    assert.equal((await ops("/index", post(payload))).results.length, 1);
    assert.equal((await ops("/index", post({ path: longPath }))).results[0].path, longPath);
    assert.deepEqual((await ops("/uploads", post({ path: longPath }))).results, []);
    assert.equal((await ops("/retention/references", post({ path: longPath }))).path, longPath);
    for (const ep of ["/index", "/uploads", "/retention/references"])
      await ops(ep, { method: "POST", rawBody: JSON.stringify({ path: "/", padding: "x".repeat(16384) }), status: 413 });
    await ops("/index", { method: "POST", rawBody: "{", status: 400 });
    assert.deepEqual(controlState(), before);
  });

  await s.test("#90 reviewed reindex, token validation, and policy/sentinel/empty invalidation", async () => {
    const scope = `${root}/literal_%`, before = controlState();
    const preview = await ops("/reindex", post({ path: scope }));
    assert.equal(preview.dryRun, true); assert.equal(preview.enqueued, 0); assert.equal(preview.inspected, 50);
    assert.equal(preview.maximumR2Reads, 50); assert(preview.reviewToken.length <= 512 && preview.reviewExpiresAt > Date.now() && preview.reviewExpiresAt <= Date.now() + 300000);
    assert.deepEqual(controlState(), before);
    const applied = await ops("/reindex", post({ path: scope, dryRun: false, reviewToken: preview.reviewToken }));
    assert.equal(applied.enqueued, 50); assert.equal(applied.reviewToken, null);
    const second = await ops("/reindex", post({ path: scope, cursor: preview.nextCursor }));
    assert.equal(second.results.length, 2);
    await ops("/reindex", post({ path: scope, dryRun: false, reviewToken: second.reviewToken }, { status: 409 }));
    assert.equal((await ops("/reindex", post({ path: scope, cursor: preview.nextCursor, dryRun: false, reviewToken: second.reviewToken }))).enqueued, 2);

    const fPrev = await ops("/reindex", post({ path: file }));
    const exp = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(fPrev.reviewToken.split(".")[0], "base64url").toString()), expiresAt: Date.now() - 1000 })).toString("base64url");
    const expiredToken = `${exp}.${createHmac("sha256", fixtureSigningSecret).update(`agfs:operations:reindex:v1:${exp}`).digest("base64url")}`;
    const b2 = controlState();
    for (const b of [{ path: file }, { path: file, reviewToken: `${fPrev.reviewToken.slice(0, -3)}AAA` }, { path: file, reviewToken: expiredToken }, { path: root, reviewToken: fPrev.reviewToken }, { path: file, failedOnly: true, reviewToken: fPrev.reviewToken }])
      await ops("/reindex", post({ ...b, dryRun: false }, { status: 409 }));
    await ops("/reindex", post({ path: file, dryRun: false, reviewToken: fPrev.reviewToken }, { actor: f.otherSession, status: 409 }));
    assert.deepEqual(controlState(), b2);

    const policyRev = await ops("/reindex", post({ path: file }));
    await ops("/search-policy", put({ mode: "content", maxTextBytes: 1048576 }));
    let j = jobs(); await ops("/reindex", post({ path: file, dryRun: false, reviewToken: policyRev.reviewToken }, { status: 409 })); assert.deepEqual(jobs(), j);
    const sentinel = await ops("/reindex", post({ path: scope }));
    sqlRun("UPDATE entries SET etag=? WHERE owner_id=? AND path=?", sha256("changed sentinel"), id, `${scope}/050.txt`);
    j = jobs(); await ops("/reindex", post({ path: scope, dryRun: false, reviewToken: sentinel.reviewToken }, { status: 409 })); assert.deepEqual(jobs(), j);
    const emptyPath = `${root}/empty-review`, empty = await ops("/reindex", post({ path: emptyPath }));
    assert.deepEqual(empty.results, []); assert(empty.reviewToken);
    f.entry(`${emptyPath}/new.txt`); j = jobs();
    await ops("/reindex", post({ path: emptyPath, dryRun: false, reviewToken: empty.reviewToken }, { status: 409 })); assert.deepEqual(jobs(), j);
  });

  await s.test("#91-#93 pause/resume, failure inbox/retry, and maintenance bounds", async () => {
    const before = jobs(), paused = await ops("/background", put({ indexingPaused: true, webhooksPaused: true }));
    assert.equal(paused.maintenanceContinues, true); assert.deepEqual(jobs(), before);
    assert.equal((await ops("/background", { actor: f.otherSession })).indexingPaused, false);
    assert.equal((await ops("/background")).webhooksPaused, true);
    await ops("/background", put({ indexingPaused: false, webhooksPaused: false })); assert.deepEqual(jobs(), before);

    const failed = f.entry(`${root}/failed.txt`), transferred = f.entry(`${root}/transferred.txt`), removed = f.entry(`${root}/removed.txt`);
    for (const eid of [failed, transferred, removed]) sqlRun("UPDATE index_job_status SET attempts=2,last_error='Synthetic retry',next_attempt=? WHERE entry_id=?", Date.now() + 3600000, eid);
    const disabled = f.delivery(f.hook()), foreign = f.delivery(f.hook(other)), inbox = await ops("/failures");
    for (const eid of [failed, transferred, removed, disabled]) assert(inbox.results.some((r) => r.id === eid));
    assert(!inbox.results.some((r) => r.id === foreign)); assertNoPrivateFields(inbox);
    sqlRun("UPDATE entries SET owner_id=? WHERE id=?", other, transferred);
    assert.equal(sqlOne("SELECT attempts FROM index_job_status WHERE entry_id=?", transferred).attempts, 0);
    sqlRun("UPDATE index_job_status SET attempts=2,last_error='New owner synthetic failure' WHERE entry_id=?", transferred);
    sqlRun("DELETE FROM entries WHERE id=?", removed);
    assert.deepEqual((await ops("/failures/retry", post({ ids: [failed, transferred, removed, disabled, foreign] }))).results.map((r) => r.status), ["retried", "unavailable", "unavailable", "unavailable", "unavailable"]);
    assert.equal(sqlOne("SELECT attempts FROM index_job_status WHERE entry_id=?", failed).attempts, 0);
    assert.equal(sqlOne("SELECT attempts FROM index_job_status WHERE entry_id=?", transferred).attempts, 2);
    const after = await ops("/failures");
    assert(!after.results.some((r) => [failed, transferred, removed].includes(r.id)) && after.results.some((r) => r.id === disabled));
    assert((await ops("/failures", { actor: f.otherSession })).results.some((r) => r.id === transferred));
    await ops("/failures/retry", post({ ids: Array.from({ length: 21 }, () => randomUUID()) }, { status: 400 }));

    const own = await ops("/maintenance"), otherM = await ops("/maintenance", { actor: f.otherSession });
    assert.deepEqual(own.turnLimits, { backgroundCandidates: 50, healthOwners: 100 });
    assert(own.backlogIsLowerBound && own.indexing.pendingAtLeast === 50 && own.indexing.hasMore && otherM.indexing.pendingAtLeast < own.indexing.pendingAtLeast && !Object.hasOwn(own, "cursor"));
    assertNoPrivateFields(own);
  });

  await s.test("#94-#98 upload inventory/abandonment, UTC budget history, preflight, and batch updates", async () => {
    const budgetToken = f.token(), data = Buffer.from("multipart progress 雪");
    const direct = await (await request("/fs/upload-intents", post({ path: `${root}/abandon-direct.txt`, size: 4, contentType: "text/plain" }, { bearer: budgetToken.value }))).json();
    const multipart = await (await request("/fs/resumable", post({ path: `${root}/abandon-multipart.txt`, size: data.length, contentType: "text/plain", fingerprint: `${data.length}:${sha256(data)}` }, { bearer: budgetToken.value }))).json();
    const part = await fetch(`${f.base}/api/v1/fs/resumable/${multipart.uploadId}/parts/1`, { method: "PUT", headers: { authorization: `Bearer ${budgetToken.value}` }, body: data });
    assert.equal(part.status, 200); await part.arrayBuffer();
    const inv = await ops("/uploads", post({ path: root, status: "active", tokenId: budgetToken.id }));
    const d = inv.results.find((r) => r.id === direct.uploadId), m = inv.results.find((r) => r.id === multipart.uploadId);
    assert(d && m && d.uploadedBytes === null && !d.multipart && m.uploadedBytes === data.length && m.reservedBytes === data.length && m.multipart);
    assertNoPrivateFields(inv);
    assert.deepEqual((await ops("/uploads", post({ path: root, tokenId: budgetToken.id, before: 0 }))).results, []);
    assert.deepEqual((await ops("/uploads", post({ path: root }, { actor: f.otherSession }))).results, []);

    const usage = () => sqlAll("SELECT * FROM agent_usage WHERE token_id=? ORDER BY day", budgetToken.id);
    const beforeUsage = usage(), ids = [direct.uploadId, multipart.uploadId, "missing"], prev = await ops("/uploads/abandon", post({ ids }));
    assert.equal(prev.dryRun, true); assert.equal(prev.dailyUploadBudgetRefunded, false);
    assert.deepEqual(prev.results.map((r) => r.status), ["would-abandon", "would-abandon", "unavailable"]);
    sqlRun("UPDATE uploads SET status='completing' WHERE id=?", multipart.uploadId);
    assert.deepEqual((await ops("/uploads/abandon", post({ ids, dryRun: false }))).results.map((r) => r.status), ["abandoned", "not-pending", "unavailable"]);
    assert.deepEqual(usage(), beforeUsage);
    assert.equal(sqlOne("SELECT status FROM uploads WHERE id=?", multipart.uploadId).status, "completing");
    const late = await fetch(`${f.base}/api/v1/fs/uploads/${direct.uploadId}/blob`, { method: "PUT", headers: direct.headers, body: Buffer.from("late") });
    assert.equal(late.status, 404); await late.arrayBuffer();
    await request(`/fs/uploads/${direct.uploadId}/commit`, post({ etag: "late" }, { status: 409 }));
    assert.equal((await ops("/uploads/abandon", post({ ids: [direct.uploadId], dryRun: false }))).results[0].status, "already-abandoned");
    await ops("/uploads/abandon", post({ ids: Array.from({ length: 21 }, () => randomUUID()) }, { status: 400 }));

    for (let n = 0; n < 51; n++) { const uid = `seed-${randomUUID()}`; sqlRun("INSERT INTO uploads(id,owner_id,path,content_type,size,object_key,status,created_at,expires_at) VALUES(?,?,?,'text/plain',1,?,'expired',0,1)", uid, id, `${root}/old-${n}`, `synthetic-absent-${uid}`); }
    const u1 = await ops("/uploads", post({ path: root, status: "active" }));
    assert.equal(u1.inspected, 50); assert.deepEqual(u1.results, []); assert(u1.nextCursor);
    assert((await ops("/uploads", post({ path: root, status: "active", cursor: u1.nextCursor }))).results.some((r) => r.id === multipart.uploadId));
    await ops("/uploads", post({ path: root, status: "expired", cursor: u1.nextCursor }, { status: 400 }));
    await ops("/uploads", post({ path: root, cursor: u1.nextCursor }, { actor: f.otherSession, status: 400 }));

    const today = new Date().toISOString().slice(0, 10), old = new Date(Date.now() - 100 * 86400000).toISOString().slice(0, 10);
    sqlRun("INSERT OR REPLACE INTO agent_usage(token_id,day,operations,upload_bytes) VALUES(?,?,7,11)", budgetToken.id, today);
    sqlRun("INSERT OR REPLACE INTO agent_usage(token_id,day,operations,upload_bytes) VALUES(?,?,999,999)", budgetToken.id, old);
    const hist = await ops(`/budgets/history?${new URLSearchParams({ tokenId: budgetToken.id, days: "1" })}`);
    assert.equal(hist.timezone, "UTC"); assert.equal(hist.from, today); assert.equal(hist.through, today);
    assert.deepEqual(hist.results, [{ day: today, operations: 7, uploadBytes: 11 }]);
    await ops(`/budgets/history?tokenId=${budgetToken.id}`, { actor: f.otherSession, status: 404 });
    await ops(`/budgets/history?tokenId=${budgetToken.id}&days=91`, { status: 400 });

    await ops("/budgets/batch", put({ updates: [{ id: budgetToken.id, paused: false, operationLimit: 7, uploadLimit: 11, storageLimit: 0 }] }));
    const upBefore = sqlAll("SELECT id,status,size FROM uploads WHERE token_id=? ORDER BY id", budgetToken.id);
    const pf = await ops("/budgets/preflight", post({ tokenId: budgetToken.id, operations: 1, uploadBytes: 1, storageBytes: 1 }));
    assert(pf.advisory && !pf.allowedByAgentBudget && pf.used.reservedBytes === data.length && pf.remaining.storageBytes === 0);
    assert.deepEqual(pf.blockers, ["operations", "uploadBytes", "storageBytes"]);
    assert.deepEqual(sqlAll("SELECT id,status,size FROM uploads WHERE token_id=? ORDER BY id", budgetToken.id), upBefore);
    await ops("/budgets/preflight", post({ tokenId: budgetToken.id }, { actor: f.otherSession, status: 404 }));

    const upd = (tid, paused = false) => ({ id: tid, paused, operationLimit: null, uploadLimit: null, storageLimit: null });
    const tokBefore = sqlOne("SELECT paused,operation_limit,storage_limit FROM api_tokens WHERE id=?", budgetToken.id);
    await ops("/budgets/batch", put({ updates: [upd(budgetToken.id, true), upd(f.otherCredential.id)] }, { status: 409 }));
    assert.deepEqual(sqlOne("SELECT paused,operation_limit,storage_limit FROM api_tokens WHERE id=?", budgetToken.id), tokBefore);
    const moved = f.token(); sqlRun("UPDATE api_tokens SET owner_id=? WHERE id=?", other, moved.id);
    await ops("/budgets/batch", put({ updates: [upd(budgetToken.id), upd(moved.id)] }, { status: 409 }));
    assert.deepEqual(sqlOne("SELECT paused,operation_limit,storage_limit FROM api_tokens WHERE id=?", budgetToken.id), tokBefore);
    assert.deepEqual((await ops("/budgets/batch", put({ updates: [upd(budgetToken.id)] }))).updated, [budgetToken.id]);
    assert.equal((await ops("/budgets/preflight", post({ tokenId: budgetToken.id }))).remaining.operations, null);
    for (let n = 0; n < 51; n++) f.token();
    const t1 = await ops("/budgets/tokens"); assert.equal(t1.results.length, 50); assert(t1.nextCursor); assertNoPrivateFields(t1);
    assert.deepEqual(Object.keys(t1.results[0]).sort(), ["id", "label", "operationLimit", "pathPrefix", "paused", "storageLimit", "uploadLimit"]);
    const t2 = await ops(`/budgets/tokens?${new URLSearchParams({ cursor: t1.nextCursor })}`);
    assert(t2.results.length > 0 && t2.results.length <= 50 && !t2.results.some((r) => t1.results.some((p) => p.id === r.id)));
    await ops(`/budgets/tokens?${new URLSearchParams({ cursor: t1.nextCursor })}`, { actor: f.otherSession, status: 400 });
    await ops("/budgets/batch", put({ updates: [upd(budgetToken.id), upd(budgetToken.id)] }, { status: 400 }));
  });

  await s.test("#99-#104 metrics, alerts, retention pins, and terminal webhook cleanup", async () => {
    const minute = Math.floor(Date.now() / 60000) - 20;
    sqlRun("INSERT INTO operation_metrics(owner_id,minute,route,requests,errors,rejections,duration_ms) VALUES(?,?,'mcp',4,1,2,28)", id, minute);
    sqlRun("INSERT INTO operation_metrics(owner_id,minute,route,requests,errors,rejections,duration_ms) VALUES(?,?,'mcp',999,999,999,999)", other, minute);
    const metrics = await ops("/metrics?hours=1&bucketMinutes=5&route=mcp"), used = metrics.results.find((r) => r.requests);
    assert.equal(metrics.results.length, 12); assert.equal(metrics.results.reduce((n, r) => n + r.requests, 0), 4);
    assert(used.averageMs === 7 && used.errors === 1 && used.rejections === 2 && metrics.results.some((r) => !r.requests && r.averageMs === null));
    assert.equal((await ops("/metrics?hours=168&bucketMinutes=60")).results.length, 168);
    await ops("/metrics?hours=168&bucketMinutes=5", { status: 400 });

    const alert = `alert-${randomUUID()}`;
    sqlRun("INSERT INTO health_alerts(id,owner_id,kind,message,created_at) VALUES(?,?,'indexing','Synthetic fixture alert',?)", alert, id, Date.now());
    await ops(`/alerts/${alert}/acknowledge`, put({ note: " reviewed locally " }));
    await ops(`/alerts/${alert}/snooze`, put({ minutes: 5 }));
    const row = (await api("/health")).alerts.find((r) => r.id === alert);
    assert(row.note === "reviewed locally" && row.acknowledgedBy === id && row.acknowledgedAt && row.snoozedUntil > Date.now() && row.visible === 0);
    assert.equal(sqlOne("SELECT resolved_at FROM health_alerts WHERE id=?", alert).resolved_at, null);
    await ops(`/alerts/${alert}/acknowledge`, { method: "DELETE" });
    const clr = await ops(`/alerts/${alert}/snooze`, put({ minutes: 0 }));
    assert(clr.snoozedUntil === null && clr.evaluationContinues && (await api("/health")).alerts.find((r) => r.id === alert).visible === 1);
    await ops(`/alerts/${alert}/acknowledge`, put({ note: "no" }, { actor: f.otherSession, status: 404 }));
    await ops(`/alerts/${alert}/snooze`, put({ minutes: 1 }, { actor: f.otherSession, status: 404 }));
    await ops(`/alerts/${alert}/acknowledge`, put({ note: "x".repeat(501) }, { status: 400 }));
    await ops(`/alerts/${alert}/snooze`, put({ minutes: 10081 }, { status: 400 }));

    const snap = await api("/snapshots", post({ name: "Local feature snapshot", path: root, days: 1 }, { status: 201 }));
    const refs = await ops("/retention/references", post({ path: file }));
    assert(refs.results.some((r) => r.kind === "live" && r.referenceId === original.id) && refs.results.some((r) => r.kind === "snapshot" && r.referenceId === snap.id));
    assert.equal(refs.etag, original.etag); assertNoPrivateFields(refs);
    await ops("/retention/references", post({ path: file }, { actor: f.otherSession, status: 404 }));
    const key = sqlOne("SELECT r2_key FROM entries WHERE id=?", original.id).r2_key;
    for (let n = 0; n < 55; n++) sqlRun("INSERT INTO object_pins(owner_id,reference_id,object_key,expires_at) VALUES(?,?,?,?)", id, `a-expired-${String(n).padStart(3, "0")}${randomUUID()}`, key, Date.now() - 3600000);
    const r1 = await ops("/retention/references", post({ path: file }));
    assert(r1.nextCursor && !r1.results.some((r) => r.referenceId.startsWith("a-expired-")));
    assert((await ops("/retention/references", post({ path: file, cursor: r1.nextCursor }))).results.some((r) => r.referenceId === snap.id));
    await ops("/retention/references", post({ path: `${root}/different.txt`, cursor: r1.nextCursor }, { status: 400 }));

    for (let n = 0; n < 52; n++) sqlRun("INSERT INTO object_pins(owner_id,reference_id,object_key,expires_at) VALUES(?,?,?,?)", id, `future-${randomUUID()}`, key, Date.now() + 3600000);
    const e1 = await ops("/retention/expiring?days=1"); assert.equal(e1.results.length, 50); assert(e1.nextCursor); assertNoPrivateFields(e1);
    const e2 = await ops(`/retention/expiring?${new URLSearchParams({ days: "1", cursor: e1.nextCursor })}`);
    assert(e2.from === e1.from && e2.through === e1.through && e2.results.length >= 2 && !e2.results.some((r) => e1.results.some((p) => p.referenceId === r.referenceId)));
    assert(e1.results.every((r) => r.bytes === bytes.length));
    await ops(`/retention/expiring?${new URLSearchParams({ days: "2", cursor: e1.nextCursor })}`, { status: 400 });
    await ops(`/retention/expiring?${new URLSearchParams({ days: "1", cursor: e1.nextCursor })}`, { actor: f.otherSession, status: 400 });

    const hook = f.hook(), delivered = f.delivery(hook, "delivered"), failedD = f.delivery(hook);
    const pendingD = f.delivery(hook, "pending"), sendingD = f.delivery(hook, "sending"), foreignD = f.delivery(f.hook(other));
    const dIds = [delivered, failedD, pendingD, sendingD, foreignD], dBefore = sqlAll("SELECT id FROM webhook_deliveries WHERE webhook_id=? ORDER BY id", hook);
    const dPrev = await ops("/webhooks/cleanup", post({ ids: dIds }));
    assert(dPrev.dryRun && dPrev.deleted.length === 0 && dPrev.payloadBytes === 2 * Buffer.byteLength('{"local":"雪"}'));
    assert.deepEqual(dPrev.eligible.map((r) => r.id).sort(), [delivered, failedD].sort()); assertNoPrivateFields(dPrev);
    assert.deepEqual(sqlAll("SELECT id FROM webhook_deliveries WHERE webhook_id=? ORDER BY id", hook), dBefore);
    assert.deepEqual((await ops("/webhooks/cleanup", post({ ids: dIds, dryRun: false }))).deleted.sort(), [delivered, failedD].sort());
    for (const k of [pendingD, sendingD, foreignD]) assert(sqlOne("SELECT 1 FROM webhook_deliveries WHERE id=?", k));
    assert(!(await ops("/failures")).results.some((r) => r.id === failedD));
    assert.equal((await ops("/failures/retry", post({ ids: [failedD] }))).results[0].status, "unavailable");
    await ops("/webhooks/cleanup", post({ ids: Array.from({ length: 51 }, () => randomUUID()) }, { status: 400 }));
  });

  assert.deepEqual(Buffer.from(await (await client.download(file, original.etag)).arrayBuffer()), bytes);
  await pauseAll(f);
  s.finish({ operationRequests: f.requestCount, owner: id, namespace: root });
}

// Part B: Features #105-#120 TS SDK, CLI, and Python SDK
{
  requirePythonAssertions();
  const f = await createFixture(), { client, otherClient, root, id, sqlOne } = f;
  const s = suite("Feature clients integration"), local = mkdtempSync(join(tmpdir(), "agfs-feature-clients-"));
  const env = { ...process.env, AGFS_BASE_URL: f.base, AGFS_TOKEN: f.credential.value, XDG_CONFIG_HOME: join(local, "config"), AGFS_FEATURE_ROOT: root, PYTHONPATH: resolve("packages/python-sdk"), PYTHONDONTWRITEBYTECODE: "1" };
  const cliFile = resolve("packages/cli/dist/index.js");
  function cli(args, { status = 0, offline = false } = {}) {
    try {
      const out = execFileSync(process.execPath, [cliFile, "--json-errors", ...args], { env: { ...env, ...(offline ? { AGFS_BASE_URL: "http://127.0.0.1:1", AGFS_TOKEN: "" } : {}) }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000, maxBuffer: 2 * 1024 * 1024 });
      assert.equal(status, 0); return out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch (e) {
      if (!Object.hasOwn(e, "status")) throw e;
      assert.equal(e.status, status, String(e.stderr)); assert.equal(String(e.stdout), "");
      const lines = String(e.stderr).trim().split("\n").filter(Boolean); assert.equal(lines.length, 1);
      const diag = JSON.parse(lines[0]); assert(!JSON.stringify(diag).includes(f.credential.value)); return diag;
    }
  }
  const collect = async (it) => { const v = []; for await (const x of it) v.push(x); return v; };
  let lineCheckpoint;
  try {
    await client.mkdir(root); await client.mkdir(`${root}/tree`); await client.mkdir(`${root}/tree/child`);
    await client.upload(`${root}/tree/a.txt`, Buffer.from("tree a\n"), { contentType: "text/plain" });
    await client.upload(`${root}/tree/child/b.txt`, Buffer.from("tree b\n"), { contentType: "text/plain" });
    const linePath = `${root}/lines.txt`, lineBytes = Buffer.from("雪🌱\r\nsecond\nfinal\r"), jsonl = `${root}/records.jsonl`;
    await client.upload(linePath, lineBytes, { contentType: "text/plain" });
    await client.upload(jsonl, Buffer.from('{"id":1,"name":"雪"}\n{"id":2}\n'), { contentType: "application/jsonl" });

    await s.test("#105-#109 walk, inventory/diff, and cross-client streamed copy", async () => {
      const tr = f.tracedClient();
      for await (const e of walk(tr.client, `${root}/tree`)) { assert(e.path.startsWith(`${root}/tree/`)); break; }
      assert(tr.calls.length === 1 && tr.calls[0].path === "/api/v1/fs/list");
      const shallow = await collect(walk(client, `${root}/tree`, { maxDepth: 0 }));
      assert(shallow.length === 2 && !shallow.some((e) => e.path.endsWith("/b.txt")));
      await assert.rejects(collect(walk(client, `${root}/tree`, { maxEntries: 1 })), { name: "ResourceLimitError" });

      const invTr = f.tracedClient(), before = await captureInventory(invTr.client, `${root}/tree`);
      assert.equal(before.entries.length, 3); assert.deepEqual(invTr.calls.map((r) => r.path), ["/api/v1/whoami", "/api/v1/fs/list", "/api/v1/fs/list"]);
      await client.upload(`${root}/tree/a.txt`, Buffer.from("changed"));
      const after = await captureInventory(client, `${root}/tree`), calls = invTr.calls.length, diff = compareInventories(before, after);
      assert(diff.find((r) => r.path.endsWith("/a.txt")).status === "changed" && diff.find((r) => r.path.endsWith("/b.txt")).status === "unchanged" && invTr.calls.length === calls);
      assert.throws(() => compareInventories(before, { ...after, root: "/" }), /different scopes/);

      await otherClient.mkdir(root);
      const src = f.tracedClient(), dst = f.tracedClient(f.otherCredential.value), copied = await copyFile(src.client, dst.client, linePath, `${root}/copied.txt`);
      assert(src.calls.length === 2 && dst.calls.length === 3);
      assert.deepEqual(Buffer.from(await (await otherClient.download(`${root}/copied.txt`, copied.etag)).arrayBuffer()), lineBytes);
      await assert.rejects(copyFile(src.client, dst.client, linePath, `${root}/copied.txt`), { status: 409 });
      assert.deepEqual(Buffer.from(await (await otherClient.download(`${root}/copied.txt`)).arrayBuffer()), lineBytes);
      await assert.rejects(copyFile(src.client, dst.client, linePath, `${root}/too-large.txt`, { maxBytes: 1 }), { name: "ResourceLimitError" });
    });

    await s.test("#110-#114 lines, JSONL, publishText, transformJson, and changeBatches", async () => {
      const tr = f.tracedClient();
      for await (const r of readLines(tr.client, linePath)) { assert(r.text === "雪🌱" && r.checkpoint.offset === Buffer.byteLength("雪🌱\r\n")); lineCheckpoint = r.checkpoint; break; }
      assert.equal(tr.calls.length, 2); tr.calls.length = 0;
      const tail = await collect(readLines(tr.client, linePath, { checkpoint: lineCheckpoint }));
      assert.deepEqual(tail.map((r) => r.text), ["second", "final\r"]);
      assert(tail.at(-1).checkpoint.offset === lineBytes.length && tail.at(-1).line === 3 && tr.calls[1].range === `bytes=${lineCheckpoint.offset - 1}-${lineBytes.length - 1}`);
      const badCp = { ...lineCheckpoint }; delete badCp.offset; const b = tr.calls.length;
      await assert.rejects(collect(readLines(tr.client, linePath, { checkpoint: badCp })), /checkpoint/i); assert.equal(tr.calls.length, b);

      assert.deepEqual((await collect(readJsonLines(client, jsonl, { validate: (v) => { assert.equal(typeof v.id, "number"); return v; } }))).map((r) => r.value.id), [1, 2]);
      const bad = `${root}/bad-records.jsonl`, seen = [];
      await client.upload(bad, Buffer.from('{"id":1}\n{broken}\n'));
      await assert.rejects(async () => { for await (const r of readJsonLines(client, bad)) seen.push(r.value); }, (e) => e.name === "JsonLineError" && e.line === 2);
      assert.deepEqual(seen, [{ id: 1 }]);

      const pubTr = f.tracedClient(), pubPath = `${root}/published.txt`;
      assert.equal((await publishText(pubTr.client, pubPath, "published 雪\n")).changed, true); pubTr.calls.length = 0;
      assert.equal((await publishText(pubTr.client, pubPath, "published 雪\n")).changed, false); assert.deepEqual(pubTr.calls.map((r) => r.method), ["GET", "GET"]);
      assert.equal((await publishText(pubTr.client, pubPath, "changed 雪\n")).changed, true); assert.equal(await client.readText(pubPath), "changed 雪\n");

      const docPath = `${root}/document.json`;
      await client.upload(docPath, Buffer.from('{"keep":1,"remove":2,"nested":{"a":1}}'), { contentType: "application/json" });
      await transformJson(client, docPath, (v) => mergeJsonPatch(v, { remove: null, nested: { b: 2 } }));
      assert.deepEqual(JSON.parse(await client.readText(docPath)), { keep: 1, nested: { a: 1, b: 2 } });
      let calls = 0;
      await assert.rejects(transformJson(client, docPath, async () => { calls++; await client.upload(docPath, Buffer.from('{"concurrent":true}'), { contentType: "application/json" }); return { overwritten: true }; }), { status: 409 });
      assert.equal(calls, 1); assert.deepEqual(JSON.parse(await client.readText(docPath)), { concurrent: true });

      const win = `${root}/window`; await client.mkdir(win);
      const since = (await collect(changeBatches(client, win))).at(-1).checkpoint.through;
      for (let n = 0; n < 501; n++) f.entry(`${win}/${String(n).padStart(4, "0")}.txt`);
      const it = changeBatches(client, win, { since }), first = (await it.next()).value;
      assert(first.changes.length === 500 && !first.checkpoint.complete); await it.return();
      f.entry(`${win}/later.txt`);
      const rest = await collect(changeBatches(client, win, { checkpoint: first.checkpoint }));
      assert(rest.length === 1 && rest[0].changes.length === 1 && rest[0].checkpoint.complete && rest[0].checkpoint.through === first.checkpoint.through && !rest[0].changes.some((r) => r.path.endsWith("/later.txt")));
      assert((await collect(changeBatches(client, win, { checkpoint: rest[0].checkpoint })))[0].changes.some((r) => r.path.endsWith("/later.txt")));
    });

    await s.test("#115-#119 scopes, failure diagnostics, offline HMAC, draft staging, and managed runs", async () => {
      const tr = f.tracedClient(); let retained;
      await assert.rejects(tr.client.withScope({ maxRequests: 2, timeoutMs: 10000 }, async (sc) => { retained = sc; await sc.whoami(); await sc.list(root); await sc.whoami(); }), (e) => diagnoseError(e).category === "budget");
      assert.equal(tr.calls.length, 2); await assert.rejects(retained.whoami()); assert.equal(tr.calls.length, 2);
      const dl = f.tracedClient(); let timed;
      await assert.rejects(dl.client.withScope({ maxRequests: 3, timeoutMs: 100 }, async (sc) => { timed = sc; await sc.whoami(); await new Promise((r) => setTimeout(r, 150)); }), (e) => diagnoseError(e).category === "timeout");
      assert(dl.calls.length <= 1); const att = dl.calls.length; await assert.rejects(timed.whoami()); assert.equal(dl.calls.length, att);
      let cb = 0, failure;
      try { await withRun(client, "Intentional local failure", root, async () => { cb++; throw new Error("local callback failure"); }); } catch (e) { failure = e; }
      const diag = diagnoseError(failure);
      assert(cb === 1 && diag.resourceId && diag.completed === 0 && !JSON.stringify(diag).includes(f.credential.value) && sqlOne("SELECT status FROM agent_runs WHERE id=? AND owner_id=?", diag.resourceId, id).status === "running");

      const ts = String(Math.floor(Date.now() / 1000)), body = Buffer.from('{"text":"雪"}'), sec = "synthetic-hmac-only";
      const hdrs = { timestamp: ts, signature: `v1=${"0".repeat(64)},v1=${createHmac("sha256", sec).update(`${ts}.`).update(body).digest("hex")}` }, pf = globalThis.fetch;
      globalThis.fetch = () => { throw new Error("Offline HMAC attempted network"); };
      try {
        assert.equal(await verifyWebhook(sec, body, hdrs), true);
        assert.equal(await verifyWebhook(sec, Buffer.concat([body, Buffer.from(" ")]), hdrs), false);
        assert.equal(await verifyWebhook(sec, body, hdrs, { nowSeconds: Number(ts) + 301 }), false);
      } finally { globalThis.fetch = pf; }

      const drTr = f.tracedClient(), batch = { name: "Integration staged draft", path: root, changes: [{ path: `${root}/staged.txt`, operation: "write", content: "human review required" }] };
      await assert.rejects(stageDraft(drTr.client, { ...batch, changes: [...batch.changes, { path: "/outside.txt", operation: "write", content: "no" }] }));
      assert.equal(drTr.calls.length, 0);
      const staged = await stageDraft(drTr.client, batch);
      assert(staged.completed === 1 && drTr.calls.length === 2 && sqlOne("SELECT status FROM draft_sets WHERE id=?", staged.id).status === "open" && !sqlOne("SELECT 1 FROM entries WHERE owner_id=? AND path=?", id, `${root}/staged.txt`) && !drTr.calls.some((r) => /review|apply/.test(r.path)));

      const runTr = f.tracedClient(); let invoked = 0;
      const res = await withRun(runTr.client, "Successful local run", `${root}/tree`, async () => { invoked++; return "finished"; });
      assert(invoked === 1 && res.value === "finished" && runTr.calls.length === 2 && sqlOne("SELECT status FROM agent_runs WHERE id=?", res.id).status === "completed");
    });

    await s.test("CLI #106-#120 and Python #110-#119", async () => {
      const path = `${root}/cli-data`; await client.mkdir(path);
      await client.upload(`${path}/a.txt`, Buffer.from("first 雪\n")); await client.upload(`${path}/b.txt`, Buffer.from("second 🌱\n"));
      const manifest = join(local, "inventory.json"), out = join(local, "export");
      assert.equal(cli(["inventory", "capture", path, "--out", manifest])[0].entries, 2);
      const captured = JSON.parse(readFileSync(manifest, "utf8"));
      assert.deepEqual(captured.entries.map((e) => e.path).sort(), [`${path}/a.txt`, `${path}/b.txt`]);
      assertUnchangedInventoryDiff(cli(["inventory", "diff", manifest, manifest], { offline: true }), captured.entries);
      assert.equal(cli(["--max-requests", "2", "export", manifest, out], { status: 8 }).category, "budget");
      assert.equal(readFileSync(join(out, "a.txt"), "utf8"), "first 雪\n");
      const r1 = cli(["export", manifest, out])[0]; assert(r1.downloaded === 1 && r1.skipped === 1 && readFileSync(join(out, "b.txt"), "utf8") === "second 🌱\n");
      const r2 = cli(["export", manifest, out])[0]; assert(r2.downloaded === 0 && r2.skipped === 2);
      writeFileSync(join(out, "a.txt"), "foreign local edit");
      assert.equal(cli(["export", manifest, out], { status: 5 }).category, "conflict");
      assert.equal(readFileSync(join(out, "a.txt"), "utf8"), "foreign local edit");

      writeFileSync(join(local, "line-checkpoint.json"), JSON.stringify(lineCheckpoint));
      assert.deepEqual(cli(["lines", linePath, "--checkpoint", join(local, "line-checkpoint.json")]).map((r) => r.text), ["second", "final\r"]);
      assert.deepEqual(cli(["records", jsonl]).map((r) => r.value.id), [1, 2]);
      const tf = join(local, "publish.txt"); writeFileSync(tf, "CLI publication 雪\n");
      assert.equal(cli(["text", "publish", tf, `${root}/cli-published.txt`])[0].changed, true);
      assert.equal(cli(["text", "publish", tf, `${root}/cli-published.txt`])[0].changed, false);
      const pf = join(local, "patch.json"); writeFileSync(pf, JSON.stringify({ concurrent: null, cli: true }));
      assert.equal(cli(["json", "patch", `${root}/document.json`, pf])[0].changed, true);
      assert.deepEqual(JSON.parse(await client.readText(`${root}/document.json`)), { cli: true });
      assert.equal(cli(["changes", path]).at(-1).checkpoint.complete, true);

      const df = join(local, "draft.json");
      writeFileSync(df, JSON.stringify({ name: "CLI human review", path: root, changes: [{ path: `${root}/cli-stage.txt`, operation: "write", content: "staged" }] }));
      const st = cli(["draft", "stage", df])[0];
      assert(st.completed === 1 && sqlOne("SELECT status FROM draft_sets WHERE id=?", st.id).status === "open" && !sqlOne("SELECT 1 FROM entries WHERE owner_id=? AND path=?", id, `${root}/cli-stage.txt`));
      const src = join(local, "bundle"), bf = join(local, "bundle.json"); mkdirSync(src, { mode: 0o700 });
      writeFileSync(join(src, "one.txt"), "bundle one 雪"); writeFileSync(join(src, "two.txt"), "bundle two 🌱");
      await client.mkdir(`${root}/bundle`);
      writeFileSync(bf, JSON.stringify({ version: 1, root: `${root}/bundle`, files: [{ source: "one.txt", path: `${root}/bundle/one.txt` }, { source: "two.txt", path: `${root}/bundle/two.txt` }] }));
      const plan = cli(["bundle", "upload", bf, src, "--dry-run"], { offline: true })[0];
      assert(plan.dryRun && plan.files.length === 2); assert.deepEqual(readdirSync(src).sort(), ["one.txt", "two.txt"]);
      assert.equal(cli(["--max-requests", "5", "bundle", "upload", bf, src], { status: 8 }).category, "budget");
      const br = cli(["bundle", "upload", bf, src])[0]; assert(br.uploaded === 1 && br.skipped === 1 && cli(["bundle", "upload", bf, src])[0].skipped === 2);
      for (const name of ["one.txt", "two.txt"]) assert.equal(sha256(await (await client.download(`${root}/bundle/${name}`)).bytes()), sha256(readFileSync(join(src, name))));
      writeFileSync(join(src, "two.txt"), "changed local source");
      assert.equal(cli(["bundle", "upload", bf, src], { status: 2 }).category, "invalid_input");
      assert.equal(await client.readText(`${root}/bundle/two.txt`), "bundle two 🌱");

      const pyOut = execFileSync("python3", ["scripts/feature-expansion-python-smoke.py"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000 });
      assert.equal(JSON.parse(pyOut.trim()).passed, 8); console.log(pyOut.trim());
    });
    await pauseAll(f);
    s.finish({ owner: id, namespace: root });
  } finally { rmSync(local, { recursive: true, force: true }); }
}
