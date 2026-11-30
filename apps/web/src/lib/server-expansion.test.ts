import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { readFileSync } from "node:fs";
import { serverFixture } from "./server-expansion-fixture.test-utils";
import type { RequestAuth } from "./authz";

const state = vi.hoisted(() => ({ fixture: null as any, put: vi.fn() }));
vi.mock("./bindings", () => ({
  requireResourceBindings: () => ({ DB: { prepare: (q: string) => state.fixture.binding.prepare(q), batch: (q: unknown[]) => state.fixture.binding.batch(q) }, FILES_BUCKET: { put: state.put } }),
  requireStringBindings: () => ({ APP_URL: "https://agfs.dev" }), getBindings: () => ({}),
}));
import { fileNotesApi, collectionsApi, recordRecentFile } from "./platform-extensions-api";
import { changes } from "./platform-api";
import { health, evaluateHealth } from "./operations";
import { validateDraftPaths, applyDraft } from "./drafts";
import { startMultipart } from "./uploads";
import { listShares } from "./fs";

const auth: RequestAuth = { authSource: "session", user: { id: "alice", email: "alice@example.test", name: "Alice" } };
let f: ReturnType<typeof serverFixture>;
const get = (path: string) => new Request(`https://agfs.dev/api/v1/platform${path}`);
const body = async (r: Promise<Response | null>) => (await r)!.json();
const exec = (q: string) => f.sqlite.exec(q);
const one = (q: string, ...p: any[]) => f.sqlite.prepare(q).get(...p)!;
const all = (q: string, ...p: any[]) => f.sqlite.prepare(q).all(...p);
const count = (t: string, w = "") => one(`SELECT count(*) AS n FROM ${t}${w ? ` WHERE ${w}` : ""}`).n;
beforeEach(() => { f = serverFixture(); state.fixture = f; state.put.mockReset().mockResolvedValue({ etag: "written" }); });
afterEach(() => { f.sqlite.close(); vi.restoreAllMocks(); });

describe("#39 joined file-note reads", () => {
  it.each([null, "", "private text"])("reads note %j and entry in one request", async (value) => {
    f.entry("file");
    if (value !== null) f.sqlite.prepare("INSERT INTO entry_notes VALUES('file','alice',?,'alice',3,123)").run(value);
    expect(await body(fileNotesApi(get("/notes?path=/file"), auth, "/notes"))).toEqual({
      entry: { id: "file", path: "/file" }, canEdit: true, note: value === null ? null : { body: value, revision: 3, updatedAt: 123, author: "alice" },
    });
    expect(f.trips).toBe(1);
  });
  it("does not expose another owner's entry or inconsistent note", async () => {
    f.entry("other", "/file", "bob");
    await expect(fileNotesApi(get("/notes?path=/file"), auth, "/notes")).rejects.toMatchObject({ status: 404 });
    f.entry("mine", "/mine"); exec("INSERT INTO entry_notes VALUES('mine','bob','foreign','bob',1,123)");
    expect(await body(fileNotesApi(get("/notes?path=/mine"), auth, "/notes"))).toMatchObject({ note: null });
  });
  it("checks scoped authorization before reading and preserves revision conflicts", async () => {
    await expect(fileNotesApi(get("/notes?path=/file"), { ...auth, pathPrefix: "/allowed" }, "/notes")).rejects.toMatchObject({ status: 403 });
    expect(f.trips).toBe(0); f.entry("file"); exec("INSERT INTO entry_notes VALUES('file','alice','new','alice',2,123)");
    await expect(fileNotesApi(new Request("https://agfs.dev", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "/file", entryId: "file", body: "stale", revision: 1 }) }), auth, "/notes")).rejects.toMatchObject({ status: 409 });
    expect(one("SELECT body FROM entry_notes").body).toBe("new");
  });
});

