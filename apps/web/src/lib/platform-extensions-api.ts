import { sql } from "drizzle-orm";
import { z } from "zod";
import { pathSchema } from "@agfs/contracts";
import { createAgfsId, getBaseName, getParentPath, normalizeAgfsPath } from "@agfs/db";
import type { RequestAuth } from "./authz";
import { atomicBatch } from "./atomic-batch";
import { requireResourceBindings } from "./bindings";
import { decodeCursor, encodeCursor } from "./sql-helpers";
import { getEntryByPath } from "./fs";
import { errorResponse, json, parseJson } from "./http";
import { pathRange } from "./sql-helpers";
import { first, rows } from "./platform-db";
import { auditOperation } from "./http";
import { authorize, canAccess } from "./sql-helpers";
import { decodeEditableText, MAX_TEXT_BYTES } from "./text-tools";
import { actorId } from "./workspaces";

const nameSchema = z.string().trim().min(1).max(100);
const numericText = z.string().regex(/^\d*$/).refine((v) => !v || Number.isSafeInteger(Number(v))).optional();

export const savedFilters = z.object({
  kind: z.enum(["", "file", "folder"]).optional(),
  minSize: numericText,
  maxSize: numericText,
  after: z.iso.date().or(z.literal("")).optional(),
  before: z.iso.date().or(z.literal("")).optional(),
  q: z.string().max(200).default(""),
  path: pathSchema.default("/"),
  type: z.string().max(255).default(""),
  tag: z.string().max(40).default(""),
});

const templateFields = {
  name: nameSchema,
  body: z.string().max(4000),
  contentType: z.enum(["text/plain", "text/markdown", "application/json", "text/csv"]),
};

const batchRenameSchema = z.object({
  dryRun: z.boolean(),
  changes: z.array(z.object({
    from: pathSchema,
    to: pathSchema,
    entryId: z.string().min(1).max(128),
    etag: z.string().max(256).nullable(),
  })).min(1).max(50),
});

const nameObjSchema = z.object({ name: nameSchema });
const entryIdObjSchema = z.object({ entryId: z.string().min(1).max(128) });
const pathObjSchema = z.object({ path: pathSchema });
const savedSearchCreateSchema = z.object({ name: nameSchema, filters: savedFilters });
const templateCreateSchema = z.object(templateFields);
const templatePatchSchema = z.object({ ...templateFields, revision: z.number().int().positive() });
const fileNotePutSchema = z.object({ path: pathSchema, entryId: z.string().min(1).max(128), body: z.string().max(4000), revision: z.number().int().min(0) });
const recentDeleteSchema = z.union([entryIdObjSchema, z.object({ clear: z.literal(true) })]);
const COLLECTIONS_RE = /^\/collections(?:\/([\w-]+)(?:\/(items))?)?$/;
const SAVED_SEARCHES_RE = /^\/saved-searches(?:\/([\w-]+))?$/;
const TEMPLATES_RE = /^\/templates(?:\/([\w-]+))?$/;

function requireSession(auth: RequestAuth, label: string) {
  if (auth.authSource !== "session") throw errorResponse(403, label);
  authorize(auth, "read");
  return { owner: auth.user.id, actor: actorId(auth) };
}

export async function recordRecentFile(auth: RequestAuth, entryId: string) {
  if (auth.authSource !== "session") return;
  const owner = auth.user.id, actor = actorId(auth);
  try {
    await atomicBatch([
      sql`INSERT INTO recent_files(owner_id,actor_id,entry_id,opened_at) SELECT ${owner},${actor},id,${Date.now()} FROM entries WHERE id=${entryId} AND owner_id=${owner} AND kind='file' ON CONFLICT(owner_id,actor_id,entry_id) DO UPDATE SET opened_at=excluded.opened_at`,
      sql`DELETE FROM recent_files WHERE owner_id=${owner} AND actor_id=${actor} AND entry_id NOT IN (SELECT entry_id FROM recent_files WHERE owner_id=${owner} AND actor_id=${actor} ORDER BY opened_at DESC,entry_id LIMIT 100)`,
    ]);
  } catch {
    console.error("Could not record recent file");
  }
}

