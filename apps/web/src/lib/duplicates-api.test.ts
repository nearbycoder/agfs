import type { SQLInputValue } from "node:sqlite";
import type { SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RequestAuth } from "./authz";
import { serverFixture } from "./server-expansion-fixture.test-utils";
import { encodeCursor } from "./sql-helpers";

const mocks = vi.hoisted(() => ({ rows: vi.fn() }));
vi.mock("./bindings", () => ({ requireResourceBindings: () => ({}), requireStringBindings: () => ({}), getBindings: () => ({}) }));
vi.mock("./platform-db", () => ({ rows: mocks.rows, first: vi.fn() }));
import { duplicatesApi } from "./platform-extensions-api";

type DuplicatePage = { path: string; groups: Array<{ etag: string; size: number; count: number; extraBytes: number; files: Array<{ id: string; path: string }> }>; nextCursor: string | null };
const alice: RequestAuth = { authSource: "session", user: { id: "alice", email: "alice@example.test", name: "Alice" } };
let fx: ReturnType<typeof serverFixture>, reads: Array<{ sql: string; params: SQLInputValue[]; returned: number }>;
const addFile = (id: string, path: string, { owner = "alice", etag = "hash", size = 10, kind = "file" }: { owner?: string; etag?: string | null; size?: number | null; kind?: string } = {}) =>
  fx.sqlite.prepare("INSERT INTO entries(id,owner_id,path,name,kind,size,etag) VALUES (?,?,?,?,?,?,?)").run(id, owner, path, path.split("/").at(-1)!, kind, size, etag);
async function list(path?: string, cursor?: string, auth = alice) {
  const url = new URL("https://agfs.test/storage/duplicates");
  if (path !== undefined) url.searchParams.set("path", path);
  if (cursor !== undefined) url.searchParams.set("cursor", cursor);
  const res = await duplicatesApi(new Request(url), auth, "/storage/duplicates");
  expect(res?.status).toBe(200); expect(res?.headers.get("cache-control")).toBe("no-store");
  return res!.json() as Promise<DuplicatePage>;
}
beforeEach(() => {
  fx = serverFixture("0011_duplicate_index.sql"); reads = [];
  mocks.rows.mockReset().mockImplementation(async (statement: SQL) => {
    const q = new SQLiteSyncDialect().sqlToQuery(statement), params = q.params as SQLInputValue[], res = fx.sqlite.prepare(q.sql).all(...params);
    reads.push({ sql: q.sql, params, returned: res.length }); return res;
  });
});
afterEach(() => fx.sqlite.close());