describe("#40 collection item snapshot", () => {
  beforeEach(() => exec("INSERT INTO collections VALUES('collection','alice','alice','Mine',1)"));
  it("distinguishes an empty owned collection from a missing one in one call", async () => {
    expect(await body(collectionsApi(get("/collections/collection/items"), auth, "/collections/collection/items"))).toEqual({ items: [] });
    expect(f.trips).toBe(1);
    await expect(collectionsApi(get("/collections/missing/items"), auth, "/collections/missing/items")).rejects.toMatchObject({ status: 404 });
  });
  it("sorts and bounds results, omitting foreign entries even with inconsistent membership", async () => {
    const insert = f.sqlite.prepare("INSERT INTO collection_entries VALUES('collection',?)");
    for (let i = 0; i < 205; i++) { f.entry(`e${i}`, `/f${String(i).padStart(3, "0")}`); insert.run(`e${i}`); }
    f.entry("foreign", "/a", "bob"); insert.run("foreign");
    const result = await body(collectionsApi(get("/collections/collection/items"), auth, "/collections/collection/items"));
    expect(result.items).toHaveLength(200); expect(result.items[0].path).toBe("/f000"); expect(result.items.at(-1).path).toBe("/f199"); expect(f.trips).toBe(1);
    const plan = f.plan(f.calls[0].query, f.calls[0].params);
    expect(plan).toContain("sqlite_autoindex_collection_entries_1 (collection_id=?)"); expect(plan).not.toContain("entries_owner_parent_path_idx");
  });
  it("retains actor, owner, and session boundaries", async () => {
    const bob = { id: "bob", email: "bob@example.test", name: "Bob" };
    for (const denied of [{ ...auth, actor: bob }, { ...auth, user: bob }])
      await expect(collectionsApi(get("/collections/collection/items"), denied, "/collections/collection/items")).rejects.toMatchObject({ status: 404 });
    await expect(collectionsApi(get("/collections/collection/items"), { ...auth, authSource: "token" } as any, "/collections/collection/items")).rejects.toMatchObject({ status: 403 });
  });
});

describe("#41 change checkpoints", () => {
  it("reads max and retention floor in one call, isolated to the owner", async () => {
    f.entry("mine"); f.entry("other", "/other", "bob");
    expect(await changes(auth, {})).toEqual({ checkpoint: 1, changes: [], nextCursor: null }); expect(f.trips).toBe(1);
    exec("INSERT INTO change_watermarks VALUES('alice',10)"); expect((await changes(auth, {})).checkpoint).toBe(10);
  });
  it("keeps expired and invalid cursor checks and literal path scoping", async () => {
    exec("INSERT INTO change_watermarks VALUES('alice',5)");
    await expect(changes(auth, { since: 4 })).rejects.toMatchObject({ status: 410 });
    await expect(changes(auth, { since: 5, through: 6 })).rejects.toMatchObject({ status: 400 });
    exec("DELETE FROM change_watermarks"); f.entry("a", "/a%_/file"); f.entry("b", "/axb/file"); f.entry("c", "/a%_/other", "bob"); f.reset();
    expect((await changes(auth, { path: "/a%_", since: 0 })).changes.map((r: any) => r.path)).toEqual(["/a%_/file"]);
    expect(f.trips).toBe(2);
  });
});

describe("#42 health read batch", () => {
  it("returns all seven sections in one transaction and excludes other owners", async () => {
    const minute = Math.floor(Date.now() / 60000);
    f.sqlite.prepare("INSERT INTO operation_metrics VALUES('alice',?,'api',10,1,2,500)").run(minute);
    f.sqlite.prepare("INSERT INTO operation_metrics VALUES('bob',?,'private',99,99,99,999)").run(minute);
    f.entry("mine"); f.entry("foreign", "/foreign", "bob");
    const result = await health(auth);
    expect(f.trips).toBe(1); expect(f.batches).toEqual([7]);
    expect(result.metrics).toEqual([{ route: "api", requests: 10, errors: 1, rejections: 2, averageMs: 50 }]);
    expect(result.indexing).toMatchObject({ pending: 1, failed: 0 }); expect(result.jobs).toMatchObject([{ path: "/mine" }]);
    expect(result.thresholds).toEqual({ error_percent: 10, backlog: 100, latency_ms: 2000 });
    expect(result.webhooks).toEqual([]); expect(result.alerts).toEqual([]); expect(result.expiringCredentials).toEqual([]);
  });
  it("rejects non-managers before the batch", async () => {
    await expect(health({ ...auth, permissions: ["read"] })).rejects.toMatchObject({ status: 403 }); expect(f.trips).toBe(0);
  });
});

