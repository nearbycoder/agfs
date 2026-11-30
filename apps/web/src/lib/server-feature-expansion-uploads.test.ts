import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashSecret } from "@agfs/db";
import { serverFixture, deferred } from "./server-expansion-fixture.test-utils";
const state = vi.hoisted(() => ({ fixture: null as any, put: vi.fn(), remove: vi.fn(), head: vi.fn(), abort: vi.fn(), complete: vi.fn(), commit: vi.fn() }));
vi.mock("./bindings", () => ({
  requireResourceBindings: () => ({ DB: { prepare: (q: string) => state.fixture.binding.prepare(q), batch: (q: unknown[]) => state.fixture.binding.batch(q) },
    FILES_BUCKET: { put: state.put, delete: state.remove, head: state.head, resumeMultipartUpload: () => ({ abort: state.abort, complete: state.complete }) } }),
  requireStringBindings: () => ({ APP_URL: "https://agfs.dev" }), getBindings: () => ({}),
}));
vi.mock("./fs", () => ({ commitUpload: state.commit, createUploadIntent: vi.fn() }));
import { putDirectUploadBlob } from "./api-v1";
import { abandonUploads } from "./resource-controls";
import { collectGarbage, queueObject, cleanupExpired } from "./background";
import { atomicBatch } from "./atomic-batch";
import { completeMultipart } from "./uploads";

const auth = { authSource: "session", user: { id: "alice", email: "alice@example.test", name: "Alice" } } as const;
const uploadToken = "test-upload-token-not-a-real-secret";
let f: ReturnType<typeof serverFixture>, at: number, objects: Map<string, string>;
const exec = (q: string) => f.sqlite.exec(q);
const one = (q: string, ...p: any[]) => f.sqlite.prepare(q).get(...p);
const count = (t: string) => one(`SELECT count(*) AS n FROM ${t}`)!.n;
const upload = (multipart = false) => {
  f.sqlite.prepare("INSERT INTO uploads(id,owner_id,path,content_type,size,object_key,upload_token_hash,status,expires_at,multipart_id) VALUES('upload','alice','/file','text/plain',4,'key',?,'pending',?,?)").run(hashSecret(uploadToken), at + 10000, multipart ? "multipart" : null);
  if (multipart) exec("INSERT INTO upload_parts VALUES('upload',1,'digest','etag',4)");
};
const put = () => putDirectUploadBlob("upload", new Request("https://agfs.dev/api/v1/fs/uploads/upload/blob", { method: "PUT", headers: { "x-agfs-upload-token": uploadToken, "content-length": "4" }, body: "body" }));
beforeEach(() => {
  f = serverFixture(); state.fixture = f; at = Date.now() + 1000; objects = new Map(); vi.spyOn(Date, "now").mockImplementation(() => at);
  state.put.mockReset().mockImplementation(async (key, body, opts) => { expect(opts.onlyIf).toEqual({ etagDoesNotMatch: "*" }); if (objects.has(key)) return null; objects.set(key, await new Response(body).text()); return { etag: "etag", size: 4 }; });
  state.remove.mockReset().mockImplementation(async (keys) => { for (const k of typeof keys === "string" ? [keys] : keys) objects.delete(k); });
  state.head.mockReset().mockImplementation(async (k) => objects.has(k) ? { etag: "etag", size: 4 } : null);
  state.abort.mockReset().mockResolvedValue(undefined);
  state.complete.mockReset().mockImplementation(async () => { objects.set("key", "body"); return { etag: "etag", size: 4 }; });
  state.commit.mockReset().mockImplementation(async (_auth, id) => {
    if (!one("SELECT * FROM uploads WHERE id=? AND status IN ('pending','completing')", id)) throw new Error("Upload no longer active");
    f.entry("live", "/file", "alice", "file", "key"); f.sqlite.prepare("UPDATE uploads SET status='committed' WHERE id=?").run(id); return { path: "/file" };
  });
});
afterEach(() => { f.sqlite.close(); vi.restoreAllMocks(); });

