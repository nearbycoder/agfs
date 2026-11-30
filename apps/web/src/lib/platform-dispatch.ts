import type { RequestAuth } from "./authz";

type Handler = (request: Request, auth: RequestAuth, path: string) => Promise<Response | null>;
type Loader = () => Promise<Handler>;

const loadExt = () => import("./platform-extensions-api");

// Match before importing: unrelated handlers must not enter the cold request path.
const extensions: Array<[RegExp, Loader]> = [
  [/^\/operations\//, async () => (await import("./resource-controls")).resourceControlsApi],
  [/^\/batch-rename$/, async () => (await loadExt()).batchRenameApi],
  [/^\/recent-files$/, async () => (await loadExt()).recentFilesApi],
  [/^\/favorites$/, async () => (await loadExt()).libraryApi],
  [/^\/saved-searches(?:\/[\w-]+)?$/, async () => (await loadExt()).savedSearchesApi],
  [/^\/notes$/, async () => (await loadExt()).fileNotesApi],
  [/^\/collections(?:\/[\w-]+(?:\/items)?)?$/, async () => (await loadExt()).collectionsApi],
  [/^\/storage\/insights$/, async () => (await loadExt()).storageInsightsApi],
  [/^\/storage\/duplicates$/, async () => (await loadExt()).duplicatesApi],
  [/^\/text$/, async () => (await loadExt()).textFilesApi],
  [/^\/templates(?:\/[\w-]+)?$/, async () => (await loadExt()).templatesApi],
  [/^\/(?:changes|snapshots(?:\/[\w-]+(?:\/(?:restore|manifest|file))?)?|runs\/[\w-]+\/file|health(?:\/thresholds)?|search\/reindex|(?:tokens|webhooks)\/[\w-]+\/rotate|invites(?:\/[\w-]+)?|ownership(?:\/accept)?|review-policy|drafts\/[\w-]+\/(?:comments|request-changes|resubmit))$/, async () => (await import("./reliability-api")).reliabilityApi],
];

export async function dispatchPlatformExtension(request: Request, auth: RequestAuth, path: string) {
  const extension = extensions.find(([pattern]) => pattern.test(path));
  return extension ? (await extension[1]())(request, auth, path) : null;
}
