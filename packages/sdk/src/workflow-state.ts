import type { AgfsClient } from "./index.js";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const decoderIgnoreBom = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const decoderKeepBom = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const RESOURCE_ID_RE = /^[\w-]+$/;
export const utf8 = (bytes: Uint8Array, ignoreBOM = true) => (ignoreBOM ? decoderIgnoreBom : decoderKeepBom).decode(bytes);
export const isResourceId = (v: unknown): v is string => typeof v === "string" && v.length <= 256 && RESOURCE_ID_RE.test(v);

export function validateOrigin(input: string, message: string, Err: ErrorConstructor = Error, strict = false): string {
  const u = new URL(input);
  const ok = u.protocol === "https:" || (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname));
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/" || !ok || (strict && u.origin !== input)) throw new Err(message);
  return u.origin;
}

export function plainFields(value: unknown, fields: readonly string[], invalidMsg: string, incompleteMsg = invalidMsg): Record<string, unknown> {
  if (!value || typeof value !== "object" || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new TypeError(invalidMsg);
  const descriptors = Object.getOwnPropertyDescriptors(value), data: Record<string, unknown> = Object.create(null);
  for (const field of fields) {
    const d = descriptors[field];
    if (!d?.enumerable || !Object.hasOwn(d, "value")) throw new TypeError(incompleteMsg);
    data[field] = d.value;
  }
  return data;
}

export function bindReaderAbort(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal) {
  const abort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  return async () => { signal?.removeEventListener("abort", abort); await reader.cancel().catch(() => {}); reader.releaseLock(); };
}

export interface WorkflowResource { kind?: "draft" | "run"; resourceId: string; completed: number }
export class WorkflowError extends Error {
  constructor(message: string, public resourceId: string, public completed: number, cause: unknown, public resources?: WorkflowResource[]) {
    super(message, { cause }); this.name = "WorkflowError";
  }
}

interface Journal { open: boolean; records: Set<WorkflowResource>; parent?: Journal }
const scopes = new WeakMap<AgfsClient, Journal>();

export function openWorkflowScope(client: AgfsClient, parent: AgfsClient) {
  const journal: Journal = { open: true, records: new Set(), parent: scopes.get(parent) };
  scopes.set(client, journal);
  return {
    failure(cause: unknown): unknown {
      const resources = [...journal.records].map(r => ({ ...r }));
      if (!resources.length) return cause;
      if (cause instanceof WorkflowError && resources.length === 1 && resources[0].resourceId === cause.resourceId) return cause;
      return new WorkflowError("Operation stopped with incomplete workflows; inspect the confirmed resources before retrying", resources[0].resourceId, resources[0].completed, cause, resources);
    },
    close() { journal.open = false; journal.records.clear(); scopes.delete(client); },
  };
}

export function beginWorkflow(client: AgfsClient, kind: "draft" | "run", resourceId: string) {
  const record: WorkflowResource = { kind, resourceId, completed: 0 }, journals: Journal[] = [];
  for (let j = scopes.get(client); j; j = j.parent) if (j.open) { j.records.add(record); journals.push(j); }
  return {
    confirmed() { if (journals.some(j => j.open)) record.completed++; },
    succeeded() { for (const j of journals) j.records.delete(record); },
  };
}
