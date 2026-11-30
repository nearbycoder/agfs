import type { SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverFixture } from "./server-expansion-fixture.test-utils";
import type { RequestAuth } from "./authz";

const state = vi.hoisted(() => ({ database: null as any, remove: vi.fn() }));
vi.mock("./bindings", () => ({
  requireResourceBindings: () => ({ DB: { prepare: (q: string) => state.database.prepare(q), batch: (qs: unknown[]) => state.database.batch(qs) }, FILES_BUCKET: { delete: state.remove } }),
}));
import { createSnapshot, restoreSnapshot } from "./snapshots";
import { collectGarbage } from "./background";

let fx: ReturnType<typeof serverFixture>, objects: Set<string>, beforeBatch: () => void | Promise<void>, beforeStatement: (i: number) => void;
const auth: RequestAuth = { authSource: "session", user: { id: "alice", email: "alice@example.test", name: "Alice" } };
const tables = ["entries", "recovery", "snapshots", "snapshot_entries", "object_pins", "change_log", "share_links", "index_jobs", "index_job_status", "object_usage", "object_gc"] as const;
const exec = (q: string) => fx.sqlite.exec(q);
const all = (q: string, ...p: SQLInputValue[]) => fx.sqlite.prepare(q).all(...p);
const entry = (id: string, path: string, owner = "alice", kind = "file") => {
  fx.entry(id, path, owner, kind, kind === "file" ? id : null);
  if (kind === "file") { objects.add(id); fx.sqlite.prepare("INSERT INTO object_usage VALUES(?,?,NULL,10)").run(id, owner); }
};
async function fixture(requestAuth = auth, path = "/scope") {
  const owner = requestAuth.user.id;
  entry("folder", path, owner, "folder"); entry("old-a", `${path}/a`, owner); entry("old-b", `${path}/b`, owner);
  const snapshot = await createSnapshot(requestAuth, { name: "Before", path, days: 1 });
  exec("DELETE FROM entries WHERE id IN ('old-a','old-b')");
  entry("current-a", `${path}/a`, owner); entry("current-b", `${path}/b`, owner); entry("current-extra", `${path}/extra`, owner);
  exec("INSERT INTO object_gc VALUES('old-a',1),('old-b',1)"); return snapshot;
}
const persistedState = () => Object.fromEntries(tables.map((t) => [t, all(`SELECT * FROM ${t} ORDER BY rowid`)]));
const expireAt = (id: string, at: number) => { fx.sqlite.prepare("UPDATE snapshots SET expires_at=? WHERE id=?").run(at, id); fx.sqlite.prepare("UPDATE object_pins SET expires_at=? WHERE reference_id=?").run(at, id); };
const databaseClock = (at: number) => { const clock = { now: at }; fx.sqlite.function("julianday", (_v: SQLInputValue) => clock.now / 86400000 + 2440587.5); fx.sqlite.function("unixepoch", () => Math.floor(clock.now / 1000)); return clock; };

beforeEach(() => {
  fx = serverFixture(); objects = new Set(); beforeBatch = () => {}; beforeStatement = () => {};
  state.remove.mockReset().mockImplementation(async (keys: string[]) => { for (const k of keys) objects.delete(k); });
  let inBatch = false, stmtIdx = 0; fx.beforeStatement = () => { if (inBatch) beforeStatement(stmtIdx++); };
  state.database = {
    prepare: fx.binding.prepare,
    batch: async (qs: Parameters<typeof fx.binding.batch>[0]) => {
      const h = beforeBatch; beforeBatch = () => {}; await h(); inBatch = true; stmtIdx = 0;
      try { return await fx.binding.batch(qs); } finally { inBatch = false; }
    },
  };
});
afterEach(() => { fx.sqlite.close(); vi.restoreAllMocks(); });

