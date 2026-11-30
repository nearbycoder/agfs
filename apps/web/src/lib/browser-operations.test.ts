import { createLatestBrowserRead } from "./browser-helpers";
import { appendOperationPage, budgetEditor, connectOperations, createOperationReview, metricWindow, nullableOperationLimit, operationInteger, operationQuery, readBudgetTokenPage, reviewedBudgetUpdates, reviewedReindexRequest, selectedOperationIds, type BudgetEditorState, type OperationsClient } from "./browser-operations";
import { type BudgetTokenSummary, type BudgetTokensResult } from "@agfs/contracts";
import { describe, expect, it, vi } from "vitest";

describe("browser-operations", () => {
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const who = { user: { id: "actor-test" }, workspaceId: "workspace-test" };

  it("connects with one identity read; data is loaded only through explicit calls", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json(who));
    const client = await connectOperations(undefined, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1); expect(fetcher.mock.calls[0][0]).toBe("/api/v1/whoami");
    expect(client.namespace).toEqual({ actor: "actor-test", workspace: "workspace-test" });
    fetcher.mockResolvedValueOnce(json({ results: [], nextCursor: "next" }));
    expect(await client.request("/operations/index", { method: "POST", body: { path: "/", state: "failed" } })).toEqual({ results: [], nextCursor: "next" });
    expect(fetcher.mock.calls[1][1]?.headers).toMatchObject({ "x-agfs-workspace": "workspace-test" });
  });
  it.each(["/operations/index", "/operations/uploads", "/operations/retention/references"])("sends long Unicode paths in a cancellable readonly POST for %s", async (endpoint) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json(who)).mockResolvedValueOnce(json({ results: [], nextCursor: "next" }));
    const client = await connectOperations(undefined, undefined, fetcher), controller = new AbortController(), path = "/" + "漢".repeat(4095);
    await client.request(endpoint, { method: "POST", signal: controller.signal, body: { path, cursor: "input-cursor", tokenId: undefined } });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[1];
    expect(url).toBe("/api/v1/platform" + endpoint); expect(init?.method).toBe("POST"); expect(init?.signal).toBe(controller.signal);
    expect(JSON.parse(init?.body as string)).toEqual({ path, cursor: "input-cursor" });
    expect(init?.headers).toMatchObject({ "content-type": "application/json", "x-agfs-workspace": "workspace-test" });
  });
  it("keeps empty filtered pages and their continuation, with bounded retained rows", () => {
    const first = appendOperationPage(null, { results: [] as string[], nextCursor: "c1" });
    const second = appendOperationPage(first, { results: ["match"], nextCursor: "c2" });
    expect(appendOperationPage(second, { results: [], nextCursor: "c3" })).toEqual({ results: ["match"], nextCursor: "c3" });
    expect(() => appendOperationPage({ results: Array(500).fill("a"), nextCursor: "x" }, { results: ["b"], nextCursor: null })).toThrow("500 rows");
  });
  it("passes abort signals and suppresses stale source completions", async () => {
    const lane = createLatestBrowserRead(), success = vi.fn(), error = vi.fn(), settled = vi.fn();
    let firstSignal!: AbortSignal, resolveFirst!: (v: string) => void, resolveCancelled!: (v: string) => void;
    const first = lane.run((s) => { firstSignal = s; return new Promise<string>((r) => { resolveFirst = r; }); }, { success, error, settled });
    await lane.run(async () => "current-page", { success, error, settled });
    resolveFirst("wrong-page"); await first; expect(firstSignal.aborted).toBe(true); expect(success.mock.calls).toEqual([["current-page"]]);
    const cancelled = lane.run(() => new Promise<string>((r) => { resolveCancelled = r; }), { success, error, settled });
    lane.cancel(); resolveCancelled("late-preview"); await cancelled; expect(success).toHaveBeenCalledTimes(1);
  });
  it("captures an immutable reviewed scope and consumes it only once", () => {
    const gate = createOperationReview<{ ids: string[] }, { dryRun: boolean }>(), request = { ids: ["up_a"] };
    gate.stage("workspace:filter:selection", request, { dryRun: true }); request.ids.push("up_b");
    expect(gate.consume("workspace:filter:selection").request.ids).toEqual(["up_a"]);
    expect(() => gate.consume("workspace:filter:selection")).toThrow("preview");
    gate.stage("old-filter", { ids: ["up_a"] }, { dryRun: true }); expect(() => gate.consume("new-filter")).toThrow("no longer current");
    gate.stage("old-workspace", { ids: ["up_a"] }, { dryRun: true }); gate.clear(); expect(() => gate.consume("old-workspace")).toThrow("preview");
  });
  it("cannot reinstate a preview after cancellation or a newer scope", async () => {
    const lane = createLatestBrowserRead(), gate = createOperationReview<{ path: string }, { dryRun: true }>();
    let resolve!: (v: { dryRun: true }) => void;
    const first = lane.run(() => new Promise<{ dryRun: true }>((d) => { resolve = d; }), { success: (v) => gate.stage("old", { path: "/old" }, v), error: () => {}, settled: () => {} });
    lane.cancel(); gate.clear(); gate.stage("new", { path: "/new" }, { dryRun: true });
    resolve({ dryRun: true }); await first; expect(gate.consume("new").request).toEqual({ path: "/new" });
  });
  it("rechecks namespace before mutation and refuses changed account/workspace", async () => {
    const changed = vi.fn(), fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json(who)).mockResolvedValueOnce(json({ ...who, workspaceId: "other" }));
    const client = await connectOperations(undefined, changed, fetcher);
    await expect(client.request("/operations/uploads/abandon", { method: "POST", body: { ids: ["up_a"], dryRun: false }, mutation: true })).rejects.toThrow("workspace changed");
    expect(changed).toHaveBeenCalledOnce(); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.every(([path]) => path === "/api/v1/whoami")).toBe(true);
  });
  it("performs an actual dry run before a separate, pinned mutation and returns partial outcomes", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json(who))
      .mockResolvedValueOnce(json({ dryRun: true, results: [{ id: "up_a", status: "would-abandon" }, { id: "up_b", status: "not-pending" }], dailyUploadBudgetRefunded: false }))
      .mockResolvedValueOnce(json(who)).mockResolvedValueOnce(json({ dryRun: false, results: [{ id: "up_a", status: "changed" }], dailyUploadBudgetRefunded: false }));
    const client = await connectOperations(undefined, undefined, fetcher), gate = createOperationReview<{ ids: string[] }, unknown>();
    const preview = await client.request<{ results: { id: string; status: string }[] }>("/operations/uploads/abandon", { method: "POST", body: { ids: ["up_a", "up_b"], dryRun: true } });
    gate.stage("same-scope", { ids: preview.results.filter((r) => r.status === "would-abandon").map((r) => r.id) }, preview); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await client.request("/operations/uploads/abandon", { method: "POST", body: { ...gate.consume("same-scope").request, dryRun: false }, mutation: true })).toMatchObject({ results: [{ id: "up_a", status: "changed" }] });
    expect(JSON.parse(fetcher.mock.calls[3][1]?.body as string)).toEqual({ ids: ["up_a"], dryRun: false });
    expect(fetcher.mock.calls[3][1]?.headers).toMatchObject({ "x-agfs-workspace": "workspace-test" });
  });
  it("surfaces authorization refusal and unreadable responses without inventing success", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json(who)).mockResolvedValueOnce(json({ error: "Permission denied" }, 403)).mockResolvedValueOnce(new Response("offline", { status: 503 }));
    const client = await connectOperations(undefined, undefined, fetcher);
    await expect(client.request("/operations/maintenance")).rejects.toThrow("Access denied");
    await expect(client.request("/operations/maintenance")).rejects.toThrow("unreadable response");
  });
  it("refuses excessive metric windows and distinguishes zero from unlimited", () => {
    expect(metricWindow("168", "60")).toEqual({ hours: 168, bucketMinutes: 60 }); expect(metricWindow("14", "5")).toEqual({ hours: 14, bucketMinutes: 5 });
    expect(() => metricWindow("15", "5")).toThrow("168 buckets"); expect(() => metricWindow("169", "60")).toThrow("168"); expect(() => metricWindow("1", "10")).toThrow("5, 15, or 60");
    expect(nullableOperationLimit("", "Budget")).toBeNull(); expect(nullableOperationLimit("0", "Budget")).toBe(0);
    expect(() => operationInteger("9007199254740992", "Budget")).toThrow();
    expect(() => selectedOperationIds(Array.from({ length: 21 }, (_, i) => "id_" + i), 20)).toThrow("1–20");
    expect(operationQuery("/operations/index", { path: "/a b", state: "failed", cursor: "opaque+/=" })).toBe("/operations/index?path=%2Fa+b&state=failed&cursor=opaque%2B%2F%3D");
  });
  it("sends the server reindex review token with the original input cursor, never its next cursor", () => {
    const request = { path: "/reviewed", failedOnly: true, cursor: "input-page", reviewToken: "opaque-review", reviewExpiresAt: 2000 };
    expect(reviewedReindexRequest(request, 1000)).toEqual({ path: "/reviewed", failedOnly: true, cursor: "input-page", reviewToken: "opaque-review", dryRun: false });
    expect(() => reviewedReindexRequest(request, 2000)).toThrow("expired");
    expect(() => reviewedReindexRequest({ ...request, reviewToken: "" }, 1000)).toThrow("missing");
    expect(() => reviewedReindexRequest({ ...request, reviewExpiresAt: undefined }, 1000)).toThrow("missing");
  });
});

