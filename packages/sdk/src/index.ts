import { mapConcurrent } from "./concurrency.js";
import { integer, ResourceLimitError, sha256 } from "./automation-core.js";
import { bindReaderAbort, openWorkflowScope, validateOrigin } from "./workflow-state.js";

export * from "./automation-core.js";
export * from "./inventory.js";
export * from "./lines.js";
export * from "./automation.js";
export { mapConcurrent, mapConcurrentIterable } from "./concurrency.js";

export type Permission = "read" | "write" | "delete" | "share" | "manage";
export interface Entry {
  id: string; path: string; name: string; kind: "file" | "folder";
  size: number | null; etag: string | null; contentType: string | null; updatedAt: string;
}
export interface SearchResult {
  id: string; path: string; name: string; kind: "file" | "folder";
  size: number | null; etag: string | null; contentType: string | null; tags: string[]; excerpt: string | null;
}
export interface ClientOptions {
  token: string | (() => string | Promise<string>);
  baseUrl?: string; workspace?: string; fetch?: typeof fetch; retries?: number; signal?: AbortSignal;
}
export interface UploadOptions {
  contentType?: string; ifMatch?: string | null; onProgress?: (bytes: number) => void;
  /** Concurrent 8 MiB parts, from 1 to 8. Defaults to 3 for upload, 1 for custom sources. */
  concurrency?: number;
  /** Optional local race guard, awaited immediately before the remote commit. */
  verifySource?: () => Promise<void>;
}
export class AgfsError extends Error {
  constructor(public status: number, message: string) { super(message); this.name = "AgfsError"; }
}

const PART_SIZE = 8 * 1024 * 1024;
const RETRYABLE_METHODS = new Set(["GET", "HEAD", "PUT"]);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const ABORT_ERROR_NAMES = new Set(["AbortError", "TimeoutError"]);
const UPLOAD_ID_RE = /^upl_[\w-]+$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const delay = (ms: number, signal?: AbortSignal | null) => new Promise<void>((resolve, reject) => {
  signal?.throwIfAborted();
  const cancel = () => { clearTimeout(timer); reject(signal?.reason ?? new Error("Cancelled")); };
  const timer = setTimeout(() => { signal?.removeEventListener("abort", cancel); resolve(); }, ms);
  signal?.addEventListener("abort", cancel, { once: true });
});

export class AgfsClient {
  readonly baseUrl: string;
  private readonly transport: typeof fetch;
  get signal() { return this.options.signal; }

  constructor(private options: ClientOptions) {
    if (options.retries !== undefined && (!Number.isInteger(options.retries) || options.retries < 0 || options.retries > 5))
      throw new Error("Retries must be an integer from 0 to 5");
    this.baseUrl = validateOrigin(options.baseUrl ?? "https://agfs.dev", "Use an HTTPS origin (HTTP is allowed for local development)");
    this.transport = options.fetch ?? fetch;
  }

