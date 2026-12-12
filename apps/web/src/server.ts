import { waitUntil } from "cloudflare:workers";
import { z } from "zod";
import { createStartHandler, defaultStreamHandler } from "@tanstack/react-start/server";
import { createServerEntry } from "@tanstack/react-start/server-entry";
import { getBindings } from "./lib/bindings";
import { cacheParsedJson, errorResponse, handleRouteError, isJsonRequest, parseJson, requireSameOriginMutation, securityPathname } from "./lib/http";
import { requestContext } from "./lib/http";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const handler = createStartHandler(defaultStreamHandler);

const app = createServerEntry({
  async fetch(request, ...args) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    let securityPath = pathname.toLowerCase();
    const bindings = getBindings();
    let response: Response;
    try {
      securityPath = securityPathname(request);
      if (securityPath.startsWith("/api/v1/") || securityPath === "/mcp") {
        requireSameOriginMutation(request, bindings.APP_URL!);
        if (!SAFE_METHODS.has(request.method) && isJsonRequest(request)) {
          const body = await parseJson(request, z.unknown());
          if (securityPath === "/mcp") {
            request = new Request(request, { body: JSON.stringify(body) });
            cacheParsedJson(request, body);
          }
        }
      }
      if (securityPath.startsWith("/api/v1/device/") || securityPath.startsWith("/api/auth/")) {
        const limiter = bindings.AUTH_RATE_LIMITER;
        if (!limiter) throw errorResponse(503, "Authentication temporarily unavailable");
        const { success } = await limiter.limit({ key: `agfs:auth:${request.headers.get("cf-connecting-ip") ?? "local"}` });
        if (!success) throw new Response("Too many requests", { status: 429, headers: { "retry-after": "60" } });
      }
      if (securityPath === "/api/auth/oauth2/consent")
        throw errorResponse(400, "Approve connections through the AGFS consent page");
      response = await (await import("./lib/idempotency")).idempotent(request, async (req) =>
        pathname.startsWith("/.well-known/")
          ? (await import("./lib/auth")).auth.handler(req)
          : (await (await import("./lib/platform-api")).platformApi(req)) ??
            (securityPath === "/mcp"
              ? await (await import("./lib/mcp")).serveMcp(req, (nested) => fetchRequest(nested, ...args))
              : (await (await import("./lib/api-v1")).apiV1(req)) ?? (await handler(req, ...args))),
      );
    } catch (error) {
      response = handleRouteError(error);
    }
    return withSecurityHeaders(url.protocol === "https:", response, securityPath);
  },
});

function withSecurityHeaders(isHttps: boolean, response: Response, securityPath: string) {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "no-referrer");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  if (isHttps) headers.set("strict-transport-security", "max-age=31536000");
  if (securityPath === "/mcp" || securityPath.startsWith("/api/") || securityPath.startsWith("/s/") || securityPath.startsWith("/app"))
    headers.set("cache-control", "private, no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function fetchRequest(
  request: Request,
  ...args: Parameters<typeof app.fetch> extends [Request, ...infer Rest] ? Rest : never
) {
  const url = new URL(request.url);
  try {
    decodeURIComponent(url.pathname);
  } catch {
    return withSecurityHeaders(url.protocol === "https:", errorResponse(400, "Invalid request path"), url.pathname.toLowerCase());
  }
  return requestContext.run({ verifiedOAuth: requestContext.getStore()?.verifiedOAuth }, async () => {
    const started = Date.now();
    const response = await app.fetch(request, ...args);
    const context = requestContext.getStore();
    if (response.ok && context?.auth && context.action) {
      try {
        await (await import("./lib/platform-api")).recordActivity(context.auth, context.action, context.path);
      } catch (error) {
        console.error("Activity recording failed", error);
      }
    }
    waitUntil(
      (async () => {
        if (context?.auth) {
          try {
            await (await import("./lib/operations")).recordMetric(context.auth, url.pathname, response.status, Date.now() - started);
          } catch {
            console.error("Metric recording failed");
          }
        }
        if (response.ok && context?.action && context.auth) {
          try {
            await (await import("./lib/background")).dispatchBackground(context.auth.user.id);
          } catch {
            console.error("Background dispatch deferred to cron");
          }
        }
      })(),
    );
    return response;
  });
}

export default {
  fetch: fetchRequest,
  async queue(batch: MessageBatch<{ id: string; kind: string }>) {
    await (await import("./lib/background")).consumeBackground(batch);
  },
  scheduled(controller: { scheduledTime: number; cron?: string }, _env: unknown, context: { waitUntil(promise: Promise<unknown>): void }) {
    context.waitUntil(
      (async () => {
        if (getBindings().BACKGROUND_QUEUE) await (await import("./lib/background")).dispatchBackground();
        else {
          await (await import("./lib/search")).indexFiles(30);
          await (await import("./lib/webhooks")).deliverWebhooks();
        }
        await (await import("./lib/operations")).evaluateHealth();
        await (await import("./lib/background")).cleanupExpired(
          controller.cron === "17 * * * *" || new Date(controller.scheduledTime).getUTCMinutes() === 17,
        );
      })(),
    );
  },
};
