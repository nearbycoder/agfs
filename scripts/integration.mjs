import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createOwnedRuntime, integrationFlags } from "./feature-expansion-fixtures.mjs";

const runtime = createOwnedRuntime(), databases = new Set();
let work, state;
const openStateDb = (dir) => {
  const db = new DatabaseSync(join(dir, readdirSync(dir).find((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")));
  db.exec("PRAGMA busy_timeout=5000"); databases.add(db); return db;
};
const closeStateDb = (db) => { db.close(); databases.delete(db); };

async function integrate() {
  const { keepServer, fixtureOnly } = integrationFlags(process.env);
  runtime.check();
  work = mkdtempSync(join(tmpdir(), "agfs-integration-"));
  state = join(work, "state");
  const env = { ...process.env, AGFS_TEST_STATE: state, WRANGLER_SEND_METRICS: "false", CI: "1" };
  writeFileSync(join(work, "runtime-owner.json"), JSON.stringify({ ownerPid: process.pid, state, startedAt: new Date().toISOString(), keepServer, fixtureOnly }), { mode: 0o600, flag: "wx" });
  await runtime.run(process.execPath, ["--test", "scripts/feature-expansion-lifecycle.test.mjs"], { env, stdio: "inherit" }, "Isolated harness regressions");

  const workerPorts = [8787, 8788, 8792, ...(fixtureOnly ? [] : [8790])];
  for (const port of [...workerPorts, ...workerPorts.map((p) => p + 1000)])
    await new Promise((accept, reject) => {
      runtime.check();
      const probe = createServer(), cancel = () => { probe.close(() => {}); reject(runtime.signal.reason); };
      runtime.signal.addEventListener("abort", cancel, { once: true });
      probe.once("error", () => { runtime.signal.removeEventListener("abort", cancel); reject(new Error(`Integration port ${port} is already in use; do not stop an unowned process`)); });
      probe.listen(port, () => probe.close(() => { runtime.signal.removeEventListener("abort", cancel); accept(); }));
    });

  const config = JSON.parse(readFileSync("apps/web/dist/server/wrangler.json"));
  Object.assign(config, { main: resolve("apps/web/dist/server/index.js"), queues: { producers: [], consumers: [] }, services: [{ binding: "CIMD_EGRESS", service: "agfs-integration-cimd" }] });
  config.assets.directory = resolve("apps/web/dist/client");
  config.d1_databases[0].migrations_dir = resolve("packages/db/src/migrations");
  delete config.configPath; delete config.userConfigPath;
  config.vars = { ...config.vars, APP_URL: "http://localhost:8787", PREVIEW_URL: "http://localhost:8788", BETTER_AUTH_SECRET: "local-audit-only-secret-at-least-32-characters", GITHUB_CLIENT_ID: "local-test", GITHUB_CLIENT_SECRET: "local-test", PREVIEW_SIGNING_SECRET: "local-preview-only-secret-at-least-32-characters" };
  config.ratelimits = config.ratelimits.map((r) => ({ ...r, simple: { limit: 10000, period: 60 } }));
  const configPath = join(work, "worker.json"), wrangler = resolve("apps/web/node_modules/wrangler/bin/wrangler.js");
  writeFileSync(configPath, JSON.stringify(config));
  await runtime.run(process.execPath, [wrangler, "d1", "migrations", "apply", "agfs-db", "--local", "--config", configPath, "--persist-to", state], { stdio: "inherit", env }, "Wrangler migration");

  const d1Dir = join(state, "v3/d1/miniflare-D1DatabaseObject"), db = openStateDb(d1Dir);
  for (const id of ["alice", "bob"]) {
    db.prepare("INSERT INTO user(id,name,email) VALUES(?,?,?)").run(id, id, `${id}@example.test`);
    db.prepare("INSERT INTO api_tokens(id,owner_id,label,token_hash,prefix,permissions,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(`test-${id}`, id, "Local test", createHash("sha256").update(`agfs_local_test_${id}`).digest("hex"), "agfs_local", '["read","write","delete","share","manage"]', Date.now(), Date.now() + 86400000);
  }
  closeStateDb(db);

  const previewPath = join(work, "preview.json"), cimdPath = join(work, "cimd-worker.json"), cimdMain = join(work, "cimd-worker.mjs");
  writeFileSync(previewPath, JSON.stringify({ name: "agfs-preview-test", main: resolve("apps/preview/src/index.ts"), compatibility_date: "2026-09-06", vars: { PREVIEW_SIGNING_SECRET: config.vars.PREVIEW_SIGNING_SECRET }, r2_buckets: [{ binding: "FILES_BUCKET", bucket_name: "agfs-files" }] }));
  writeFileSync(cimdMain, `export default {async fetch(r){const t=new URL(r.url).searchParams.get('url');if(t!=='https://client.example.com/client.json')return new Response('Missing',{status:404});return Response.json({client_id:t,client_name:'CIMD test client',redirect_uris:['http://127.0.0.1:9876/callback'],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code'],scope:'openid offline_access agfs:read'},{headers:{'cache-control':'public,max-age=60'}});}};`);
  writeFileSync(cimdPath, JSON.stringify({ name: "agfs-integration-cimd", main: cimdMain, compatibility_date: "2026-09-06" }));

  const children = [];
  const launch = (file, port) => {
    const child = runtime.launch(process.execPath, [wrangler, "dev", "--local", "--config", file, "--port", String(port), "--inspector-port", String(port + 1000), "--local-upstream", `localhost:${port}`, "--persist-to", state, "--test-scheduled"], { env, stdio: ["ignore", "pipe", "pipe"] }, { service: true, label: `Worker on ${port}` });
    children.push(child);
    child.stdout.on("data", (b) => { if (process.env.AGFS_VERBOSE) process.stdout.write(b); });
    child.stderr.on("data", (b) => process.stderr.write(b));
    return child;
  };
  const poll = async (fn, msg, attempts = 100, step = 200) => {
    for (let n = 0; n < attempts; n++) { if (await fn()) return; await delay(step, undefined, { signal: runtime.signal }); }
    throw new Error(msg);
  };
  const wait = (port, child) => poll(async () => {
    runtime.check();
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("Worker exited during startup");
    try { await (await fetch(`http://localhost:${port}/`, { signal: AbortSignal.any([runtime.signal, AbortSignal.timeout(2000)]) })).body?.cancel(); return true; }
    catch { return false; }
  }, "Worker did not start");

  await wait(8792, launch(cimdPath, 8792));
  await Promise.all([wait(8787, launch(configPath, 8787)), wait(8788, launch(previewPath, 8788))]);
  console.log(`Disposable Workers ready; state: ${state}`);

  if (!fixtureOnly) {
    for (const s of ["smoke-security", "smoke-core", "smoke-platform", "smoke-expansion"])
      await runtime.run(process.execPath, [`scripts/${s}.mjs`], { env, stdio: "inherit" }, s);

    const qdb = openStateDb(d1Dir), qrun = (sql, ...a) => qdb.prepare(sql).run(...a), qone = (sql, ...a) => qdb.prepare(sql).get(...a);
    qrun("UPDATE webhooks SET enabled=0");
    config.queues = {
      producers: [{ binding: "BACKGROUND_QUEUE", queue: "agfs-integration-background" }],
      consumers: [
        { queue: "agfs-integration-background", max_batch_size: 10, max_batch_timeout: 1, max_retries: 3, dead_letter_queue: "agfs-integration-background-dead" },
        { queue: "agfs-integration-background-dead", max_batch_size: 10, max_batch_timeout: 1 },
      ],
    };
    const queuePath = join(work, "queue-worker.json");
    writeFileSync(queuePath, JSON.stringify({ ...config, name: "agfs-integration-queue" }));
    await wait(8790, launch(queuePath, 8790));

    const { AgfsClient } = await import("../packages/sdk/dist/index.js");
    const qc = new AgfsClient({ baseUrl: "http://localhost:8790", token: "agfs_local_test_alice", fetch: (u, i) => fetch(u, { ...i, signal: runtime.signal }) });
    const qFile = `/queue-runtime-${Date.now()}.txt`;
    await qc.upload(qFile, new Blob(["queued content check"]), { contentType: "text/plain" });
    await poll(() => qone("SELECT d.content FROM search_documents d JOIN entries e ON e.id=d.entry_id WHERE e.path=? AND e.owner_id='alice'", qFile)?.content === "queued content check", "Queue consumer did not index the uploaded content");
    const inv = await qc.upload(`/queue-invalid-utf8-${Date.now()}.txt`, new Uint8Array(700000).fill(255), { contentType: "text/plain" });
    await poll(() => {
      const f = qone("SELECT length(CAST(content AS BLOB)) AS bytes FROM search_documents WHERE entry_id=? AND indexed_at>0 AND NOT EXISTS(SELECT 1 FROM index_jobs WHERE entry_id=?)", inv.id, inv.id);
      if (f && f.bytes > 1048576) throw new Error("Decoded search content exceeds its byte budget");
      return !!f;
    }, "Expanded invalid UTF-8 did not finish indexing");

    const hOwner = `health-only-${Date.now()}`, hHook = `${hOwner}-hook`, idxOwner = `${hOwner}-indexing`, prevOwner = `${idxOwner}-former`, retJob = `${idxOwner}-retained`, remJob = `${idxOwner}-removed`;
    qrun("INSERT INTO user(id,name,email) VALUES(?,?,?)", hOwner, "Health-only fixture", `${hOwner}@example.test`);
    qrun("INSERT INTO webhooks(id,owner_id,url,path_prefix,events,secret,enabled,created_at) VALUES(?,?,?,'/','[]','local-fixture',0,?)", hHook, hOwner, "https://example.invalid/disabled-test-hook", Date.now());
    qrun("INSERT INTO webhook_deliveries(id,webhook_id,event_id,payload,attempts,status,next_attempt,created_at) VALUES(?,?,?,'{}',5,'failed',0,?)", `${hHook}-delivery`, hHook, `${hHook}-event`, Date.now());
    qdb.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    try {
      for (const o of [idxOwner, prevOwner]) qrun("INSERT INTO user(id,name,email) VALUES(?,?,?)", o, "Indexing health fixture", `${o}@example.test`);
      for (const id of [retJob, remJob]) qrun("INSERT INTO entries(id,owner_id,path,name,kind) VALUES(?,?,?,?,'file')", id, prevOwner, `/${id}`, id);
      qrun("DELETE FROM entries WHERE id=?", remJob);
      qrun("UPDATE entries SET owner_id=? WHERE id=?", idxOwner, retJob);
      qrun("UPDATE index_job_status SET next_attempt=? WHERE entry_id=?", Date.now() + 3600000, retJob);
      qrun("INSERT INTO health_thresholds(owner_id,backlog) VALUES(?,1)", idxOwner);
      const proj = qdb.prepare("SELECT entry_id,owner_id FROM index_job_owners WHERE entry_id IN (?,?)").all(retJob, remJob);
      if (proj.length !== 1 || proj[0].entry_id !== retJob || proj[0].owner_id !== idxOwner) throw new Error("Queue-owner projection did not track lifecycle");
      qdb.exec("COMMIT");
    } catch (e) { qdb.exec("ROLLBACK"); throw e; }

    const sched = await fetch("http://localhost:8790/cdn-cgi/local/scheduled?cron=*+*+*+*+*", { signal: runtime.signal });
    if (!sched.ok) throw new Error(`Local health schedule failed: ${sched.status}`);
    await sched.text();
    const hasAlert = (o, k) => !!qone("SELECT 1 FROM health_alerts WHERE owner_id=? AND kind=? AND resolved_at IS NULL", o, k);
    await poll(() => hasAlert(hOwner, "webhooks") && hasAlert(idxOwner, "indexing"), "Health evaluation omitted webhook-only or transferred indexing owner", 50, 100);
    if (hasAlert(prevOwner, "indexing")) throw new Error("Transferred indexing job generated an alert for its former owner");
    closeStateDb(qdb);
    console.log("Cloudflare Queue indexing, decoded-content bounds, webhook-only health, and queue-owner lifecycle checks passed.");
    await runtime.run(process.execPath, ["scripts/smoke-expansion.mjs", "--queue"], { env, stdio: "inherit" }, "smoke-expansion --queue");
  }

  if (keepServer) {
    process.env.AGFS_TEST_STATE = state;
    const { prepareBrowserFixture } = await import("./feature-expansion-browser-fixture.mjs");
    await prepareBrowserFixture({ state, configPath, work, children, fixtureOnly, signal: runtime.signal });
    console.log("Keeping test servers available for browser verification.");
    await runtime.wait();
  }
}

try { await runtime.guard(integrate()); }
catch (e) { process.exitCode = runtime.signalName === "SIGINT" ? 130 : runtime.signalName === "SIGTERM" ? 143 : 1; console.error(e.message); }
finally {
  const meta = { ownerPid: process.pid, ownedPids: runtime.pids, outcomes: runtime.outcomes, stoppedAt: new Date().toISOString(), signal: runtime.signalName ?? null, stateRetained: state };
  try {
    await runtime.shutdown();
    for (const db of databases) db.close();
    if (work) { writeFileSync(join(work, "shutdown.json"), JSON.stringify({ ...meta, processesStopped: true }), { mode: 0o600, flag: "wx" }); console.log(`Owned integration processes stopped; disposable state retained: ${state}`); }
  } catch (e) {
    process.exitCode = 1; console.error(`Integration shutdown failed: ${e.message}`);
    if (work) writeFileSync(join(work, "shutdown-failure.json"), JSON.stringify({ ...meta, processesStopped: runtime.cleanupComplete, error: e.message }), { mode: 0o600, flag: "wx" });
  } finally { runtime.dispose(); }
}
