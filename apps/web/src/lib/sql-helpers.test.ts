import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestAuth } from "./authz";
import { readUploadPart } from "./http";
import { migrationSql } from "./server-expansion-fixture.test-utils";
import { authorize, canAccess, commitUploadStatement, decodeCursor, encodeCursor, moveStatement, openDeviceToken, scanSecrets, sealDeviceToken, searchInputSchema, storageUsageSql, withinPath } from "./sql-helpers";

const openDbs: DatabaseSync[] = [];
afterEach(() => openDbs.splice(0).forEach((db) => db.close()));
const migratedDb = (through?: string) => { const db = new DatabaseSync(":memory:"); openDbs.push(db); db.exec("PRAGMA foreign_keys=ON"); db.exec(migrationSql(through)); return db; };
const runSql = (db: DatabaseSync, s: Parameters<SQLiteSyncDialect["sqlToQuery"]>[0]) => { const q = new SQLiteSyncDialect().sqlToQuery(s); return db.prepare(q.sql).all(...(q.params as any[])); };

describe("upload-commit", () => {
  it("checks quota and folder conflicts in the actual SQLite write", () => {
    const db = migratedDb();
    db.exec(`INSERT INTO user(id,email) VALUES('owner','o@test'),('other','x@test');
      INSERT INTO uploads(id,owner_id,path,content_type,size,object_key,status,expires_at) VALUES
        ('u1','owner','/one','text/plain',60,'u1','pending',9999999999999),('u2','owner','/two','text/plain',60,'u2','pending',9999999999999),('u3','owner','/three','text/plain',1,'u3','pending',9999999999999);`);
    const commit = (id: string, path: string, size: number, ownerId = "owner") => runSql(db, commitUploadStatement({ id, ownerId, parentPath: "/", path, name: path.slice(1), kind: "file", size, contentType: "text/plain", etag: "etag", r2Key: id, versionId: id, createdAt: new Date(), updatedAt: new Date() }, id, 100));
    expect(commit("u1", "/one", 60)).toHaveLength(1); expect(commit("u2", "/two", 60)).toHaveLength(0);
    expect(commit("u2", "/one", 80)).toHaveLength(0); expect(commit("u2", "/one", 40)).toHaveLength(1);
    expect(commit("u3", "/foreign", 1, "other")).toHaveLength(0);
    db.exec("UPDATE uploads SET status='committed' WHERE id='u1'"); expect(commit("u1", "/replayed", 1)).toHaveLength(0);
    db.exec("INSERT INTO entries(id,owner_id,path,name,kind) VALUES('folder','owner','/folder','folder','folder')"); expect(commit("u3", "/folder", 1)).toHaveLength(0);
  });
});

describe("move-statement", () => {
  const fixture = () => {
    const db = migratedDb("0000_initial.sql");
    db.exec("INSERT INTO user(id,email) VALUES('alice','alice@example.test'); INSERT INTO entries(id,owner_id,path,parent_path,name,kind) VALUES('root','alice','/scope','/','scope','folder'),('child','alice','/scope/file','/scope','file','file'),('neighbor','alice','/scoped/file','/scoped','file','file');");
    return { db, move: () => runSql(db, moveStatement("alice", { id: "root", path: "/scope", kind: "folder" }, "/$&")) };
  };
  it("moves the current literal subtree in one statement, preserving dollar sequences", () => {
    const { db, move } = fixture(); expect(move()).toHaveLength(2);
    expect(db.prepare("SELECT path,parent_path FROM entries WHERE id='child'").get()).toMatchObject({ path: "/$&/file", parent_path: "/$&" });
    expect(db.prepare("SELECT path FROM entries WHERE id='neighbor'").get()?.path).toBe("/scoped/file");
  });
  it("does not follow a source ID moved outside the authorized path before execution", () => {
    const { db, move } = fixture(); db.exec("UPDATE entries SET path='/private',parent_path='/' WHERE id='root'");
    expect(move()).toHaveLength(0); expect(db.prepare("SELECT path FROM entries WHERE id='root'").get()?.path).toBe("/private");
  });
  it("does not pull a previously selected child back from outside the scope", () => {
    const { db, move } = fixture(); db.exec("UPDATE entries SET path='/private/file',parent_path='/private' WHERE id='child'");
    expect(move()).toHaveLength(1); expect(db.prepare("SELECT path FROM entries WHERE id='child'").get()?.path).toBe("/private/file");
  });
  it("rejects a destination subtree introduced before execution without moving anything", () => {
    const { db, move } = fixture(); db.exec("UPDATE entries SET path='/$&/occupied',parent_path='/$&' WHERE id='neighbor'");
    expect(move()).toHaveLength(0); expect(db.prepare("SELECT path FROM entries WHERE id='root'").get()?.path).toBe("/scope");
  });
});