export async function collectionsApi(request: Request, auth: RequestAuth, path: string): Promise<Response | null> {
  const match = COLLECTIONS_RE.exec(path);
  if (!match) return null;
  const { owner, actor } = requireSession(auth, "Collections are personal browser preferences");
  const [, id, items] = match;
  if (!id) {
    if (request.method === "GET")
      return json({ collections: await rows(sql`SELECT c.id,c.name,c.created_at AS createdAt,(SELECT count(*) FROM collection_entries i WHERE i.collection_id=c.id) AS count FROM collections c WHERE c.owner_id=${owner} AND c.actor_id=${actor} ORDER BY c.name LIMIT 50`) });
    if (request.method === "POST") {
      const input = await parseJson(request, nameObjSchema);
      const result = await rows(sql`INSERT INTO collections SELECT ${createAgfsId("collection")},${owner},${actor},${input.name},${Date.now()} WHERE (SELECT count(*) FROM collections WHERE owner_id=${owner} AND actor_id=${actor})<50 AND NOT EXISTS(SELECT 1 FROM collections WHERE owner_id=${owner} AND actor_id=${actor} AND name=${input.name}) RETURNING id`);
      if (!result.length) throw errorResponse(409, "Use a unique name and keep at most 50 collections");
      return json(result[0], { status: 201 });
    }
    return null;
  }
  if (items && request.method === "GET") {
    const result = await rows(sql`SELECT e.id,e.path,e.kind,e.size FROM collections c LEFT JOIN (collection_entries i JOIN entries e ON e.id=i.entry_id AND e.owner_id=${owner} AND i.collection_id=${id}) ON i.collection_id=c.id WHERE c.id=${id} AND c.owner_id=${owner} AND c.actor_id=${actor} ORDER BY e.path LIMIT 200`);
    if (!result.length) throw errorResponse(404, "Collection not found");
    return json({ items: result.filter((r) => r.id !== null) });
  }
  if (!items && request.method === "DELETE") {
    const deleted = await rows(sql`DELETE FROM collections WHERE id=${id} AND owner_id=${owner} AND actor_id=${actor} RETURNING id`);
    if (!deleted.length) throw errorResponse(404, "Collection not found");
    return json({ ok: true });
  }
  if (!(await first(sql`SELECT id FROM collections WHERE id=${id} AND owner_id=${owner} AND actor_id=${actor}`)))
    throw errorResponse(404, "Collection not found");
  if (!items) {
    if (request.method === "PATCH") {
      const input = await parseJson(request, nameObjSchema);
      const result = await rows(sql`UPDATE collections SET name=${input.name} WHERE id=${id} AND owner_id=${owner} AND actor_id=${actor} AND NOT EXISTS(SELECT 1 FROM collections WHERE owner_id=${owner} AND actor_id=${actor} AND name=${input.name} AND id!=${id}) RETURNING id`);
      if (!result.length) throw errorResponse(409, "Collection name already exists");
      return json({ ok: true });
    }
  } else {
    if (request.method === "DELETE") {
      const input = await parseJson(request, entryIdObjSchema);
      await rows(sql`DELETE FROM collection_entries WHERE collection_id=${id} AND entry_id=${input.entryId}`);
      return json({ ok: true });
    }
    if (request.method === "PUT") {
      const input = await parseJson(request, pathObjSchema);
      const entry = await first(sql`SELECT id FROM entries WHERE owner_id=${owner} AND path=${input.path}`);
      if (!entry) throw errorResponse(404, "File or folder not found");
      const result = await rows(sql`INSERT INTO collection_entries SELECT ${id},${entry.id} WHERE (SELECT count(*) FROM collection_entries WHERE collection_id=${id})<200 ON CONFLICT(collection_id,entry_id) DO UPDATE SET entry_id=excluded.entry_id RETURNING entry_id`);
      if (!result.length && !(await first(sql`SELECT 1 FROM collection_entries WHERE collection_id=${id} AND entry_id=${entry.id}`)))
        throw errorResponse(409, "Collections hold at most 200 entries");
      return json({ ok: true });
    }
  }
  return null;
}