describe("direct upload abandonment and physical cleanup", () => {
  it.each([false, true])("requeues a late object after GC, reservation removed=%s", async (removeReservation) => {
    upload(); const started = deferred(), finish = deferred();
    state.put.mockImplementationOnce(async () => { started.resolve(); await finish.promise; objects.set("key", "body"); return { etag: "etag" }; });
    const response = put(); await started.promise; await abandonUploads(auth, ["upload"], false);
    if (removeReservation) { at += 10001; await cleanupExpired(); } else { exec("INSERT INTO object_gc VALUES('key',1)"); await collectGarbage(); }
    expect(objects.has("key")).toBe(false); expect(one("SELECT 1 FROM object_gc")).toBeUndefined();
    finish.resolve(); expect((await response).status).toBe(409); expect(objects.get("key")).toBe("body");
    expect(one("SELECT 1 FROM object_gc WHERE r2_key='key'")).toBeDefined();
    await collectGarbage(); expect(objects.has("key")).toBe(false);
  });
  it("preserves a successful commit while an earlier PUT finalizer settles", async () => {
    upload(); const started = deferred(), finish = deferred();
    state.put.mockImplementationOnce(async () => { objects.set("key", "body"); started.resolve(); await finish.promise; return { etag: "etag" }; });
    const response = put(); await started.promise; await state.commit(auth.user, "upload");
    expect((await abandonUploads(auth, ["upload"], false)).results[0].status).toBe("not-pending");
    exec("INSERT INTO object_gc VALUES('key',1)"); await collectGarbage();
    finish.resolve(); expect((await response).status).toBe(200); await collectGarbage(); expect(objects.get("key")).toBe("body");
  });
  it("retains a newer cleanup intent while an earlier R2 deletion response is in flight", async () => {
    upload(); const started = deferred(), finish = deferred(), deleted = deferred(), ackDelete = deferred();
    state.put.mockImplementationOnce(async () => { started.resolve(); await finish.promise; objects.set("key", "body"); return { etag: "etag" }; });
    const response = put(); await started.promise; await abandonUploads(auth, ["upload"], false); exec("INSERT INTO object_gc VALUES('key',1)");
    state.remove.mockImplementationOnce(async () => { objects.delete("key"); deleted.resolve(); await ackDelete.promise; });
    const gc = collectGarbage(); await deleted.promise;
    finish.resolve(); expect((await response).status).toBe(409); ackDelete.resolve(); await gc;
    expect(objects.get("key")).toBe("body"); expect(one("SELECT 1 FROM object_gc WHERE r2_key='key'")).toBeDefined();
    await collectGarbage(); expect(objects.has("key")).toBe(false);
  });
  it("handles duplicate PUTs and retries after a lost response with create-only bytes", async () => {
    upload(); expect((await put()).status).toBe(200); expect((await put()).status).toBe(409); expect(objects.get("key")).toBe("body");
    await abandonUploads(auth, ["upload"], false); expect((await put()).status).toBe(404);
    at += 10001; await cleanupExpired(); expect(objects.has("key")).toBe(false);
  });
  it("requeues partial writes even when R2 rejects after abandonment and reservation removal", async () => {
    upload();
    state.put.mockImplementationOnce(async () => { await abandonUploads(auth, ["upload"], false); at += 10001; await cleanupExpired(); objects.set("key", "partial"); throw new Error("R2 interrupted"); });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await put()).status).toBe(500); await collectGarbage(); expect(objects.has("key")).toBe(false); expect(log).toHaveBeenCalled();
  });
  it("survives baseline GC acknowledgement after a new finalizer renews a missing reservation", async () => {
    upload(); const started = deferred(), finish = deferred();
    state.put.mockImplementationOnce(async () => { started.resolve(); await finish.promise; objects.set("key", "body"); return { etag: "etag" }; });
    const response = put(); await started.promise; await abandonUploads(auth, ["upload"], false); exec("INSERT INTO object_gc VALUES('key',1)");
    const legacy = f.sqlite.prepare("SELECT r2_key FROM object_gc AS gc WHERE NOT EXISTS (SELECT 1 FROM entries WHERE r2_key=gc.r2_key) AND NOT EXISTS (SELECT 1 FROM recovery WHERE r2_key=gc.r2_key) AND NOT EXISTS (SELECT 1 FROM object_pins WHERE object_key=gc.r2_key AND expires_at>unixepoch()*1000) AND NOT EXISTS (SELECT 1 FROM uploads WHERE object_key=gc.r2_key AND status IN ('pending','completing')) ORDER BY created_at LIMIT 100").all();
    expect(legacy).toEqual([{ r2_key: "key" }]); objects.delete("key"); exec("DELETE FROM uploads WHERE id='upload'");
    finish.resolve(); expect((await response).status).toBe(409);
    const encoded = JSON.stringify(legacy.map((r) => r.r2_key));
    f.sqlite.prepare("DELETE FROM object_usage WHERE object_key IN (SELECT value FROM json_each(?))").run(encoded);
    f.sqlite.prepare("DELETE FROM object_gc WHERE r2_key IN (SELECT value FROM json_each(?))").run(encoded);
    expect(one("SELECT 1 FROM object_gc")).toBeUndefined(); expect(one("SELECT 1 FROM resource_object_gc")).toBeDefined();
    await collectGarbage(); expect(objects.has("key")).toBe(false); expect(one("SELECT 1 FROM resource_object_gc")).toBeUndefined();
  });
  it("renews duplicate and delete/recreate intents without ABA and retries partial R2 batches", async () => {
    objects.set("a", "a"); objects.set("b", "b"); await atomicBatch([queueObject("a"), queueObject("b")]);
    const old = one("SELECT generation FROM resource_object_gc WHERE r2_key='a'")!.generation as number;
    await atomicBatch([queueObject("a")]); expect(one("SELECT generation FROM resource_object_gc WHERE r2_key='a'")!.generation).toBeGreaterThan(old);
    exec("DELETE FROM object_gc WHERE r2_key='a'"); await atomicBatch([queueObject("a")]);
    state.remove.mockImplementationOnce(async () => { objects.delete("a"); throw new Error("partial batch failure"); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await collectGarbage(); expect(count("resource_object_gc")).toBe(2);
    await collectGarbage(); expect(objects.size).toBe(0); expect(count("resource_object_gc")).toBe(0);
  });
  it("rechecks an appearing live reference before deleting bytes", async () => {
    objects.set("key", "body"); await atomicBatch([queueObject("key")]);
    f.beforeStatement = (q) => { if (q.startsWith("SELECT r2_key,generation FROM resource_object_gc AS gc")) { f.beforeStatement = () => {}; f.entry("live", "/file", "alice", "file", "key"); } };
    await collectGarbage(); expect(state.remove).not.toHaveBeenCalled(); expect(objects.get("key")).toBe("body");
    exec("DELETE FROM entries WHERE id='live'"); await collectGarbage(); expect(objects.size).toBe(0);
  });
  it("bounds candidate reads and advances past referenced objects without dropping intents", async () => {
    for (let i = 0; i < 101; i++) { const k = `a${String(i).padStart(3, "0")}`; f.entry(k); objects.set(k, k); f.sqlite.prepare("INSERT INTO object_gc VALUES(?,1)").run(k); }
    objects.set("z", "orphan"); exec("INSERT INTO object_gc VALUES('z',1)");
    await collectGarbage(); expect(state.remove).not.toHaveBeenCalled();
    await collectGarbage(); expect(state.remove).toHaveBeenCalledWith(["z"]); expect(objects.size).toBe(101); expect(count("resource_object_gc")).toBe(101);
  });
  it("records full collector SQL, trigger writes, R2 operations and idle cost", async () => {
    const tc = () => Number(one("SELECT total_changes() AS n")!.n);
    f.reset(); const before = tc(); await collectGarbage();
    const idle = { roundTrips: f.trips, statements: f.calls.length, changedRows: tc() - before, r2DeleteCalls: state.remove.mock.calls.length };
    expect(idle).toEqual({ roundTrips: 2, statements: 2, changedRows: 0, r2DeleteCalls: 0 });
    for (let i = 0; i < 150; i++) { const k = `object${i}`; objects.set(k, "body"); f.sqlite.prepare("INSERT INTO object_gc VALUES(?,1)").run(k); f.sqlite.prepare("INSERT INTO object_usage VALUES(?,'alice',NULL,4)").run(k); }
    f.reset(); const changes = tc(), cpu = process.cpuUsage(); await collectGarbage(); const used = process.cpuUsage(cpu);
    const active = { roundTrips: f.trips, statements: f.calls.length, changedRows: tc() - changes, r2DeleteCalls: state.remove.mock.calls.length, r2KeysSubmitted: state.remove.mock.calls[0][0].length, processCpuMicroseconds: used.user + used.system, plans: f.calls.filter((r) => r.query.startsWith("SELECT")).map((r) => f.plan(r.query, r.params)) };
    expect(active).toMatchObject({ roundTrips: 5, statements: 7, changedRows: 301, r2DeleteCalls: 1, r2KeysSubmitted: 100 });
    writeFileSync(join(tmpdir(), "agfs-server-feature-gc-20261022.json"), JSON.stringify({ measurement: "Real collector, local SQLite and synthetic R2. R2 calls/keys count request operations, not billed classes or bytes. total_changes includes triggers, not billed D1 rows_written; query plans are not rows_read. Local process CPU includes test/SQLite overhead.", idle, active }, null, 2) + "\n");
  });
});

