import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ loaded: [] as string[], calls: [] as string[] }));
vi.mock("./platform-extensions-api", () => {
  state.loaded.push("extensions");
  const stub = (name: string) => async () => { state.calls.push(name); return null; };
  return {
    batchRenameApi: stub("rename"), recentFilesApi: stub("recent"), libraryApi: stub("favorites"),
    savedSearchesApi: stub("saved"), fileNotesApi: stub("notes"), collectionsApi: stub("collections"),
    storageInsightsApi: stub("storage"), duplicatesApi: stub("duplicates"), textFilesApi: stub("text"),
    templatesApi: stub("templates"),
  };
});
vi.mock("./reliability-api", () => { state.loaded.push("reliability"); return { reliabilityApi: async () => { state.calls.push("reliability"); return null; } }; });
vi.mock("./resource-controls", () => { state.loaded.push("operations"); return { resourceControlsApi: async () => { state.calls.push("operations"); return null; } }; });
import { dispatchPlatformExtension } from "./platform-dispatch";

const request = new Request("https://agfs.dev"), auth = {} as any;
beforeEach(() => { state.calls = []; });
it("#38 imports only the selected handler on a cold request", async () => {
  expect(state.loaded).toEqual([]);
  await dispatchPlatformExtension(request, auth, "/notes");
  expect(state.loaded).toEqual(["extensions"]);
  expect(state.calls).toEqual(["notes"]);
});
it.each([
  ["/batch-rename", "rename"], ["/recent-files", "recent"], ["/favorites", "favorites"],
  ["/saved-searches", "saved"], ["/saved-searches/s_1", "saved"], ["/notes", "notes"],
  ["/collections", "collections"], ["/collections/c-1", "collections"], ["/collections/c-1/items", "collections"],
  ["/storage/insights", "storage"], ["/storage/duplicates", "duplicates"], ["/text", "text"],
  ["/templates", "templates"], ["/templates/t_1", "templates"],
  ["/operations/metrics", "operations"],
  ...["/changes", "/snapshots", "/snapshots/s1", "/snapshots/s1/restore", "/snapshots/s1/manifest", "/snapshots/s1/file",
    "/runs/r1/file", "/health", "/health/thresholds", "/search/reindex", "/tokens/t1/rotate", "/webhooks/w1/rotate",
    "/invites", "/invites/i1", "/ownership", "/ownership/accept", "/review-policy",
    "/drafts/d1/comments", "/drafts/d1/request-changes", "/drafts/d1/resubmit"].map((path) => [path, "reliability"]),
])("dispatches %s to only %s", async (path, handler) => {
  await dispatchPlatformExtension(request, auth, path);
  expect(state.calls).toEqual([handler]);
});
it.each(["/search", "/runs", "/workspaces", "/collections/c1/items/extra", "/templates/", "/notes/", "/unknown"])("leaves %s to the core router without extension work", async (path) => {
  const loaded = [...state.loaded];
  expect(await dispatchPlatformExtension(request, auth, path)).toBeNull();
  expect(state.calls).toEqual([]); expect(state.loaded).toEqual(loaded);
});