  /** The callback owns the complete operation, including response-body consumption. */
  async withScope<T>(options: { maxRequests?: number; timeoutMs?: number; signal?: AbortSignal }, work: (client: AgfsClient) => Promise<T>): Promise<T> {
    const limit = integer(options.maxRequests ?? 100, "maxRequests", 1, 10000);
    const timeout = integer(options.timeoutMs ?? 30000, "timeoutMs", 1, 3600000);
    if (typeof this.options.token !== "string")
      throw new TypeError("Request scopes require a static token; resolve OAuth refresh before entering the scope");
    const controller = new AbortController(), pendingCancellations: Promise<void>[] = [];
    let requests = 0;
    const listeners = [this.options.signal, options.signal].filter((s): s is AbortSignal => !!s).map(signal => {
      const abort = () => controller.abort(Object.assign(new DOMException("Operation cancelled", "AbortError"), { cause: signal.reason }));
      if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
      return () => signal.removeEventListener("abort", abort);
    });
    const timer = setTimeout(() => controller.abort(new DOMException("Operation deadline exceeded", "TimeoutError")), timeout);
    const ownResponse = (response: Response, responseSignal: AbortSignal) => {
      if (!response.body) return response;
      const reader = response.body.getReader();
      let finished = false, sc: ReadableStreamDefaultController<Uint8Array>;
      const finish = () => { finished = true; responseSignal.removeEventListener("abort", abort); };
      const cancel = (reason?: unknown) => { finish(); const p = reader.cancel(reason).catch(() => {}).finally(() => reader.releaseLock()); pendingCancellations.push(p); return p; };
      const abort = () => { if (!finished) { sc.error(responseSignal.reason); void cancel(responseSignal.reason); } };
      const body = new ReadableStream<Uint8Array>({
        start(c) { sc = c; responseSignal.addEventListener("abort", abort, { once: true }); if (responseSignal.aborted) abort(); },
        async pull(c) {
          if (finished) return;
          try { const next = await reader.read(); if (finished) return; if (next.done) { finish(); reader.releaseLock(); c.close(); } else c.enqueue(next.value); }
          catch (error) { if (!finished) { finish(); reader.releaseLock(); c.error(error); } }
        },
        cancel,
      }, { highWaterMark: 0 });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    const scoped = new AgfsClient({
      ...this.options, signal: controller.signal,
      fetch: async (input, init) => {
        controller.signal.throwIfAborted();
        const signal = init?.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal;
        signal.throwIfAborted();
        if (requests >= limit) throw new ResourceLimitError("Request attempt budget exhausted");
        requests++;
        const response = await this.transport(input, { ...init, signal });
        if (controller.signal.aborted) { await response.body?.cancel().catch(() => {}); controller.signal.throwIfAborted(); }
        return ownResponse(response, signal);
      },
    });
    const journal = openWorkflowScope(scoped, this);
    let rejectAbort: (() => void) | undefined;
    try {
      controller.signal.throwIfAborted();
      const aborted = new Promise<never>((_, reject) => { rejectAbort = () => reject(controller.signal.reason); controller.signal.addEventListener("abort", rejectAbort, { once: true }); });
      return await Promise.race([Promise.resolve().then(() => work(scoped)), aborted]);
    } catch (error) { throw journal.failure(error); }
    finally {
      journal.close(); clearTimeout(timer);
      if (rejectAbort) controller.signal.removeEventListener("abort", rejectAbort);
      for (const remove of listeners) remove();
      controller.abort(new DOMException("Request scope closed", "AbortError"));
      for (const c of pendingCancellations) await c;
    }
  }

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const target = new URL(path, this.baseUrl);
    if (!path.startsWith("/api/v1/") || target.origin !== this.baseUrl || !target.pathname.startsWith("/api/v1/") || path.includes("\\") || target.hash)
      throw new Error("Invalid AGFS API path");
    init = { ...init, signal: init.signal ?? this.options.signal };
    init.signal?.throwIfAborted();
    const method = (init.method ?? "GET").toUpperCase();
    const retries = !(init.body instanceof ReadableStream) && (RETRYABLE_METHODS.has(method) || new Headers(init.headers).has("idempotency-key"))
      ? Math.min(5, Math.max(0, this.options.retries ?? 2)) : 0;
    for (let attempt = 0; ; attempt++) {
      const headers = new Headers(init.headers);
      headers.set("authorization", "Bearer " + (typeof this.options.token === "function" ? await this.options.token() : this.options.token));
      if (this.options.workspace) headers.set("x-agfs-workspace", this.options.workspace);
      let response: Response;
      try { response = await this.transport(this.baseUrl + path, { ...init, method, headers, redirect: "error" }); }
      catch (error) {
        if (error instanceof ResourceLimitError || (error instanceof Error && ABORT_ERROR_NAMES.has(error.name)) || attempt >= retries || init.signal?.aborted) throw error;
        await delay(250 * 2 ** attempt, init.signal); continue;
      }
      if (response.ok) return response;
      if (attempt < retries && RETRYABLE_STATUSES.has(response.status)) {
        const retry = Number(response.headers.get("retry-after"));
        await response.body?.cancel();
        await delay(Math.min(60000, Math.max(250 * 2 ** attempt, Number.isFinite(retry) ? retry * 1000 : 0)), init.signal); continue;
      }
      let message = response.statusText;
      try { message = (await response.json()).error ?? message; } catch {}
      throw new AgfsError(response.status, message);
    }
  }

