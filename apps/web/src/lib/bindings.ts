import { env } from "cloudflare:workers";

type RateLimiter = { limit(options: { key: string }): Promise<{ success: boolean }> };
export interface AppBindings {
  APP_URL: string; PREVIEW_URL: string; PREVIEW_SIGNING_SECRET: string; BETTER_AUTH_SECRET: string;
  GITHUB_CLIENT_ID: string; GITHUB_CLIENT_SECRET: string; PAID_PLAN_EMAILS?: string;
  RESEND_API_KEY?: string; INVITE_FROM_EMAIL?: string;
  R2_ACCESS_KEY_ID: string; R2_ACCOUNT_ID: string; R2_BUCKET_NAME: string; R2_SECRET_ACCESS_KEY: string;
  AUTH_RATE_LIMITER: RateLimiter; OP_RATE_LIMITER: RateLimiter; SEARCH_RATE_LIMITER: RateLimiter;
  BACKGROUND_QUEUE?: Queue & { sendBatch(messages: Array<{ body: unknown }>): Promise<unknown> };
  CIMD_EGRESS?: { fetch(input: string, init?: RequestInit): Promise<Response> };
  DB: D1Database;
  FILES_BUCKET: R2Bucket & {
    delete(keys: string[]): Promise<void>;
    get(key: string, options: { range: { offset: number; length: number }; onlyIf: { etagMatches: string } }): Promise<R2Object | Omit<R2Object, "body" | "text"> | null>;
  };
}

type ResourceBindingKey = "DB" | "FILES_BUCKET" | "AUTH_RATE_LIMITER" | "OP_RATE_LIMITER" | "SEARCH_RATE_LIMITER" | "BACKGROUND_QUEUE" | "CIMD_EGRESS";
type StringBindingKey = Exclude<keyof AppBindings, ResourceBindingKey>;

export const getBindings = (): Partial<AppBindings> => env as Partial<AppBindings>;

export function requireStringBindings<const Keys extends readonly StringBindingKey[]>(...keys: Keys): Pick<AppBindings, Keys[number]> {
  const b = getBindings();
  let missing: string[] | undefined;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (typeof b[k] !== "string" || !b[k]) (missing ??= []).push(k);
  }
  if (missing) throw new Error(`Missing Cloudflare binding(s): ${missing.join(", ")}. For local dev, create apps/web/.dev.vars with these values.`);
  return b as Pick<AppBindings, Keys[number]>;
}

export function requireResourceBindings<const Keys extends readonly ResourceBindingKey[]>(...keys: Keys): Pick<AppBindings, Keys[number]> {
  const b = getBindings();
  let missing: string[] | undefined;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!b[k]) (missing ??= []).push(k);
  }
  if (missing) throw new Error(`Missing Cloudflare resource binding(s): ${missing.join(", ")}.`);
  return b as Pick<AppBindings, Keys[number]>;
}
