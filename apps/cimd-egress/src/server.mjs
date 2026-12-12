import { createServer } from "node:http";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";

const ALLOWED_METHODS = new Set(["GET", "HEAD"]);
const FORWARD_REQ_HEADERS = ["accept", "if-none-match", "if-modified-since"];
const FORWARD_RES_HEADERS = ["content-type", "etag", "last-modified", "cache-control", "location"];

export async function metadata(url, headers = {}, method = "GET") {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash ||
      (parsed.port && parsed.port !== "443") || !ALLOWED_METHODS.has(method))
    throw new Error("Invalid metadata request");
  const safe = new Headers({ "accept-encoding": "identity" });
  for (const key of FORWARD_REQ_HEADERS)
    if (headers[key]) safe.set(key, headers[key]);
  const response = await fetchClientMetadataResource(url, { method, headers: safe, redirect: "manual", signal: AbortSignal.timeout(10000) });
  const chunks = []; let size = 0;
  if (response.body) {
    try {
      for await (const chunk of response.body) {
        if ((size += chunk.length) > 131072) {
          await response.body.cancel?.().catch(() => {});
          throw new Error("Metadata too large");
        }
        chunks.push(chunk);
      }
    } catch (error) {
      await response.body.cancel?.().catch(() => {});
      throw error;
    }
  }
  const outputHeaders = {};
  for (const key of FORWARD_RES_HEADERS)
    if (response.headers.has(key)) outputHeaders[key] = response.headers.get(key);
  const body = chunks.length === 1 ? (Buffer.isBuffer(chunks[0]) ? chunks[0] : Buffer.from(chunks[0])) : Buffer.concat(chunks, size);
  return { status: response.status, headers: outputHeaders, body };
}

let active = 0;
export function server() {
  return createServer({ maxHeaderSize: 16384, requestTimeout: 15000, headersTimeout: 5000 }, async (req, res) => {
    if (req.url === "/ready") { res.end("ready"); return; }
    if (!ALLOWED_METHODS.has(req.method) || !req.url || req.url.length > 8192) { res.writeHead(400).end(); return; }
    if (active >= 4) { res.writeHead(429, { "retry-after": "1" }).end(); return; }
    active++;
    try {
      const target = new URL(req.url, "http://metadata").searchParams.get("url");
      if (!target) { res.writeHead(400).end(); return; }
      const r = await metadata(target, req.headers, req.method);
      res.writeHead(r.status, r.headers); res.end(r.body);
    } catch { res.writeHead(502).end("Metadata resource rejected or unavailable"); }
    finally { active--; }
  });
}
if (!process.env.AGFS_CIMD_TEST) server().listen(8080, "0.0.0.0");
