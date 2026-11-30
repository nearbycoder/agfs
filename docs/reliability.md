# AGFS reliability, recovery, and scale

## Recovery, retained artifacts, and backups

Operations & recovery (`/app/operations`) creates transactional folder or workspace snapshots (1–90 days retention, max 100 snapshots per namespace, 10,000 entries per snapshot). Browser-session restores archive live files, replace the folder atomically, and revoke old shares. Retained physical objects count toward storage once.

Runs pin inputs on start and outputs on completion (`retentionDays` defaults to 30, max 90). Download retained files via `GET /api/v1/platform/runs/:id/file?path=/file&kind=input|output`.

Portable workspace-content backups export a consistent snapshot plus SHA-256 checksums (excludes accounts/OAuth secrets):

```sh
# Requires a management token in AGFS_TOKEN
node scripts/backup.mjs export ./backup /reports
node scripts/backup.mjs verify ./backup
node scripts/backup.mjs restore ./backup /restored-reports
```

Restores verify all checksums first, write into an empty non-root folder with create-only preconditions, and re-verify downloaded files. For operator disaster recovery (all ordinary D1 tables + referenced/retained R2 objects, including secrets — keep directory `0700`), use `node scripts/service-backup.mjs export|verify PRIVATE_DIR`. Verification imports into SQLite, rebuilds FTS5 search, runs integrity/FK checks, and checks all blob hashes without touching production.

## API safeguards

- **Burst limits**: Per namespace/actor (60/min search, 300/min other classes), returning `429` with `Retry-After: 60` alongside daily UTC budgets.
- **Idempotency**: `Idempotency-Key` (8–128 printable chars) on `POST /api/v1/platform/runs`, `/platform/drafts`, `/shares`, `/fs/upload-intents`, and `/fs/resumable`. Bound to actor, permissions, workspace, method, route, and exact JSON body for 24h; replays return `Idempotency-Replayed: true`, mismatches return `409`.
- **Public share scanning**: Heuristically scans text files up to 1 MiB for private keys, common tokens, and assigned secrets (reporting types/line numbers only). Only browser sessions may approve a reviewed ETag; content changes revoke existing shares.
- **Credential rotation**: Rotating API tokens or webhooks preserves identity/scope with a 15-minute dual-valid overlap (webhooks emit both `v1` signatures); revocation or pause invalidates both immediately.

## Incremental sync, pagination, and SDK OAuth

`GET /api/v1/platform/changes?path=/reports` returns a checkpoint and ordered deltas (`since`/`through`, 30-day retention, `410` triggers full rescan). CLI sync caches checkpoints and transfers concurrently (default 3, range 1–8):

```sh
agfs sync ./reports /reports --concurrency 4 --dry-run
agfs sync ./reports /reports --resolve local|remote|both --file summary.txt
agfs sync-unlock ./reports
```

`both` preserves the remote copy as a sibling before writing locally. `sync-unlock` removes a same-host lock only after confirming its PID is dead. Search, runs, drafts, and snapshots paginate via `nextCursor` (`searchAll`/`search_all` and `pages` in the SDKs).

Node (`@agfs/sdk/oauth`) and Python (`agfs_sdk.oauth`) provide `OAuthSession` with loopback callbacks, PKCE S256, state/issuer/origin checks, refresh rotation, and private credential stores:

```ts
const session = await OAuthSession.login({
  onAuthorizationUrl: (url) => console.log("Open:", url),
  store: fileCredentialStore("/home/me/.config/agfs-sdk/credentials.json"),
});
const client = new AgfsClient({ token: session.token });
```

## MCP Client ID Metadata Documents (CIMD)

When `CIMD_EGRESS` is bound to `apps/cimd-egress` (digest-pinned Node on Cloudflare Containers, no public route, max 1 instance), Better Auth's CIMD plugin resolves DNS once, blocks special-use IPs, pins the address while preserving TLS hostname/SNI verification, disables redirects, and caps responses at 128 KiB / 10s / 4 concurrent requests. The Worker terminates the container after draining responses (30s idle fallback). Deploy via `pnpm --filter @agfs/cimd-egress run deploy`. Without `CIMD_EGRESS`, CIMD stays disabled and DCR remains available.

## Background jobs, operations, and reviews

D1 holds durable index jobs and webhook deliveries. Cloudflare Queues dispatches work promptly while the minute cron recovers missed sends and schedules retries; dead letters route to `agfs-background-dead`. Operations tracks 7-day per-class metrics, average latency, indexing backlog, failures, webhooks, expiring credentials, and in-app alerts (30-day resolved retention) with acknowledge/snooze, bounded reindex previews, upload abandonment, and terminal webhook cleanup.

Drafts support line diffs, comments, change requests, resubmission, and optional independent-review policies (authors cannot self-approve). Owners can list/revoke pending invitations, optionally email invitations via Resend (`RESEND_API_KEY`, `INVITE_FROM_EMAIL`), and transfer ownership to existing members (24h acceptance window; former owner becomes editor).

## Release automation

`CI` runs `pnpm audit --audit-level low`, `pnpm test`, `pnpm build`, `pnpm check`, Python unit tests, and `node scripts/integration.mjs` with commit-pinned Actions. `release.yml` packs via `scripts/release-packages.mjs` and publishes `@agfs/sdk` and `@agfs/cli` via `scripts/publish-package.mjs` using npm OIDC trusted publishing and public provenance.
