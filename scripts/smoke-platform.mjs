// Disposable local fixtures only. Covers browser expansion tools, scaling/transfer performance, and Python/CLI sync expansion.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgfsClient, mapConcurrent, mapConcurrentIterable } from "../packages/sdk/dist/index.js";
import { ALICE_TOKEN, BASE, assertStatus, cookie, createHttp, dbHelpers, runCli, sha256 } from "./smoke-helpers.mjs";

const { db, run: sqlRun, one: sqlOne, all: sqlAll } = dbHelpers(), alice = cookie(), bob = cookie("bob");
const client = new AgfsClient({ token: ALICE_TOKEN, baseUrl: BASE });
const aliasBase = "http://127.0.0.1:8787", aliasClient = new AgfsClient({ token: ALICE_TOKEN, baseUrl: aliasBase });
const bytesAt = async (path, c = client) => Buffer.from(await (await c.download(path)).arrayBuffer());
const byteStream = (bytes, chunk = 65537) => {
  let offset = 0;
  return new ReadableStream({ pull(ctrl) { if (offset === bytes.length) return ctrl.close(); ctrl.enqueue(bytes.subarray(offset, offset = Math.min(bytes.length, offset + chunk))); } }, { highWaterMark: 0 });
};

// 1. Browser workspace expansion tools
{
  const { req, json, api, post, put, patch, del, checks } = createHttp({ session: alice });
  const root = `/expansion-${Date.now()}`, q = encodeURIComponent;
  await client.mkdir(root);
  await client.upload(`${root}/favorite.txt`, new Blob(["favorite"]));
  await put("/favorites", { path: `${root}/favorite.txt` });
  assert((await api("/favorites")).favorites.some((f) => f.path === `${root}/favorite.txt`));
  assert(!(await api("/favorites", { session: bob })).favorites.some((f) => f.path === `${root}/favorite.txt`));
  await put("/favorites", { path: `${root}/favorite.txt` }, { session: bob, status: 404 });
  await client.move(`${root}/favorite.txt`, `${root}/renamed.txt`);
  assert((await api("/favorites")).favorites.some((f) => f.path === `${root}/renamed.txt`));
  await del("/favorites", { path: `${root}/renamed.txt` });
  assert(!(await api("/favorites")).favorites.some((f) => f.path === `${root}/renamed.txt`));
  const ws = await post("/workspaces", { name: "Expansion tests" }, { status: 201 });
  assert.equal((await api("/favorites", { workspace: ws.id })).favorites.length, 0);

  const saved = await post("/saved-searches", { name: "Report files", filters: { q: "report", path: root, type: "text/plain", tag: "release" } }, { status: 201 });
  assert.equal((await api("/saved-searches")).searches.find((s) => s.id === saved.id).filters.tag, "release");
  await post("/saved-searches", { name: "report files", filters: {} }, { status: 409 });
  await patch(`/saved-searches/${saved.id}`, { name: "Renamed report search" });
  await del(`/saved-searches/${saved.id}`, undefined, { session: bob, status: 404 });
  assert.equal((await api("/saved-searches", { workspace: ws.id })).searches.length, 0);
  await del(`/saved-searches/${saved.id}`);
  assert(!(await api("/saved-searches")).searches.some((s) => s.id === saved.id));
  await post("/saved-searches", { name: "", filters: {} }, { status: 400 });

  const notePath = `${root}/renamed.txt`, emptyNotes = await api(`/notes?path=${q(notePath)}`);
  assert.equal(emptyNotes.note, null);
  const nb = { path: notePath, entryId: emptyNotes.entry.id, body: "Initial shared note", revision: 0 };
  assert.equal((await put("/notes", nb)).note.revision, 1);
  await put("/notes", { ...nb, body: "Stale overwrite" }, { status: 409 });
  await put("/notes", { ...nb, revision: 1, entryId: "other" }, { status: 409 });
  await api(`/notes?path=${q(notePath)}`, { session: bob, status: 404 });
  await put("/notes", { ...nb, revision: 1, body: "" });
  assert.equal((await api(`/notes?path=${q(notePath)}`)).note.revision, 2);
  await put("/notes", { ...nb, revision: 2, body: "x".repeat(4001) }, { status: 400 });
  await client.move(notePath, `${root}/noted.txt`);
  assert.equal((await api(`/notes?path=${q(`${root}/noted.txt`)}`)).note.revision, 2);
  const reader = (await json("/api/v1/tokens", { body: { label: "Expansion reader", pathPrefix: root, permissions: ["read"], ttl: "1d" } })).token;
  assert.equal((await api(`/notes?path=${q(`${root}/noted.txt`)}`, { token: reader })).canEdit, false);
  await put("/notes", { ...nb, path: `${root}/noted.txt`, revision: 2 }, { token: reader, status: 403 });
  await api("/notes?path=/outside-scope", { token: reader, status: 403 });

  const col = await post("/collections", { name: "Handoff files" }, { status: 201 }), cp = `/collections/${col.id}`;
  await post("/collections", { name: "handoff files" }, { status: 409 });
  await put(`${cp}/items`, { path: `${root}/noted.txt` }); await put(`${cp}/items`, { path: `${root}/noted.txt` });
  assert.equal((await api(`${cp}/items`)).items.length, 1);
  await api(`${cp}/items`, { session: bob, status: 404 });
  await del(cp, undefined, { workspace: ws.id, status: 404 });
  await patch(cp, { name: "Reviewed files" });
  await client.move(`${root}/noted.txt`, `${root}/collected.txt`);
  const member = (await api(`${cp}/items`)).items[0];
  assert.equal(member.path, `${root}/collected.txt`);
  await del(`${cp}/items`, { entryId: member.id });
  assert.equal((await api(`${cp}/items`)).items.length, 0);
  await put(`${cp}/items`, { path: `${root}/collected.txt` });
  await del(cp);
  assert.equal(await client.readText(`${root}/collected.txt`), "favorite");
  await api(`${cp}/items`, { status: 404 });

  const sb = `/search?path=${q(root)}`;
  assert.equal((await api(`${sb}&kind=file&minSize=8`)).results.length, 1);
  assert.equal((await api(`${sb}&kind=file&maxSize=7`)).results.length, 0);
  assert((await api(`${sb}&kind=folder`)).results.every((e) => e.kind === "folder"));
  assert.equal((await api(`${sb}&modifiedBefore=1`)).results.length, 0);
  assert((await api(`${sb}&modifiedAfter=1`)).results.length > 0);
  await api(`${sb}&minSize=20&maxSize=1`, { status: 400 });
  await api(`${sb}&modifiedAfter=20&modifiedBefore=1`, { status: 400 });
  await api(sb, { token: reader }); await api("/search?path=/&minSize=0", { token: reader, status: 403 });
  const adv = await post("/saved-searches", { name: "Large text", filters: { path: root, q: "", kind: "file", minSize: "8", after: "2026-01-01" } }, { status: 201 });
  assert.equal((await api("/saved-searches")).searches.find((s) => s.id === adv.id).filters.minSize, "8");
  for (let i = 0; i < 51; i++) await client.mkdir(`${root}/pages/${String(i).padStart(3, "0")}`);
  const pq = `/search?path=${q(`${root}/pages`)}&kind=folder`, p1 = await api(pq);
  assert(p1.results.length === 50 && p1.nextCursor);
  assert.equal(new Set([...p1.results, ...(await api(`${pq}&cursor=${q(p1.nextCursor)}`)).results].map((e) => e.id)).size, 52);
  await api(`${pq}&maxSize=10&cursor=${q(p1.nextCursor)}`, { status: 400 });

  const st = await api(`/storage/insights?path=${q(root)}`);
  assert(st.summary.bytes === 8 && st.summary.files === 1 && st.types.reduce((s, t) => s + t.bytes, 0) === 8 && st.largest[0].path === `${root}/collected.txt`);
  assert.equal((await api(`/storage/insights?path=${q(`${root}/pages`)}`)).summary.bytes, 0);
  await api(`/storage/insights?path=${q(root)}`, { session: bob, status: 404 });
  await api(`/storage/insights?path=${q(`${root}/collected.txt`)}`, { status: 400 });
  await api("/storage/insights?path=/", { token: reader, status: 403 });
  assert.equal((await api("/storage/insights", { token: reader })).summary.bytes, 8);
  await client.upload(`${root}/duplicate.txt`, new Blob(["favorite"]));
  const dups = await api(`/storage/duplicates?path=${q(root)}`);
  assert(dups.groups.length === 1 && dups.groups[0].count === 2 && dups.groups[0].extraBytes === 8);
  assert.deepEqual(dups.groups[0].files.map((f) => f.path).sort(), [`${root}/collected.txt`, `${root}/duplicate.txt`].sort());
  assert.equal((await api(`/storage/duplicates?path=${q(root)}`, { session: bob })).groups.length, 0);
  await api("/storage/duplicates?path=/", { token: reader, status: 403 });
  assert.equal((await api("/storage/duplicates", { token: reader })).groups.length, 1);
  await client.upload(`${root}/duplicate.txt`, new Blob(["different"]));
  assert.equal((await api(`/storage/duplicates?path=${q(root)}`)).groups.length, 0);

  await client.upload(`${root}/editable.txt`, new Blob(["Hello 🌍"]), { contentType: "text/plain" });
  const ed = await api(`/text?path=${q(`${root}/editable.txt`)}`);
  assert(ed.text === "Hello 🌍" && ed.etag && (await api(`/text?path=${q(`${root}/editable.txt`)}`, { token: reader })).canEdit === false);
  await api(`/text?path=${q(`${root}/editable.txt`)}`, { session: bob, status: 404 });
  await client.upload(`${root}/binary.txt`, new Blob([new Uint8Array([0, 255])]));
  await api(`/text?path=${q(`${root}/binary.txt`)}`, { status: 415 });
  await client.upload(`${root}/large.txt`, new Blob(["x".repeat(262145)]));
  await api(`/text?path=${q(`${root}/large.txt`)}`, { status: 413 });
  await client.upload(`${root}/editable.txt`, new Blob(["Newer remote content"]), { ifMatch: ed.etag });
  await assert.rejects(() => client.upload(`${root}/editable.txt`, new Blob(["Stale editor"]), { ifMatch: ed.etag }));
  assert.equal((await api(`/text?path=${q(`${root}/editable.txt`)}`)).text, "Newer remote content");

  const tb = { name: "Handoff", body: "# {{name}}", contentType: "text/markdown" }, tpl = await post("/templates", tb, { status: 201 });
  assert.equal((await api("/templates")).templates.find((t) => t.id === tpl.id).body, tb.body);
  await post("/templates", tb, { status: 409 });
  assert.equal((await patch(`/templates/${tpl.id}`, { ...tb, body: "Revised", revision: 1 })).revision, 2);
  await patch(`/templates/${tpl.id}`, { ...tb, revision: 1 }, { status: 409 });
  await del(`/templates/${tpl.id}`, undefined, { session: bob, status: 404 });
  assert.equal((await api("/templates", { workspace: ws.id })).templates.length, 0);
  await post("/templates", { ...tb, body: "x".repeat(4001) }, { status: 400 });
  await del(`/templates/${tpl.id}`);
  await assert.rejects(() => client.upload(`${root}/editable.txt`, new Blob(["Template overwrite"]), { ifMatch: null }));

  await client.upload(`${root}/rename-a.txt`, new Blob(["a"])); await client.upload(`${root}/rename-b.txt`, new Blob(["b"]));
  const rA = await api(`/text?path=${q(`${root}/rename-a.txt`)}`), rB = await api(`/text?path=${q(`${root}/rename-b.txt`)}`);
  const ch = [rA, rB].map((e) => ({ from: e.path, to: e.path.replace(".txt", "-final.txt"), entryId: e.entryId, etag: e.etag }));
  await post("/batch-rename", { changes: ch, dryRun: true });
  await post("/batch-rename", { changes: ch, dryRun: false }, { session: bob, status: 409 });
  await post("/batch-rename", { changes: [ch[0], { ...ch[1], to: rA.path }], dryRun: false }, { status: 409 });
  await api(`/text?path=${q(rA.path)}`);
  await post("/batch-rename", { changes: [ch[0], { ...ch[1], etag: "stale" }], dryRun: false }, { status: 409 });
  await api(`/text?path=${q(rA.path)}`);
  assert.equal((await post("/batch-rename", { changes: ch, dryRun: false })).renamed.length, 2);
  await api(`/text?path=${q(ch[0].to)}`);
  await post("/batch-rename", { changes: ch, dryRun: false }, { status: 409 });

  await del("/recent-files", { clear: true });
  await api("/recent-files", { token: ALICE_TOKEN, status: 403 });
  await api(`/text?path=${q(ch[0].to)}`);
  const recent = (await api("/recent-files")).recent;
  assert(recent.length === 1 && recent[0].path === ch[0].to && (await api("/recent-files", { session: bob })).recent.length === 0 && (await api("/recent-files", { workspace: ws.id })).recent.length === 0);
  await client.move(ch[0].to, `${root}/recent-moved.txt`);
  assert.equal((await api("/recent-files")).recent[0].path, `${root}/recent-moved.txt`);
  await del("/recent-files", { entryId: recent[0].id });
  assert.equal((await api("/recent-files")).recent.length, 0);
  await api(`/text?path=${q(`${root}/recent-moved.txt`)}`);
  await client.mkdir(`${root}/history`);
  for (let i = 0; i < 101; i++) {
    const p = `${root}/history/${i}.txt`, now = Date.now();
    sqlRun("INSERT INTO entries(id,owner_id,parent_path,path,name,kind,size,content_type,etag,r2_key,created_at,updated_at) SELECT ?,owner_id,?,?,?,'file',size,content_type,etag,r2_key,?,? FROM entries WHERE owner_id='alice' AND path=?", `${root}-history-${i}`, `${root}/history`, p, `${i}.txt`, now, now, `${root}/recent-moved.txt`);
    await api(`/text?path=${q(p)}`);
  }
  assert.equal((await api("/recent-files")).recent.length, 100);
  await del("/recent-files", { clear: true }); assert.equal((await api("/recent-files")).recent.length, 0);
  sqlRun("DELETE FROM entries WHERE owner_id='alice' AND parent_path=?", `${root}/history`);

  await client.upload(`${root}/canonical.txt`, new Blob(["canonical"]), { contentType: "text/plain" });
  const can = await api(`/text?path=${q(`${root}/canonical.txt`)}`);
  for (const to of [`${root}//alias.txt`, `${root}/alias.txt/`, `${root}/ alias.txt`, `${root}/alias.txt `, `${root}/./alias.txt`])
    await post("/batch-rename", { dryRun: false, changes: [{ from: can.path, to, entryId: can.entryId, etag: can.etag }] }, { status: 400 });
  assert.equal((await api(`/text?path=${q(can.path)}`)).text, "canonical");
  await (await req(`/api/v1/fs/download?path=${q(can.path)}`)).arrayBuffer();
  assert((await api("/recent-files")).recent.some((e) => e.id === can.entryId));
  console.log(`Browser expansion smoke passed (${checks()} requests).`);
}

