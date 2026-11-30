import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

const encoder = new TextEncoder();
const migrationsDir = new URL("../../../../packages/db/src/migrations/", import.meta.url);
const migrationFiles = readdirSync(migrationsDir).filter((n) => n.endsWith(".sql")).sort();
const migrationSqlByName = new Map(migrationFiles.map((n) => [n, readFileSync(new URL(n, migrationsDir), "utf8")]));
const schemaCache = new Map<string, string>();

export function migrationSql(throughMigration?: string) {
  const key = throughMigration ?? "*";
  let sql = schemaCache.get(key);
  if (!sql) {
    sql = migrationFiles.filter((n) => !throughMigration || n <= throughMigration).map((n) => migrationSqlByName.get(n)!).join(";\n");
    schemaCache.set(key, sql);
  }
  return sql;
}

export function serverFixture(throughMigration?: string) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON");
  sqlite.exec(migrationSql(throughMigration));
  sqlite.exec("INSERT INTO user(id,name,email) VALUES('alice','Alice','alice@example.test'),('bob','Bob','bob@example.test')");
  const changesStmt = sqlite.prepare("SELECT changes() AS n");
  const fixture = {
    sqlite,
    calls: [] as Array<{ query: string; params: SQLInputValue[] }>,
    trips: 0,
    batches: [] as number[],
    beforeBatch: (_queries: string[]) => {},
    beforeStatement: (_query: string, _params: SQLInputValue[]) => {},
    entry(id: string, path = `/${id}`, owner = "alice", kind = "file", key: string | null = id) {
      sqlite.prepare("INSERT INTO entries(id,owner_id,path,parent_path,name,kind,size,content_type,r2_key,etag) VALUES(?,?,?,?,?,?,10,'text/plain',?,'etag')")
        .run(id, owner, path, path.slice(0, path.lastIndexOf("/")) || "/", path.split("/").at(-1)!, kind, kind === "folder" ? null : key);
    },
    reset() { fixture.calls = []; fixture.trips = 0; fixture.batches = []; },
    plan(query: string, params: SQLInputValue[] = []) {
      return sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params).map((r) => String(r.detail)).join("\n");
    },
  };
  function prepare(query: string) {
    if (query.length > 33333 && encoder.encode(query).length > 100_000) throw new Error("D1 SQL exceeds 100 KB");
    let params: SQLInputValue[] = [];
    const statement = {
      query,
      bind(...values: SQLInputValue[]) {
        if (values.length > 100) throw new Error(`D1 bound parameter limit: ${values.length} > 100`);
        if (values.some((v) => typeof v === "string" && v.length > 666_666 && encoder.encode(v).length > 2_000_000))
          throw new Error("D1 string exceeds 2 MB");
        params = values;
        return statement;
      },
      execute() {
        fixture.calls.push({ query, params });
        fixture.beforeStatement(query, params);
        const results = sqlite.prepare(query).all(...params);
        return { results, success: true, meta: { changes: Number(changesStmt.get()!.n) } };
      },
      async all() { fixture.trips++; return statement.execute(); },
      async run() { fixture.trips++; return statement.execute(); },
      async raw() { fixture.trips++; return statement.execute().results.map((r) => Object.values(r)); },
    };
    return statement;
  }
  const binding = {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      fixture.trips++;
      fixture.batches.push(statements.length);
      fixture.beforeBatch(statements.map((s) => s.query));
      sqlite.exec("BEGIN");
      try { const results = statements.map((s) => s.execute()); sqlite.exec("COMMIT"); return results; }
      catch (e) { sqlite.exec("ROLLBACK"); throw e; }
    },
  };
  return Object.assign(fixture, { binding });
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