export async function savedSearchesApi(request: Request, auth: RequestAuth, path: string): Promise<Response | null> {
  const match = SAVED_SEARCHES_RE.exec(path);
  if (!match) return null;
  const { owner, actor } = requireSession(auth, "Saved searches are personal browser preferences");
  const id = match[1];
  if (!id && request.method === "GET")
    return json({ searches: (await rows(sql`SELECT id,name,filters,created_at AS createdAt FROM saved_searches WHERE owner_id=${owner} AND actor_id=${actor} ORDER BY name LIMIT 100`)).map((r) => ({ ...r, filters: JSON.parse(r.filters) })) });
  if (!id && request.method === "POST") {
    const input = await parseJson(request, savedSearchCreateSchema);
    const result = await rows(sql`INSERT INTO saved_searches SELECT ${createAgfsId("search")},${owner},${actor},${input.name},${JSON.stringify(input.filters)},${Date.now()} WHERE (SELECT count(*) FROM saved_searches WHERE owner_id=${owner} AND actor_id=${actor})<100 AND NOT EXISTS(SELECT 1 FROM saved_searches WHERE owner_id=${owner} AND actor_id=${actor} AND name=${input.name}) RETURNING id`);
    if (!result.length) throw errorResponse(409, "Use a unique name and keep at most 100 saved searches");
    return json(result[0], { status: 201 });
  }
  if (id) {
    if (request.method === "DELETE") {
      const deleted = await rows(sql`DELETE FROM saved_searches WHERE id=${id} AND owner_id=${owner} AND actor_id=${actor} RETURNING id`);
      if (!deleted.length) throw errorResponse(404, "Saved search not found");
      return json({ ok: true });
    }
    if (!(await first(sql`SELECT id FROM saved_searches WHERE id=${id} AND owner_id=${owner} AND actor_id=${actor}`)))
      throw errorResponse(404, "Saved search not found");
    if (request.method === "PATCH") {
      const input = await parseJson(request, nameObjSchema);
      const result = await rows(sql`UPDATE saved_searches SET name=${input.name} WHERE id=${id} AND owner_id=${owner} AND actor_id=${actor} AND NOT EXISTS(SELECT 1 FROM saved_searches WHERE owner_id=${owner} AND actor_id=${actor} AND name=${input.name} AND id!=${id}) RETURNING id`);
      if (!result.length) throw errorResponse(409, "A saved search already uses that name");
      return json({ ok: true });
    }
  }
  return null;
}