describe("browser-operation-budgets", () => {
  const token = (id: string, values: Partial<BudgetTokenSummary> = {}): BudgetTokenSummary => ({ id, label: id, pathPrefix: "/work", paused: false, storageLimit: null, uploadLimit: 0, operationLimit: 20, ...values });
  const empty = (): BudgetEditorState => ({ drafts: [], reviewed: false });
  const select = (s: BudgetEditorState, t: BudgetTokenSummary) => budgetEditor(s, { type: "select", token: t, selected: true });
  const review = (s: BudgetEditorState) => budgetEditor(s, { type: "review", reviewed: true });
  const makeClient = (request: any): OperationsClient => ({ namespace: { actor: "owner", workspace: "personal" }, request });

  it("loads exactly one metadata page per explicit request and replaces previous rows", async () => {
    const first: BudgetTokensResult = { results: [token("tok_a")], nextCursor: "next+/=" }, second: BudgetTokensResult = { results: [token("tok_b", { paused: true })], nextCursor: null };
    const request = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second), client = makeClient(request), signal = new AbortController().signal;
    let page = await readBudgetTokenPage(client, signal); expect(request).toHaveBeenCalledTimes(1);
    page = await readBudgetTokenPage(client, signal, page.nextCursor!);
    expect(page).toEqual(second); expect(page.results.map((r) => r.id)).toEqual(["tok_b"]);
    expect(request.mock.calls).toEqual([["/operations/budgets/tokens", { signal }], ["/operations/budgets/tokens?cursor=next%2B%2F%3D", { signal }]]);
  });
  it("retains empty-page cursors and refuses oversized token pages", async () => {
    const request = vi.fn().mockResolvedValueOnce({ results: [], nextCursor: "continue" }).mockResolvedValueOnce({ results: Array.from({ length: 51 }, (_, i) => token("tok_" + i)), nextCursor: null });
    const client = makeClient(request), signal = new AbortController().signal;
    expect(await readBudgetTokenPage(client, signal)).toEqual({ results: [], nextCursor: "continue" });
    await expect(readBudgetTokenPage(client, signal, "continue")).rejects.toThrow("exceeded 50 rows");
  });
  it("keeps edited drafts across page changes but invalidates reviewed limits", () => {
    let state = review(budgetEditor(select(empty(), token("tok_a")), { type: "edit", id: "tok_a", values: { storage: "123", operations: "0", paused: true } }));
    expect(reviewedBudgetUpdates(state)[0]).toMatchObject({ storageLimit: 123, operationLimit: 0, paused: true });
    const drafts = state.drafts; state = budgetEditor(state, { type: "invalidate" });
    expect(state.drafts).toBe(drafts); expect(() => reviewedBudgetUpdates(state)).toThrow("again");
    state = select(select(state, token("tok_b")), token("tok_a", { storageLimit: 999, paused: false }));
    expect(state.drafts).toHaveLength(2); expect(state.drafts[0]).toMatchObject({ id: "tok_a", storage: "123", operations: "0", paused: true });
  });
  it("bounds selection across pages to 20 and removes drafts absent from the current page", () => {
    let state = empty(); for (let i = 0; i < 25; i++) state = select(state, token("tok_" + i));
    expect(state.drafts).toHaveLength(20); state = budgetEditor(review(state), { type: "remove", id: "tok_0" });
    expect(state.reviewed).toBe(false); expect(state.drafts.some((r) => r.id === "tok_0")).toBe(false);
    state = select(state, token("tok_24")); expect(state.drafts).toHaveLength(20); expect(state.drafts[19].id).toBe("tok_24");
  });
  it("round trips nullable and zero limits without usage data or false active status", () => {
    let state = select(empty(), token("tok_a", { paused: true, storageLimit: null, uploadLimit: 0, operationLimit: 0 }));
    expect(state.drafts[0]).toMatchObject({ storage: "", uploads: "0", operations: "0", paused: true });
    state = review(state); expect(reviewedBudgetUpdates(state)).toEqual([{ id: "tok_a", paused: true, storageLimit: null, uploadLimit: 0, operationLimit: 0 }]);
    state = budgetEditor(state, { type: "edit", id: "tok_a", values: { storage: "0", uploads: "", operations: "" } });
    expect(() => reviewedBudgetUpdates(state)).toThrow("Review");
    expect(reviewedBudgetUpdates(review(state))[0]).toMatchObject({ storageLimit: 0, uploadLimit: null, operationLimit: null });
  });
  it("requires another review after selection, removal, refresh, or a failed submit", () => {
    let state = select(review(select(empty(), token("tok_a"))), token("tok_b")); expect(() => reviewedBudgetUpdates(state)).toThrow();
    state = budgetEditor(review(state), { type: "select", token: token("tok_b"), selected: false }); expect(() => reviewedBudgetUpdates(state)).toThrow();
    state = review(state); const submitted = reviewedBudgetUpdates(state); state = budgetEditor(state, { type: "invalidate" });
    expect(submitted).toHaveLength(1); expect(() => reviewedBudgetUpdates(state)).toThrow();
  });
  it("passes cancellation through and suppresses an old token page after scope reset", async () => {
    let resolve!: (v: BudgetTokensResult) => void;
    const request = vi.fn().mockImplementationOnce(() => new Promise<BudgetTokensResult>((d) => { resolve = d; })).mockResolvedValueOnce({ results: [token("new_owner")], nextCursor: null });
    const client = makeClient(request), lane = createLatestBrowserRead(), success = vi.fn(), handlers = { success, error: vi.fn(), settled: vi.fn() };
    const old = lane.run((s) => readBudgetTokenPage(client, s, "old_scope"), handlers);
    lane.cancel(); await lane.run((s) => readBudgetTokenPage(client, s), handlers);
    resolve({ results: [token("old_owner")], nextCursor: "old_next" }); await old;
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
    expect(success).toHaveBeenCalledExactlyOnceWith({ results: [token("new_owner")], nextCursor: null });
  });
});