describe("#43 bounded health evaluation", () => {
  const evalCalls = () => f.calls.filter((c) => c.query.includes("health-owner-evaluation"));
  const evalOwners = () => evalCalls().flatMap((c) => JSON.parse(c.params[1] as string).map((r: any) => r.owner_id));
  it("processes 102 owners in two bounded turns with fixed bindings, preserving active alert identities", async () => {
    const minute = Math.floor(Date.now() / 60000), metric = f.sqlite.prepare("INSERT INTO operation_metrics VALUES(?,?,'api',10,5,0,50000)");
    for (let i = 0; i < 101; i++) metric.run(`owner-${String(i).padStart(3, "0")}`, minute);
    exec("INSERT INTO health_alerts VALUES('old','bob','indexing','Old backlog',1,NULL)");
    await evaluateHealth(); await evaluateHealth();
    expect(f.trips).toBe(8); expect(f.batches).toEqual([6, 6]);
    expect(Math.max(...f.calls.map((c) => c.params.length))).toBeLessThanOrEqual(4);
    const alerts = all("SELECT id,owner_id,kind,created_at FROM health_alerts WHERE resolved_at IS NULL ORDER BY id");
    expect(alerts).toHaveLength(202); expect(one("SELECT resolved_at FROM health_alerts WHERE id='old'").resolved_at).toBeTypeOf("number");
    await evaluateHealth();
    expect(all("SELECT id,owner_id,kind,created_at FROM health_alerts WHERE resolved_at IS NULL ORDER BY id")).toEqual(alerts);
    exec("DELETE FROM operation_metrics"); await evaluateHealth(); await evaluateHealth();
    expect(count("health_alerts", "resolved_at IS NULL")).toBe(0);
  });
  it("honors custom thresholds and the ten-request minimum", async () => {
    f.sqlite.prepare("INSERT INTO operation_metrics VALUES('alice',?,'api',9,9,0,900000)").run(Math.floor(Date.now() / 60000));
    exec("INSERT INTO health_thresholds VALUES('alice',90,1,10000)"); f.entry("pending"); await evaluateHealth();
    expect(all("SELECT kind FROM health_alerts WHERE resolved_at IS NULL")).toEqual([{ kind: "indexing" }]);
  });
  it("includes disabled-hook owners with only failed deliveries, and isolates tenant alerts", async () => {
    exec(`INSERT INTO webhooks(id,owner_id,url,path_prefix,events,secret,created_at,enabled) VALUES('failed','alice','https://hooks.agfs.dev','/','[]','test',1,0),('pending','bob','https://hooks.agfs.dev','/','[]','test',1,1);
      INSERT INTO webhook_deliveries(id,webhook_id,event_id,payload,status,next_attempt,created_at) VALUES('df','failed','ef','{}','failed',0,1),('dp','pending','ep','{}','pending',0,1)`);
    await evaluateHealth();
    expect(all("SELECT owner_id,kind FROM health_alerts WHERE resolved_at IS NULL")).toEqual([{ owner_id: "alice", kind: "webhooks" }]);
    exec("UPDATE webhook_deliveries SET status='delivered' WHERE id='df'"); await evaluateHealth();
    expect(count("health_alerts", "resolved_at IS NULL")).toBe(0);
  });
  it("exhausts empty recent-metric and job sources once despite multiple alert pages and many old files/metrics", async () => {
    const metric = f.sqlite.prepare("INSERT INTO operation_metrics VALUES(?,0,'api',10,0,0,1)");
    for (let i = 0; i < 1000; i++) { metric.run(`zz-old-${i}`); f.entry(`old-file-${i}`, `/file-${i}`, "bob"); }
    exec("DELETE FROM index_jobs");
    const alert = f.sqlite.prepare("INSERT INTO health_alerts VALUES(?,?,'errors','old alert',1,NULL)");
    for (let i = 0; i < 301; i++) alert.run(`alert-${i}`, `active-${String(i).padStart(4, "0")}`);
    for (let turn = 0; turn < 4; turn++) await evaluateHealth();
    expect(f.calls.filter((c) => c.query.includes("health-source-availability"))).toHaveLength(0);
    expect(f.calls.filter((c) => /health-source-(metrics|indexing)/.test(c.query))).toHaveLength(0);
    expect(evalCalls()).toHaveLength(4); expect(new Set(evalOwners()).size).toBe(302);
    expect(count("health_alerts", "resolved_at IS NULL")).toBe(0);
    for (const c of evalCalls()) {
      const plan = f.plan(c.query, c.params);
      expect(plan).toContain("sqlite_autoindex_operation_metrics_1 (owner_id=? AND minute>?)");
      expect(plan).toContain("sqlite_autoindex_resource_webhook_counts_1 (owner_id=? AND status=?)");
      expect(plan).toContain("sqlite_autoindex_resource_index_counts_1 (owner_id=?)");
      expect(plan).not.toContain("entries_owner_path_idx"); expect(plan).not.toContain("operation_metrics_minute_idx"); expect(plan).not.toContain("delivery_pending_idx");
    }
  });
  it("merges overlapping source pages in SQLite's Unicode ordering without duplicate owner evaluations", async () => {
    const owners = ["\ue000", "😀", ...Array.from({ length: 202 }, (_, i) => `owner-${String(i).padStart(3, "0")}`)];
    const metric = f.sqlite.prepare("INSERT INTO operation_metrics VALUES(?,?,'api',10,0,0,1)"), alert = f.sqlite.prepare("INSERT INTO health_alerts VALUES(?,?,'errors','old',1,NULL)");
    for (const owner of owners) { metric.run(owner, Math.floor(Date.now() / 60000)); alert.run(owner, owner); }
    await evaluateHealth(); await evaluateHealth(); await evaluateHealth();
    const evaluated = new Set(evalOwners()), expected = all("SELECT DISTINCT owner_id FROM operation_metrics ORDER BY owner_id").map((r) => r.owner_id);
    expect(evaluated).toEqual(new Set(expected)); expect(evaluated.size).toBe(owners.length);
  });
  it("evaluates 5,000 owners once across 50 pages with equivalent alert decisions", async () => {
    const minute = Math.floor(Date.now() / 60000), metric = f.sqlite.prepare("INSERT INTO operation_metrics VALUES(?,?,'api',?,?,0,?)");
    const threshold = f.sqlite.prepare("INSERT INTO health_thresholds VALUES(?,?,100,?)"), expected: { owner_id: string; kind: string }[] = [];
    for (let i = 0; i < 5000; i++) {
      const owner = `owner-${String(i).padStart(5, "0")}`, requests = i % 20 + 1;
      const errors = i % 3 === 0 ? requests : 0, duration = requests * (i % 4 === 0 ? 3000 : 500);
      const errorLimit = i % 5 === 0 ? 101 : 10, latencyLimit = i % 7 === 0 ? 4000 : 2000;
      metric.run(owner, minute, requests, errors, duration); threshold.run(owner, errorLimit, latencyLimit);
      if (requests >= 10 && errors * 100 / requests >= errorLimit) expected.push({ owner_id: owner, kind: "errors" });
      if (requests >= 10 && duration / requests >= latencyLimit) expected.push({ owner_id: owner, kind: "latency" });
    }
    exec("ANALYZE"); for (let turn = 0; turn < 50; turn++) await evaluateHealth();
    expect(evalCalls()).toHaveLength(50);
    expect(evalCalls().every((c) => JSON.parse(c.params[1] as string).length === 100)).toBe(true);
    expect(new Set(evalOwners()).size).toBe(5000);
    expect(f.calls.filter((c) => c.query.includes("health-source-metrics"))).toHaveLength(0);
    expect(f.trips).toBe(200);
    expect(all("SELECT owner_id,kind FROM health_alerts WHERE resolved_at IS NULL ORDER BY owner_id,kind")).toEqual(expected);
  });
  it("does not restart a nonempty metric source over an old suffix while jobs and alerts supply later pages", async () => {
    const metric = f.sqlite.prepare("INSERT INTO operation_metrics VALUES(?,?,'api',10,0,0,1)");
    metric.run("active-0000", Math.floor(Date.now() / 60000));
    for (let i = 0; i < 10000; i++) metric.run(`zz-old-${String(i).padStart(5, "0")}`, 0);
    const user = f.sqlite.prepare("INSERT INTO user(id,email) VALUES(?,?)"), alert = f.sqlite.prepare("INSERT INTO health_alerts VALUES(?,?,'errors','old',1,NULL)");
    for (let i = 0; i < 501; i++) { const owner = `active-${String(i).padStart(4, "0")}`; user.run(owner, `${owner}@example.test`); f.entry(owner, "/file", owner); alert.run(owner, owner); }
    exec("ANALYZE"); for (let turn = 0; turn < 6; turn++) await evaluateHealth();
    expect(f.calls.filter((c) => c.query.includes("health-source-metrics"))).toHaveLength(0);
    expect(f.calls.filter((c) => c.query.includes("health-source-indexing"))).toHaveLength(0);
    const evaluated = evalOwners(); expect(evaluated.length).toBeLessThanOrEqual(600); expect(new Set(evaluated).size).toBe(501);
    expect(count("health_alerts", "resolved_at IS NULL")).toBe(0);
  });
});