export async function templatesApi(request: Request, auth: RequestAuth, path: string): Promise<Response | null> {
  const match = TEMPLATES_RE.exec(path);
  if (!match) return null;
  const { owner, actor } = requireSession(auth, "Templates are personal browser preferences");
  const id = match[1];
  if (!id) {
    if (request.method === "GET")
      return json({ templates: await rows(sql`SELECT id,name,body,content_type AS contentType,revision,updated_at AS updatedAt FROM file_templates WHERE owner_id=${owner} AND actor_id=${actor} ORDER BY name LIMIT 50`) });
    if (request.method === "POST") {
      const input = await parseJson(request, templateCreateSchema);
      const result = await rows(sql`INSERT INTO file_templates SELECT ${createAgfsId("template")},${owner},${actor},${input.name},${input.body},${input.contentType},1,${Date.now()} WHERE (SELECT count(*) FROM file_templates WHERE owner_id=${owner} AND actor_id=${actor})<50 AND NOT EXISTS(SELECT 1 FROM file_templates WHERE owner_id=${owner} AND actor_id=${actor} AND name=${input.name}) RETURNING id,revision`);
      if (!result.length) throw errorResponse(409, "Use a unique name and keep at most 50 templates");
      return json(result[0], { status: 201 });
    }
    return null;
  }
  if (request.method === "DELETE") {
    const deleted = await rows(sql`DELETE FROM file_templates WHERE id=${id} AND owner_id=${owner} AND actor_id=${actor} RETURNING id`);
    if (!deleted.length) throw errorResponse(404, "Template not found");
    return json({ ok: true });
  }
  if (!(await first(sql`SELECT id FROM file_templates WHERE id=${id} AND owner_id=${owner} AND actor_id=${actor}`)))
    throw errorResponse(404, "Template not found");
  if (request.method === "PATCH") {
    const input = await parseJson(request, templatePatchSchema);
    const result = await rows(sql`UPDATE file_templates SET name=${input.name},body=${input.body},content_type=${input.contentType},revision=revision+1,updated_at=${Date.now()} WHERE id=${id} AND owner_id=${owner} AND actor_id=${actor} AND revision=${input.revision} AND NOT EXISTS(SELECT 1 FROM file_templates WHERE owner_id=${owner} AND actor_id=${actor} AND name=${input.name} AND id!=${id}) RETURNING id,revision`);
    if (!result.length) throw errorResponse(409, "Template changed or the name is already used. Reload before saving.");
    return json(result[0]);
  }
  return null;
}

export async function libraryApi(request: Request, auth: RequestAuth, path: string): Promise<Response | null> {
  if (path !== "/favorites") return null;
  const { owner, actor } = requireSession(auth, "Favorites are personal browser preferences");
  if (request.method === "GET")
    return json({ favorites: await rows(sql`SELECT e.id,e.path,e.kind,e.size,e.updated_at AS updatedAt,f.created_at AS favoritedAt FROM favorites f JOIN entries e ON e.id=f.entry_id AND e.owner_id=f.owner_id WHERE f.owner_id=${owner} AND f.actor_id=${actor} ORDER BY f.created_at DESC,e.path LIMIT 200`) });
  if (request.method === "PUT" || request.method === "DELETE") {
    const input = await parseJson(request, pathObjSchema);
    authorize(auth, "read", input.path);
    const entry = await first(sql`SELECT id FROM entries WHERE owner_id=${owner} AND path=${input.path}`);
    if (!entry) throw errorResponse(404, "File or folder not found");
    if (request.method === "DELETE") await rows(sql`DELETE FROM favorites WHERE owner_id=${owner} AND actor_id=${actor} AND entry_id=${entry.id}`);
    else {
      const result = await rows(sql`INSERT INTO favorites SELECT ${owner},${actor},${entry.id},${Date.now()} WHERE (SELECT count(*) FROM favorites WHERE owner_id=${owner} AND actor_id=${actor})<200 ON CONFLICT(owner_id,actor_id,entry_id) DO UPDATE SET created_at=excluded.created_at RETURNING entry_id`);
      if (!result.length && !(await first(sql`SELECT 1 FROM favorites WHERE owner_id=${owner} AND actor_id=${actor} AND entry_id=${entry.id}`)))
        throw errorResponse(409, "Remove a favorite before adding more (limit 200)");
    }
    return json({ ok: true });
  }
  return null;
}

