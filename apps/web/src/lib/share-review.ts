import { getEntryByPath } from "./fs";
import { requireResourceBindings } from "./bindings";
import { errorResponse } from "./http";
import { authorize, scanSecrets, type SecretFinding } from "./sql-helpers";
import type { RequestAuth } from "./authz";

export { scanSecrets, type SecretFinding };

const TEXT_CONTENT_TYPE_RE = /^(text\/|application\/(json|xml|javascript|x-yaml))/;
const TEXT_EXTENSION_RE = /\.(env|pem|key|txt|json|ya?ml|toml|ini|conf|sh|py|[cm]?js|ts)$/i;

export async function reviewShare(auth: RequestAuth, path: string, approvedEtag?: string) {
  authorize(auth, "share", path);
  const entry = await getEntryByPath(auth.user.id, path);
  if (!entry || entry.kind !== "file" || !entry.r2Key) throw errorResponse(404, "File not found");
  const isText = TEXT_CONTENT_TYPE_RE.test(entry.contentType ?? "") || TEXT_EXTENSION_RE.test(entry.name);
  let findings: SecretFinding[] = [];
  if (isText || (entry.size ?? 0) <= 1048576) {
    if ((entry.size ?? 0) > 1048576) throw errorResponse(409, "Text sharing review supports files up to 1 MiB");
    const obj = await requireResourceBindings("FILES_BUCKET").FILES_BUCKET.get(entry.r2Key);
    if (!obj) throw errorResponse(409, "File changed");
    findings = scanSecrets(await obj.text());
  }
  if (findings.length && (auth.authSource !== "session" || approvedEtag !== entry.etag))
    throw new Response(JSON.stringify({ error: "Potential secrets detected. Review the file before approving public sharing.", code: "secret_review_required", etag: entry.etag, findings }), { status: 409, headers: { "content-type": "application/json" } });
  return entry.etag;
}