describe("#43 maintained index-job owner lookup", () => {
  it("backfills existing pending jobs without recreating completed jobs or resetting retries", () => {
    const old = serverFixture("0016_search_content_reuse.sql");
    try {
      old.entry("a"); old.entry("b", "/b", "bob"); old.entry("completed");
      old.sqlite.exec("DELETE FROM index_jobs WHERE entry_id='completed'; UPDATE index_job_status SET attempts=4,next_attempt=123 WHERE entry_id='a'");
      old.sqlite.exec(readFileSync(new URL("../../../../packages/db/src/migrations/0017_index_job_owners.sql", import.meta.url), "utf8"));
      expect(old.sqlite.prepare("SELECT * FROM index_job_owners ORDER BY entry_id").all()).toEqual([{ entry_id: "a", owner_id: "alice" }, { entry_id: "b", owner_id: "bob" }]);
      expect(old.sqlite.prepare("SELECT attempts,next_attempt FROM index_job_status WHERE entry_id='a'").get()).toEqual({ attempts: 4, next_attempt: 123 });
      expect(old.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { old.sqlite.close(); }
  });
  it("tracks completion, direct requeue, and entry deletion in the same statements", () => {
    f.entry("a"); f.entry("b", "/b", "bob"); exec("DELETE FROM index_jobs WHERE entry_id='a'");
    expect(all("SELECT * FROM index_job_owners")).toEqual([{ entry_id: "b", owner_id: "bob" }]);
    exec("INSERT INTO index_jobs(entry_id) VALUES('a'); DELETE FROM entries WHERE id='b'");
    expect(all("SELECT * FROM index_job_owners")).toEqual([{ entry_id: "a", owner_id: "alice" }]);
    expect(all("PRAGMA foreign_key_check")).toEqual([]);
  });
  it.each([false, true])("retains owner isolation after an entry transfer, completed=%s", async (completed) => {
    f.entry("a"); exec("INSERT INTO health_thresholds VALUES('alice',10,1,2000),('bob',10,1,2000)");
    await evaluateHealth(); if (completed) exec("DELETE FROM index_jobs WHERE entry_id='a'");
    exec("UPDATE entries SET owner_id='bob' WHERE id='a'");
    expect(all("SELECT * FROM index_job_owners")).toEqual([{ entry_id: "a", owner_id: "bob" }]);
    await evaluateHealth();
    expect(all("SELECT owner_id,kind FROM health_alerts WHERE resolved_at IS NULL")).toEqual([{ owner_id: "bob", kind: "indexing" }]);
  });
  it("rolls back the entry/job/status writes if the owner lookup cannot be maintained", () => {
    exec("CREATE TRIGGER reject_job_owner BEFORE INSERT ON index_job_owners BEGIN SELECT RAISE(ABORT,'lookup failure'); END");
    expect(() => f.entry("a")).toThrow("lookup failure");
    for (const t of ["entries", "index_jobs", "index_job_status", "index_job_owners"]) expect(count(t)).toBe(0);
  });
  it.each([1, 100, 101, 1000])("seeks only the pending queue for %i jobs among unrelated files", async (jobs) => {
    for (let i = 0; i < 2000; i++) f.entry(`f-${i}`, `/f-${i}`, "bob");
    f.sqlite.prepare("DELETE FROM index_jobs WHERE entry_id NOT IN (SELECT entry_id FROM index_jobs ORDER BY entry_id LIMIT ?)").run(jobs);
    exec("INSERT INTO health_thresholds VALUES('alice',10,1,2000),('bob',10,1,2000); ANALYZE"); await evaluateHealth();
    expect(all("SELECT owner_id,kind FROM health_alerts WHERE resolved_at IS NULL")).toEqual([{ owner_id: "bob", kind: "indexing" }]);
    const src = f.calls.find((c) => c.query.startsWith("SELECT owner_id,revision FROM resource_health_queue"))!;
    const ev = f.calls.find((c) => c.query.includes("health-owner-evaluation"))!;
    expect(f.plan(src.query, src.params)).toContain("resource_health_due (due_at<?)");
    expect(f.plan(ev.query, ev.params)).toContain("sqlite_autoindex_resource_index_counts_1");
    expect(f.plan(src.query, src.params)).not.toContain("entries"); expect(f.plan(ev.query, ev.params)).not.toContain("entries");
  });
});

describe("#46, #48, #51, #54 indexed workloads", () => {
  it("uses owner share lookup and indexed revocation/view cascades", async () => {
    f.entry("file"); exec("INSERT INTO share_links(id,owner_id,entry_id,token_hash,prefix,expires_at) VALUES('share','alice','file','hash','s',9999999999999)");
    expect(await listShares("alice")).toHaveLength(1);
    const call = f.calls.at(-1)!;
    expect(f.plan(call.query, call.params)).toContain("share_links_owner_idx");
    expect(f.plan("DELETE FROM share_links WHERE entry_id=?", ["file"])).toContain("share_links_entry_idx");
    expect(f.plan("DELETE FROM share_link_views WHERE share_id=?", ["share"])).toContain("share_link_views_share_idx");
    exec("INSERT INTO share_link_views(id,share_id) VALUES('v','share'); UPDATE entries SET r2_key='changed' WHERE id='file'");
    expect(count("share_link_views")).toBe(0);
  });
  it("uses the partial owner/path/fingerprint index for the production resume query", async () => {
    f.sqlite.prepare("INSERT INTO uploads(id,owner_id,path,content_type,size,object_key,expires_at,multipart_id,fingerprint,condition_mode) VALUES('resume','alice','/resume','text/plain',10,'object',?,'multi','fingerprint','any')").run(Date.now() + 100000);
    expect((await startMultipart(auth, { path: "/resume", size: 10, contentType: "text/plain", fingerprint: "fingerprint" })).uploadId).toBe("resume");
    expect(f.plan(f.calls[0].query, f.calls[0].params)).toContain("uploads_resume_idx (owner_id=? AND path=? AND fingerprint=?)");
    expect(f.calls[0].query).toContain('"expected_etag" IS');
  });
  it.each([
    ["object_pins", "expires_at", "object_pins_expiry_idx"], ["change_log", "created_at", "change_log_expiry_idx|cleanup_change_expiry"],
    ["operation_metrics", "minute", "operation_metrics_minute_idx"], ["queue_outbox", "created_at", "queue_outbox_created_idx"],
    ["webhook_deliveries", "created_at", "webhook_deliveries_created_idx"], ["activity", "created_at", "activity_created_idx"],
  ])("seeks the %s retention boundary", (table, col, idx) =>
    expect(f.plan(`SELECT rowid FROM ${table} WHERE ${col}<? LIMIT 1000`, [100])).toMatch(new RegExp(`SEARCH ${table} USING COVERING INDEX (${idx}) \\(${col}<\\?\\)`)));
  it("fans out only to the current owner's enabled hooks using the index", () => {
    const ins = f.sqlite.prepare("INSERT INTO webhooks(id,owner_id,url,path_prefix,events,secret,created_at,enabled) VALUES(?,?,'https://hooks.agfs.dev','/allowed','[\"upload.commit\"]','secret',1,?)");
    ins.run("mine", "alice", 1); ins.run("disabled", "alice", 0); ins.run("foreign", "bob", 1);
    expect(f.plan("SELECT id FROM webhooks WHERE owner_id=? AND enabled=1", ["alice"])).toContain("webhooks_owner_enabled_idx (owner_id=? AND enabled=?)");
    exec("INSERT INTO activity(id,owner_id,actor,action,path,created_at) VALUES('a','alice','Alice','upload.commit','/allowed/file',1),('b','alice','Alice','upload.commit','/allowed-other/file',2)");
    expect(all("SELECT webhook_id,event_id FROM webhook_deliveries")).toEqual([{ webhook_id: "mine", event_id: "a" }]);
  });
});

describe("#52 atomic recent history", () => {
  it("keeps at most 100 current-actor entries in one call, without trimming another actor", async () => {
    const ins = f.sqlite.prepare("INSERT INTO recent_files VALUES('alice',?,?,?)");
    for (let i = 0; i < 110; i++) { f.entry(`e${i}`); ins.run("alice", `e${i}`, i); ins.run("bob", `e${i}`, i); }
    await recordRecentFile(auth, "e0");
    expect(f.trips).toBe(1); expect(f.batches).toEqual([2]);
    expect(all("SELECT actor_id,count(*) AS n FROM recent_files GROUP BY actor_id ORDER BY actor_id")).toEqual([{ actor_id: "alice", n: 100 }, { actor_id: "bob", n: 110 }]);
    expect(one("SELECT entry_id FROM recent_files WHERE actor_id='alice' ORDER BY opened_at DESC LIMIT 1").entry_id).toBe("e0");
  });
  it("rolls back the history write on trim failure, preserving best-effort reads", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 101; i++) { f.entry(`e${i}`); f.sqlite.prepare("INSERT INTO recent_files VALUES('alice','alice',?,?)").run(`e${i}`, i); }
    exec("CREATE TRIGGER fail_trim BEFORE DELETE ON recent_files BEGIN SELECT RAISE(ABORT,'trim failure'); END");
    await recordRecentFile(auth, "e0"); expect(one("SELECT opened_at FROM recent_files WHERE entry_id='e0'").opened_at).toBe(0);
  });
  it("does no work for token requests and cannot add foreign files", async () => {
    await recordRecentFile({ ...auth, authSource: "token" } as any, "foreign"); expect(f.trips).toBe(0);
    f.entry("foreign", "/foreign", "bob"); await recordRecentFile(auth, "foreign"); expect(count("recent_files")).toBe(0);
  });
});

