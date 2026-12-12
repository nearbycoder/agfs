import { AsyncLocalStorage } from "node:async_hooks";
import { ZodError, type ZodType } from "zod";
import { InputError } from "@agfs/db";
import type { RequestAuth } from "./authz";

export const requestContext = new AsyncLocalStorage<{
  oauthGrantId?: string;
  verifiedOAuth?: { bearer: string; claims: Record<string, any> };
  budgetCharged?: boolean;
  burstCharged?: boolean;
  auth?: RequestAuth;
  action?: string;
  path?: string;
}>();

export function auditOperation(action: string, path?: string) {
  const context = requestContext.getStore();
  if (context) { context.action = action; context.path = path; }
}

export function json<T>(data: T, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  return Response.json(data, { ...init, headers });
}

export const errorResponse = (status: number, message: string): Response => json({ error: message }, { status });

export function createContentDisposition(disposition: "attachment" | "inline", filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_").trim() || "download";
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function handleRouteError(error: unknown): Response {
  if (error instanceof Response) return error;
  if (error instanceof InputError) return errorResponse(400, error.message);
  if (error instanceof ZodError || error instanceof SyntaxError) return errorResponse(400, "Invalid request");
  console.error("Unexpected route error", error instanceof Error ? error.name : "Unknown error");
  return errorResponse(500, "Request failed");
}

export const isJsonRequest = (request: Request): boolean =>
  request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json";

export function securityPathname(request: Request): string {
  try { return decodeURIComponent(new URL(request.url).pathname).toLowerCase(); }
  catch { throw errorResponse(400, "Invalid request path"); }
}

const textDecoder = new TextDecoder();
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const parsedJsonCache = new WeakMap<Request, unknown>();

export function cacheParsedJson(request: Request, value: unknown): void {
  parsedJsonCache.set(request, value);
}

export function hasCachedJson(request: Request): boolean {
  return parsedJsonCache.has(request);
}

export async function parseJson<T>(request: Request, schema: ZodType<T>): Promise<T> {
  if (parsedJsonCache.has(request)) return schema.parse(parsedJsonCache.get(request));
  const reader = request.body?.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16_384) {
          if (size > 65_536) { await reader.cancel(); throw errorResponse(413, "Request body too large"); }
          continue;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (size > 16_384) throw errorResponse(413, "Request body too large");
  if (!isJsonRequest(request)) throw errorResponse(415, "Content-Type must be application/json");
  let bytes: Uint8Array;
  if (chunks.length === 1) bytes = chunks[0];
  else if (chunks.length === 0) bytes = new Uint8Array(0);
  else {
    bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  }
  const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
  parsedJsonCache.set(request, parsed);
  return schema.parse(parsed);
}

export const parseSearch = <T>(request: Request, schema: ZodType<T>): T =>
  schema.parse(Object.fromEntries(new URL(request.url).searchParams.entries()));

export function getBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (!auth) return null;
  const space = auth.indexOf(" ");
  if (space <= 0) return null;
  const type = auth.slice(0, space).toLowerCase();
  if (type !== "bearer" && type !== "dpop") return null;
  const token = auth.slice(space + 1).trim();
  return token || null;
}

let cachedOriginUrl = "";
let cachedOrigin = "";

export function requireSameOriginMutation(request: Request, appUrl: string): void {
  if (SAFE_METHODS.has(request.method)) return;
  const origin = request.headers.get("origin"), site = request.headers.get("sec-fetch-site");
  if (origin) {
    if (appUrl !== cachedOriginUrl) { cachedOriginUrl = appUrl; cachedOrigin = new URL(appUrl).origin; }
    if (origin !== cachedOrigin) throw errorResponse(403, "Cross-origin request forbidden");
  }
  if (site === "cross-site" || site === "same-site")
    throw errorResponse(403, "Cross-origin request forbidden");
}

export async function readUploadPart(request: Request, expected: number): Promise<ArrayBuffer> {
  const reader = request.body?.getReader();
  if (!reader) throw errorResponse(400, "Invalid part size");
  const bytes = new Uint8Array(expected);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > expected - offset) { await reader.cancel(); throw errorResponse(413, "Upload part too large"); }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally { reader.releaseLock(); }
  if (offset !== expected) throw errorResponse(400, "Invalid part size");
  return bytes.buffer;
}
