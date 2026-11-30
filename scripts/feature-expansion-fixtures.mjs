// Local-only helpers. Never import this fixture into application code.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";

export const fixtureSigningSecret = "local-audit-only-secret-at-least-32-characters";
export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export function integrationFlags(env) {
  const keepServer = env.AGFS_KEEP_TEST_SERVER === "1", fixtureOnly = env.AGFS_FIXTURE_ONLY === "1";
  if (fixtureOnly && !keepServer) throw new Error("AGFS_FIXTURE_ONLY requires explicit AGFS_KEEP_TEST_SERVER=1 ownership");
  return { keepServer, fixtureOnly };
}

export function createOwnedRuntime({ graceMs = 5000, killMs = 2000, spawnGuardian = spawn } = {}) {
  if (process.platform !== "linux") throw new Error("Integration process ownership requires Linux pidfds and subreaping");
  const controller = new AbortController(), records = [];
  let closing = false, shutdownPromise, signalName, failure;
  const interrupted = new Promise((_, rej) => controller.signal.addEventListener("abort", () => rej(controller.signal.reason), { once: true }));
  interrupted.catch(() => {});
  const abort = (r) => { if (!controller.signal.aborted) controller.abort(r); };
  const fail = (e) => { failure ??= e; abort(failure); void shutdown().catch(() => {}); };
  const check = () => { if (failure) throw failure; controller.signal.throwIfAborted(); if (closing) throw new Error("Integration runtime is closing"); };
  const stop = (r) => { if (!r.stopSent && !r.closed && !r.guardianExited) { r.stopSent = true; r.guardian.stdin.end('{"type":"stop"}\n'); } };

  function launch(command, args, options = {}, { service = false, label = command } = {}) {
    check();
    const stdio = options.stdio ?? "pipe", out = Array.isArray(stdio) ? stdio[1] : stdio, err = Array.isArray(stdio) ? stdio[2] : stdio;
    const guardian = spawnGuardian("python3", [fileURLToPath(new URL("./feature-expansion-process-guardian.py", import.meta.url)), String(graceMs), String(killMs)], { ...options, detached: true, stdio: ["pipe", out, err, "pipe"] });
    const child = Object.assign(new EventEmitter(), { pid: undefined, guardianPid: guardian.pid, stdout: guardian.stdout, stderr: guardian.stderr, exitCode: null, signalCode: null });
    const record = { guardian, child, label, closed: false, stopped: false, stopSent: false, guardianExited: false, error: null, exited: false };
    records.push(record);
    const childError = (e) => { record.error ??= e; if (child.listenerCount("error")) child.emit("error", e); fail(e); };
    const cleanupLost = () => {
      if (record.proofLost) return;
      record.proofLost = true;
      const e = new Error(`${label}: guardian ownership/cleanup proof lost; refusing numeric PID/group signals`);
      record.error ??= e; fail(e); guardian.stdout?.destroy(); guardian.stderr?.destroy(); guardian.stdio[3]?.destroy();
    };
    guardian.once("error", childError);
    guardian.stdin.on("error", () => { if (!record.stopped) cleanupLost(); });
    guardian.once("exit", (c) => { record.guardianExited = true; if (c !== 0 && !record.error) childError(new Error(`${label}: guardian exited ${c}`)); });
    let buf = "";
    guardian.stdio[3].setEncoding("utf8");
    guardian.stdio[3].on("data", (chunk) => {
      buf += chunk;
      if (buf.length > 65536) return cleanupLost();
      for (let end; (end = buf.indexOf("\n")) !== -1;) {
        const line = buf.slice(0, end); buf = buf.slice(end + 1);
        let msg; try { msg = JSON.parse(line); } catch { return cleanupLost(); }
        if (msg.type === "spawn") { child.pid = msg.pid; child.emit("spawn"); }
        else if (msg.type === "exit") {
          record.exited = true; child.exitCode = msg.code; child.signalCode = msg.signal;
          child.terminationSignals = Array.isArray(msg.terminationSignals) ? msg.terminationSignals : [];
          const expectedTerm = record.stopSent && msg.code === 143 && msg.signal === null && child.terminationSignals.includes("SIGTERM");
          if (service && (!record.stopSent || (msg.code !== null && msg.code !== 0 && !expectedTerm)))
            fail(new Error(`${label} exited unexpectedly (${msg.code ?? msg.signal})`));
          child.emit("exit", msg.code, msg.signal);
        } else if (msg.type === "spawn-error" || msg.type === "failure")
          childError(Object.assign(new Error(`${label}: ${msg.code ?? "guardian"}: ${msg.error}`), { code: msg.code }));
        else if (msg.type === "stopped" && msg.childrenReaped === true) record.stopped = true;
        else if (msg.type !== "guardian") cleanupLost();
      }
    });
    for (const ev of ["end", "close"]) guardian.stdio[3].once(ev, () => { if (!record.stopped) cleanupLost(); });
    guardian.stdio[3].on("error", cleanupLost);
    record.done = new Promise((res) => guardian.once("close", () => {
      record.closed = true;
      if (!record.stopped && !record.error) cleanupLost();
      child.emit("close", child.exitCode, child.signalCode); res();
    }));
    guardian.stdin.write(`${JSON.stringify({ type: "start", command, args })}\n`);
    return child;
  }
  async function run(command, args, options = {}, label = command) {
    const child = launch(command, args, options, { label }), rec = records.find((r) => r.child === child);
    await guard(rec.done);
    if (rec.error) throw rec.error;
    if (!rec.exited || child.exitCode !== 0) throw new Error(`${label} failed (${child.exitCode ?? child.signalCode})`);
  }
  const guard = (p) => Promise.race([p, interrupted]);
  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    closing = true; abort(failure ?? new Error("Integration runtime is stopping"));
    return (shutdownPromise = (async () => {
      for (const r of records) stop(r);
      let t;
      try { await Promise.race([Promise.all(records.map((r) => r.done)), new Promise((_, rej) => { t = setTimeout(() => rej(new Error("Guardian cleanup deadline exceeded; refusing numeric PID/group signals")), graceMs + killMs + 3000); })]); }
      finally { clearTimeout(t); }
      const unproved = records.filter((r) => !r.stopped || !r.closed);
      if (unproved.length) throw new Error(`Owned descendant cleanup unproved: ${unproved.map((r) => r.label).join(",")}`);
      if (failure) throw failure;
    })());
  }
  const handlers = Object.fromEntries(["SIGINT", "SIGTERM"].map((n) => [n, () => { signalName ??= n; abort(new Error(`Integration interrupted by ${n}`)); void shutdown().catch(() => {}); }]));
  for (const [n, fn] of Object.entries(handlers)) process.on(n, fn);
  return {
    launch, run, guard, check, shutdown, signal: controller.signal, wait: () => interrupted,
    get signalName() { return signalName; }, get failure() { return failure; },
    get cleanupComplete() { return records.every((r) => r.stopped && r.closed); },
    get pids() { return records.flatMap((r) => [r.guardian.pid, r.child.pid]).filter(Boolean); },
    get outcomes() { return records.map(({ guardian, child, label, closed, stopped, error }) => ({ label, guardianPid: guardian.pid, commandPid: child.pid, exitCode: child.exitCode, signal: child.signalCode, terminationSignals: child.terminationSignals ?? [], guardianClosed: closed, childrenReaped: stopped, error: error?.message ?? null })); },
    dispose() { for (const [n, fn] of Object.entries(handlers)) process.removeListener(n, fn); },
  };
}

