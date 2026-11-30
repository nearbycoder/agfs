![AGFS screenshot](./readme.png)

# agfs.dev

AgentFilesystem is a Cloudflare-native file manager for humans and agents.

## Workspace

- `apps/web`: TanStack Start app and stateless MCP endpoint on Cloudflare Workers
- `apps/preview`: isolated preview Worker at `preview.agfs.dev`
- `apps/cimd-egress`: optional Cloudflare Container egress for MCP Client ID Metadata Documents
- `packages/contracts`: shared Zod API contracts
- `packages/db`: Drizzle schema, helpers, and SQL migrations
- `packages/sdk` / `packages/python-sdk`: official TypeScript (`@agfs/sdk`) and Python (`agfs-sdk`) SDKs
- `packages/cli`: Node CLI (`@agfs/cli`) for login, sync, and filesystem management

## Local setup

1. Install dependencies: `pnpm install`
2. Configure Worker secrets in `apps/web/.dev.vars` (from `.env.example` / `apps/web/.dev.vars.example`):
   - `BETTER_AUTH_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
   - `PREVIEW_SIGNING_SECRET`: random 32-byte secret shared only by `apps/web` and `apps/preview`
   - Optional: `PAID_PLAN_EMAILS` (comma-delimited emails granted the paid plan), `RESEND_API_KEY`, `INVITE_FROM_EMAIL`
   - Non-secret vars (`APP_URL`, `PREVIEW_URL`, `R2_BUCKET_NAME`) are configured in `wrangler.jsonc`
3. Generate Cloudflare types: `pnpm --filter @agfs/web cf-typegen`
4. Start dev server (auto-applies local D1 migrations): `pnpm dev`

## Core behavior

- **Transfers**: Resumable R2 multipart uploads in 8 MiB chunks (up to 20 GB per file, subject to quota). Re-selecting the same file or repeating the CLI upload within 24 hours resumes with part rehashing. Single-request uploads are capped at 100 MB.
- **Recovery & previews**: Deletions move to trash and overwrites retain prior versions for 30 days. Retained objects count toward storage once. Shared downloads are forced attachments; private previews use short-lived signed URLs on `apps/preview` with no auth or DB binding.
- **Retention & tokens**: Hourly cleanup expires abandoned uploads, retained files, and unused device codes. Activity is retained for 90 days. API tokens expire in 30 days by default (max 90), with `read`, `write`, `delete`, `share`, and `manage` permissions and a literal folder boundary.

## Stateless MCP & CLI

Connect an HTTP MCP client to `https://agfs.dev/mcp` using an `Authorization: Bearer <AGFS_TOKEN>` header (created at `/app/tokens`) or OAuth 2.1 browser flow. The official TypeScript SDK v2 `createMcpHandler` serves MCP **2026-07-28** and legacy stateless Streamable HTTP without session affinity. `fs_read` is capped at 1 MiB and `fs_write` at 8,192 characters; use the multipart HTTP API for larger binary transfers.

```json
{
  "mcpServers": {
    "agfs": {
      "url": "https://agfs.dev/mcp",
      "headers": { "Authorization": "Bearer ${AGFS_TOKEN}" }
    }
  }
}
```

```bash
agfs tokens create reader --path /project --permissions read --ttl 7d
agfs upload ./artifact.zip /project/artifact.zip  # repeat to resume
agfs download /project ./project --concurrency 4
agfs versions /project/artifact.zip
agfs trash /project
agfs restore <recovery-id> /project/restored.zip
agfs preview /project/log.txt
agfs activity
```

Build the CLI locally with `pnpm --filter @agfs/cli build` and run `node packages/cli/dist/index.js`.

## Commands

- `pnpm dev`: start the TanStack Start app locally
- `pnpm d1:migrate:local` / `pnpm d1:migrate:remote`: apply D1 migrations locally or to production
- `pnpm r2:cors`: apply the production R2 CORS policy
- `pnpm deploy:production`: test, build, and deploy the production Worker to `agfs.dev`
- `pnpm test` / `pnpm build` / `pnpm check`: run unit tests, workspace builds, and TypeScript checks
- `pnpm security:check`: audit dependencies, test, build, and typecheck
- `pnpm build && node scripts/integration.mjs`: run full local Workers, D1, R2, Queue, MCP, OAuth, SDK, CLI, and security integration tests against disposable state

## Cloudflare production deploy

Resources: D1 database `agfs-db` (`DB`, ID `e40aac3b-5468-468c-b110-ac6a6ca4cece`) and R2 bucket `agfs-files` (`FILES_BUCKET`).

1. Configure GitHub OAuth app (`https://agfs.dev`, callback `https://agfs.dev/api/auth/callback/github`).
2. Set production secrets (`BETTER_AUTH_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and matching `PREVIEW_SIGNING_SECRET` on both `apps/web --env production` and `apps/preview`):
   ```bash
   pnpm --filter @agfs/web exec wrangler secret put BETTER_AUTH_SECRET --env production
   pnpm --filter @agfs/web exec wrangler secret put GITHUB_CLIENT_ID --env production
   pnpm --filter @agfs/web exec wrangler secret put GITHUB_CLIENT_SECRET --env production
   pnpm --dir apps/web exec wrangler secret put PREVIEW_SIGNING_SECRET --env production
   pnpm --dir apps/preview exec wrangler secret put PREVIEW_SIGNING_SECRET
   ```
3. Apply CORS and migrations, deploy preview Worker, then deploy app:
   ```bash
   pnpm r2:cors
   pnpm d1:migrate:remote
   pnpm --dir apps/preview run deploy
   pnpm deploy:production
   ```
4. Smoke check: sign in at `https://agfs.dev`, upload and share a file, and run `AGFS_BASE_URL=https://agfs.dev agfs whoami`.

For Cloudflare Git deploys on `main`: Worker `agfs-dev-production`, build command `pnpm --dir apps/web run build:production`, deploy command `pnpm --dir apps/web exec wrangler deploy --env production` (non-production preview: `pnpm --dir apps/web exec wrangler versions upload --env production`).

## Documentation

- [Collaborative agent platform](docs/platform.md): search, tags, OAuth 2.1 for MCP, shared workspaces, conditional writes, signed webhooks, runs, drafts, CLI sync/watch, SDKs, and budgets
- [Reliability, recovery, and scale](docs/reliability.md): snapshots, portable & service backups, rate limits, idempotency, secret scanning, rotation, incremental sync, SDK OAuth, CIMD, queues, operations, and release automation
- [Browser workspace tools](docs/browser-tools.md): favorites, saved searches, notes, collections, storage insights, duplicates, text/CSV/JSON tools, batch rename, and folder upload
- [Agent workbench](docs/agent-workbench.md): context packs, chunking, prompt rendering, lossless JSON/CSV transforms, glob tester, local webhook verification, and run reports
