// Isolated, nonnetwork harness regressions. Run: node --test scripts/feature-expansion-lifecycle.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { assertFixtureIdentity, assertUnchangedInventoryDiff, createOwnedRuntime, integrationFlags } from "./feature-expansion-fixtures.mjs";

const artifacts = mkdtempSync(join(tmpdir(), "agfs-lifecycle-probes-"));
console.log("Isolated lifecycle evidence: " + artifacts);
const helper = new URL("./feature-expansion-fixtures.mjs", import.meta.url).href;
const repo = fileURLToPath(new URL("../", import.meta.url));
const python = join(repo, "scripts/feature-expansion-python-smoke.py");
const guardianFile = join(repo, "scripts/feature-expansion-process-guardian.py");
const baseEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }; delete baseEnv.PYTHONOPTIMIZE;

const mockGuardian = (pid, onWrite) => {
  const g = Object.assign(new EventEmitter(), { pid, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new Writable({ write(c, _e, next) { onWrite?.(c.toString()); next(); } }) });
  g.stdio = [g.stdin, g.stdout, g.stderr, new PassThrough()];
  return g;
};

test("explicit KEEP and FIXTURE flags: unset/0/false are false; only 1 retains", () => {
  for (const keep of [undefined, "", "0", "false", "true", "1"])
    for (const fixture of [undefined, "", "0", "false", "true", "1"]) {
      const env = { AGFS_KEEP_TEST_SERVER: keep, AGFS_FIXTURE_ONLY: fixture };
      if (fixture === "1" && keep !== "1") assert.throws(() => integrationFlags(env), /explicit/);
      else assert.deepEqual(integrationFlags(env), { keepServer: keep === "1", fixtureOnly: fixture === "1" });
    }
});
test("identity helper rejects actor, namespace and authentication-source mismatch", () => {
  const id = { user: { id: "viewer" }, workspaceId: "team", authSource: "session" };
  assertFixtureIdentity(id, "viewer", "team", "session");
  for (const exp of [["owner", "team", "session"], ["viewer", null, "session"], ["viewer", "team", "api-token"]]) assert.throws(() => assertFixtureIdentity(id, ...exp));
  const src = readFileSync(join(repo, "scripts/feature-expansion-browser-fixture.mjs"), "utf8");
  assert.match(src, /const viewer = f\.token\(f\.other, \{ permissions: \["read"\] \}\)/);
  assert(!src.includes("const viewer = f.token(f.id"));
});
test("exact diff accepts two rows in either order and rejects omissions, duplicates, extras and bad metadata", () => {
  const entries = [{ path: "/a.txt", kind: "file", etag: "a", size: 1 }, { path: "/b.txt", kind: "file", etag: "b", size: 2 }];
  const rows = entries.map((e) => ({ path: e.path, status: "unchanged", before: { ...e }, after: { ...e } }));
  assertUnchangedInventoryDiff(rows, entries); assertUnchangedInventoryDiff([...rows].reverse(), entries);
  for (const v of [[], rows.slice(0, 1), [rows[0], rows[0]], [...rows, rows[0]], [rows[0], { ...rows[1], path: "/unexpected" }],
    [rows[0], { ...rows[1], status: "changed" }], [rows[0], { ...rows[1], before: undefined }], [rows[0], { ...rows[1], after: { ...entries[1], size: 999 } }]])
    assert.throws(() => assertUnchangedInventoryDiff(v, entries));
});

const sentinel = join(artifacts, "python-import-sentinel");
writeFileSync(join(artifacts, "agfs_sdk.py"), `from pathlib import Path\nPath(${JSON.stringify(sentinel)}).write_text('UNEXPECTED IMPORT')\nraise RuntimeError('refused')\n`);
for (const [name, args, opt] of [["environment 1", [], "1"], ["environment 2", [], "2"], ["-O", ["-O"], undefined], ["-OO", ["-OO"], undefined]])
  test(`Python refuses optimization ${name} before SDK import or pass records`, () => {
    const r = spawnSync("python3", [...args, python], { env: { ...baseEnv, PYTHONPATH: artifacts, ...(opt !== undefined ? { PYTHONOPTIMIZE: opt } : {}) }, encoding: "utf8", timeout: 5000 });
    assert.equal(r.error, undefined); assert.notEqual(r.status, 0); assert.equal(r.stdout, ""); assert.match(r.stderr, /refuses optimized Python/); assert(!existsSync(sentinel));
  });