describe("retention", () => {
  it("migration preserves legacy scopes and atomically retains overwritten object versions", () => {
    const db = migratedDb();
    db.exec("INSERT INTO user(id,email) VALUES('alice','a@example.com'); INSERT INTO api_tokens(id,owner_id,label,prefix,token_hash) VALUES('token','alice','old','prefix','hash'); INSERT INTO entries(id,owner_id,path,name,kind,size,r2_key) VALUES('file','alice','/file','file','file',10,'old'); UPDATE entries SET size=20,r2_key='new' WHERE id='file';");
    expect(db.prepare("SELECT path_prefix,permissions FROM api_tokens").get()).toMatchObject({ path_prefix: "/", permissions: '["read","write","delete","share","manage"]' });
    expect(db.prepare("SELECT reason,size,r2_key FROM recovery").get()).toMatchObject({ reason: "version", size: 10, r2_key: "old" });
    const usage = () => { const q = new SQLiteSyncDialect().sqlToQuery(storageUsageSql("alice")); return db.prepare(`SELECT ${q.sql} AS bytes`).get(...(q.params as any[]))?.bytes; };
    expect(usage()).toBe(30);
    db.exec("INSERT INTO entries(id,owner_id,path,name,kind,size,r2_key) VALUES('restored','alice','/restored','restored','file',10,'old')");
    expect(usage()).toBe(30);
  });
});

describe("search-input", () => {
  it("parses inclusive size and date bounds", () =>
    expect(searchInputSchema.parse({ minSize: "0", maxSize: "10", modifiedAfter: "1", modifiedBefore: "2", kind: "file" })).toMatchObject({ minSize: 0, maxSize: 10, modifiedAfter: 1, modifiedBefore: 2, kind: "file" }));
  it("rejects reversed, unsafe and invalid filters", () => {
    for (const input of [{ minSize: 11, maxSize: 10 }, { modifiedAfter: 2, modifiedBefore: 1 }, { minSize: -1 }, { maxSize: "Infinity" }, { minSize: "9007199254740992" }, { kind: "symlink" }])
      expect(searchInputSchema.safeParse(input).success).toBe(false);
  });
});

describe("scope", () => {
  const auth: RequestAuth = { authSource: "api-token", pathPrefix: "/project", permissions: ["read"], user: { id: "a", email: "a@example.com", name: "A" } };
  it("allows only the folder boundary and descendants", () => {
    expect(canAccess(auth, "read", "/project")).toBe(true); expect(canAccess(auth, "read", "/project/a")).toBe(true);
    for (const p of ["/", "/projects/a", "/Project/a"]) expect(canAccess(auth, "read", p)).toBe(false);
  });
  it("denies writes, sharing, and credential escalation", () => { for (const perm of ["write", "delete", "share", "manage"] as const) expect(() => authorize(auth, perm, "/project")).toThrow(); });
  it("normalizes paths before checking scope and rejects traversal", () => { expect(withinPath("//project//a", "/project/")).toBe(true); expect(() => withinPath("/project/../secret", "/project")).toThrow(); });
  it("checks both sides of moves", () => expect(() => authorize({ ...auth, permissions: ["write"] }, "write", "/project/a", "/outside")).toThrow());
  it("treats wildcard characters and Unicode literally", () => { expect(withinPath("/a_b/file", "/a_b")).toBe(true); expect(withinPath("/axb/file", "/a_b")).toBe(false); expect(withinPath("/😀/file", "/😀")).toBe(true); });
});