export const requirePythonAssertions = () => execFileSync("python3", ["-c", "import sys\nif sys.flags.optimize: raise SystemExit('Feature integration refuses optimized Python; assertions must remain enabled')"], { stdio: ["ignore", "pipe", "pipe"], timeout: 10000 });

export function assertUnchangedInventoryDiff(rows, entries) {
  assert.equal(rows.length, entries.length); assert.deepEqual(rows.map((r) => r.path).sort(), entries.map((e) => e.path).sort());
  for (const r of rows) { const e = entries.find((x) => x.path === r.path); assert.equal(r.status, "unchanged"); assert.deepEqual(r.before, e); assert.deepEqual(r.after, e); }
}
export function assertFixtureIdentity(identity, actorId, workspaceId, authSource) {
  assert.equal(identity.user?.id, actorId); assert.equal(identity.workspaceId, workspaceId); assert.equal(identity.authSource, authSource);
}
export const suite = (label) => {
  const cases = [];
  return {
    async test(name, work) { await work(); cases.push(name); console.log(`${label}: PASS ${name}`); },
    finish(extra = {}) { const res = { suite: label, passed: cases.length, cases, ...extra }; console.log(JSON.stringify(res)); return res; },
  };
};

export async function createFixture(base = "http://localhost:8787", { signal } = {}) {
  signal?.throwIfAborted();
  assert(process.env.AGFS_TEST_STATE, "Use integration.mjs with its disposable local state");
  const u = new URL(base); assert(u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname), "Local Workers only");
  const { cookie, dbHelpers } = await import("./smoke-helpers.mjs");
  const { AgfsClient } = await import("../packages/sdk/dist/index.js");
  signal?.throwIfAborted();
  const { db, run: sqlRun, one: sqlOne, all: sqlAll } = dbHelpers();
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
  const id = `feature-${randomUUID()}`, other = `${id}-other`, root = `/${id}`;
  for (const o of [id, other]) sqlRun("INSERT INTO user(id,name,email) VALUES(?,?,?)", o, "Local integration fixture", `${o}@example.test`);
  function token(owner = id, { permissions = ["read", "write", "delete", "share", "manage"], pathPrefix = "/", tokenId = `test-${randomUUID()}` } = {}) {
    signal?.throwIfAborted();
    const value = `agfs_fixture_${randomUUID()}`;
    sqlRun("INSERT INTO api_tokens(id,owner_id,label,token_hash,prefix,permissions,path_prefix,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)",
      tokenId, owner, "Local feature fixture", sha256(value), "agfs_fixture", JSON.stringify(permissions), pathPrefix, Date.now(), Date.now() + 86400000);
    return { id: tokenId, value };
  }
  const credential = token(), otherCredential = token(other), session = cookie(id, db), otherSession = cookie(other, db);
  const tx = signal ? { fetch: (i, init) => fetch(i, { ...init, signal }) } : {};
  const client = new AgfsClient({ baseUrl: base, token: credential.value, retries: 0, ...tx });
  const otherClient = new AgfsClient({ baseUrl: base, token: otherCredential.value, retries: 0, ...tx });
  let requests = 0;
  async function request(path, { method = "GET", body, rawBody, status = 200, actor = session, bearer, workspace, headers = {} } = {}) {
    signal?.throwIfAborted(); requests++;
    const res = await fetch(`${base}/api/v1${path}`, {
      method, redirect: "error", signal,
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : actor ? { cookie: actor } : {}), origin: base, ...(body === undefined && rawBody === undefined ? {} : { "content-type": "application/json" }), ...(workspace ? { "x-agfs-workspace": workspace } : {}), ...headers },
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    if (res.status !== status) {
      const p = await res.clone().json().catch(() => null);
      assert.fail(`${method} ${path.split("?")[0]} expected ${status}, got ${res.status}: ${typeof p?.error === "string" ? p.error.slice(0, 300) : "non-error response body omitted"}`);
    }
    return res;
  }
  const api = async (path, opts) => (await request(`/platform${path}`, opts)).json();
  const ops = async (path, opts) => {
    const res = await request(`/platform/operations${path}`, opts);
    if (res.ok) assert.match(res.headers.get("cache-control") ?? "", /private, no-store/);
    return res.json();
  };
  const entry = (path, { owner = id, kind = "file", entryId = `entry-${randomUUID()}`, key = null, size = 1 } = {}) => {
    signal?.throwIfAborted();
    sqlRun("INSERT INTO entries(id,owner_id,parent_path,path,name,kind,size,content_type,etag,r2_key) VALUES(?,?,?,?,?,?,?,?,?,?)",
      entryId, owner, path.slice(0, path.lastIndexOf("/")) || "/", path, path.slice(path.lastIndexOf("/") + 1), kind, kind === "file" ? size : null, kind === "file" ? "text/plain" : null, kind === "file" ? sha256(path) : null, key);
    return entryId;
  };
  const hook = (owner = id) => {
    signal?.throwIfAborted(); const hookId = `hook-${randomUUID()}`;
    sqlRun("INSERT INTO webhooks(id,owner_id,url,path_prefix,events,secret,enabled,created_at) VALUES(?,?,?,'/','[]','synthetic-fixture-only',0,?)", hookId, owner, "https://example.invalid/disabled-integration", Date.now());
    return hookId;
  };
  const delivery = (hookId, status = "failed", payload = '{"local":"雪"}') => {
    signal?.throwIfAborted(); const did = `delivery-${randomUUID()}`;
    sqlRun("INSERT INTO webhook_deliveries(id,webhook_id,event_id,payload,attempts,status,next_attempt,last_error,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      did, hookId, `event-${randomUUID()}`, payload, status === "failed" ? 5 : 0, status, Date.now(), status === "failed" ? "Synthetic historical failure" : null, Date.now());
    return did;
  };
  const tracedClient = (value = credential.value) => {
    const calls = [];
    return { calls, client: new AgfsClient({ baseUrl: base, token: value, retries: 0, fetch: async (input, init) => {
      const target = new URL(typeof input === "string" ? input : input.url ?? String(input));
      assert.equal(target.origin, base); const auth = new Headers(init?.headers).get("authorization");
      if (auth) assert(auth === `Bearer ${value}`);
      calls.push({ method: init?.method ?? "GET", path: target.pathname, query: target.search, range: new Headers(init?.headers).get("range") });
      return fetch(input, init);
    } }) };
  };
  return { id, other, root, base, db, sqlRun, sqlOne, sqlAll, token, credential, otherCredential, session, otherSession, client, otherClient, request, api, ops, entry, hook, delivery, tracedClient, get requestCount() { return requests; } };
}

export function assertNoPrivateFields(value) {
  if (!value || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value)) {
    assert(!/^(?:object_?key|r2_?key|multipart_?id|token_?hash|upload_?token_?hash|secret|previous_?secret|digest)$/i.test(k), `Private field exposed: ${k}`);
    assertNoPrivateFields(v);
  }
}
export async function eventually(work, message, attempts = 100) {
  for (let n = 0; n < attempts; n++) { if (await work()) return; await new Promise((r) => setTimeout(r, 100)); }
  assert.fail(message);
}