  async json<T = Record<string, unknown>>(path: string, method = "GET", body?: unknown, idempotencyKey?: string): Promise<T> {
    return (await this.request("/api/v1" + path, {
      method,
      ...(body === undefined ? {} : {
        headers: { "content-type": "application/json", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
        body: JSON.stringify(body),
      }),
    })).json();
  }

  private async *paginate<T>(fetchPage: (cursor?: string) => Promise<{ items: T[]; nextCursor: string | null }>, errorMessage = "Invalid pagination cursor") {
    let cursor: string | undefined;
    for (;;) {
      const page = await fetchPage(cursor);
      yield* page.items;
      if (!page.nextCursor) return;
      if (page.nextCursor === cursor) throw new Error(errorMessage);
      cursor = page.nextCursor;
    }
  }

  whoami() { return this.json("/whoami"); }
  account() { return this.json("/account"); }
  list(path = "/") { return this.json<{ path: string; entries: Entry[] }>("/fs/list?" + new URLSearchParams({ path })); }
  mkdir(path: string) { return this.json("/fs/mkdir", "POST", { path }); }
  move(from: string, to: string) { return this.json("/fs/move", "POST", { from, to }); }
  remove(path: string, recursive = false) { return this.json("/fs/delete", "POST", { path, recursive }); }
  download(path: string, ifMatch?: string) {
    return this.request("/api/v1/fs/download?" + new URLSearchParams({ path }), { headers: ifMatch ? { "if-match": ifMatch } : {} });
  }
  async readText(path: string, ifMatch?: string) { return (await this.download(path, ifMatch)).text(); }
  search(input: { q?: string; path?: string; type?: string; tag?: string; offset?: number; cursor?: string } = {}) {
    return this.json<{ results: SearchResult[]; nextOffset: number | null; nextCursor: string | null }>(
      "/platform/search?" + new URLSearchParams(Object.entries(input).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])),
    );
  }
  searchAll(input: { q?: string; path?: string; type?: string; tag?: string } = {}) {
    return this.paginate(async (cursor) => { const p = await this.search({ ...input, cursor }); return { items: p.results, nextCursor: p.nextCursor }; });
  }
  activity() {
    return this.paginate(async (cursor) => {
      const p = await this.json<{ events: Record<string, unknown>[]; nextCursor: string | null }>("/activity" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
      return { items: p.events, nextCursor: p.nextCursor };
    });
  }
  tags(path: string, tags: string[]) { return this.json("/platform/tags", "PUT", { path, tags }); }
  startRun(name: string, path: string, options: { inputs?: string[]; metadata?: Record<string, string>; retentionDays?: number } = {}) {
    return this.json<{ id: string; status: string }>("/platform/runs", "POST", { name, path, ...options });
  }
  completeRun(id: string) { return this.json(`/platform/runs/${encodeURIComponent(id)}/complete`, "POST", {}); }
  runs(cursor?: string) { return this.json("/platform/runs" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "")); }
  pages(resource: "runs" | "drafts" | "snapshots") {
    return this.paginate(async (cursor) => {
      const p: any = await this.json(`/platform/${resource}` + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
      return { items: p[resource], nextCursor: p.nextCursor };
    }, "Invalid cursor");
  }
  changes(path: string, since?: number, through?: number) {
    return this.json<{ checkpoint: number; nextCursor: number | null; changes: { seq: number; path: string; operation: string; entry: Entry | null }[] }>(
      "/platform/changes?" + new URLSearchParams({ path, ...(since === undefined ? {} : { since: String(since) }), ...(through === undefined ? {} : { through: String(through) }) }),
    );
  }
  createDraft(name: string, path: string) { return this.json<{ id: string }>("/platform/drafts", "POST", { name, path }); }
  changeDraft(id: string, change: { path: string; operation: "write" | "delete"; content?: string; contentType?: string }) {
    return this.json(`/platform/drafts/${encodeURIComponent(id)}/changes`, "PUT", change);
  }
  getDraft(id: string) { return this.json(`/platform/drafts/${encodeURIComponent(id)}`); }
  applyDraft(id: string) { return this.json(`/platform/drafts/${encodeURIComponent(id)}/apply`, "POST", {}); }

  /** Omit ifMatch for unconditional writes; null means create only; an ETag requires that exact current version. */
  async upload(path: string, source: Uint8Array | Blob, options: UploadOptions = {}): Promise<Entry> {
    const src = source instanceof Uint8Array
      ? { size: source.byteLength, read: async (s: number, e: number) => source.subarray(s, e) }
      : { size: source.size, read: async (s: number, e: number) => new Uint8Array(await source.slice(s, e).arrayBuffer()) };
    return this.uploadSource(path, src, { ...options, concurrency: options.concurrency ?? 3 });
  }
  uploadSource(path: string, source: { size: number; read: (start: number, end: number) => Promise<Uint8Array> }, options: UploadOptions = {}): Promise<Entry> {
    return this.uploadFromSource(path, source, options);
  }

  /** Upload a one-shot byte stream without staging the whole file. Parts stay sequential. */
  async uploadStream(path: string, stream: ReadableStream<Uint8Array>, size: number, options: Omit<UploadOptions, "concurrency"> = {}): Promise<Entry> {
    if (!Number.isSafeInteger(size) || size < 0 || size > 20 * 1024 ** 3) throw new Error("Invalid upload size");
    const signal = this.options.signal; signal?.throwIfAborted();
    const reader = stream.getReader(), release = bindReaderAbort(reader, signal);
    let position = 0, buffered: Uint8Array | undefined, offset = 0, ended = false;
    const nextChunk = async () => {
      signal?.throwIfAborted(); const chunk = await reader.read(); signal?.throwIfAborted();
      if (chunk.done) { ended = true; return undefined; }
      if (!(chunk.value instanceof Uint8Array)) throw new Error("Expected a byte stream");
      return chunk.value;
    };
    const verifyEnd = async () => {
      if (buffered && offset < buffered.length) throw new Error("Upload stream size mismatch");
      while (!ended) if ((await nextChunk())?.length) throw new Error("Upload stream size mismatch");
    };
    const read = async (start: number, end: number) => {
      if (start !== position) throw new Error("Upload stream is not seekable");
      const bytes = new Uint8Array(end - start);
      for (let written = 0; written < bytes.length;) {
        if (!buffered || offset === buffered.length) { buffered = await nextChunk(); offset = 0; if (!buffered) throw new Error("Upload stream size mismatch"); }
        const len = Math.min(bytes.length - written, buffered.length - offset);
        bytes.set(buffered.subarray(offset, offset + len), written); offset += len; written += len;
      }
      position = end; if (position === size) await verifyEnd();
      return bytes;
    };
    try {
      if (!size) await verifyEnd();
      return await this.uploadFromSource(path, { size, read }, { ...options, concurrency: 1 }, async () => {
        while (position < size) await read(position, Math.min(size, position + PART_SIZE));
        await verifyEnd();
      });
    } finally { await release(); }
  }

  private async uploadFromSource(
    path: string, source: { size: number; read: (start: number, end: number) => Promise<Uint8Array> },
    options: UploadOptions, beforeComplete?: () => Promise<void>,
  ): Promise<Entry> {
    const { size, read } = source, contentType = options.contentType ?? "application/octet-stream", concurrency = options.concurrency ?? 1;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("Concurrency must be 1–8");
    this.options.signal?.throwIfAborted();
    if (!Number.isSafeInteger(size) || size < 0 || size > 20 * 1024 ** 3) throw new Error("Invalid upload size");
    if (size === 0) {
      const intent = await this.json<{ url: string; headers: Record<string, string>; uploadId: string }>("/fs/upload-intents", "POST", { path, size, contentType, ifMatch: options.ifMatch });
      const uploadPath = `/api/v1/fs/uploads/${encodeURIComponent(intent.uploadId)}/blob`, advertised = new URL(intent.url);
      if (!UPLOAD_ID_RE.test(intent.uploadId) || advertised.username || advertised.password || advertised.pathname !== uploadPath || advertised.search || advertised.hash)
        throw new Error("Unexpected upload capability");
      const response = await this.transport(new URL(uploadPath, this.baseUrl).href, {
        method: "PUT", headers: intent.headers, body: new Uint8Array(), redirect: "error", signal: this.options.signal,
      });
      await response.body?.cancel();
      if (!response.ok) throw new AgfsError(response.status, "Upload failed");
      await beforeComplete?.(); await options.verifySource?.();
      return (await this.json<{ entry: Entry }>(`/fs/uploads/${encodeURIComponent(intent.uploadId)}/commit`, "POST", { etag: response.headers.get("etag") ?? "uploaded" })).entry;
    }
    let first: Uint8Array | undefined = await read(0, Math.min(size, PART_SIZE));
    if (first.length !== Math.min(size, PART_SIZE)) throw new Error("Local file changed during upload");
    const firstDigest = await sha256(first);
    const state = await this.json<{ uploadId: string; partSize: number; status: string; parts: { partNumber: number; digest: string }[] }>(
      "/fs/resumable", "POST", { path, size, contentType, fingerprint: `${size}:${firstDigest}`, ifMatch: options.ifMatch },
    );
    const partCount = Math.ceil(size / PART_SIZE);
    if (state.partSize !== PART_SIZE || !UPLOAD_ID_RE.test(state.uploadId) || (state.status !== "pending" && state.status !== "completing") || !Array.isArray(state.parts) || state.parts.length > partCount)
      throw new Error("Invalid upload response");
    const completed = new Map<number, string>();
    for (const part of state.parts) {
      if (!part || !Number.isInteger(part.partNumber) || part.partNumber < 1 || part.partNumber > partCount ||
          typeof part.digest !== "string" || !SHA256_HEX_RE.test(part.digest) || completed.has(part.partNumber))
        throw new Error("Invalid upload response");
      completed.set(part.partNumber, part.digest);
    }
    let transferred = 0;
    const completing = state.status === "completing";
    if (completing && completed.size !== partCount) throw new AgfsError(409, "Completing upload has unverifiable parts; inspect the upload before retrying");
    await mapConcurrent(Array.from({ length: partCount }, (_, i) => i + 1), completing ? 1 : concurrency, async (part) => {
      const start = (part - 1) * state.partSize, end = Math.min(size, start + state.partSize);
      const bytes = part === 1 ? first! : await read(start, end);
      if (part === 1) first = undefined;
      if (!(bytes instanceof Uint8Array) || bytes.length !== end - start) throw new Error("Local file changed during upload");
      this.options.signal?.throwIfAborted();
      const existingDigest = completed.get(part);
      if (existingDigest === undefined || existingDigest !== (part === 1 ? firstDigest : await sha256(bytes))) {
        if (completing) throw new AgfsError(409, "Completing upload content differs from source; inspect the upload before retrying");
        const res = await this.request(`/api/v1/fs/resumable/${state.uploadId}/parts/${part}`, { method: "PUT", body: bytes as Uint8Array<ArrayBuffer> });
        await res.body?.cancel();
      }
      transferred += bytes.length; options.onProgress?.(transferred);
    }, this.options.signal);
    first = undefined;
    await beforeComplete?.(); await options.verifySource?.();
    return (await this.json<{ entry: Entry }>(`/fs/resumable/${state.uploadId}/complete`, "POST", {})).entry;
  }
}