export async function fileNotesApi(request: Request, auth: RequestAuth, path: string): Promise<Response | null> {
  if (path !== "/notes") return null;
  const input = request.method === "GET"
    ? { path: pathSchema.parse(new URL(request.url).searchParams.get("path")) }
    : await parseJson(request, fileNotePutSchema);
  authorize(auth, request.method === "GET" ? "read" : "write", input.path);
  if (request.method === "GET") {
    const row = await first(sql`SELECT e.id,e.path,n.body,n.revision,n.updated_at AS updatedAt,n.actor_id AS author FROM entries e LEFT JOIN entry_notes n ON n.entry_id=e.id AND n.owner_id=e.owner_id WHERE e.owner_id=${auth.user.id} AND e.path=${input.path}`);
    if (!row) throw errorResponse(404, "File or folder not found");
    return json({
      entry: { id: row.id, path: row.path },
      canEdit: canAccess(auth, "write", input.path),
      note: row.revision === null ? null : { body: row.body, revision: row.revision, updatedAt: row.updatedAt, author: row.author },
    });
  }
  const entry = await first(sql`SELECT id,path FROM entries WHERE owner_id=${auth.user.id} AND path=${input.path}`);
  if (!entry) throw errorResponse(404, "File or folder not found");
  if (request.method === "PUT" && "body" in input) {
    if (input.entryId !== entry.id) throw errorResponse(409, "This path now points to another file. Reload its notes.");
    const changed = await rows(sql`INSERT INTO entry_notes SELECT ${entry.id},${auth.user.id},${input.body},${actorId(auth)},1,${Date.now()} WHERE ${input.revision}=0 OR EXISTS(SELECT 1 FROM entry_notes WHERE entry_id=${entry.id} AND owner_id=${auth.user.id} AND revision=${input.revision}) ON CONFLICT(entry_id) DO UPDATE SET body=excluded.body,actor_id=excluded.actor_id,revision=entry_notes.revision+1,updated_at=excluded.updated_at WHERE entry_notes.revision=${input.revision} AND entry_notes.owner_id=${auth.user.id} RETURNING body,revision,updated_at AS updatedAt,actor_id AS author`);
    if (!changed.length) throw errorResponse(409, "Notes changed since you opened them. Copy your edits, then reload before saving.");
    auditOperation("file.note", input.path);
    return json({ note: changed[0] });
  }
  return null;
}

export async function recentFilesApi(request: Request, auth: RequestAuth, route: string): Promise<Response | null> {
  if (route !== "/recent-files") return null;
  const { owner, actor } = requireSession(auth, "Recent files are personal browser history");
  if (request.method === "GET")
    return json({ recent: await rows(sql`SELECT e.id,e.path,e.size,e.content_type AS contentType,r.opened_at AS openedAt FROM recent_files r JOIN entries e ON e.id=r.entry_id AND e.owner_id=r.owner_id WHERE r.owner_id=${owner} AND r.actor_id=${actor} AND e.kind='file' ORDER BY r.opened_at DESC,e.id LIMIT 100`) });
  if (request.method === "DELETE") {
    const input = await parseJson(request, recentDeleteSchema);
    if ("entryId" in input) await rows(sql`DELETE FROM recent_files WHERE owner_id=${owner} AND actor_id=${actor} AND entry_id=${input.entryId}`);
    else await rows(sql`DELETE FROM recent_files WHERE owner_id=${owner} AND actor_id=${actor}`);
    return json({ ok: true });
  }
  return null;
}