describe("#53 bounded draft validation", () => {
  const change = (path: string) => ({ path, operation: "write", base_exists: 0, base_etag: null });
  function draft(n = 30) {
    f.entry("out", "/out", "alice", "folder");
    exec("INSERT INTO draft_sets(id,owner_id,actor_id,name,path_prefix,status,created_at) VALUES('draft','alice','alice','Draft','/out','approved',1)");
    const ins = f.sqlite.prepare("INSERT INTO draft_changes(draft_id,path,operation,base_exists,content) VALUES('draft',?,'write',0,'new text')");
    for (let i = 0; i < n; i++) ins.run(`/out/file-${i}`);
  }
  it("reproduces the baseline's 150 ready/parent bindings and validates 30 paths with three bindings", async () => {
    const ready = Array.from({ length: 30 }, (_, i) => sql`EXISTS(SELECT 1 FROM uploads WHERE id=${`u${i}`} AND status='pending' AND expires_at>${1})`);
    const parents = Array.from({ length: 30 }, () => sql`(${"/out"}='/' OR EXISTS(SELECT 1 FROM entries WHERE owner_id=${"alice"} AND path=${"/out"} AND kind='folder'))`);
    const old = new SQLiteSyncDialect().sqlToQuery(sql`SELECT 1 WHERE ${sql.join([...ready, ...parents], sql` AND `)}`);
    expect(old.params).toHaveLength(150); expect(() => f.binding.prepare(old.sql).bind(...old.params as any[])).toThrow("150 > 100");
    f.entry("out", "/out", "alice", "folder");
    await validateDraftPaths(auth, Array.from({ length: 30 }, (_, i) => change(`/out/f${i}`)));
    expect(f.trips).toBe(1); expect(f.calls[0].params).toHaveLength(3);
  });
  it("authorizes every path before reading, and rejects missing parents and changed files", async () => {
    await expect(validateDraftPaths({ ...auth, pathPrefix: "/allowed" }, [change("/allowed/a"), change("/foreign/b")])).rejects.toMatchObject({ status: 403 });
    expect(f.trips).toBe(0); f.entry("out", "/out", "bob", "folder");
    await expect(validateDraftPaths(auth, [change("/out/a")])).rejects.toMatchObject({ status: 409 });
    f.entry("file", "/file"); await expect(validateDraftPaths(auth, [change("/file")])).rejects.toMatchObject({ status: 409 });
  });
  it("applies all 30 writes through the production transaction under the D1 bind ceiling", async () => {
    draft(); expect(await applyDraft(auth, "draft")).toEqual({ ok: true, files: 30 }); expect(state.put).toHaveBeenCalledTimes(30);
    expect(count("entries", "kind='file'")).toBe(30); expect(count("uploads", "status='committed'")).toBe(30);
    expect(f.calls.find((c) => c.query.startsWith("UPDATE draft_sets SET status='applying'"))!.params.length).toBeLessThan(40);
    expect(Math.max(...f.calls.map((c) => c.params.length))).toBeLessThan(100);
  });
  it.each(["expired", "parent", "conflict"])("preserves transaction-time %s rejection without publishing any draft file", async (reason) => {
    draft(2);
    f.beforeBatch = (qs) => {
      if (!qs[0].startsWith("UPDATE draft_sets SET status='applying'")) return;
      if (reason === "expired") exec("UPDATE uploads SET expires_at=0");
      if (reason === "parent") exec("UPDATE entries SET kind='file' WHERE id='out'");
      if (reason === "conflict") f.entry("competitor", "/out/file-1");
    };
    await expect(applyDraft(auth, "draft")).rejects.toMatchObject({ status: 409 });
    expect(one("SELECT status FROM draft_sets").status).toBe("approved");
    expect(count("uploads", "status='committed'")).toBe(0); expect(count("entries", "path='/out/file-0'")).toBe(0);
  });
});
