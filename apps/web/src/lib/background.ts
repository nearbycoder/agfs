import { sql, type SQL } from "drizzle-orm";
import { createAgfsId } from "@agfs/db";
import { atomicBatch } from "./atomic-batch";
import { getBindings, requireResourceBindings } from "./bindings";
import { first, rows } from "./platform-db";

type Work = { id: string; kind: string; owner_id: string; due_at: number; generation: number };

export function queueObject(key: string) {
  return sql`INSERT INTO object_gc(r2_key,created_at) VALUES (${key},${Date.now()}) ON CONFLICT(r2_key) DO UPDATE SET created_at=excluded.created_at`;
}

export async function collectGarbage() {
  const unreferenced = sql`NOT EXISTS (SELECT 1 FROM entries WHERE r2_key=gc.r2_key)
    AND NOT EXISTS (SELECT 1 FROM recovery WHERE r2_key=gc.r2_key)
    AND NOT EXISTS (SELECT 1 FROM object_pins WHERE object_key=gc.r2_key AND expires_at>unixepoch()*1000)
    AND NOT EXISTS (SELECT 1 FROM uploads WHERE object_key=gc.r2_key AND status IN ('pending','completing'))`;
  const at = Date.now();
  const state = await rows(sql`SELECT cursor FROM resource_scheduler WHERE name='garbage'`);
  let position: [number, string, number] = [-1, "", at];
  if (state[0]?.cursor) { try { position = JSON.parse(String(state[0].cursor)); } catch {} }
  const page = (p: typeof position) => rows(sql`SELECT r2_key,generation,created_at FROM resource_object_gc WHERE created_at<=${Math.min(at, p[2])} AND (created_at,r2_key)>(${p[0]},${p[1]}) ORDER BY created_at,r2_key LIMIT 100`);
  let candidates = await page(position);
  if (!candidates.length && state[0]?.cursor) { position = [-1, "", at]; candidates = await page(position); }
  if (!candidates.length) return;
  try {
    const last = candidates.at(-1)!;
    await atomicBatch([sql`INSERT INTO resource_scheduler(name,cursor,updated_at) VALUES('garbage',${JSON.stringify([last.created_at, last.r2_key, position[2]])},${at}) ON CONFLICT(name) DO UPDATE SET cursor=excluded.cursor,updated_at=excluded.updated_at`]);
    const current = await rows<{ r2_key: string; generation: number }>(sql`SELECT r2_key,generation FROM resource_object_gc AS gc WHERE (r2_key,generation) IN (SELECT json_extract(value,'$.r2_key'),json_extract(value,'$.generation') FROM json_each(${JSON.stringify(candidates)})) AND ${unreferenced}`);
    if (!current.length) return;
    await requireResourceBindings("FILES_BUCKET").FILES_BUCKET.delete(current.map((r) => String(r.r2_key)));
    const settled = sql`SELECT gc.r2_key FROM resource_object_gc gc WHERE (gc.r2_key,gc.generation) IN (SELECT json_extract(value,'$.r2_key'),json_extract(value,'$.generation') FROM json_each(${JSON.stringify(current)})) AND ${unreferenced}`;
    await atomicBatch([
      sql`DELETE FROM object_usage WHERE object_key IN (${settled})`,
      sql`DELETE FROM object_gc WHERE r2_key IN (${settled})`,
      sql`DELETE FROM resource_object_gc WHERE r2_key IN (${settled})`,
    ]);
  } catch (error) {
    console.error("Object cleanup will retry", error instanceof Error ? error.name : "Unknown error");
  }
}