it("pages 21 groups in two reads, returning at most 50 ordered files per group with full counts", async () => {
  const etag = "hash\"\\with'quotes", path = (g: number, f: number) => `/scope/${String(g).padStart(2, "0")}/${String(f).padStart(2, "0")}`;
  for (let g = 21; g >= 1; g--) for (let f = 54; f >= 0; f--) addFile(`${g}:${f}`, path(g, f), { etag, size: g });
  const makeGroup = (g: number) => ({ etag, size: g, count: 55, extraBytes: 54 * g, files: Array.from({ length: 50 }, (_, f) => ({ id: `${g}:${f}`, path: path(g, f) })) });
  const first = await list("/scope");
  expect(first).toEqual({ path: "/scope", groups: Array.from({ length: 20 }, (_, i) => makeGroup(i + 1)), nextCursor: encodeCursor({ etag, size: 20, scope: JSON.stringify(["alice", "/scope"]) }) });
  expect(reads).toHaveLength(2); expect(reads.map((r) => r.returned)).toEqual([21, 20]); expect(reads[1].params).toHaveLength(6);
  expect(JSON.parse(reads[1].params.at(-1) as string)).toEqual(Array.from({ length: 20 }, (_, i) => [etag, i + 1]));
  expect(reads[1].sql).not.toContain(etag);
  expect(fx.plan(reads[1].sql, reads[1].params)).toContain("entries_duplicate_lookup (owner_id=? AND etag=? AND size=?");
  reads = [];
  expect(await list("/scope", first.nextCursor!)).toEqual({ path: "/scope", groups: [makeGroup(21)], nextCursor: null });
  expect(reads.map((r) => r.returned)).toEqual([1, 1]);
});
it("preserves SQLite group and path ordering, including case and Unicode", async () => {
  for (const etag of ["a", "é", "Z", "A"]) for (const name of ["é", "a", "Z", "A"]) addFile(`${etag}:${name}`, `/${etag}/${name}`, { etag });
  const page = await list(); expect(page.path).toBe("/"); expect(page.groups.map((g) => g.etag)).toEqual(["A", "Z", "a", "é"]);
  for (const g of page.groups) expect(g.files.map((f) => f.path)).toEqual(["A", "Z", "a", "é"].map((n) => `/${g.etag}/${n}`));
  expect(page.nextCursor).toBeNull(); expect(reads).toHaveLength(2);
});
it("isolates counts and files from other owners with the same hash and size", async () => {
  addFile("alice-b", "/scope/b"); addFile("alice-a", "/scope/a"); addFile("bob-a", "/scope/a", { owner: "bob" }); addFile("bob-b", "/scope/b", { owner: "bob" });
  addFile("alice-only", "/scope/single", { etag: "single" }); addFile("bob-only", "/scope/single", { owner: "bob", etag: "single" });
  expect((await list("/scope")).groups).toEqual([{ etag: "hash", size: 10, count: 2, extraBytes: 10, files: [{ id: "alice-a", path: "/scope/a" }, { id: "alice-b", path: "/scope/b" }] }]);
  expect(reads.map((r) => r.returned)).toEqual([1, 1]);
});
it.each([["/100%", "/100x"], ["/under_score", "/underXscore"], ["/Case", "/case"], ["/é%_", "/éXY"]])("matches %s literally in both group counts and file selection", async (path, neighbor) => {
  addFile("exact", path); addFile("nested", `${path}/nested/file`);
  for (const out of [neighbor, `${path}suffix`]) {
    addFile(`${out}:a`, `${out}/a`); addFile(`${out}:b`, `${out}/b`);
    addFile(`${out}:only-a`, `${out}/only-a`, { etag: "outside" }); addFile(`${out}:only-b`, `${out}/only-b`, { etag: "outside" });
  }
  const scoped: RequestAuth = { ...alice, authSource: "api-token", pathPrefix: path, permissions: ["read"] };
  expect(await list(undefined, undefined, scoped)).toEqual({ path, nextCursor: null, groups: [{ etag: "hash", size: 10, count: 2, extraBytes: 10, files: [{ id: "exact", path }, { id: "nested", path: `${path}/nested/file` }] }] });
  expect(reads.map((r) => r.returned)).toEqual([1, 1]);
});
it("excludes folders, empty files, placeholder hashes and singletons", async () => {
  addFile("a", "/a"); addFile("b", "/b"); addFile("folder", "/folder", { kind: "folder" }); addFile("singleton", "/single", { etag: "single" });
  const invalid = [{ etag: null }, { etag: "" }, { etag: "uploaded" }, { size: 0 }, { size: -1 }, { size: null }];
  for (let i = 0; i < invalid.length; i++) for (let c = 0; c < 2; c++) addFile(`invalid:${i}:${c}`, `/invalid/${i}/${c}`, invalid[i]);
  expect((await list()).groups).toEqual([{ etag: "hash", size: 10, count: 2, extraBytes: 10, files: [{ id: "a", path: "/a" }, { id: "b", path: "/b" }] }]);
  expect(reads.map((r) => r.returned)).toEqual([1, 1]);
});
it("returns exactly 20 groups without an extra cursor", async () => {
  for (let g = 1; g <= 20; g++) for (let f = 0; f < 2; f++) addFile(`${g}:${f}`, `/${g}/${f}`, { size: g });
  const page = await list(); expect(page.groups).toHaveLength(20); expect(page.nextCursor).toBeNull(); expect(reads.map((r) => r.returned)).toEqual([20, 20]);
});
it("does not issue a file query for an empty or exhausted page", async () => {
  expect(await list()).toEqual({ path: "/", groups: [], nextCursor: null }); expect(reads.map((r) => r.returned)).toEqual([0]);
  addFile("a", "/a"); addFile("b", "/b"); reads = [];
  const cursor = encodeCursor({ etag: "hash", size: 10, scope: JSON.stringify(["alice", "/"]) });
  expect(await list("/", cursor)).toEqual({ path: "/", groups: [], nextCursor: null }); expect(reads.map((r) => r.returned)).toEqual([0]);
});
it.each([{ scope: JSON.stringify(["bob", "/scope"]) }, { scope: JSON.stringify(["alice", "/other"]) }, { size: 0 }, { size: 1.5 }, { etag: "x".repeat(257) }])("rejects cursors outside their scope or bounds before querying: %j", async (override) => {
  const cursor = encodeCursor({ etag: "hash", size: 10, scope: JSON.stringify(["alice", "/scope"]), ...override });
  await expect(list("/scope", cursor)).rejects.toMatchObject({ status: 400 }); expect(reads).toHaveLength(0);
});
it("rejects unreadable or out-of-scope paths before querying", async () => {
  const scoped: RequestAuth = { ...alice, authSource: "api-token", pathPrefix: "/Case", permissions: ["read"] };
  for (const path of ["/", "/case", "/Cases"]) await expect(list(path, undefined, scoped)).rejects.toMatchObject({ status: 403 });
  await expect(list("/Case", undefined, { ...scoped, permissions: [] })).rejects.toMatchObject({ status: 403 }); expect(reads).toHaveLength(0);
});