// 2. Scaling & transfer performance
{
  const root = `/performance-${randomUUID()}`, local = await mkdtemp(join(tmpdir(), "agfs-performance-smoke-"));
  const cli = (baseUrl, ...args) => runCli(args, { baseUrl, env: { XDG_CONFIG_HOME: join(local, "config") } });
  try {
    await client.mkdir(root);
    const segs = [root.slice(1), "deep", ...Array.from({ length: 98 }, (_, i) => `d${i}`)];
    const deep = `/${segs.join("/")}`, paths = segs.map((_, i) => `/${segs.slice(0, i + 1).join("/")}`);
    await client.mkdir(deep); await client.mkdir(deep);
    const folders = sqlAll("SELECT path,parent_path,kind FROM entries WHERE owner_id='alice' AND (path=? OR substr(path,1,length(?))=?) ORDER BY length(path)", root, `${root}/`, `${root}/`);
    assert.deepEqual(folders.map((f) => f.path), paths);
    folders.forEach((f, i) => assert(f.kind === "folder" && f.parent_path === (i === 0 ? "/" : paths[i - 1])));
    assert.deepEqual((await client.list(deep)).entries, []);

    const inPath = `${root}/input.txt`, inBytes = Buffer.from("Retained input before the source changes.\n");
    const outSeed = `${root}/output-seed.txt`, outBytes = Buffer.from("Real R2 output shared by 200 distinct fixture paths.\n"), outDir = `${root}/run-outputs`;
    const input = await client.upload(inPath, inBytes, { contentType: "text/plain" }), output = await client.upload(outSeed, outBytes, { contentType: "text/plain" });
    await client.mkdir(outDir);
    const inputs = Array(50).fill(inPath), run = await client.startRun("Performance smoke", outDir, { inputs, metadata: { suite: "performance-smoke" }, retentionDays: 1 });
    assert.equal(run.status, "running"); assert.deepEqual(JSON.parse((await client.json(`/platform/runs/${run.id}`)).inputs).map((e) => e.path), inputs);
    await client.upload(inPath, new Blob(["Replacement input after capture.\n"]));
    const outPaths = Array.from({ length: 200 }, (_, i) => `${outDir}/${String(i).padStart(3, "0")}.txt`);
    const copy = db.prepare("INSERT INTO entries(id,owner_id,parent_path,path,name,kind,size,content_type,etag,r2_key,created_at,updated_at) SELECT ?,owner_id,?,?,?,'file',size,content_type,etag,r2_key,?,? FROM entries WHERE owner_id='alice' AND path=? AND kind='file'");
    db.exec("BEGIN");
    try { for (const p of outPaths) { const at = Date.now(); assert.equal(copy.run(`ent_${randomUUID()}`, outDir, p, p.split("/").at(-1), at, at, outSeed).changes, 1); } db.exec("COMMIT"); }
    catch (e) { db.exec("ROLLBACK"); throw e; }
    const { manifest } = await client.completeRun(run.id);
    assert(manifest.version === 1 && manifest.runId === run.id); assert.deepEqual(manifest.metadata, { suite: "performance-smoke" });
    assert.deepEqual(manifest.inputs.map((e) => e.path), inputs);
    for (const e of manifest.inputs) assert(e.etag === input.etag && e.size === inBytes.length && !("r2_key" in e));
    assert.deepEqual(manifest.artifacts.map((e) => e.path), outPaths);
    for (const e of manifest.artifacts) assert(e.size === outBytes.length && e.etag === output.etag && e.contentType === "text/plain" && !("r2_key" in e));
    assert.deepEqual((await client.completeRun(run.id)).manifest, manifest);
    assert.equal((await client.json(`/platform/runs/${run.id}`)).status, "completed");
    assert(sqlOne("SELECT count(*) AS n FROM run_artifacts WHERE run_id=? AND kind='input'", run.id).n === 1 && sqlOne("SELECT count(*) AS n FROM run_artifacts WHERE run_id=? AND kind='output'", run.id).n === 200 && sqlOne("SELECT count(*) AS n FROM object_pins WHERE reference_id=? AND expires_at>?", run.id, Date.now()).n === 2);
    for (const [kind, path, exp] of [["input", inPath, inBytes], ["output", outPaths[0], outBytes], ["output", outPaths.at(-1), outBytes]])
      assert.deepEqual(Buffer.from(await (await client.request(`/api/v1/platform/runs/${run.id}/file?${new URLSearchParams({ kind, path })}`)).arrayBuffer()), exp);

    const txDir = `${root}/downloads`, mpPath = `${txDir}/nested/multipart.bin`, mpBytes = randomBytes(16 * 1024 * 1024 + 1009), prog = [], parts = [];
    const txClient = new AgfsClient({ baseUrl: BASE, token: ALICE_TOKEN, fetch: async (u, i) => { const m = /\/fs\/resumable\/[^/]+\/parts\/(\d+)$/.exec(new URL(u).pathname); if (i?.method === "PUT" && m) parts.push(Number(m[1])); return fetch(u, i); } });
    const up = await txClient.upload(mpPath, mpBytes, { concurrency: 3, contentType: "application/octet-stream", onProgress: (b) => prog.push(b) });
    assert(up.path === mpPath && up.size === mpBytes.length && prog.length === 3 && prog.at(-1) === mpBytes.length);
    assert.deepEqual([...new Set(parts)].sort((a, b) => a - b), [1, 2, 3]);
    prog.forEach((b, i) => assert(Number.isSafeInteger(b) && b > (prog[i - 1] ?? 0) && b <= mpBytes.length));
    const dl = await bytesAt(mpPath); assert(dl.length === mpBytes.length && sha256(dl) === sha256(mpBytes));

    const sdkEmpty = `${txDir}/sdk-empty.bin`, cliEmpty = `${txDir}/nested/cli-empty.bin`, emptyFile = join(local, "empty.bin");
    const empty = await aliasClient.upload(sdkEmpty, new Uint8Array()); assert(empty.path === sdkEmpty && empty.size === 0);
    await writeFile(emptyFile, new Uint8Array()); cli(aliasBase, "upload", emptyFile, cliEmpty);
    for (const p of [sdkEmpty, cliEmpty])
      assert((await client.list(p.slice(0, p.lastIndexOf("/")))).entries.find((e) => e.path === p)?.size === 0 && (await bytesAt(p)).length === 0 && (await bytesAt(p, aliasClient)).length === 0);

    const textBytes = Buffer.from("Parallel folder download: UTF-8 \u2603\n"), binBytes = Buffer.from([0, 1, 127, 128, 254, 255]), dest = join(local, "downloaded");
    await client.upload(`${txDir}/note.txt`, textBytes, { contentType: "text/plain" });
    await client.upload(`${txDir}/nested/small.bin`, binBytes); await client.mkdir(`${txDir}/nested/empty-directory`);
    cli(aliasBase, "download", txDir, dest, "--concurrency", "2");
    assert.deepEqual((await readdir(dest)).sort(), ["nested", "note.txt", "sdk-empty.bin"]);
    assert.deepEqual((await readdir(join(dest, "nested"))).sort(), ["cli-empty.bin", "empty-directory", "multipart.bin", "small.bin"]);
    for (const [p, exp] of [["note.txt", textBytes], ["sdk-empty.bin", Buffer.alloc(0)], ["nested/cli-empty.bin", Buffer.alloc(0)], ["nested/small.bin", binBytes], ["nested/multipart.bin", mpBytes]]) {
      const actual = await readFile(join(dest, p)); assert(actual.length === exp.length && sha256(actual) === sha256(exp));
    }
    assert((await stat(join(dest, "nested/empty-directory"))).isDirectory()); assert.deepEqual(await readdir(join(dest, "nested/empty-directory")), []);
    await client.remove(root, true);
    console.log("Performance smoke passed.");
  } finally { await rm(local, { recursive: true, force: true }); }
}

