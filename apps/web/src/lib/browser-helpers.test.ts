import { readContextFiles } from "./agent-tools";
import { STORAGE_PLANS, activityCsv, browserTaskPool, compareArtifacts, compareDigest, createFrameBatch, createLatestBrowserRead, csvCell, decodeRunSelection, directoryExport, directoryView, evaluateStorageWrite, fileSearchCommands, filterActivity, filterDirectory, filterRuns, filterShares, folderTarget, folderUploadPlan, normalizeRunSelection, parsePaidPlanEmails, parseRunMetadata, prepareDirectory, releaseHandoff, renamePlan, renderFileTemplate, replayRun, resolveStoragePlanIdForEmail, runInputSelection, runReport, runSnapshot, selectionCopy, sha256, shareStatus, starterTemplates, type FolderTransferItem, uploadFolderItems } from "./browser-helpers";
import { parseCsv } from "./csv-tools";
import { type FsEntry } from "@agfs/contracts";
import { describe, expect, it, vi } from "vitest";

const deferred = <T = void>() => { let resolve!: (v: T) => void, reject!: (r: unknown) => void; const promise = new Promise<T>((y, n) => { resolve = y; reject = n; }); return { promise, resolve, reject }; };
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe("directory-view", () => {
  const entries = [{ name: "file10", path: "/a/file10", kind: "file", size: 2, updatedAt: "2026-01-02" }, { name: "file2", path: "/a/file2", kind: "file", size: 10, updatedAt: "2026-01-01" }, { name: "Z", path: "/a/Z", kind: "folder" }];
  it("sorts naturally with folders first without mutating source", () => { expect(directoryView(entries, "", "", "name").map((e) => e.name)).toEqual(["Z", "file2", "file10"]); expect(entries[0].name).toBe("file10"); });
  it("combines case-insensitive paths and kinds", () => expect(directoryView(entries, "/A/FILE", "file", "size").map((e) => e.name)).toEqual(["file2", "file10"]));
  it("supports descending names, dates and no matches", () => {
    expect(directoryView(entries, "", "file", "name-desc")[0].name).toBe("file10"); expect(directoryView(entries, "", "file", "updated")[0].name).toBe("file10"); expect(directoryView(entries, "missing", "", "name")).toEqual([]);
  });
  it("normalizes dates once for a 10,000-entry directory and does no date work during queries", () => {
    const many = Array.from({ length: 10000 }, (_, i) => ({ name: `file${i}`, path: `/folder/file${i}`, kind: "file", size: i, updatedAt: "2026-10-22T10:00:00Z" })), parse = vi.spyOn(Date, "parse");
    try {
      const prepared = prepareDirectory(many, "updated"); expect(parse).toHaveBeenCalledTimes(10000); parse.mockClear();
      expect(filterDirectory(prepared, " FILE99 ", "file").map((e) => e.name)).toEqual(many.filter((e) => e.name.includes("file99")).map((e) => e.name));
      expect(filterDirectory(prepared, "/FOLDER/FILE9999", "file")).toEqual([many[9999]]); expect(filterDirectory(prepared, "", "folder")).toEqual([]); expect(parse).not.toHaveBeenCalled();
      expect(prepared.totalBytes).toBe(49995000); expect(prepared.fileCount).toBe(10000); expect(prepared.byPath.get(many[9999].path)).toBe(many[9999]);
    } finally { parse.mockRestore(); }
  });
  it("rebuilds from fresh entries without retaining a previous workspace's data", () => {
    const first = prepareDirectory(entries, "size"), revised = [{ ...entries[0], size: 999, name: "new" }], second = prepareDirectory(revised, "size");
    expect(filterDirectory(second, "file", "")).toEqual(revised); expect(second.byPath.has("/a/file2")).toBe(false);
    expect(second.totalBytes).toBe(999); expect(first.totalBytes).toBe(12); expect(second.folderCount).toBe(0);
  });
  it("preserves folders-first and stable ties across filters without changing source order", () => {
    const source = [...entries, { name: "file2", path: "/b/file2", kind: "file", size: 10 }], prepared = prepareDirectory(source, "size");
    expect(filterDirectory(prepared, "", "").map((e) => e.path)).toEqual(["/a/Z", "/a/file2", "/b/file2", "/a/file10"]);
    expect(filterDirectory(prepared, "/b/", "file")).toEqual([source[3]]); expect(source[0]).toBe(entries[0]);
  });
});
describe("run-workflows", () => {
  it("roundtrips selected paths without interpreting query metacharacters", () => {
    const paths = ["/inputs/a & b.json", "/inputs/a#b.md", "/inputs/é.txt"], params = new URLSearchParams({ inputs: runInputSelection(paths) });
    expect(decodeRunSelection(new URLSearchParams(params.toString()).get("inputs")!)).toEqual(paths); expect(decodeRunSelection(normalizeRunSelection(paths))).toEqual(paths);
  });
  it("refuses duplicates, relative paths, oversized shortcuts, and selections over 50", () => {
    expect(() => runInputSelection(["/x", "/x"])).toThrow("distinct"); expect(() => runInputSelection(["relative"])).toThrow("paths");
    expect(() => runInputSelection(Array.from({ length: 51 }, (_, i) => "/" + i))).toThrow("1–50");
    expect(() => runInputSelection(Array.from({ length: 10 }, (_, i) => "/" + i + "x".repeat(2000)))).toThrow("too long"); expect(() => decodeRunSelection('{"bad":true}')).toThrow();
  });
  it("validates metadata labels without permitting arbitrary nested values", () => {
    expect(parseRunMetadata('{"model":"v1"}')).toEqual({ model: "v1" }); expect(() => parseRunMetadata('{"model":3}')).toThrow();
    expect(() => parseRunMetadata(JSON.stringify(Object.fromEntries(Array.from({ length: 31 }, (_, i) => ["k" + i, "v"]))))).toThrow("30");
  });
  it("filters loaded runs by status and metadata", () => {
    const runs = [{ id: "r1", name: "One", path_prefix: "/a", status: "running", created_at: 1, metadata: '{"model":"beta"}' }, { id: "r2", name: "Two", path_prefix: "/b", status: "completed", created_at: 2, metadata: "{}" }];
    expect(filterRuns(runs, "BETA", "running")).toEqual([runs[0]]); expect(filterRuns(runs, "BETA", "completed")).toEqual([]);
  });
  it("prepares rerun with live paths and a separate output folder", () => {
    const replay = replayRun({ id: "run_1", name: "Review", metadata: '{"model":"v1"}', inputs: '[{"path":"/input.md","etag":"old","r2_key":"private"}]' }, 123);
    expect(replay.inputs).toBe("/input.md"); expect(replay.path).toBe("/runs/run_1-123"); expect(replay.metadata).not.toContain("r2_key");
  });
  it("exports escaped Markdown metadata and checksums", () => {
    const report = runReport({ runId: "r1", name: "<script>", completedAt: "now", retainedUntil: "later", metadata: { task: "a|b" }, inputs: [], artifacts: [{ path: "/a|b.md", size: 2, etag: "v1", checksum: "abc" }] });
    expect(report).toContain("\\<script\\>"); expect(report).toContain("a\\|b"); expect(report).toContain("abc"); expect(report).not.toContain("r2_key");
  });
});
describe("latest-browser-read", () => {
  const handlers = () => ({ success: vi.fn(), error: vi.fn(), settled: vi.fn() });
  it("aborts a superseded read and ignores its late response even if transport ignores abort", async () => {
    const lane = createLatestBrowserRead(), old = deferred<string>(), fresh = deferred<string>(), prev = handlers(), curr = handlers(); let oldSignal!: AbortSignal;
    const first = lane.run((s) => { oldSignal = s; return old.promise; }, prev), second = lane.run(() => fresh.promise, curr);
    expect(oldSignal.aborted).toBe(true); old.resolve("private old data"); await first; expect(prev.success).not.toHaveBeenCalled(); expect(prev.settled).not.toHaveBeenCalled();
    fresh.resolve("fresh data"); await second; expect(curr.success).toHaveBeenCalledWith("fresh data"); expect(curr.settled).toHaveBeenCalledOnce();
  });
  it("cancels network work and all callbacks after leaving a tool", async () => {
    const lane = createLatestBrowserRead(), read = deferred<string>(), cbs = handlers(); let signal!: AbortSignal;
    const pending = lane.run((s) => { signal = s; return read.promise; }, cbs); lane.cancel(); expect(signal.aborted).toBe(true);
    read.reject(new Error("AbortError")); await pending; for (const cb of Object.values(cbs)) expect(cb).not.toHaveBeenCalled();
  });
  it("keeps tool instances isolated and reloads a file instead of caching its contents", async () => {
    const a = createLatestBrowserRead(), b = createLatestBrowserRead(), first = deferred<string>(), second = deferred<string>(), ah = handlers(), bh = handlers();
    const ap = a.run(() => first.promise, ah), bp = b.run(() => second.promise, bh);
    a.cancel(); second.resolve("workspace B"); first.resolve("workspace A"); await Promise.all([ap, bp]);
    expect(bh.success).toHaveBeenCalledWith("workspace B"); expect(ah.success).not.toHaveBeenCalled();
    const fetchFile = vi.fn().mockResolvedValueOnce("revision 1").mockResolvedValueOnce("revision 2");
    await a.run(fetchFile, ah); await a.run(fetchFile, ah); expect(fetchFile).toHaveBeenCalledTimes(2); expect(ah.success).toHaveBeenLastCalledWith("revision 2");
  });
  it("reports current network/parser errors and settles only the active read", async () => {
    const lane = createLatestBrowserRead(), cbs = handlers(), failure = new Error("Malformed CSV"); cbs.success.mockImplementationOnce(() => { throw failure; });
    await lane.run(async () => "unparsed", cbs); expect(cbs.error).toHaveBeenCalledWith(failure); expect(cbs.settled).toHaveBeenCalledOnce();
    cbs.error.mockClear(); await lane.run(async () => { throw new Error("Forbidden"); }, cbs); expect(cbs.error).toHaveBeenCalledWith(new Error("Forbidden"));
  });
});
describe("storage-plans", () => {
  it("defaults users to the free plan", () => expect(resolveStoragePlanIdForEmail("person@example.com")).toBe("free"));
  it("resolves overrides by normalized email", () => expect(resolveStoragePlanIdForEmail("VIP@Example.com", { "vip@example.com": "paid" })).toBe("paid"));
  it("parses paid plan emails from a comma-delimited env value", () => expect(parsePaidPlanEmails(" VIP@Example.com, second@example.com ,,")).toEqual({ "second@example.com": "paid", "vip@example.com": "paid" }));
  const plan = STORAGE_PLANS.free, L = plan.storageLimitBytes;
  it.each([
    ["allows a new upload under limit", L - 200, undefined, 100, true, undefined], ["rejects a new upload over limit", L - 50, undefined, 100, false, undefined],
    ["uses size delta for overwrites", L - 100, 400, 450, true, L - 50], ["allows smaller replacement while over limit", L + 100, 400, 200, true, undefined],
    ["allows same-size replacement while over limit", L + 100, 400, 400, true, undefined], ["rejects larger replacement while over limit", L + 100, 400, 500, false, undefined],
  ])("storage quota: %s", (_, usedBytes, existingFileSizeBytes, incomingSizeBytes, allowed, projected) => {
    const d = evaluateStorageWrite({ plan, usedBytes, existingFileSizeBytes, incomingSizeBytes });
    expect(d.allowed).toBe(allowed); if (projected !== undefined) expect(d.projectedUsageBytes).toBe(projected);
  });
});
describe("rename-plan", () => {
  const entry = { id: "a", path: "/work/report.csv", name: "report.csv", etag: "etag" }, opts = { prefix: "", suffix: "-final", find: "", replacement: "", preserveExtension: true };
  it("preserves extensions and source identity", () => expect(renamePlan([entry], opts)[0]).toEqual({ from: entry.path, to: "/work/report-final.csv", entryId: "a", etag: "etag" }));
  it("uses literal replacements", () => expect(renamePlan([{ ...entry, name: "a$b.txt", path: "/a$b.txt" }], { ...opts, find: "$", replacement: "€" })[0].to).toBe("/a€b-final.txt"));
  it("rejects path injection and duplicate destinations", () => { expect(() => renamePlan([entry], { ...opts, prefix: "../" })).toThrow(); expect(() => renamePlan([entry, { ...entry, id: "b" }], opts)).toThrow(); });
  it("rejects unchanged and oversized batches", () => { expect(() => renamePlan([entry], { ...opts, suffix: "" })).toThrow(); expect(() => renamePlan(Array(51).fill(entry), opts)).toThrow(); });
  it("rejects whitespace aliases in resulting names", () => { expect(() => renamePlan([entry], { ...opts, prefix: " " })).toThrow(); expect(() => renamePlan([entry], { ...opts, suffix: " ", preserveExtension: false })).toThrow(); });
});
describe("directory-export", () => {
  const entry: FsEntry = { id: "entry", ownerId: "private-owner", parentPath: "/", path: "/=sum", name: "=sum", kind: "file", size: 0, contentType: "text/plain", etag: '"abc"', createdAt: "2026-01-01", updatedAt: "2026-01-02" };
  it("exports metadata without owner identifiers and preserves null/zero", () => {
    const v = JSON.parse(directoryExport([entry, { ...entry, kind: "folder", size: null }], "/", "json", "now"));
    expect(v.count).toBe(2); expect(v.entries[0].bytes).toBe(0); expect(v.entries[1].bytes).toBe(null); expect(v.entries[0]).not.toHaveProperty("ownerId"); expect(v.exportedAt).toBe("now");
  });
  it("quotes CSV fields and prevents spreadsheet formula execution", () => { const rows = parseCsv(directoryExport([entry], "/", "csv")); expect(rows[1][0]).toBe("'=sum"); expect(rows[1][5]).toBe('"abc"'); expect(rows[1][3]).toBe("0"); });
  it("handles empty directories and refuses excess entries", () => { expect(JSON.parse(directoryExport([], "/", "json")).count).toBe(0); expect(() => directoryExport(Array(10001).fill(entry), "/", "csv")).toThrow(); });
});
describe("run-comparison", () => {
  it("matches output paths relative to different run folders", () => expect(compareArtifacts([{ path: "/v1/a", etag: "x", size: 1 }], [{ path: "/v2/a", etag: "y", size: 1 }], "/v1", "/v2")[0].status).toBe("changed"));
  it("distinguishes added removed and unchanged inputs", () => expect(compareArtifacts([{ path: "/a", etag: "x" }, { path: "/b", etag: "b" }], [{ path: "/a", etag: "x" }, { path: "/c", etag: "c" }]).map((r) => r.status)).toEqual(["unchanged", "removed", "added"]));
  it("does not imply running runs have a saved output manifest", () => expect(runSnapshot({ id: "r", status: "running", path_prefix: "/r", metadata: "{}", inputs: "[]" }).hasOutputs).toBe(false));
});
describe("release-handoff", () => {
  const file = { path: "/x.md", name: "x.md", size: 3, contentType: "text/plain", etag: "rev1" };
  it("includes artifacts and annotations without creating public links", () => { const t = releaseHandoff("Release", "Ready", [file], { "/x.md": "Reviewed" }); expect(t).toContain("Revision: rev1"); expect(t).toContain("Reviewed"); expect(t).not.toContain("https://"); });
  it("escapes Markdown and HTML supplied by file names or notes", () => { const t = releaseHandoff("<img>", "[click](https://evil)", [{ ...file, name: "# bad" }], {}); expect(t).toContain("&lt;img&gt;"); expect(t).toContain("\\[click\\]"); expect(t).toContain("### \\# bad"); });
  it("bounds titles and selections", () => { expect(() => releaseHandoff("", "", [file], {})).toThrow(); expect(() => releaseHandoff("Release", "", Array(51).fill(file), {})).toThrow(); });
});
describe("share-overview", () => {
  const now = Date.parse("2026-09-07T12:00:00Z"), share = { id: "s", path: "/Report", url: "https://example.invalid", expiresAt: "2026-09-07T13:00:00Z", revokedAt: null };
  it("distinguishes expired revoked and active links at the exact boundary", () => {
    expect(shareStatus(share, now)).toBe("active"); expect(shareStatus({ ...share, expiresAt: new Date(now).toISOString() }, now)).toBe("expired");
    expect(shareStatus({ ...share, revokedAt: "yes" }, now)).toBe("revoked"); expect(shareStatus({ ...share, expiresAt: "invalid" }, now)).toBe("expired");
  });
  it("combines path and soon-to-expire filters", () => { expect(filterShares([share], { status: "active", path: "report", soon: true }, now)).toHaveLength(1); expect(filterShares([share], { status: "expired", path: "", soon: true }, now)).toHaveLength(0); });
});
describe("activity-explorer", () => {
  const event = { id: "a", action: "download", path: "/Reports/a.txt", actor: "Alice", tokenId: null, createdAt: "2026-09-07T12:00:00Z" };
  it("combines action path actor and date bounds", () => { const f = { action: "download", path: "reports", actor: "ali", from: "2026-09-06", to: "2026-09-08" }; expect(filterActivity([event], f)).toHaveLength(1); expect(filterActivity([event], { ...f, action: "upload" })).toHaveLength(0); });
  it("neutralizes spreadsheet formulas and quotes multiline data", () => { for (const v of ["=1+1", " +cmd", "-2", "@SUM(A1)", "\ttext"]) expect(csvCell(v).startsWith("\"'")).toBe(true); expect(csvCell('a,"b"\nc')).toBe('"a,""b""\nc"'); });
  it("exports only supplied matching records", () => { expect(activityCsv([]).split("\r\n")).toHaveLength(2); expect(activityCsv([event])).toContain("/Reports/a.txt"); });
});
describe("template-format", () => {
  it("substitutes the filename and UTC date", () => expect(renderFileTemplate("{{name}} {{date}}", "/work/report.md", "text/markdown", new Date("2026-09-07T01:00:00Z"))).toBe("report 2026-09-07"));
  it("escapes substitutions inside JSON strings", () => { const t = starterTemplates.find((t) => t.contentType === "application/json")!; expect(JSON.parse(renderFileTemplate(t.body, '/a"b.json', t.contentType)).name).toBe('a"b'); });
  it("preserves unknown placeholders and does not execute code", () => expect(renderFileTemplate("{{unknown}} ${process.exit()}", "/file.txt", "text/plain")).toBe("{{unknown}} ${process.exit()}"));
});
describe("command-search", () => {
  it("navigates files to their folder and folders to themselves", () => {
    expect(fileSearchCommands([{ path: "/a/report #1.txt", kind: "file" }, { path: "/a/b", kind: "folder" }]).map((c) => c.href)).toEqual(["/app/files?path=%2Fa", "/app/files?path=%2Fa%2Fb"]);
    expect(fileSearchCommands([{ path: "/x", kind: "file" }])[0].href).toBe("/app/files?path=%2F");
  });
  it("rejects invalid result shapes and bounds the menu", () => { expect(fileSearchCommands([null, { path: "https://evil", kind: "file" }, { path: "/x\n", kind: "folder" }])).toEqual([]); expect(fileSearchCommands(Array(30).fill({ path: "/a", kind: "file" }))).toHaveLength(20); });
});
describe("folder-upload", () => {
  const file = { name: "a.txt", webkitRelativePath: "folder/sub/a.txt", size: 3 };
  it("preserves selected folder and nested structure", () => expect(folderUploadPlan([file], "/work")[0].path).toBe("/work/folder/sub/a.txt"));
  it("rejects traversal aliases and duplicate paths", () => {
    for (const p of ["folder/../a", "folder//a", "folder/ a", "folder/a\\b", "folder/a\u0000"]) expect(() => folderUploadPlan([{ ...file, webkitRelativePath: p }], "/")).toThrow();
    expect(() => folderUploadPlan([file, file], "/")).toThrow();
  });
  it("bounds file count and supports empty files", () => { expect(() => folderUploadPlan(Array(501).fill(file), "/")).toThrow(); expect(folderUploadPlan([{ ...file, size: 0 }], "/")[0].file.size).toBe(0); });
});
describe("folder-target", () => {
  it("normalizes root, separators and spaces like AGFS", () => { expect(folderTarget("///")).toBe("/"); expect(folderTarget("/ reports //2026/ ")).toBe("/reports/2026"); expect(folderTarget("/release notes/%20")).toBe("/release notes/%20"); });
  it("rejects relative segments, control characters and oversized paths", () => { for (const v of ["reports", "/../x", "/ . /x", "/a\\b", "/a\n", "/" + "a".repeat(4096)]) expect(() => folderTarget(v)).toThrow(); });
});
describe("selection-copy", () => {
  it("preserves paths and deduplicates without changing selection order", () => { expect(selectionCopy(["/a b", "/x", "/a b"], "lines")).toBe("/a b\n/x"); expect(JSON.parse(selectionCopy(["/é", "/a'\""], "json"))).toEqual(["/é", "/a'\""]); });
  it("quotes shell metacharacters literally", () => expect(selectionCopy(["/a'b", "/$(whoami);*"], "shell")).toBe("'/a'\"'\"'b' '/$(whoami);*'"));
  it("rejects invalid and oversized selections", () => { expect(() => selectionCopy(["/a\nb"], "lines")).toThrow(); expect(() => selectionCopy(["/" + "x".repeat(1048576)], "json")).toThrow(); });
});
describe("file-integrity", () => {
  it("matches the standard abc digest", async () => expect(await sha256(new TextEncoder().encode("abc").buffer)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
  it("compares case-insensitively while validating expected values", () => { expect(compareDigest("a".repeat(64), " A".trim().repeat(64))).toBe(true); expect(compareDigest("a".repeat(64), "b".repeat(64))).toBe(false); expect(() => compareDigest("a".repeat(64), "short")).toThrow(); });
});
describe("browser-task-pool", () => {
  it("#33 fills free slots without batch barriers and preserves requested file order", async () => {
    const pending = Array.from({ length: 6 }, () => deferred()), started: string[] = []; let active = 0, max = 0;
    const result = readContextFiles(pending.map((_, i) => "/" + i), async (p) => { started.push(p); max = Math.max(max, ++active); await pending[Number(p.slice(1))].promise; active--; return { path: p, text: p }; }, new AbortController().signal);
    expect(started).toEqual(["/0", "/1", "/2"]); pending[1].resolve(); await tick(); expect(started).toEqual(["/0", "/1", "/2", "/3"]);
    pending[3].resolve(); await tick(); expect(started.at(-1)).toBe("/4"); pending.forEach((p) => p.resolve());
    expect((await result).map((f) => f.path)).toEqual(["/0", "/1", "/2", "/3", "/4", "/5"]); expect(max).toBe(3);
  });
  it("#33 aborts other reads at the aggregate byte budget without scheduling later sources", async () => {
    const started: string[] = [], signals: AbortSignal[] = [];
    const result = readContextFiles(["/a", "/b", "/c", "/d"], async (path, s) => { started.push(path); signals.push(s); return { path, text: "x".repeat(150000) }; }, new AbortController().signal);
    await expect(result).rejects.toThrow(/Combined source/); expect(started).toEqual(["/a", "/b", "/c"]); expect(signals.every((s) => s.aborted)).toBe(true);
  });
  it("#33 cancels active reads and waits for work even if a transport ignores cancellation", async () => {
    const pending = deferred(), controller = new AbortController(), started: number[] = []; let settled = false;
    const result = browserTaskPool([0, 1, 2, 3], async (i, s) => { started.push(i); await pending.promise; s.throwIfAborted(); return i; }, { signal: controller.signal }).finally(() => { settled = true; });
    const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" }); controller.abort(); await tick();
    expect(settled).toBe(false); expect(started).toEqual([0, 1, 2]); pending.resolve(); await rejected;
  });
  it("#34 drains active uploads when paused and skips unscheduled files", async () => {
    const pending = Array.from({ length: 3 }, () => deferred()), started: number[] = [], done: number[] = []; let paused = false;
    const result = browserTaskPool([0, 1, 2, 3, 4], async (i) => { started.push(i); await pending[i].promise; done.push(i); }, { shouldStop: () => paused });
    paused = true; pending[1].resolve(); await tick(); expect(started).toEqual([0, 1, 2]); pending[0].resolve(); pending[2].resolve(); await result; expect(done).toEqual([1, 0, 2]);
  });
  it("#34 retains the first failure, aborts siblings, and never starts extra work", async () => {
    const pending = Array.from({ length: 3 }, () => deferred()), started: number[] = [], signals: AbortSignal[] = [], first = new Error("first"), second = new Error("second");
    const result = browserTaskPool([0, 1, 2, 3], async (i, s) => { started.push(i); signals.push(s); await pending[i].promise; });
    const failed = expect(result).rejects.toBe(first); pending[1].reject(first); await tick(); expect(signals.every((s) => s.aborted)).toBe(true);
    pending[0].reject(second); pending[2].resolve(); await failed; expect(started).toEqual([0, 1, 2]);
    await expect(browserTaskPool([], async () => {}, { concurrency: Infinity })).rejects.toThrow();
  });
  it("#35 merges 10,000 progress patches into one frame and flushes final status", () => {
    let cb: (() => void) | undefined; const apply = vi.fn(), request = vi.fn((fn: () => void) => { cb = fn; return 1; }), batch = createFrameBatch<string, { bytes: number; status: string }>(apply, request, vi.fn());
    for (let n = 0; n < 10000; n++) batch.push("/a", { bytes: n }); batch.push("/b", { bytes: 20 });
    expect(request).toHaveBeenCalledTimes(1); expect(apply).not.toHaveBeenCalled(); cb!(); expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0]).toEqual(new Map([["/a", { bytes: 9999 }], ["/b", { bytes: 20 }]]));
    batch.push("/a", { bytes: 10000, status: "done" }); batch.flush(); expect(apply).toHaveBeenCalledTimes(2); expect(apply.mock.calls[1][0].get("/a")).toEqual({ bytes: 10000, status: "done" });
    batch.push("/a", { bytes: 0 }); batch.dispose(); cb!(); batch.push("/b", { bytes: 1 }); expect(apply).toHaveBeenCalledTimes(2);
  });
});
describe("browser-folder-transfer", () => {
  const item = (path: string, text = "abc"): FolderTransferItem => ({ path, file: new File([text], path.slice(1)), status: "queued", bytes: 0 });
  it("#34 transfers nonempty and empty files with create-only requests, skips done files", async () => {
    const updates = new Map<string, Partial<FolderTransferItem>>(), paths: string[] = [], headers: RequestInit[] = [], controller = new AbortController();
    const request: typeof fetch = async (input, init) => {
      const path = String(input); headers.push(init!);
      if (path.endsWith("/resumable") || path.endsWith("/upload-intents")) {
        const body = JSON.parse(init!.body as string); paths.push(body.path); expect(body.ifMatch).toBeNull();
        return Response.json(path.endsWith("/resumable") ? { uploadId: "nonempty", partSize: 8 * 1024 * 1024, parts: [], status: "uploading" } : { uploadId: "empty", headers: { "X-AGFS-Upload-Token": "test-token" } });
      }
      return init?.method === "PUT" ? new Response("", { headers: { etag: "checksum" } }) : Response.json({ entry: { etag: "checksum" } });
    };
    await uploadFolderItems([item("/file"), item("/empty", ""), { ...item("/done"), status: "done" }], { signal: controller.signal, shouldStop: () => false, pause: vi.fn(), request, update: (p, patch) => updates.set(p, { ...updates.get(p), ...patch }) });
    expect(paths.sort()).toEqual(["/empty", "/file"]); expect(headers.every((i) => i.signal === controller.signal)).toBe(true);
    expect(updates.get("/file")).toMatchObject({ status: "done", bytes: 3 }); expect(updates.get("/empty")).toMatchObject({ status: "done", bytes: 0 });
  });
  it.each([401, 403, 429, 507])("#34 stops new files on HTTP %s while draining the initial three", async (status) => {
    let paused = false; const started: string[] = [], updates = new Map<string, Partial<FolderTransferItem>>(), pause = vi.fn(() => { paused = true; });
    await uploadFolderItems(Array.from({ length: 8 }, (_, i) => item("/" + i)), {
      signal: new AbortController().signal, shouldStop: () => paused, pause,
      request: async (_i, init) => { started.push(JSON.parse(init!.body as string).path); return Response.json({ error: "blocked" }, { status }); },
      update: (p, patch) => updates.set(p, { ...updates.get(p), ...patch }),
    });
    expect(started).toEqual(["/0", "/1", "/2"]); expect(pause).toHaveBeenCalledTimes(3); expect([...updates.values()].every((v) => v.status === "failed")).toBe(true);
  });
  it("#34 aborts after a pending local read and never hashes/sends the obsolete file", async () => {
    let resolve!: (v: ArrayBuffer) => void; const pending = new Promise<ArrayBuffer>((y) => { resolve = y; }), file = item("/a"), controller = new AbortController();
    vi.spyOn(file.file, "slice").mockReturnValue({ arrayBuffer: () => pending } as Blob);
    const request = vi.fn(async () => Response.json({ uploadId: "a", partSize: 8 * 1024 * 1024, parts: [], status: "uploading" }));
    const rejected = expect(uploadFolderItems([file], { signal: controller.signal, shouldStop: () => false, pause: vi.fn(), update: vi.fn(), request })).rejects.toMatchObject({ name: "AbortError" });
    await tick(); controller.abort(); resolve(new ArrayBuffer(3)); await rejected; expect(request).toHaveBeenCalledTimes(1);
  });
});
