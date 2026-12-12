import type { UploadIntent } from "@agfs/contracts";
import { requireResourceBindings, requireStringBindings } from "./bindings";

export async function createUploadIntentUrl(options: { objectKey: string; contentType: string; uploadId: string; uploadToken: string; expiresAt: Date }): Promise<UploadIntent> {
  const { APP_URL } = requireStringBindings("APP_URL");
  return {
    uploadId: options.uploadId, url: new URL(`/api/v1/fs/uploads/${options.uploadId}/blob`, APP_URL).toString(), method: "PUT",
    headers: { "Content-Type": options.contentType, "X-AGFS-Upload-Token": options.uploadToken },
    objectKey: options.objectKey, expiresAt: options.expiresAt.toISOString(),
  };
}

export async function putObject(objectKey: string, body: ReadableStream<Uint8Array> | ArrayBuffer, contentType: string) {
  return requireResourceBindings("FILES_BUCKET").FILES_BUCKET.put(objectKey, body, { onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType } });
}

const BYTE_RANGE_RE = /^bytes=(\d*)-(\d*)$/;

function byteRangeFromMatch(m: RegExpExecArray, size: number): { offset: number; length: number } | null {
  if (size === 0) return null;
  if (!m[1]) {
    const len = Math.min(size, Number(m[2]));
    return len > 0 ? { offset: size - len, length: len } : null;
  }
  const offset = Number(m[1]);
  if (offset >= size) return null;
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return end < offset ? null : { offset, length: end - offset + 1 };
}

export async function streamObject(objectKey: string, init?: ResponseInit, request?: Request): Promise<Response> {
  const { FILES_BUCKET } = requireResourceBindings("FILES_BUCKET");
  const headers = new Headers(init?.headers);
  headers.set("cache-control", "private, no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "sandbox; default-src 'none'; frame-ancestors 'none'");
  headers.set("referrer-policy", "no-referrer");
  if (request) headers.set("accept-ranges", "bytes");
  let range: { offset: number; length: number } | undefined, metadata: R2Object | null = null;
  const requested = request?.headers.get("range");
  const rangeMatch = requested ? BYTE_RANGE_RE.exec(requested.trim()) : null;
  if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
    metadata = await FILES_BUCKET.head(objectKey);
    if (!metadata) return new Response("Not found", { status: 404, headers });
    const ifRange = request?.headers.get("if-range");
    if (!ifRange || ifRange === `"${metadata.etag}"`) {
      const parsed = byteRangeFromMatch(rangeMatch, metadata.size);
      if (parsed === null) { headers.set("content-range", `bytes */${metadata.size}`); return new Response(null, { status: 416, headers }); }
      range = parsed;
    }
  }
  const object = range ? await FILES_BUCKET.get(objectKey, { range, onlyIf: { etagMatches: metadata!.etag ?? "" } }) : await FILES_BUCKET.get(objectKey);
  if (!object) return new Response("Not found", { status: 404, headers });
  if (!("body" in object)) return new Response("File changed", { status: 412, headers });
  headers.set("content-type", object.httpMetadata?.contentType ?? "application/octet-stream");
  if (object.size != null) headers.set("content-length", String(range?.length ?? object.size));
  if (object.etag) headers.set("etag", object.etag);
  if (range) headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${metadata!.size}`);
  return new Response((object as R2Object).body, { ...init, ...(range ? { status: 206 } : {}), headers });
}