export async function dispatchBackground(ownerId?: string) {
  const queue = getBindings().BACKGROUND_QUEUE;
  if (!queue) return { examined: 0, dispatched: 0 };
  const at = Date.now();
  let candidates: Work[], cursor = "";
  if (ownerId) {
    const policy = await first(sql`SELECT indexing_paused,webhooks_paused FROM resource_policies WHERE owner_id=${ownerId}`);
    const activeKinds = (["index", "webhook"] as const).filter((kind) => !(kind === "index" ? policy?.indexing_paused : policy?.webhooks_paused));
    const batches = await Promise.all(
      activeKinds.map((kind) =>
        rows<Work>(sql`SELECT id,kind,owner_id,due_at,generation FROM resource_work WHERE owner_id=${ownerId} AND kind=${kind} AND due_at<=${at} ORDER BY due_at,id LIMIT 50`),
      ),
    );
    candidates = batches.flat();
    candidates.sort((a, b) => a.due_at - b.due_at || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    candidates = candidates.slice(0, 50);
  } else {
    const state = await first(sql`SELECT cursor FROM resource_scheduler WHERE name='background'`);
    let position: [number, string, string, number] = [-1, "", "", at];
    if (state?.cursor) { try { position = JSON.parse(state.cursor); } catch {} }
    const read = (p: typeof position) => rows<Work>(sql`SELECT id,kind,owner_id,due_at,generation FROM resource_work WHERE due_at<=${Math.min(at, p[3] ?? at)} AND (due_at,kind,id)>(${p[0]},${p[1]},${p[2]}) ORDER BY due_at,kind,id LIMIT 50`);
    candidates = await read(position);
    if (!candidates.length && state?.cursor) { position = [-1, "", "", at]; candidates = await read(position); }
    const last = candidates.at(-1);
    cursor = last ? JSON.stringify([last.due_at, last.kind, last.id, position[3] ?? at]) : "";
  }
  if (!candidates.length) return { examined: 0, dispatched: 0 };
  const payload = JSON.stringify(candidates.map(({ id, kind, due_at, generation }) => ({ id, kind, due_at, generation })));
  const statements = [sql`UPDATE resource_work SET due_at=${at + 60000} WHERE (kind,id,due_at,generation) IN (SELECT json_extract(value,'$.kind'),json_extract(value,'$.id'),json_extract(value,'$.due_at'),json_extract(value,'$.generation') FROM json_each(${payload})) AND (${ownerId ?? null} IS NULL OR owner_id=${ownerId ?? null}) AND NOT EXISTS(SELECT 1 FROM resource_policies p WHERE p.owner_id=resource_work.owner_id AND ((kind='index' AND p.indexing_paused=1) OR (kind='webhook' AND p.webhooks_paused=1))) AND (kind='index' OR EXISTS(SELECT 1 FROM webhook_deliveries d JOIN webhooks w ON w.id=d.webhook_id WHERE d.id=resource_work.id AND w.owner_id=resource_work.owner_id AND w.enabled=1)) RETURNING id,kind,owner_id,generation`];
  if (!ownerId) statements.push(sql`INSERT INTO resource_scheduler(name,cursor,updated_at) VALUES('background',${cursor},${at}) ON CONFLICT(name) DO UPDATE SET cursor=excluded.cursor,updated_at=excluded.updated_at`);
  const [claimed] = await atomicBatch(statements);
  if (!claimed.results.length) return { examined: candidates.length, dispatched: 0 };
  await queue.sendBatch(claimed.results.map((r) => ({ body: { id: r.id, kind: r.kind, generation: r.generation } })));
  const ownerCounts = new Map<string, number>();
  for (const r of claimed.results) {
    const oid = String(r.owner_id);
    ownerCounts.set(oid, (ownerCounts.get(oid) ?? 0) + 1);
  }
  const ownerProgress = Array.from(ownerCounts, ([owner_id, count]) => ({ owner_id, count }));
  await rows(sql`INSERT INTO resource_owner_progress(owner_id,last_dispatch_at,dispatched) SELECT json_extract(o.value,'$.owner_id'),${at},json_extract(o.value,'$.count') FROM json_each(${JSON.stringify(ownerProgress)}) o WHERE true ON CONFLICT(owner_id) DO UPDATE SET last_dispatch_at=excluded.last_dispatch_at,dispatched=dispatched+excluded.dispatched`);
  return { examined: candidates.length, dispatched: claimed.results.length };
}

export async function consumeBackground(batch: MessageBatch<{ id: string; kind: string; generation?: number }>) {
  for (const message of batch.messages) {
    const item = message.body;
    if (!item || typeof item.id !== "string" || !["index", "webhook"].includes(item.kind)) { message.ack(); continue; }
    if (item.generation !== undefined) {
      if (!Number.isSafeInteger(item.generation) || !(await rows(sql`SELECT 1 FROM resource_work WHERE kind=${item.kind} AND id=${item.id} AND generation=${item.generation}`)).length) {
        message.ack(); continue;
      }
    }
    if (batch.queue.endsWith("-dead")) {
      if (item.generation === undefined) {
        await rows(sql`INSERT INTO queue_failures(id,kind,created_at,last_error) VALUES(${item.id},${item.kind},${Date.now()},'Legacy queue retries exhausted; current work retained') ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at,last_error=excluded.last_error`);
        message.ack(); continue;
      }
      const guard = sql`EXISTS(SELECT 1 FROM resource_work WHERE kind=${item.kind} AND id=${item.id} AND (${item.generation ?? null} IS NULL OR generation=${item.generation ?? null}))`;
      await atomicBatch([
        sql`INSERT INTO queue_failures(id,kind,created_at,last_error) SELECT ${item.id},${item.kind},${Date.now()},'Queue retries exhausted' WHERE ${guard} ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at`,
        item.kind === "index"
          ? sql`UPDATE index_job_status SET attempts=max(attempts,1),last_error='Queue retries exhausted; reindex to retry',next_attempt=9007199254740991 WHERE entry_id=${item.id} AND ${guard}`
          : sql`UPDATE webhook_deliveries SET status='failed',last_error='Queue retries exhausted' WHERE id=${item.id} AND status IN ('pending','sending') AND ${guard}`,
        sql`DELETE FROM queue_outbox WHERE id=${item.id}`,
      ]);
      message.ack(); continue;
    }
    try {
      if (item.kind === "index") await (await import("./search")).indexFiles(1, item.id, item.generation);
      else await (await import("./webhooks")).deliverWebhooks(item.id, item.generation);
      await rows(sql`DELETE FROM queue_outbox WHERE id=${item.id}`);
      message.ack();
    } catch {
      message.retry({ delaySeconds: 60 });
    }
  }
}

export async function evaluateHealth() {
  const at = Date.now(), since = Math.floor(at / 60000) - 10;
  const pending = await rows(sql`SELECT owner_id,revision FROM resource_health_queue WHERE due_at<=${at} ORDER BY due_at,owner_id LIMIT 100`);
  if (!pending.length) return { evaluated: 0 };
  const claimed = await rows(sql`UPDATE resource_health_queue SET due_at=${at + 60000} WHERE (owner_id,revision) IN (SELECT json_extract(value,'$.owner_id'),json_extract(value,'$.revision') FROM json_each(${JSON.stringify(pending)})) RETURNING owner_id,revision`);
  if (!claimed.length) return { evaluated: 0 };
  const owners = await rows(sql`/* health-owner-evaluation */ SELECT o.owner_id,o.revision,coalesce(t.error_percent,10) AS error_percent,coalesce(t.backlog,100) AS backlog,coalesce(t.latency_ms,2000) AS latency_ms,(SELECT json_array(coalesce(sum(requests),0),coalesce(sum(errors),0),coalesce(sum(duration_ms),0),min(minute)) FROM operation_metrics m WHERE m.owner_id=o.owner_id AND m.minute>=${since}) AS metrics,coalesce(c.pending,0) AS jobs,coalesce((SELECT count FROM resource_webhook_counts WHERE owner_id=o.owner_id AND status='failed'),0)>0 AS failed FROM (SELECT json_extract(value,'$.owner_id') AS owner_id,json_extract(value,'$.revision') AS revision FROM json_each(${JSON.stringify(claimed)})) o LEFT JOIN health_thresholds t INDEXED BY sqlite_autoindex_health_thresholds_1 ON t.owner_id=o.owner_id LEFT JOIN resource_index_counts c INDEXED BY sqlite_autoindex_resource_index_counts_1 ON c.owner_id=o.owner_id`);
  const schedule: Array<{ owner: string; revision: number; due: number | null }> = [];
  const decisions = owners.flatMap((owner) => {
    const [requests, errors, duration, oldestMinute] = JSON.parse(owner.metrics) as [number, number, number, number | null];
    schedule.push({ owner: owner.owner_id, revision: owner.revision, due: oldestMinute === null ? null : (oldestMinute + 11) * 60000 });
    return [
      ["errors", requests >= 10 && errors / requests * 100 >= owner.error_percent, "API error rate exceeded the configured threshold."],
      ["latency", requests >= 10 && duration / requests >= owner.latency_ms, "Average API latency exceeded the configured threshold."],
      ["indexing", owner.jobs >= owner.backlog, "Search indexing backlog exceeded the configured threshold."],
      ["webhooks", !!owner.failed, "Webhook deliveries exhausted their retries."],
    ].map(([kind, active, message]) => ({ id: createAgfsId("alert"), owner: owner.owner_id, kind, active: active ? 1 : 0, message }));
  });
  const encoded = JSON.stringify(decisions), next = JSON.stringify(schedule);
  await atomicBatch([
    sql`INSERT INTO health_alerts(id,owner_id,kind,message,created_at) SELECT json_extract(value,'$.id'),json_extract(value,'$.owner'),json_extract(value,'$.kind'),json_extract(value,'$.message'),${at} FROM json_each(${encoded}) WHERE json_extract(value,'$.active')=1 ON CONFLICT DO NOTHING`,
    sql`UPDATE health_alerts SET resolved_at=${at} WHERE resolved_at IS NULL AND (owner_id,kind) IN (SELECT json_extract(value,'$.owner'),json_extract(value,'$.kind') FROM json_each(${encoded}) WHERE json_extract(value,'$.active')=0)`,
    sql`UPDATE resource_health_queue SET due_at=(SELECT json_extract(value,'$.due') FROM json_each(${next}) WHERE json_extract(value,'$.owner')=resource_health_queue.owner_id) WHERE (owner_id,revision) IN (SELECT json_extract(value,'$.owner'),json_extract(value,'$.revision') FROM json_each(${next}) WHERE json_extract(value,'$.due') IS NOT NULL)`,
    sql`DELETE FROM resource_health_queue WHERE (owner_id,revision) IN (SELECT json_extract(value,'$.owner'),json_extract(value,'$.revision') FROM json_each(${next}) WHERE json_extract(value,'$.due') IS NULL)`,
    sql`UPDATE resource_health_queue SET due_at=max(due_at,${at + 1}) WHERE owner_id IN (SELECT json_extract(value,'$.owner') FROM json_each(${next})) AND (owner_id,revision) NOT IN (SELECT json_extract(value,'$.owner'),json_extract(value,'$.revision') FROM json_each(${next}))`,
    sql`INSERT INTO resource_owner_progress(owner_id,last_health_at) SELECT json_extract(value,'$.owner'),${at} FROM json_each(${next}) WHERE true ON CONFLICT(owner_id) DO UPDATE SET last_health_at=excluded.last_health_at`,
  ]);
  return { evaluated: owners.length };
}

const DAY = 86_400_000;
export const CLEANUP_PAGE = 25;
type Row = Record<string, string | number | null> & { rid: string; expiry: string | number };
type Task = { name: string; table: string; column: string; index: string; keys: string[]; age?: number; predicate?: string; limit?: number; child?: [string, string, string]; intent?: string };
type State = { task: string; cutoff: string | number; cursor_expiry: string | number; cursor_rowid: string; revision: string };
const TASKS: Task[] = [
  { name: "uploads", table: "uploads", column: "expires_at", index: "cleanup_upload_expiry", keys: ["id", "object_key", "multipart_id"], predicate: "status IN ('pending','completing','expired')", limit: 5, child: ["upload_parts", "upload_id", "id"], intent: "object_key" },
  { name: "recovery", table: "recovery", column: "expires_at", index: "recovery_expiry_idx", keys: ["id"], intent: "r2_key" },
  { name: "pins", table: "object_pins", column: "expires_at", index: "object_pins_expiry_idx", keys: ["reference_id", "object_key"], intent: "object_key" },
  { name: "snapshots", table: "snapshots", column: "expires_at", index: "cleanup_snapshot_expiry", keys: ["id"], limit: 1, child: ["snapshot_entries", "snapshot_id", "id"] },
  { name: "aliases", table: "token_rotation_aliases", column: "expires_at", index: "cleanup_alias_expiry", keys: ["token_hash"] },
  { name: "secrets", table: "webhooks", column: "previous_secret_until", index: "cleanup_secret_expiry", keys: ["id"] },
  { name: "idempotency", table: "idempotency", column: "created_at", index: "idempotency_expiry", keys: ["owner_id", "key_hash"], age: DAY },
  { name: "changes", table: "change_log", column: "created_at", index: "cleanup_change_expiry", keys: [], age: 30 * DAY },
  { name: "metrics", table: "operation_metrics", column: "minute", index: "operation_metrics_minute_idx", keys: ["owner_id", "minute", "route"] },
  { name: "transfers", table: "ownership_transfers", column: "expires_at", index: "cleanup_transfer_expiry", keys: ["workspace_id"] },
  { name: "outbox", table: "queue_outbox", column: "created_at", index: "queue_outbox_created_idx", keys: ["id"], age: 7 * DAY },
  { name: "alerts", table: "health_alerts", column: "resolved_at", index: "cleanup_alert_expiry", keys: ["id"], age: 30 * DAY },
  { name: "deliveries", table: "webhook_deliveries", column: "created_at", index: "webhook_deliveries_created_idx", keys: ["id"], age: 30 * DAY },
  { name: "invites", table: "workspace_invites", column: "expires_at", index: "cleanup_invite_expiry", keys: ["id"] },
  { name: "usage", table: "agent_usage", column: "day", index: "cleanup_usage_expiry", keys: ["token_id", "day"] },
  { name: "devices", table: "device_codes", column: "expires_at", index: "cleanup_device_expiry", keys: ["device_code"] },
  { name: "activity", table: "activity", column: "created_at", index: "activity_created_idx", keys: ["id"], age: 90 * DAY },
  { name: "shares", table: "share_links", column: "expires_at", index: "cleanup_share_expiry", keys: ["id"], age: 30 * DAY, limit: 1, child: ["share_link_views", "share_id", "id"] },
  { name: "committed", table: "uploads", column: "committed_at", index: "cleanup_upload_committed", keys: ["id"], age: 7 * DAY, predicate: "status='committed'", limit: 5, child: ["upload_parts", "upload_id", "id"] },
];
const taskCutoff = (t: Task, at: number) => t.name === "metrics" ? Math.floor(at / 60000) - 7 * 1440 : t.name === "usage" ? new Date(at - 90 * DAY).toISOString().slice(0, 10) : at - (t.age ?? 0);
const taskPredicate = (t: Task) => sql.raw(t.predicate ?? "1");

async function cleanupPage(task: Task, before: string | number, cursor?: State) {
  const table = sql.raw(task.table), column = sql.raw(task.column), index = sql.raw(task.index), limit = task.limit ?? CLEANUP_PAGE;
  const fields = sql.raw(["CAST(rowid AS TEXT) AS rid", `${task.column} AS expiry`, ...task.keys].join(","));
  const query = cursor
    ? sql`WITH equal_expiry AS (SELECT ${fields} FROM ${table} INDEXED BY ${index} WHERE ${taskPredicate(task)} AND ${column}=${cursor.cursor_expiry} AND rowid>CAST(${cursor.cursor_rowid} AS INTEGER) AND ${column}<${before} ORDER BY rowid LIMIT ${limit}), later_expiry AS (SELECT ${fields} FROM ${table} INDEXED BY ${index} WHERE ${taskPredicate(task)} AND ${column}>${cursor.cursor_expiry} AND ${column}<${before} ORDER BY ${column},rowid LIMIT ${limit}) SELECT * FROM (SELECT * FROM equal_expiry UNION ALL SELECT * FROM later_expiry) ORDER BY expiry,CAST(rid AS INTEGER) LIMIT ${limit}`
    : sql`SELECT ${fields} FROM ${table} INDEXED BY ${index} WHERE ${taskPredicate(task)} AND ${column}<${before} ORDER BY ${column},rowid LIMIT ${limit}`;
  return (await rows(query)) as Row[];
}

function cleanupSelected(task: Task, rows: Row[], before: string | number) {
  const encoded = JSON.stringify(rows);
  if (task.table === "uploads" && rows.length !== 1) throw new Error("Upload cleanup requires one selected identity");
  const identity = task.table === "uploads"
    ? sql`t.id=${rows[0].id} AND t.rowid=CAST(${rows[0].rid} AS INTEGER)`
    : sql`t.rowid IN (SELECT CAST(json_extract(value,'$.rid') AS INTEGER) FROM json_each(${encoded}))`;
  return sql`${identity} AND ${sql.raw(`t.${task.column}`)}<${before} AND ${taskPredicate(task)} AND EXISTS(SELECT 1 FROM json_each(${encoded}) j WHERE t.rowid=CAST(json_extract(j.value,'$.rid') AS INTEGER) AND ${sql.raw(`t.${task.column}`)} IS json_extract(j.value,'$.expiry') ${sql.join(task.keys.map((key) => sql`AND ${sql.raw(`t.${key}`)} IS json_extract(j.value,${`$.${key}`})`), sql` `)})`;
}

async function cleanupMutations(task: Task, rows: Row[], before: string | number, at: number) {
  const queries: SQL[] = [], table = sql.raw(task.table);
  const parentIndex = sql.raw(task.table === "uploads" ? " INDEXED BY sqlite_autoindex_uploads_1" : "");
  let eligible = rows;
  if (task.name === "uploads") {
    const expired = cleanupSelected(task, rows, before);
    queries.push(
      sql`UPDATE uploads AS t${parentIndex} SET status='expired' WHERE ${expired} AND status<>'expired'`,
      sql`INSERT INTO object_gc(r2_key,created_at) SELECT t.object_key,${at} FROM uploads t${parentIndex} WHERE ${expired} ON CONFLICT(r2_key) DO UPDATE SET created_at=excluded.created_at`,
    );
    eligible = [];
    for (const row of rows) {
      try {
        if (row.multipart_id) {
          try { await requireResourceBindings("FILES_BUCKET").FILES_BUCKET.resumeMultipartUpload(String(row.object_key), String(row.multipart_id)).abort(); }
          catch (error) { if (!/not found|does not exist|10024|NoSuchUpload/i.test(String(error))) throw error; }
        }
        eligible.push(row);
      } catch (error) { console.error("Upload cleanup will retry", String(row.id), error instanceof Error ? error.name : "Unknown error"); }
    }
  }
  if (!eligible.length) return queries;
  const live = cleanupSelected(task, eligible, before);
  if (task.intent && task.name !== "uploads")
    queries.push(sql`INSERT INTO object_gc(r2_key,created_at) SELECT ${sql.raw(`t.${task.intent}`)},${at} FROM ${table} t WHERE ${live} AND ${sql.raw(`t.${task.intent}`)} IS NOT NULL ON CONFLICT(r2_key) DO UPDATE SET created_at=excluded.created_at`);
  if (task.name === "changes")
    queries.push(sql`INSERT INTO change_watermarks SELECT t.owner_id,max(t.seq) FROM change_log t WHERE ${live} GROUP BY t.owner_id ON CONFLICT(owner_id) DO UPDATE SET floor=max(floor,excluded.floor)`);
  if (task.name === "devices")
    queries.push(sql`UPDATE api_tokens SET revoked_at=${at} WHERE id IN (SELECT t.api_token_id FROM device_codes t WHERE ${live} AND t.consumed_at IS NULL AND t.api_token_id IS NOT NULL)`);
  if (task.name === "secrets")
    queries.push(sql`UPDATE webhooks AS t SET previous_secret=NULL,previous_secret_until=NULL WHERE ${live}`);
  else if (task.child) {
    const [child, foreign, key] = task.child;
    for (const row of eligible) {
      const parent = cleanupSelected(task, [row], before);
      queries.push(child === "upload_parts"
        ? sql`DELETE FROM upload_parts INDEXED BY sqlite_autoindex_upload_parts_1 WHERE upload_id=${row[key]} AND part_number<=(SELECT max(part_number) FROM (SELECT part_number FROM upload_parts INDEXED BY sqlite_autoindex_upload_parts_1 WHERE upload_id=${row[key]} ORDER BY part_number LIMIT ${CLEANUP_PAGE})) AND EXISTS(SELECT 1 FROM ${table} t${parentIndex} WHERE ${parent})`
        : sql`DELETE FROM ${sql.raw(child)} WHERE rowid IN (SELECT rowid FROM ${sql.raw(child)} WHERE ${sql.raw(foreign)}=${row[key]} LIMIT ${CLEANUP_PAGE}) AND EXISTS(SELECT 1 FROM ${table} t WHERE ${parent})`);
    }
    queries.push(sql`DELETE FROM ${table} AS t${parentIndex} WHERE ${live} AND NOT EXISTS(SELECT 1 FROM ${sql.raw(child)} WHERE ${sql.raw(foreign)}=t.${sql.raw(key)} LIMIT 1)`);
  } else queries.push(sql`DELETE FROM ${table} AS t WHERE ${live}`);
  return queries;
}

export async function cleanupTurn(startCycle: boolean, at = Date.now()) {
  const states = (await rows(sql`SELECT task,cutoff,cursor_expiry,cursor_rowid,revision FROM resource_cleanup LIMIT 19`)) as State[];
  if (!startCycle && !states.length) return { active: false, uploads: 0, recovery: 0 };
  const stateByTask = new Map(states.map((row) => [row.task, row]));
  const counts = { active: true, uploads: 0, recovery: 0 };
  for (const task of TASKS) {
    const state = stateByTask.get(task.name);
    if (!startCycle && !state) continue;
    let before = state?.cutoff ?? taskCutoff(task, at);
    let pageRows = await cleanupPage(task, before, state);
    if (!pageRows.length && state) {
      const next = taskCutoff(task, at);
      if (next > before) before = next;
      pageRows = await cleanupPage(task, before);
    }
    if (!pageRows.length) {
      if (state) await rows(sql`DELETE FROM resource_cleanup WHERE task=${task.name} AND revision=${state.revision}`);
      continue;
    }
    const queries: SQL[] = [], last = pageRows.at(-1)!;
    if (task.table === "uploads") for (const row of pageRows) queries.push(...await cleanupMutations(task, [row], before, at));
    else queries.push(...await cleanupMutations(task, pageRows, before, at));
    try {
      await atomicBatch([
        sql`INSERT INTO resource_cleanup_guard(id,valid) VALUES(1,CASE WHEN ${state ? sql`EXISTS(SELECT 1 FROM resource_cleanup WHERE task=${task.name} AND revision=${state.revision})` : sql`NOT EXISTS(SELECT 1 FROM resource_cleanup WHERE task=${task.name})`} THEN 1 ELSE 0 END)`,
        ...queries,
        sql`INSERT INTO resource_cleanup(task,cutoff,cursor_expiry,cursor_rowid,revision) VALUES(${task.name},${before},${last.expiry},${last.rid},${crypto.randomUUID()}) ON CONFLICT(task) DO UPDATE SET cutoff=excluded.cutoff,cursor_expiry=excluded.cursor_expiry,cursor_rowid=excluded.cursor_rowid,revision=excluded.revision`,
        sql`DELETE FROM resource_cleanup_guard WHERE id=1`,
      ]);
      if (task.name === "uploads" || task.name === "recovery") counts[task.name] = pageRows.length;
    } catch (error) {
      if (!String(error).includes("resource_cleanup_current")) throw error;
    }
  }
  return counts;
}

export async function cleanupExpired(startCycle = true) {
  const result = await cleanupTurn(startCycle);
  if (result.active) await collectGarbage();
  return { uploads: result.uploads, recovery: result.recovery };
}
