# AGFS collaborative agent platform

All `/api/v1/platform/*` routes require a browser session or scoped token and enforce the selected namespace and literal folder boundary. Web controls live under `/app`.

## 1. Search and tags

`GET /api/v1/platform/search?q=release&path=/reports&type=text/plain&tag=approved` performs lexical search over filenames and indexed UTF-8 text (up to 1 MiB per file), paginating 50 results at a time via `nextCursor`. Filenames match immediately; text content is indexed asynchronously via queues and a minute cron fallback. `PUT /api/v1/platform/tags` sets `{path, tags}` (up to 20 unique tags, 40 characters each).

## 2. Browser OAuth for MCP

Connect OAuth-capable MCP clients to `https://agfs.dev/mcp`. Discovery lives at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server/api/auth`. OAuth 2.1 uses PKCE S256, explicit resource binding, signed consent parameters, refresh tokens, and Dynamic Client Registration (`application_type: native` for loopback HTTP redirects).

Approvals select workspace, folder, and `read`/`write`/`delete`/`share` scopes (never `manage`), creating 30-day grants manageable under Tokens and Agent budgets. Membership and roles are verified per request. Both MCP 2026-07-28 and legacy Streamable HTTP are supported alongside API tokens.

## 3. Shared workspaces

Create up to 10 workspaces per creator in Workspaces. Roles: `owner` (manages members, tokens, budgets, webhooks; original owner cannot be removed/demoted), `editor` (`read`/`write`/`delete`/`share`), `viewer` (`read`). Invitations are email-bound, single-use 7-day links. Tokens are bound to a single namespace; `X-AGFS-Workspace` cannot cross namespaces.

## 4. Conditional writes

Upload intents and resumable uploads accept `ifMatch`: omit for unconditional overwrite, `null` for create-only, or an ETag to replace that exact version atomically (409 on conflict). Downloads support `If-Match` (412 on mismatch); single-file deletions accept `ifMatch` (409 on stale version).

## 5. Signed webhooks

Owners configure public HTTPS endpoints scoped to a folder and event list (`*` for all). Events enqueue transactionally with activity logs and deliver at least once (8 attempts, exponential backoff, 10s timeout, no redirects, public-only egress). Verify `X-AGFS-Signature: v1=<hex>` using constant-time HMAC-SHA256 over `${X-AGFS-Timestamp}.${rawBody}`, rejecting timestamps older than 5 minutes and deduplicating `X-AGFS-Event-ID`.

## 6. Agent runs

Start a run with a name, output folder, up to 50 input paths, and string metadata; completing it captures an immutable provenance manifest of inputs and up to 200 output artifacts (paths, sizes, ETags, available R2 SHA-256 checksums, actor, token, metadata, timestamps).

## 7. Draft change sets

Create a draft under a folder with up to 30 text-file writes (8,192 chars each) or deletions (existing text up to 64 KiB reviewable in diffs). Approved drafts are immutable; applying rechecks all base versions and commits atomically (any conflict aborts the whole apply). Destination folders must exist before apply.

## 8. CLI sync and watch

```sh
agfs sync ./reports /reports --dry-run
agfs sync ./reports /reports
agfs watch ./reports /reports --interval 5
agfs sync ./reports /reports --delete
```

Sync is bidirectional using local SHA-256 and remote ETags (not timestamps). Conflicts halt before modifying files. `--delete` propagates tracked deletions; empty directories are skipped. `.agfsignore` supports `*`, `**`, `?`, directory patterns, and comments (no negation); `.git`, `node_modules`, `.env*`, and `.agfs-*` are always ignored and symlinks/special files are refused. `.agfs-sync.json` tracks state and `.agfs-sync.lock` prevents concurrent runs. `watch` polls (min 2s) and stops on conflicts or errors.

## 9. Official SDKs

TypeScript (`packages/sdk`, `@agfs/sdk`) and Python (`packages/python-sdk`, `agfs-sdk`) provide authenticated requests, conditional writes, paginated search, safe retries, bounded-memory resumable uploads, runs, drafts, and browser OAuth.

## 10. Budgets and pause controls

Owners can set per-agent storage, daily UTC upload bytes (including abandoned reservations), and daily UTC operation limits (blank = unlimited, `0` = blocked), plus pause agents immediately. Workspace owners can lower workspace storage limits and pause writes/deletes/shares while keeping reads available.

## Verification

Run `pnpm test`, `pnpm build`, `pnpm check`, Python unit tests (`PYTHONPATH=packages/python-sdk python -m unittest discover -s packages/python-sdk/tests`), and `node scripts/integration.mjs` (which uses isolated disposable local D1/R2 state and never touches production).