describe("device-token", () => {
  it("encrypts temporary device tokens and rejects tampering or another key", () => {
    const sealed = sealDeviceToken("agfs_sensitive-token", "test-secret");
    expect(sealed).not.toContain("sensitive-token"); expect(openDeviceToken(sealed, "test-secret")).toBe("agfs_sensitive-token");
    expect(() => openDeviceToken(sealed, "wrong-secret")).toThrow();
    const bytes = Buffer.from(sealed.slice(3), "base64url"); bytes[30] ^= 1;
    expect(() => openDeviceToken(`v1.${bytes.toString("base64url")}`, "test-secret")).toThrow();
  });
});

describe("upload-body", () => {
  function request(chunks: Uint8Array[], declared: number) {
    const cancel = vi.fn(); let reads = 0;
    const body = new ReadableStream({ pull(c) { const ch = chunks[reads++]; if (ch) c.enqueue(ch); else c.close(); }, cancel }, { highWaterMark: 0 });
    return { request: new Request("https://agfs.test/upload", { method: "PUT", headers: { "content-length": String(declared) }, body, duplex: "half" } as RequestInit), cancel, reads: () => reads };
  }
  it("preserves an exact upload across chunks", async () => {
    const input = request([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])], 5);
    expect(await readUploadPart(input.request, 5)).toEqual(new Uint8Array([1, 2, 3, 4, 5]).buffer); expect(input.cancel).not.toHaveBeenCalled();
  });
  it("rejects a short body even when the header claims the exact size", async () => await expect(readUploadPart(request([new Uint8Array(3)], 5).request, 5)).rejects.toMatchObject({ status: 400 }));
  it("stops a body exceeding its declared size without reading the remainder", async () => {
    const input = request(Array.from({ length: 100 }, () => new Uint8Array(4)), 5);
    await expect(readUploadPart(input.request, 5)).rejects.toMatchObject({ status: 413 });
    expect(input.reads()).toBe(2); expect(input.cancel).toHaveBeenCalledOnce(); expect(input.request.body?.locked).toBe(false);
  });
  it("rejects missing upload bytes", async () => await expect(readUploadPart(new Request("https://agfs.test/upload"), 1)).rejects.toMatchObject({ status: 400 }));
});

describe("platform-schema", () => {
  const dbWithOwner = () => { const db = migratedDb(); db.exec("INSERT INTO user(id,name,email) VALUES('owner','Owner','owner@test.invalid')"); return db; };
  it("migrates every schema and preserves indexing through an overwrite upsert", () => {
    const db = dbWithOwner();
    db.exec("INSERT INTO entries(id,owner_id,path,name,kind,r2_key,etag) VALUES('e','owner','/file','file','file','r2-v1','v1'); INSERT INTO entries(id,owner_id,path,name,kind,r2_key,etag) VALUES('new','owner','/file','file','file','r2-v2','v2') ON CONFLICT(owner_id,path) DO UPDATE SET r2_key=excluded.r2_key,etag=excluded.etag;");
    expect(db.prepare("SELECT count(*) AS n FROM index_jobs").get()!.n).toBe(1); expect(db.prepare("SELECT r2_key FROM recovery").get()!.r2_key).toBe("r2-v1");
    db.exec("INSERT INTO file_search VALUES('e','file','nebula','release')"); expect(db.prepare("SELECT count(*) AS n FROM file_search WHERE file_search MATCH 'nebula'").get()!.n).toBe(1);
    db.exec("DELETE FROM entries WHERE id='e'"); expect(db.prepare("SELECT count(*) AS n FROM file_search").get()!.n).toBe(0);
  });
  it("queues webhook events only for exact namespace, folder boundary and enabled subscriptions", () => {
    const db = dbWithOwner();
    db.exec(`INSERT INTO webhooks(id,owner_id,url,path_prefix,events,secret,created_at) VALUES('hook','owner','https://hooks.agfs.dev','/allowed','["upload.commit"]','secret',1)`);
    const ev = db.prepare("INSERT INTO activity(id,owner_id,actor,action,path,created_at) VALUES(?,?,?,?,?,?)");
    ev.run("a", "owner", "Owner", "upload.commit", "/allowed/file", 1); ev.run("b", "owner", "Owner", "upload.commit", "/allowed-other/file", 2); ev.run("c", "owner", "Owner", "download", "/allowed/file", 3);
    expect(db.prepare("SELECT event_id FROM webhook_deliveries").all()).toEqual([{ event_id: "a" }]);
    db.exec("UPDATE webhooks SET enabled=0"); ev.run("d", "owner", "Owner", "upload.commit", "/allowed/second", 4);
    expect(db.prepare("SELECT count(*) AS n FROM webhook_deliveries").get()!.n).toBe(1);
  });
});