test("runner rejects inherited optimization and permits normal assertion mode", () => {
  const code = `import { requirePythonAssertions } from ${JSON.stringify(helper)}; requirePythonAssertions(); console.log('guard passed');`;
  for (const opt of ["1", "2"]) {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...baseEnv, PYTHONOPTIMIZE: opt }, encoding: "utf8", timeout: 5000 });
    assert.notEqual(r.status, 0); assert.equal(r.stdout, ""); assert.match(r.stderr, /refuses optimized Python/);
  }
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: baseEnv, encoding: "utf8", timeout: 5000 });
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout.trim(), "guard passed");
});

const childFile = join(artifacts, "controlled-child.mjs"), parentFile = join(artifacts, "controlled-owner.mjs");
writeFileSync(childFile, `import { spawn } from 'node:child_process';
const m = process.argv[2];
if (['descendant','pipe-crash','parent-first','ignore-tree','escaped-tree','owner-killed-tree','owner-exit-tree'].includes(m)) {
  const g = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)"], { detached: m === 'escaped-tree', stdio: ['ignore','pipe','inherit'] });
  g.stdout.once('data', () => { console.log(JSON.stringify({ child: process.pid, grandchild: g.pid })); if (m === 'pipe-crash') setTimeout(() => process.exit(7), 50); });
  if (m === 'parent-first' || m === 'escaped-tree') process.on('SIGTERM', () => process.exit(0));
  else if (['ignore-tree','owner-killed-tree','owner-exit-tree'].includes(m)) process.on('SIGTERM', () => {});
  else process.on('SIGTERM', () => g.kill('SIGKILL'));
  process.on('SIGINT', () => g.kill('SIGKILL')); g.once('close', () => process.exit(0));
} else {
  if (m === 'ignore') process.on('SIGTERM', () => {});
  console.log(JSON.stringify({ child: process.pid }));
  if (m === 'service-exit') setTimeout(() => process.exit(7), 100);
  setInterval(() => {}, 1000);
}`);
writeFileSync(parentFile, `import assert from 'node:assert/strict';import { writeFileSync } from 'node:fs';import { spawn } from 'node:child_process';
import { createOwnedRuntime, integrationFlags } from ${JSON.stringify(helper)};
let guardian; const runtime = createOwnedRuntime({ graceMs: 150, killMs: 1500, spawnGuardian: (...a) => (guardian = spawn(...a)) });
const [mode, output] = process.argv.slice(2); let child, record = { mode, owner: process.pid };
try {
  await runtime.guard((async () => {
    if (mode === 'before-startup') { const t = setTimeout(() => {}, 10000); console.log(JSON.stringify({ ready: true, mode })); try { await runtime.wait(); } finally { clearTimeout(t); } }
    if (mode === 'spawn-failure') { await runtime.run('/absent-controlled-integration-executable', [], { stdio: 'ignore' }); return; }
    child = runtime.launch(process.execPath, [${JSON.stringify(childFile)}, mode], { stdio: ['ignore','pipe','inherit'] }, { service: ['service-exit','pipe-crash','ipc-loss'].includes(mode), label: 'controlled child' });
    record.child = child.pid; record.guardian = child.guardianPid;
    Object.assign(record, JSON.parse((await runtime.guard(new Promise((ok, rej) => { child.stdout.once('data', ok); child.once('error', rej); }))).toString()));
    console.log(JSON.stringify({ ...record, ready: true }));
    if (mode === 'seeding-failure') throw new Error('controlled seeding failure');
    if (mode === 'ipc-loss') guardian.stdin.destroy();
    if (mode === 'telemetry-loss') guardian.stdio[3].destroy();
    if (mode.startsWith('owner-exit')) process.exit(0);
    if (mode === 'pipe-crash') child.once('exit', (code) => { record.observedCommandExit = code; record.abortedAtExit = runtime.signal.aborted; try { runtime.check(); record.allowedWorkAfterExit = true; } catch { record.allowedWorkAfterExit = false; } try { runtime.launch(process.execPath, ['-e','']); record.allowedLaunchAfterExit = true; } catch { record.allowedLaunchAfterExit = false; } });
    if (mode === 'success' && !integrationFlags(process.env).keepServer) return;
    await runtime.wait();
  })());
} catch (e) { record.error = e.message; process.exitCode = runtime.signalName === 'SIGTERM' ? 143 : runtime.signalName === 'SIGINT' ? 130 : 1; }
finally {
  try { const s = runtime.shutdown(); assert.equal(runtime.shutdown(), s); await s; assert.throws(() => runtime.launch(process.execPath, ['-e',''], { stdio:'ignore' })); }
  catch (e) { record.cleanupError = e.message; process.exitCode = 1; }
  Object.assign(record, { stopped: runtime.cleanupComplete, pids: runtime.pids, signal: runtime.signalName ?? null, childSignal: child?.signalCode });
  runtime.dispose(); writeFileSync(output, JSON.stringify(record));
}`);

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { if (e.code === "ESRCH") return false; throw e; } };
async function finishControlledOwner(owner, closed, timeout) {
  clearTimeout(timeout);
  if (owner.exitCode === null && owner.signalCode === null) { owner.kill("SIGKILL"); await closed; }
}
let sequence = 0;
async function exercise(mode, signal, keep) {
  const output = join(artifacts, `lifecycle-${++sequence}.json`), env = { ...baseEnv };
  delete env.AGFS_KEEP_TEST_SERVER; delete env.AGFS_FIXTURE_ONLY;
  if (keep !== undefined) env.AGFS_KEEP_TEST_SERVER = keep;
  const owner = spawn(process.execPath, [parentFile, mode, output], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = ""; owner.stderr.on("data", (b) => { stderr += b; });
  const closed = once(owner, "close"), timeout = setTimeout(() => owner.kill("SIGKILL"), 6000);
  try {
    if (signal || keep === "1") {
      const ready = JSON.parse((await once(owner.stdout, "data"))[0].toString()); assert(ready.ready);
      if (keep === "1") { await delay(150); assert.equal(owner.exitCode, null); assert(alive(ready.child)); }
      owner.kill(signal ?? "SIGTERM");
    }
    const [code] = await closed;
    assert(existsSync(output), `Missing shutdown record: ${stderr}`);
    const result = JSON.parse(readFileSync(output, "utf8"));
    if (["service-exit", "pipe-crash", "spawn-failure", "ipc-loss"].includes(mode)) assert.match(result.cleanupError, /unexpectedly|ENOENT/);
    else if (mode === "telemetry-loss") assert.match(result.cleanupError, /unproved/);
    else assert.equal(result.cleanupError, undefined);
    assert.equal(result.stopped, mode !== "telemetry-loss");
    for (const pid of [...result.pids, result.grandchild].filter(Boolean)) assert.equal(alive(pid), false, `Owned PID ${pid} survived`);
    return { code, result, stderr };
  } finally { await finishControlledOwner(owner, closed, timeout); }
}

for (const phase of ["startup", "seeding"]) for (const sig of ["SIGINT", "SIGTERM"])
  test(`owned runtime reaps child on ${sig} during ${phase}`, async () => {
    const { code, result } = await exercise(phase, sig); assert.equal(code, sig === "SIGINT" ? 130 : 143); assert.equal(result.signal, sig);
  });
for (const [label, args, check] of [
  ["cancellation before startup prevents late launch without children", ["before-startup", "SIGTERM"], ({ code, result }) => { assert.equal(code, 143); assert.deepEqual(result.pids, []); }],
  ["seeding failure awaits cleanup before failure exit", ["seeding-failure"], ({ code, result }) => { assert.equal(code, 1); assert.match(result.error, /controlled seeding failure/); }],
  ["spawn failure is handled without unhandled child error", ["spawn-failure"], ({ code, result, stderr }) => { assert.equal(code, 1); assert.match(result.error, /ENOENT/); assert.equal(stderr, ""); }],
  ["unexpected service exit remains failure after successful descendant cleanup", ["service-exit"], ({ code, result }) => { assert.equal(code, 1); assert.match(result.error, /exited unexpectedly/); }],
  ["SIGTERM escalation reaps a child that ignores graceful termination", ["ignore", "SIGTERM"], ({ code, result }) => { assert.equal(code, 143); assert.equal(result.childSignal, "SIGKILL"); }],
  ["explicit KEEP=1 retains successful fixture until signal then awaits shutdown", ["success", undefined, "1"], ({ code, result }) => { assert.equal(code, 143); assert.equal(result.signal, "SIGTERM"); }],
  ["R2: service exit7 aborts immediately while a descendant holds its pipe; cleanup cannot mask failure", ["pipe-crash"], ({ code, result }) => { assert.equal(code, 1); assert.equal(result.observedCommandExit, 7); assert.equal(result.abortedAtExit, true); assert.equal(result.allowedWorkAfterExit, false); assert.equal(result.allowedLaunchAfterExit, false); assert(result.grandchild && result.stopped); assert.match(result.error, /exited unexpectedly \(7\)/); }],
  ["R2: owner-side IPC loss triggers bounded autonomous cleanup and service failure", ["ipc-loss"], ({ code, result }) => { assert.equal(code, 1); assert.equal(result.stopped, true); }],
  ["R2: lost cleanup telemetry refuses an ownership claim and still asks the guardian to stop", ["telemetry-loss"], ({ code, result }) => { assert.equal(code, 1); assert.equal(result.stopped, false); assert.match(result.error, /ownership\/cleanup proof lost/); }],
]) test(label, async () => check(await exercise(...args)));

test("owned descendant process group is stopped and unrelated child remains alive", async () => {
  const u = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" }), closed = once(u, "close");
  try { const { code, result } = await exercise("descendant", "SIGTERM"); assert.equal(code, 143); assert(result.grandchild && alive(u.pid)); }
  finally { u.kill("SIGTERM"); await closed; }
});
test("normal success with unset/0/false KEEP closes children", async () => {
  for (const keep of [undefined, "0", "false"]) assert.equal((await exercise("success", undefined, keep)).code, 0);
});
for (const mode of ["parent-first", "ignore-tree", "escaped-tree"])
  test(`R2: pidfds reap ${mode} descendants without depending on their original process group`, async () => {
    const { code, result } = await exercise(mode, "SIGTERM");
    assert.equal(code, 143); assert(result.grandchild && result.stopped);
    if (mode === "ignore-tree") assert.equal(result.childSignal, "SIGKILL");
  });

for (const lost of [false, true])
  test(`R2: recycled numeric group is never signaled after guardian ${lost ? "proof loss" : "retirement"}`, async () => {
    const cmds = [], sigs = [], g = mockGuardian(424242, (s) => cmds.push(s)), rt = createOwnedRuntime({ graceMs: 10, killMs: 100, spawnGuardian: () => g }), rk = process.kill;
    process.kill = (pid, sig) => { sigs.push({ pid, sig, incarnation: 2 }); throw new Error("Refuse"); };
    try {
      const child = rt.launch("controlled", [], {}, { label: "modeled command" });
      g.stdio[3].write(`{"type":"spawn","pid":424243}\n{"type":"exit","code":0,"signal":null}\n${lost ? "" : '{"type":"stopped","childrenReaped":true}\n'}`);
      g.emit("exit", lost ? 7 : 0, null); g.stdio[3].end(); g.emit("close", lost ? 7 : 0, null);
      if (lost) { await assert.rejects(rt.shutdown(), /unproved/); assert.equal(rt.cleanupComplete, false); }
      else { await rt.shutdown(); assert.equal(rt.cleanupComplete, true); }
      assert.deepEqual(sigs, []); assert.equal(child.exitCode, 0); assert.equal(cmds.length, 1);
    } finally { process.kill = rk; rt.dispose(); }
  });

test("R2: normal commands preserve exit0/exit7 and finish without waiting for owner IPC closure", async () => {
  for (const code of [0, 7]) {
    const rt = createOwnedRuntime({ graceMs: 100, killMs: 500 });
    try {
      const p = rt.run(process.execPath, ["-e", `process.exit(${code})`], { stdio: "ignore" });
      if (code === 0) await p; else await assert.rejects(p, /failed \(7\)/);
      await rt.shutdown(); assert.equal(rt.cleanupComplete, true);
      for (const pid of rt.pids) assert.equal(alive(pid), false);
    } finally { rt.dispose(); }
  }
});
test("R2: cancellation immediately after launch reclaims a starting guardian/command", async () => {
  const rt = createOwnedRuntime({ graceMs: 100, killMs: 500 });
  try {
    rt.launch(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    process.emit("SIGTERM"); await rt.shutdown(); assert.equal(rt.cleanupComplete, true); assert.throws(() => rt.check());
    for (const pid of rt.pids) assert.equal(alive(pid), false);
  } finally { rt.dispose(); }
});
test("R2: guardian executable spawn failure refuses work without unhandled errors", async () => {
  const rt = createOwnedRuntime({ graceMs: 100, killMs: 500, spawnGuardian: (_c, _a, o) => spawn("/absent-local-guardian-probe", [], o) });
  try { await assert.rejects(rt.run(process.execPath, ["-e", ""], { stdio: "ignore" }), /ENOENT/); await assert.rejects(rt.shutdown(), /unproved/); assert.throws(() => rt.check()); }
  finally { rt.dispose(); }
});

const lossProbe = join(artifacts, "owner-loss.py");
writeFileSync(lossProbe, `import ctypes, json, os, selectors, subprocess, sys, time
from pathlib import Path
assert ctypes.CDLL(None).prctl(36,1,0,0,0)==0
mode,out=sys.argv[1],Path(sys.argv[2])
o=subprocess.Popen([${JSON.stringify(process.execPath)},${JSON.stringify(parentFile)},mode,str(out)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
sel=selectors.DefaultSelector(); sel.register(o.stdout,selectors.EVENT_READ); assert sel.select(5)
r=json.loads(o.stdout.readline()); pids=[r['owner'],r['guardian'],r['child']]+([r['grandchild']] if r.get('grandchild') else [])
if not mode.startswith('owner-exit'): o.kill()
o.wait(timeout=5); reaped=[]; dl=time.monotonic()+5
while time.monotonic()<dl:
 try: pid,st=os.waitpid(-1,os.WNOHANG)
 except ChildProcessError: break
 if pid: reaped.append({'pid':pid,'status':st})
 else: time.sleep(0.02)
for pid in pids:
 try: os.kill(pid,0); raise AssertionError('alive:'+str(pid))
 except ProcessLookupError: pass
print(json.dumps({'mode':mode,'ownerExit':o.returncode,'pids':pids,'reaped':reaped,'allAbsent':True}))`);
for (const mode of ["owner-killed", "owner-exit", "owner-killed-tree", "owner-exit-tree"])
  test(`R2: ${mode} closes private IPC and guardian autonomously reaps the command`, () => {
    const r = spawnSync("python3", [lossProbe, mode, join(artifacts, `${mode}.json`)], { env: baseEnv, encoding: "utf8", timeout: 10000 });
    assert.equal(r.status, 0, r.stderr);
    const ev = JSON.parse(r.stdout); assert.equal(ev.allAbsent, true); assert.equal(ev.ownerExit, mode.startsWith("owner-exit") ? 0 : -9);
    writeFileSync(join(artifacts, `${mode}-evidence.json`), JSON.stringify(ev));
  });

for (const [label, pid, code, extra] of [
  ["R2: nonzero service exit delivered during teardown still rejects successful completion", 424244, 7, ""],
  ["exit143 delivered after stop request without actual command-signal evidence remains failure", 424248, 143, ',"terminationSignals":[]'],
]) test(label, async () => {
  const g = mockGuardian(pid), rt = createOwnedRuntime({ graceMs: 10, killMs: 100, spawnGuardian: () => g });
  try {
    rt.launch("modeled service", [], {}, { service: true });
    const stopped = rt.shutdown();
    g.stdio[3].write(`{"type":"spawn","pid":${pid + 1}}\n{"type":"exit","code":${code},"signal":null${extra}}\n{"type":"stopped","childrenReaped":true}\n`);
    g.emit("exit", 0, null); g.stdio[3].end(); g.emit("close", 0, null);
    await assert.rejects(stopped, new RegExp(`exited unexpectedly \\(${code}\\)`));
    assert.equal(rt.cleanupComplete, true); assert.match(rt.failure.message, new RegExp(`\\(${code}\\)`));
  } finally { rt.dispose(); }
});

for (const failed of [false, true])
  test(`R3: probe finally after ${failed ? "failure" : "success"} never signals recycled descendant numbers`, async () => {
    const sigs = [], owner = { exitCode: failed ? 1 : 0, signalCode: null, kill: (s) => sigs.push(s) };
    const finalize = runInNewContext(`(${finishControlledOwner.toString()})`, { clearTimeout: () => {}, process: { kill: (pid, s) => { sigs.push([pid, s]); return true; } }, ready: { child: 424246, grandchild: 424247 }, alive: () => true });
    try { if (failed) throw new Error("controlled regression failure"); }
    catch (e) { assert.match(e.message, /controlled regression failure/); }
    finally { await finalize(owner, Promise.resolve(), undefined); }
    assert.deepEqual(sigs, []);
  });

const capabilityProbe = join(artifacts, "guardian-capabilities.py");
writeFileSync(capabilityProbe, `import ctypes, errno, json, os, runpy, signal, subprocess, sys
from pathlib import Path
mode, guardian = sys.argv[1:]
opid = os.getpid()
r_open, r_send, r_read, r_cdll, r_wait = os.pidfd_open, signal.pidfd_send_signal, Path.read_text, ctypes.CDLL, os.waitpid
calls, attempts, reaped = [], [], []
subprocess.Popen = lambda *a, **k: (attempts.append(a[0]), (_ for _ in ()).throw(RuntimeError('Refuse')))
def open_fd(pid, *a):
 calls.append({'operation':'pidfd_open','pid':pid})
 if mode == 'pidfd-enosys': raise OSError(errno.ENOSYS, 'enosys')
 if mode == 'pidfd-denied' or (mode == 'child-pidfd-denied' and pid != opid): raise PermissionError(errno.EPERM, 'eperm')
 return r_open(pid, *a)
def send_fd(fd, sig, *a):
 calls.append({'operation':'pidfd_send_signal','signal':int(sig)})
 if mode == 'signal-enosys': raise OSError(errno.ENOSYS, 'enosys')
 if mode == 'signal-denied' or (mode == 'term-denied' and sig == signal.SIGTERM) or (mode == 'kill-denied' and sig == signal.SIGKILL): raise PermissionError(errno.EPERM, 'eperm')
 if (mode == 'term-undelivered' and sig == signal.SIGTERM) or (mode == 'kill-undelivered' and sig == signal.SIGKILL): return None
 return r_send(fd, sig, *a)
def read_proc(path, *a, **k):
 if str(path).endswith('/children'):
  calls.append({'operation':'proc_children'})
  if mode == 'proc-missing': raise FileNotFoundError(errno.ENOENT, 'enoent')
  if mode == 'proc-denied': raise PermissionError(errno.EACCES, 'eacces')
  v = r_read(path, *a, **k)
  if mode == 'proc-child-denied' and v.split(): raise PermissionError(errno.EACCES, 'eacces')
  return v
 return r_read(path, *a, **k)
class Libc:
 def __init__(self, *a, **k): self.real = r_cdll(*a, **k)
 def prctl(self, opt, *a):
  calls.append({'operation':'prctl','option':opt})
  if (mode == 'subreaper-set-denied' and opt == 36) or (mode == 'subreaper-get-denied' and opt == 37): return -1
  return 0 if mode == 'subreaper-unconfirmed' and opt == 37 else self.real.prctl(opt, *a)
def wait_c(pid, flags):
 r = r_wait(pid, flags)
 if r[0]: reaped.append({'pid':r[0],'exitCode':os.waitstatus_to_exitcode(r[1])})
 return r
os.pidfd_open, signal.pidfd_send_signal, Path.read_text, ctypes.CDLL, os.waitpid = open_fd, send_fd, read_proc, Libc, wait_c
if mode == 'missing-open-api': del os.pidfd_open
if mode == 'missing-signal-api': del signal.pidfd_send_signal
sys.argv = [guardian, '80', '500']
code = runpy.run_path(guardian)['main']()
rem = r_read(Path(f'/proc/self/task/{opid}/children')).split()
print(json.dumps({'mode':mode,'pid':opid,'code':code,'calls':calls,'commandAttempts':attempts,'reaped':reaped,'remainingChildren':rem}))
raise SystemExit(code)`);
for (const mode of ["supported", "missing-open-api", "missing-signal-api", "pidfd-enosys", "pidfd-denied", "signal-enosys", "signal-denied",
  "child-pidfd-denied", "term-denied", "kill-denied", "term-undelivered", "kill-undelivered", "proc-missing", "proc-denied",
  "proc-child-denied", "subreaper-set-denied", "subreaper-get-denied", "subreaper-unconfirmed"])
  test(`R3: guardian prerequisite ${mode} verifies capabilities before readiness or any command`, () => {
    const input = mode === "supported" ? { type: "stop" } : { type: "start", command: "must-never-execute", args: [] };
    const r = spawnSync("python3", [capabilityProbe, mode, guardianFile], { env: baseEnv, encoding: "utf8", timeout: 5000, stdio: ["pipe", "pipe", "pipe", "pipe"], input: `${JSON.stringify(input)}\n` });
    assert.equal(r.error, undefined); assert.equal(r.stderr, "");
    const ev = JSON.parse(r.stdout), tel = r.output[3].trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    writeFileSync(join(artifacts, `capability-${mode}.json`), JSON.stringify({ ...ev, telemetry: tel }));
    assert.deepEqual(ev.commandAttempts, []); assert.deepEqual(ev.remainingChildren, []); assert(!tel.some((x) => x.type === "spawn"));
    if (mode === "supported") {
      assert.equal(r.status, 0); assert.equal(ev.code, 0); assert.equal(tel[0].type, "guardian"); assert.equal(tel[0].ready, true); assert.equal(tel.at(-1).type, "stopped");
      assert.deepEqual(ev.calls.filter((c) => c.operation === "pidfd_send_signal").map((c) => c.signal), [0, 15, 9]);
      assert.deepEqual(ev.reaped.map((c) => c.exitCode), [0, -9]);
      assert.equal(ev.calls.filter((c) => c.operation === "pidfd_open").length, 3);
      assert.deepEqual(ev.calls.filter((c) => c.operation === "prctl").map((c) => c.option), [36, 37]);
    } else {
      assert.equal(r.status, 1); assert.equal(ev.code, 1); assert.equal(tel.length, 1);
      assert.equal(tel[0].type, "failure"); assert.equal(tel[0].code, "PREREQUISITE"); assert(!tel.some((x) => x.type === "guardian"));
    }
  });

for (const exitCode of [143, 7])
  test(`TERM wrapper exit${exitCode} ${exitCode === 143 ? "requires owned signal evidence and complete descendant reaping" : "remains failure despite owned TERM and complete reaping"}`, async () => {
    const rt = createOwnedRuntime({ graceMs: 100, killMs: 1000 });
    try {
      const code = `import {spawn} from 'node:child_process';process.on('SIGTERM',()=>process.exit(${exitCode}));const g=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)"],{stdio:['ignore','pipe','inherit']});g.stdout.once('data',()=>console.log(JSON.stringify({grandchild:g.pid})));`;
      const child = rt.launch(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] }, { service: true, label: "controlled TERM wrapper" });
      const { grandchild } = JSON.parse((await rt.guard(once(child.stdout, "data", { signal: AbortSignal.timeout(2000) })))[0].toString());
      if (exitCode === 143) await rt.shutdown(); else await assert.rejects(rt.shutdown(), /exited unexpectedly \(7\)/);
      assert.equal(child.exitCode, exitCode); assert.deepEqual(child.terminationSignals, ["SIGTERM"]);
      assert.equal(rt.cleanupComplete, true); assert.equal(rt.failure === undefined, exitCode === 143);
      assert(rt.outcomes.every((r) => r.childrenReaped && r.guardianClosed));
      for (const pid of [...rt.pids, grandchild]) assert.equal(alive(pid), false);
      writeFileSync(join(artifacts, `term-wrapper-${exitCode}.json`), JSON.stringify({ pids: [...rt.pids, grandchild], outcomes: rt.outcomes }));
    } finally { await rt.shutdown().catch(() => {}); rt.dispose(); }
  });

test("unsolicited real service exit143 aborts immediately and remains failure after cleanup", async () => {
  const rt = createOwnedRuntime({ graceMs: 100, killMs: 500 });
  try {
    const child = rt.launch(process.execPath, ["-e", "setTimeout(()=>process.exit(143),30)"], { stdio: "ignore" }, { service: true, label: "unsolicited143" });
    const [code] = await once(child, "exit", { signal: AbortSignal.timeout(2000) });
    assert.equal(code, 143); assert.equal(rt.signal.aborted, true); assert.throws(() => rt.check());
    assert.deepEqual(child.terminationSignals, []); await assert.rejects(rt.shutdown(), /exited unexpectedly \(143\)/);
    assert.equal(rt.cleanupComplete, true);
    for (const pid of rt.pids) assert.equal(alive(pid), false);
    writeFileSync(join(artifacts, "unsolicited143.json"), JSON.stringify({ pids: rt.pids, outcomes: rt.outcomes }));
  } finally { await rt.shutdown().catch(() => {}); rt.dispose(); }
});