export async function batchRenameApi(request: Request, auth: RequestAuth, route: string): Promise<Response | null> {
  if (route !== "/batch-rename" || request.method !== "POST") return null;
  const input = await parseJson(request, batchRenameSchema);
  const parent = getParentPath(input.changes[0].from);
  if (parent === null) throw errorResponse(400, "Cannot rename the root");
  const ids = new Set(), targets = new Set();
  for (const c of input.changes) {
    if (normalizeAgfsPath(c.from) !== c.from || normalizeAgfsPath(c.to) !== c.to)
      throw errorResponse(400, "Rename paths must be canonical: no repeated slashes, trailing slash or surrounding spaces");
    authorize(auth, "write", c.from, c.to);
    if (c.from === c.to || getParentPath(c.from) !== parent || getParentPath(c.to) !== parent || ids.has(c.entryId) || targets.has(c.to) || getBaseName(c.to).length > 255)
      throw errorResponse(400, "Choose distinct files and unused names within one folder");
    ids.add(c.entryId); targets.add(c.to);
  }
  const desired = JSON.stringify(input.changes.map((c) => ({ ...c, name: getBaseName(c.to) })));
  const guard = sql`WITH desired AS MATERIALIZED (SELECT json_extract(value,'$.entryId') AS id, json_extract(value,'$.from') AS source, json_extract(value,'$.to') AS target, json_extract(value,'$.etag') AS etag, json_extract(value,'$.name') AS name FROM json_each(${desired})), allowed AS MATERIALIZED (SELECT 1 AS ok WHERE (SELECT count(*) FROM entries e JOIN desired d ON e.id=d.id AND e.path=d.source AND e.etag IS d.etag WHERE e.owner_id=${auth.user.id} AND e.kind='file')=${input.changes.length} AND NOT EXISTS (SELECT 1 FROM entries e JOIN desired d ON e.path=d.target WHERE e.owner_id=${auth.user.id}))`;
  if (input.dryRun) {
    if (!(await rows(sql`${guard} SELECT ok FROM allowed`)).length)
      throw errorResponse(409, "A file changed or a destination already exists. Refresh the folder and preview again.");
    return json({ changes: input.changes });
  }
  const renamed = await rows(sql`${guard} UPDATE entries SET path=(SELECT target FROM desired WHERE desired.id=entries.id), name=(SELECT name FROM desired WHERE desired.id=entries.id), updated_at=${Date.now()} WHERE owner_id=${auth.user.id} AND id IN (SELECT id FROM desired) AND EXISTS (SELECT 1 FROM allowed) RETURNING id,path`);
  if (renamed.length !== input.changes.length)
    throw errorResponse(409, "A file changed or a destination already exists. No files were renamed.");
  auditOperation("file.batch-rename", parent);
  return json({ renamed });
}

export async function duplicatesApi(request: Request, auth: RequestAuth, route: string): Promise<Response | null> {
  if (route !== "/storage/duplicates" || request.method !== "GET") return null;
  const url = new URL(request.url);
  const path = pathSchema.parse(url.searchParams.get("path") ?? auth.pathPrefix ?? "/");
  authorize(auth, "read", path);
  const scope = JSON.stringify([auth.user.id, path]);
  const cursor = decodeCursor<{ etag: string; size: number; scope: string }>(
    url.searchParams.get("cursor") ?? undefined,
    (v) => typeof v?.etag === "string" && v.etag.length <= 256 && Number.isSafeInteger(v.size) && v.size > 0 && v.scope === scope,
  );
  const where = path === "/"
    ? sql`entries.owner_id=${auth.user.id} AND entries.kind='file' AND entries.size>0 AND entries.etag IS NOT NULL AND entries.etag!='' AND entries.etag!='uploaded'`
    : sql`entries.owner_id=${auth.user.id} AND ${pathRange(sql`entries.path`, path, true)} AND entries.kind='file' AND entries.size>0 AND entries.etag IS NOT NULL AND entries.etag!='' AND entries.etag!='uploaded'`;
  const groups = await rows(sql`SELECT etag,size,count(*) AS count FROM entries WHERE ${where} AND (etag>${cursor?.etag ?? ""} OR (etag=${cursor?.etag ?? ""} AND size>${cursor?.size ?? 0})) GROUP BY etag,size HAVING count(*)>1 ORDER BY etag,size LIMIT 21`);
  const selectedGroups = groups.slice(0, 20);
  const result = selectedGroups.map((group) => ({ ...group, extraBytes: (group.count - 1) * group.size, files: [] as Array<{ id: string; path: string }> }));
  if (selectedGroups.length) {
    const files = await rows<{ files: string; group_index: number }>(sql`SELECT selected.key AS group_index, (SELECT json_group_array(json_object('id',id,'path',path)) FROM (SELECT entries.id,entries.path FROM entries WHERE ${where} AND entries.etag=json_extract(selected.value,'$[0]') AND entries.size=json_extract(selected.value,'$[1]') ORDER BY entries.path LIMIT 50)) AS files FROM json_each(${JSON.stringify(selectedGroups.map((g) => [g.etag, g.size]))}) selected ORDER BY selected.key`);
    for (const group of files) result[group.group_index].files = JSON.parse(group.files);
  }
  const last = groups[19];
  return json({ path, groups: result, nextCursor: groups.length > 20 ? encodeCursor({ etag: last.etag, size: last.size, scope }) : null });
}