describe("reliability", () => {
  const dbWithUsers = () => { const d = migratedDb(); d.exec("INSERT INTO user(id,email) VALUES('alice','alice@test.invalid'),('bob','bob@test.invalid')"); return d; };
  it("records both sides of a rename without leaking another namespace", () => {
    const d = dbWithUsers(); d.exec("INSERT INTO entries(id,owner_id,path,name,kind) VALUES('e','alice','/old','old','folder'); UPDATE entries SET path='/new',name='new' WHERE id='e'");
    expect(d.prepare("SELECT path,operation FROM change_log ORDER BY seq").all()).toEqual([{ path: "/old", operation: "upsert" }, { path: "/old", operation: "delete" }, { path: "/new", operation: "upsert" }]);
    expect(d.prepare("SELECT count(*) AS n FROM change_log WHERE owner_id='bob'").get()!.n).toBe(0);
  });
  it("revokes shares when file content changes and leaves unrelated versions alone", () => {
    const d = dbWithUsers(); d.exec("INSERT INTO entries(id,owner_id,path,name,kind,r2_key) VALUES('e','alice','/file','file','file','old'); INSERT INTO share_links(id,owner_id,entry_id,token_hash,prefix,expires_at) VALUES('share','alice','e','hash','prefix',9999999999999); UPDATE entries SET name='renamed' WHERE id='e'");
    expect(d.prepare("SELECT count(*) AS n FROM share_links").get()!.n).toBe(1);
    d.exec("UPDATE entries SET r2_key='new' WHERE id='e'"); expect(d.prepare("SELECT count(*) AS n FROM share_links").get()!.n).toBe(0);
  });
  it("detects credential patterns without returning secret values", () => {
    const findings = scanSecrets('hello\n-----BEGIN PRIVATE KEY-----\napi_key="abcdefghijklmnop123456"');
    expect(findings).toEqual([{ type: "Private key", line: 2 }, { type: "Assigned secret", line: 3 }]);
    expect(JSON.stringify(findings)).not.toContain("abcdefghijklmnop"); expect(scanSecrets("The password field is optional.")).toEqual([]);
  });
  it("rejects malformed or differently scoped cursors", () => {
    const c = encodeCursor({ scope: "alice", path: "/a" });
    expect(decodeCursor(c, (v) => v.scope === "alice")).toEqual({ scope: "alice", path: "/a" });
    expect(() => decodeCursor(c, (v) => v.scope === "bob")).toThrow(); expect(() => decodeCursor("notbase64", () => true)).toThrow();
  });
  it("keeps idempotency reservations unique under conflicting requests", () => {
    const d = dbWithUsers(); d.exec("INSERT INTO idempotency VALUES('alice','key','first',NULL,NULL,1)");
    expect(() => d.exec("INSERT INTO idempotency VALUES('alice','key','second',NULL,NULL,1)")).toThrow();
    expect(d.prepare("SELECT fingerprint FROM idempotency").get()!.fingerprint).toBe("first");
  });
  it("preserves old-worker index inserts after the additive migration", () => {
    const d = dbWithUsers(); d.exec("INSERT INTO entries(id,owner_id,path,name,kind) VALUES('e','alice','/f','f','file'); DELETE FROM index_jobs; INSERT OR IGNORE INTO index_jobs VALUES('e')");
    expect(d.prepare("SELECT attempts FROM index_job_status WHERE entry_id='e'").get()!.attempts).toBe(0);
    d.exec("DELETE FROM index_jobs WHERE entry_id='e'"); expect(d.prepare("SELECT count(*) AS n FROM index_job_status").get()!.n).toBe(0);
  });
});
