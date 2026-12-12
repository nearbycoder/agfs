import type { RequestAuth } from "./authz";

type Handler = (request: Request, auth: RequestAuth, path: string) => Promise<Response | null>;
type Loader = () => Promise<Handler>;

const loadExt = () => import("./platform-extensions-api");

// Match before importing: unrelated handlers must not enter the cold request path.
const exactExtensions = new Map<string, Loader>([
  ["/batch-rename", async () => (await loadExt()).batchRenameApi],
  ["/recent-files", async () => (await loadExt()).recentFilesApi],
  ["/favorites", async () => (await loadExt()).libraryApi],
  ["/notes", async () => (await loadExt()).fileNotesApi],
  ["/storage/insights", async () => (await loadExt()).storageInsightsApi],
  ["/storage/duplicates", async () => (await loadExt()).duplicatesApi],
  ["/text", async () => (await loadExt()).textFilesApi],
]);

const patternExtensions: Array<[RegExp, Loader]> = [
  [/^\/operations\//, async () => (await import("./resource-controls")).resourceControlsApi],
  [/^\/saved-searches(?:\/[\w-]+)?$/, async () => (await loadExt()).savedSearchesApi],
  [/^\/collections(?:\/[\w-]+(?:\/items)?)?$/, async () => (await loadExt()).collectionsApi],
  [/^\/templates(?:\/[\w-]+)?$/, async () => (await loadExt()).templatesApi],
  [/^\/(?:changes|snapshots(?:\/[\w-]+(?:\/(?:restore|manifest|file))?)?|runs\/[\w-]+\/file|health(?:\/thresholds)?|search\/reindex|(?:tokens|webhooks)\/[\w-]+\/rotate|invites(?:\/[\w-]+)?|ownership(?:\/accept)?|review-policy|drafts\/[\w-]+\/(?:comments|request-changes|resubmit))$/, async () => (await import("./reliability-api")).reliabilityApi],
];

export async function dispatchPlatformExtension(request: Request, auth: RequestAuth, path: string) {
  const exact = exactExtensions.get(path);
  if (exact) return (await exact())(request, auth, path);
  for (let i = 0; i < patternExtensions.length; i++) {
    if (patternExtensions[i][0].test(path)) return (await patternExtensions[i][1]())(request, auth, path);
  }
  return null;
}