export async function storageInsightsApi(request: Request, auth: RequestAuth, route: string): Promise<Response | null> {
  if (route !== "/storage/insights" || request.method !== "GET") return null;
  const path = pathSchema.parse(new URL(request.url).searchParams.get("path") ?? auth.pathPrefix ?? "/");
  authorize(auth, "read", path);
  if (path !== "/") {
    const folder = await first(sql`SELECT kind FROM entries WHERE owner_id=${auth.user.id} AND path=${path}`);
    if (!folder) throw errorResponse(404, "Folder not found");
    if (folder.kind !== "folder") throw errorResponse(400, "Choose a folder for storage insights");
  }
  const scope = path === "/" ? sql`owner_id=${auth.user.id}` : sql`owner_id=${auth.user.id} AND ${pathRange(sql`path`, path, true)}`;
  const [summary, types, largest, folders] = await atomicBatch([
    sql`SELECT coalesce(sum(CASE WHEN kind='file' THEN size ELSE 0 END),0) AS bytes,coalesce(sum(kind='file'),0) AS files,coalesce(sum(kind='folder'),0) AS folders FROM entries WHERE ${scope}`,
    sql`SELECT coalesce(content_type,'application/octet-stream') AS type,count(*) AS files,coalesce(sum(size),0) AS bytes FROM entries WHERE ${scope} AND kind='file' GROUP BY coalesce(content_type,'application/octet-stream') ORDER BY bytes DESC,type LIMIT 20`,
    sql`SELECT id,path,size,content_type AS contentType FROM entries WHERE ${scope} AND kind='file' ORDER BY size DESC,path LIMIT 20`,
    sql`SELECT parent_path AS path,count(*) AS files,coalesce(sum(size),0) AS bytes FROM entries WHERE ${scope} AND kind='file' GROUP BY parent_path ORDER BY bytes DESC,parent_path LIMIT 20`,
  ]);
  return json({ path, summary: summary.results[0], types: types.results, largest: largest.results, folders: folders.results, generatedAt: Date.now() });
}

export async function textFilesApi(request: Request, auth: RequestAuth, route: string): Promise<Response | null> {
  if (route !== "/text" || request.method !== "GET") return null;
  const path = pathSchema.parse(new URL(request.url).searchParams.get("path"));
  authorize(auth, "read", path);
  const entry = await getEntryByPath(auth.user.id, path);
  if (!entry || entry.kind !== "file" || !entry.r2Key) throw errorResponse(404, "Text file not found");
  if ((entry.size ?? 0) > MAX_TEXT_BYTES) throw errorResponse(413, "Text tools support files up to 256 KiB. Download this file instead.");
  const object = await requireResourceBindings("FILES_BUCKET").FILES_BUCKET.get(entry.r2Key);
  if (!object) throw errorResponse(404, "File contents are unavailable");
  if (object.size > MAX_TEXT_BYTES) { await object.body?.cancel(); throw errorResponse(413, "Text file exceeds 256 KiB"); }
  let text: string;
  try {
    const buf = "arrayBuffer" in object && typeof object.arrayBuffer === "function"
      ? await object.arrayBuffer()
      : await new Response(object.body).arrayBuffer();
    text = decodeEditableText(buf);
  }
  catch { throw errorResponse(415, "This file is not supported UTF-8 text"); }
  await recordRecentFile(auth, entry.id);
  return json({ path: entry.path, entryId: entry.id, etag: entry.etag, contentType: entry.contentType ?? "text/plain", text, canEdit: canAccess(auth, "write", path) });
}