describe("snapshot restore transaction safety", () => {
  it("rejects a stale request clock after snapshot expiry and actual GC without changing retained or live data", async () => {
    const snapshot = await fixture(), now = Date.now(); expireAt(snapshot.id, now - 2000); vi.spyOn(Date, "now").mockReturnValue(now - 60000);
    let afterGc: ReturnType<typeof persistedState> | undefined;
    beforeBatch = async () => {
      await collectGarbage(); expect(state.remove).toHaveBeenCalledWith(["old-a", "old-b"]);
      expect(objects.has("old-a")).toBe(false); expect(objects.has("old-b")).toBe(false); afterGc = persistedState();
    };
    await expect(restoreSnapshot(auth, snapshot.id)).rejects.toMatchObject({ status: 409 });
    expect(afterGc).toBeDefined(); expect(persistedState()).toEqual(afterGc);
  });
  it("rejects expiry while the batch waits to execute with a frozen request clock", async () => {
    const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now);
    const clock = databaseClock(now), snapshot = await fixture(); expireAt(snapshot.id, now + 1000);
    beforeBatch = () => { clock.now = now + 1000; }; const before = persistedState();
    await expect(restoreSnapshot(auth, snapshot.id)).rejects.toMatchObject({ status: 409 }); expect(persistedState()).toEqual(before);
  });
  it.each([1, 2, 3])("uses one eligibility decision when expiry passes before batch statement %i", async (index) => {
    const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now);
    const clock = databaseClock(now), snapshot = await fixture(); expireAt(snapshot.id, now + 1000);
    const before = persistedState(); beforeStatement = (c) => { if (c === index) clock.now = now + 2000; };
    await expect(restoreSnapshot(auth, snapshot.id)).resolves.toEqual({ ok: true, restored: 3 });
    expect(all("SELECT path,r2_key FROM entries WHERE owner_id='alice' ORDER BY path")).toEqual([{ path: "/scope", r2_key: null }, { path: "/scope/a", r2_key: "old-a" }, { path: "/scope/b", r2_key: "old-b" }]);
    expect(all("SELECT path,r2_key,reason FROM recovery WHERE owner_id='alice' ORDER BY path")).toEqual([{ path: "/scope", r2_key: null, reason: "trash" }, { path: "/scope/a", r2_key: "current-a", reason: "trash" }, { path: "/scope/b", r2_key: "current-b", reason: "trash" }, { path: "/scope/extra", r2_key: "current-extra", reason: "trash" }]);
    for (const t of ["snapshots", "snapshot_entries", "object_pins"]) expect(persistedState()[t]).toEqual(before[t]);
    await collectGarbage(); expect(state.remove).not.toHaveBeenCalled(); expect(objects.has("old-a")).toBe(true); expect(objects.has("old-b")).toBe(true);
  });
  it("restores normally, retains every overwritten entry, and isolates owners and literal prefixes", async () => {
    const snapshot = await fixture(auth, "/scope%_"); entry("neighbor", "/scope%_-neighbor"); entry("foreign", "/scope%_/a", "bob");
    const before = persistedState(); await expect(restoreSnapshot(auth, snapshot.id)).resolves.toEqual({ ok: true, restored: 3 });
    const after = persistedState();
    for (const id of ["neighbor", "foreign"]) expect(after.entries.find((r) => r.id === id)).toEqual(before.entries.find((r) => r.id === id));
    expect(all("SELECT path,r2_key FROM entries WHERE owner_id='alice' AND path!='/scope%_-neighbor' ORDER BY path")).toEqual([{ path: "/scope%_", r2_key: null }, { path: "/scope%_/a", r2_key: "old-a" }, { path: "/scope%_/b", r2_key: "old-b" }]);
    expect(after.recovery).toHaveLength(4); expect(new Set(after.recovery.map((r) => r.group_id)).size).toBe(1);
    expect(after.recovery.every((r) => r.owner_id === "alice" && r.reason === "trash")).toBe(true);
    for (const t of ["snapshots", "snapshot_entries", "object_pins"]) expect(after[t]).toEqual(before[t]);
  });
  it("restores into an empty destination without relying on retention row counts", async () => {
    const snapshot = await fixture(); exec("DELETE FROM entries");
    await expect(restoreSnapshot(auth, snapshot.id)).resolves.toEqual({ ok: true, restored: 3 });
    expect(fx.sqlite.prepare("SELECT count(*) AS n FROM recovery").get()!.n).toBe(0);
    expect(all("SELECT path FROM entries ORDER BY path")).toEqual([{ path: "/scope" }, { path: "/scope/a" }, { path: "/scope/b" }]);
  });
  it("restores an empty snapshot by retaining and removing the current subtree", async () => {
    const snapshot = await createSnapshot(auth, { name: "Empty", path: "/scope", days: 1 }); entry("current", "/scope");
    await expect(restoreSnapshot(auth, snapshot.id)).resolves.toEqual({ ok: true, restored: 0 });
    expect(all("SELECT * FROM entries")).toEqual([]); expect(all("SELECT r2_key FROM recovery")).toEqual([{ r2_key: "current" }]); expect(all("SELECT id FROM snapshots")).toEqual([{ id: snapshot.id }]);
  });
  it.each(["deleted", "expired", "owner changed"])("rejects a snapshot race before the batch: %s", async (race) => {
    const snapshot = await fixture(); let raced: ReturnType<typeof persistedState> | undefined;
    beforeBatch = () => {
      if (race === "deleted") fx.sqlite.prepare("DELETE FROM snapshots WHERE id=?").run(snapshot.id);
      if (race === "expired") expireAt(snapshot.id, 1);
      if (race === "owner changed") fx.sqlite.prepare("UPDATE snapshots SET owner_id='bob' WHERE id=?").run(snapshot.id);
      raced = persistedState();
    };
    await expect(restoreSnapshot(auth, snapshot.id)).rejects.toMatchObject({ status: 409 }); expect(persistedState()).toEqual(raced);
  });
  it.each([
    ["deleted", "DELETE FROM entries WHERE id='parent'"], ["file", "UPDATE entries SET kind='file' WHERE id='parent'"],
    ["foreign owner", "UPDATE entries SET owner_id='bob' WHERE id='parent'"],
  ])("rejects an unavailable parent at transaction time: %s", async (_label, mutation) => {
    entry("parent", "/parent", "alice", "folder"); const snapshot = await fixture(auth, "/parent/scope"); let raced: ReturnType<typeof persistedState> | undefined;
    beforeBatch = () => { exec(mutation); raced = persistedState(); };
    await expect(restoreSnapshot(auth, snapshot.id)).rejects.toMatchObject({ status: 409 }); expect(persistedState()).toEqual(raced);
  });
  it.each([
    ["paused", "UPDATE workspaces SET paused=1"], ["removed member", "DELETE FROM workspace_members"],
    ["viewer", "UPDATE workspace_members SET role='viewer'"], ["over quota", "UPDATE workspaces SET storage_limit=1"],
  ])("rechecks workspace policy at transaction time: %s", async (_label, mutation) => {
    exec("INSERT INTO user(id,email) VALUES('ws_team','ws_team@example.test'); INSERT INTO workspaces(id,name,created_by,created_at) VALUES('ws_team','Team','alice',1); INSERT INTO workspace_members VALUES('ws_team','alice','owner',1);");
    const wsAuth: RequestAuth = { ...auth, user: { ...auth.user, id: "ws_team" }, actor: auth.user, workspaceId: "ws_team", workspaceRole: "owner" };
    const snapshot = await fixture(wsAuth); beforeBatch = () => exec(mutation); const before = persistedState();
    await expect(restoreSnapshot(wsAuth, snapshot.id)).rejects.toMatchObject({ status: 409 }); expect(persistedState()).toEqual(before);
  });
  it("preserves session, permission, path and owner authorization", async () => {
    const snapshot = await fixture(), before = persistedState();
    for (const req of [
      { ...auth, authSource: "api-token" as const, permissions: ["manage", "write", "delete"] as const },
      { ...auth, permissions: ["write", "delete"] as const }, { ...auth, permissions: ["manage", "delete"] as const },
      { ...auth, permissions: ["manage", "write"] as const }, { ...auth, pathPrefix: "/elsewhere" }, { ...auth, workspacePaused: true },
    ]) await expect(restoreSnapshot({ ...req, permissions: req.permissions ? [...req.permissions] : undefined }, snapshot.id)).rejects.toMatchObject({ status: 403 });
    await expect(restoreSnapshot({ ...auth, user: { ...auth.user, id: "bob" } }, snapshot.id)).rejects.toMatchObject({ status: 404 });
    expect(persistedState()).toEqual(before);
  });
  it.each(["recovery", "entries"])("rolls back all changes if insertion into %s fails", async (table) => {
    const snapshot = await fixture();
    exec(`CREATE TRIGGER fail_restore BEFORE INSERT ON ${table} WHEN NEW.path='/scope/b' BEGIN SELECT RAISE(ABORT,'restore failed'); END`);
    const before = persistedState(); await expect(restoreSnapshot(auth, snapshot.id)).rejects.toThrow("restore failed"); expect(persistedState()).toEqual(before);
  });
});