describe("multipart completion claims", () => {
  it("refuses a completion when abandonment wins before the claim", async () => {
    upload(true);
    f.beforeStatement = (q) => { if (/^update "uploads" set "status"/.test(q)) { f.beforeStatement = () => {}; exec("UPDATE uploads SET status='expired' WHERE id='upload'"); } };
    await expect(completeMultipart(auth, "upload")).rejects.toMatchObject({ status: 409 });
    expect(state.complete).not.toHaveBeenCalled(); expect(state.commit).not.toHaveBeenCalled();
    at += 10001; await cleanupExpired(); expect(state.abort).toHaveBeenCalledOnce();
  });
  it("prevents abandonment after claim and permits retry of a lost completion result", async () => {
    upload(true); const started = deferred(), finish = deferred();
    state.complete.mockImplementationOnce(async () => { started.resolve(); await finish.promise; objects.set("key", "body"); return { etag: "etag" }; });
    const completion = completeMultipart(auth, "upload"); await started.promise;
    expect((await abandonUploads(auth, ["upload"], false)).results[0].status).toBe("not-pending");
    finish.resolve(); await completion;
    expect(await completeMultipart(auth, "upload")).toEqual({ ok: true }); expect(state.complete).toHaveBeenCalledOnce(); expect(objects.get("key")).toBe("body");
  });
  it("requeues an object completing after expiry cleanup removed its reservation", async () => {
    upload(true); const started = deferred(), finish = deferred();
    state.complete.mockImplementationOnce(async () => { started.resolve(); await finish.promise; objects.set("key", "body"); return { etag: "etag" }; });
    const completion = completeMultipart(auth, "upload"); await started.promise;
    at += 10001; await cleanupExpired(); finish.resolve();
    await expect(completion).rejects.toThrow("Upload no longer active");
    await collectGarbage(); expect(objects.has("key")).toBe(false);
  });
});