// 3. Performance expansion (Range/HEAD, joined APIs, 30-file draft, streaming SDK, lazy iterable, Python SDK, 24-file sync)
{
  const { req, api, post, put, del } = createHttp({ session: alice });
  const root = `/performance-expansion-${randomUUID()}`, local = await mkdtemp(join(tmpdir(), "agfs-expansion-smoke-"));
  try {
    await client.mkdir(root);
    const src = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz"), file = `${root}/ranged.txt`, entry = await client.upload(file, src, { contentType: "text/plain" });
    const dlUrl = `/api/v1/fs/download?${new URLSearchParams({ path: file })}`;
    for (const [range, exp, cr] of [["bytes=0-4", src.subarray(0, 5), "bytes 0-4/36"], ["bytes=10-", src.subarray(10), "bytes 10-35/36"], ["bytes=-6", src.subarray(-6), "bytes 30-35/36"], ["bytes=32-999", src.subarray(32), "bytes 32-35/36"]]) {
      const r = await req(dlUrl, { headers: { range, "if-match": entry.etag }, status: 206 });
      assert(r.headers.get("content-range") === cr && r.headers.get("content-length") === String(exp.length) && /no-store/.test(r.headers.get("cache-control")));
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), exp);
    }
    const beyond = await req(dlUrl, { headers: { range: "bytes=36-" }, status: 416 }); assert.equal(beyond.headers.get("content-range"), "bytes */36"); await beyond.arrayBuffer();
    await (await req(dlUrl, { headers: { range: "bytes=0-2", "if-match": "outdated-version" }, status: 412 })).arrayBuffer();
    await (await req(dlUrl, { session: bob, headers: { range: "bytes=0-2" }, status: 404 })).arrayBuffer();
    assert.deepEqual(Buffer.from(await (await req(dlUrl)).arrayBuffer()), src);
    assert.deepEqual(Buffer.from(await (await req(dlUrl, { headers: { range: "bytes=2-4", "if-range": `"${entry.etag}"` }, status: 206 })).arrayBuffer()), src.subarray(2, 5));
    for (const headers of [{ range: "bytes=2-4", "if-range": '"old-version"' }, { range: "bytes=0-2,8-9" }])
      assert.deepEqual(Buffer.from(await (await req(dlUrl, { headers })).arrayBuffer()), src);
    const pvUrl = (await (await req("/api/v1/fs/preview", { body: { path: file } })).json()).url;
    const head = await assertStatus(await fetch(pvUrl, { method: "HEAD", redirect: "manual" }), 200, "preview HEAD");
    assert(head.headers.get("content-length") === String(src.length) && /sandbox/.test(head.headers.get("content-security-policy")) && (await head.arrayBuffer()).byteLength === 0);
    assert.deepEqual(Buffer.from(await (await assertStatus(await fetch(pvUrl, { redirect: "manual" }), 200, "preview GET")).arrayBuffer()), src);

    const np = `/notes?${new URLSearchParams({ path: file })}`, en = await api(np);
    assert(en.note === null && en.entry.id === entry.id);
    await put("/notes", { path: file, entryId: entry.id, body: "", revision: 0 });
    const sn = await api(np); assert(sn.note.body === "" && sn.note.revision === 1);
    await api(np, { session: bob, status: 404 });
    const col = await post("/collections", { name: root.slice(1) }, { status: 201 }), items = `/collections/${col.id}/items`;
    assert.deepEqual((await api(items)).items, []); await put(items, { path: file });
    assert.deepEqual((await api(items)).items.map((i) => i.id), [entry.id]);
    await api(items, { session: bob, status: 404 }); await del(`/collections/${col.id}`); await api(items, { status: 404 });
    const cp = await client.changes(root); assert(Number.isSafeInteger(cp.checkpoint)); assert.deepEqual((await client.changes(root, cp.checkpoint)).changes, []);
    const health = await api("/health");
    assert.deepEqual(Object.keys(health).sort(), ["alerts", "expiringCredentials", "indexing", "jobs", "metrics", "thresholds", "webhooks"]);
    assert(Array.isArray(health.metrics) && Number.isFinite(health.indexing.pending));

    const df = `${root}/draft`, dFiles = Array.from({ length: 30 }, (_, i) => ({ path: `${df}/file-${String(i).padStart(2, "0")}.txt`, content: `Verified thirty-file draft output ${i}\n` }));
    await client.mkdir(df); const draft = await client.createDraft("Thirty-file performance expansion", df);
    await mapConcurrent(dFiles, 3, (c) => client.changeDraft(draft.id, { ...c, operation: "write" }));
    await post(`/drafts/${draft.id}/review`, { accept: true }); await client.applyDraft(draft.id);
    assert.equal((await client.list(df)).entries.length, 30);
    await mapConcurrent(dFiles, 3, async ({ path, content }) => assert.equal(await client.readText(path), content));
    assert.equal((await client.getDraft(draft.id)).status, "applied");

    const sb = randomBytes(16 * 1024 * 1024 + 503), sp = `${root}/streams/source.bin`, prog = [], st = byteStream(sb);
    const up = await client.uploadStream(sp, st, sb.length, { ifMatch: null, onProgress: (b) => prog.push(b) });
    assert(!st.locked && up.size === sb.length && prog.at(-1) === sb.length && prog.every((b, i) => b > (prog[i - 1] ?? 0)) && sha256(await bytesAt(sp)) === sha256(sb));
    const badSt = byteStream(sb.subarray(0, 8388611));
    await assert.rejects(client.uploadStream(`${root}/streams/truncated.bin`, badSt, 8388616), /size mismatch/);
    assert(!badSt.locked && !(await client.list(`${root}/streams`)).entries.some((i) => i.name === "truncated.bin"));
    const exSt = byteStream(Buffer.from("extra"));
    await assert.rejects(client.uploadStream(`${root}/streams/oversized.bin`, exSt, 3), /size mismatch/); assert(!exSt.locked);
    assert.equal((await aliasClient.uploadStream(`${root}/streams/empty.bin`, byteStream(Buffer.alloc(0)), 0)).size, 0);
    let pulled = 0, closed = false;
    function* gen() { try { for (const x of dFiles) { pulled++; yield x; } } finally { closed = true; } }
    const mapped = []; for await (const t of mapConcurrentIterable(gen(), 3, (i) => client.readText(i.path))) { mapped.push(t); if (mapped.length === 2) break; }
    assert.deepEqual(mapped, dFiles.slice(0, 2).map((i) => i.content)); assert(pulled <= 4 && closed);
    let ack; const acked = new Promise((r) => { ack = r; });
    async function* ackGen() { yield dFiles[0]; await acked; yield dFiles[1]; }
    const ackRes = [], runAck = (async () => { for await (const c of mapConcurrentIterable(ackGen(), 2, (i) => client.readText(i.path))) { ackRes.push(c); ack(); } })();
    let timer;
    try { await Promise.race([runAck, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("Lazy mapping blocked")), 5000); })]); }
    finally { clearTimeout(timer); ack(); await runAck; }
    assert.deepEqual(ackRes, dFiles.slice(0, 2).map((i) => i.content));

    await writeFile(join(local, "python-source.bin"), sb);
    console.log(execFileSync("python3", ["-c", `
import hashlib, os
from pathlib import Path
from agfs_sdk import AgfsClient
c,root,d=AgfsClient('${ALICE_TOKEN}',base_url='${aliasBase}'),os.environ['AGFS_EXPANSION_ROOT'],Path(os.environ['AGFS_EXPANSION_LOCAL'])
src=d/'python-source.bin'
def dig(p):
 with p.open('rb') as f: return hashlib.file_digest(f,'sha256').hexdigest()
exp=dig(src)
for pf in (True,False):
 p,pr=f'{root}/python/{pf}.bin',[]; e=c.upload_file(src,p,if_match=None,prefetch=pf,on_progress=pr.append)
 assert pr[-1]==src.stat().st_size and pr==sorted(set(pr))
 dst,dl=d/f'python-{pf}.bin',[]; dst.write_bytes(b'prev')
 assert c.download_file(p,dst,if_match=e['etag'],chunk_size=32768,on_progress=dl.append)==dst and dig(dst)==exp and dl[-1]==src.stat().st_size and dl==sorted(set(dl)) and not list(d.glob('.agfs-download-*'))
emp=d/'empty.bin'; emp.write_bytes(b''); e=c.upload_file(emp,f'{root}/python/empty.bin',if_match=None); assert e['size']==0
c.download_file(e['path'],d/'python-empty.bin'); assert (d/'python-empty.bin').read_bytes()==b''
par,out=d/'path-validation',d/'outside'; par.mkdir(); (out/'nested').mkdir(parents=True); (par/'link').symlink_to(out/'nested',target_is_directory=True); (par/'file').write_bytes(b'par'); (out/'file').write_bytes(b'out')
try: c.download_file(e['path'],par/'link'/'..'/'file'); raise AssertionError('symlink accepted')
except ValueError: pass
assert (par/'file').read_bytes()==b'par' and (out/'file').read_bytes()==b'out'
print('Python transfer expansion passed.')`], { encoding: "utf8", timeout: 120000, env: { ...process.env, PYTHONPATH: "packages/python-sdk", AGFS_EXPANSION_ROOT: root, AGFS_EXPANSION_LOCAL: local } }).trim());

    const sRoot = `${root}/sync`, sLocal = join(local, "sync"), sFiles = Array.from({ length: 24 }, (_, i) => ({ name: `group-${i % 6}/file-${i}.txt`, text: `Identical sync input ${i}\n` }));
    await client.mkdir(sRoot); await mkdir(sLocal);
    await mapConcurrent(sFiles, 3, async ({ name, text }) => {
      await mkdir(dirname(join(sLocal, name)), { recursive: true }); await writeFile(join(sLocal, name), text);
      await client.upload(`${sRoot}/${name}`, new Blob([text]), { ifMatch: null, contentType: "text/plain" });
    });
    await writeFile(join(sLocal, ".agfsignore"), "**/ignored*.txt\n");
    await writeFile(join(sLocal, "group-0/ignored-local.txt"), "keep private");
    await client.upload(`${sRoot}/group-1/ignored-remote.txt`, new Blob(["skip locally"]));
    const sync = (...a) => runCli(["sync", sLocal, sRoot, "--concurrency", "3", ...a], { env: { XDG_CONFIG_HOME: join(local, "config") } });
    assert.match(sync(), /Sync complete/);
    assert.equal(Object.keys(JSON.parse(await readFile(join(sLocal, ".agfs-sync.json"), "utf8")).files).length, sFiles.length);
    assert(!(await readdir(join(sLocal, "group-1"))).includes("ignored-remote.txt") && !(await client.list(`${sRoot}/group-0`)).entries.some((e) => e.name === "ignored-local.txt"));
    assert.match(sync(), /Sync complete/);
    await writeFile(join(sLocal, sFiles[0].name), "Local changed content\n");
    await client.upload(`${sRoot}/${sFiles[1].name}`, new Blob(["Remote changed content\n"]));
    assert.match(sync(), /Sync complete/);
    assert(await client.readText(`${sRoot}/${sFiles[0].name}`) === "Local changed content\n" && await readFile(join(sLocal, sFiles[1].name), "utf8") === "Remote changed content\n");
    const cfl = "untracked-size-conflict.txt";
    await writeFile(join(sLocal, cfl), "short"); await client.upload(`${sRoot}/${cfl}`, new Blob(["a much larger remote version"]));
    assert.throws(() => sync(), /Sync found conflicts/);
    assert(await readFile(join(sLocal, cfl), "utf8") === "short" && await client.readText(`${sRoot}/${cfl}`) === "a much larger remote version");
    await client.remove(root, true);
    console.log("Performance expansion smoke passed.");
  } finally { await rm(local, { recursive: true, force: true }); }
}
