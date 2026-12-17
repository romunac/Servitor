# Servitor architecture

How the code fits together, for someone about to change it. The product view (goals, market, roadmap) is in the [product and architecture blueprint](docs/SERVITOR_PRODUCT_ARCHITECTURE_BLUEPRINT.md); operations are in [production operations](docs/production-operations.md).

## The parts

| Part | Where | What it does |
|---|---|---|
| Agent | `agent/` (Go) | Reads CPU and memory from `/proc` and temperatures from `hwmon` and thermal zones (`internal/collect`), and posts a batch every interval (`cmd/servitor-agent`). Keeps unsent batches in a bounded spool file during outages. Holds one per-agent credential, obtained once with a one-time enrollment token. |
| API | `services/api` (Node, TypeScript, Express 5) | Everything else: users and tenants, enrollment, telemetry ingest, alert policies and evaluation, incidents, notifications, data lifecycle, `/metrics`. Almost all routes are in `src/server.ts`. |
| Database | PostgreSQL 16, `services/api/src/migrations` | The only source of truth. Every tenant-owned row carries `tenant_id`. |
| Redis | | Only for readiness (`/ready`) today. |
| Dashboard | `services/dashboard` (React, Vite) | Sign-in, live fleet view, host history charts, incidents. Talks to the API under `/v1`. |
| Edge | `services/dashboard/Dockerfile`, `deploy/production/Caddyfile` | Caddy serves the dashboard, proxies `/v1` to the API and terminates TLS. |
| Landing page | `services/web` | An early static page. Not deployed. |

## Telemetry, from sample to notification

1. **Agent:** collects a batch (`hostId`, `batchId` UUID, `sequence`, up to `MAX_BATCH_SIZE` samples) and posts it to `POST /v1/telemetry` with its credential as a bearer token. A batch the API refuses as invalid (400, 413, 422) is dropped; on any other failure, such as a network error, a 5xx, a 429 or a credential problem, the agent spools the batch and resends it later.
2. **Ingest** (`server.ts`, `/v1/telemetry`): the credential is checked before the body is validated. The body is validated with zod (`makeBatchSchema`: metric names, units, ranges, timestamps within the accepted window). In one transaction the API records the batch in `metric_batches` (`ON CONFLICT (batch_id) DO NOTHING`, so a resent batch adds nothing), stores its samples and updates the host's `last_seen_at`. It answers `202`.
3. **Evaluation** (`evaluate.ts`): after the commit, `scheduleEvaluation(tenantId)` queues the tenant. At most one evaluation per tenant runs at a time, and at most `MAX_CONCURRENT_EVALUATIONS` overall. `evaluateTenant` checks every enabled policy against each host's recent samples (sustained duration, hysteresis) and opens, escalates or recovers incidents. A unique index allows one open incident per host and rule.
4. **Notification intents:** opening or escalating an incident records one `notification_intents` row per channel (email, web push) in the same transaction. Nothing is sent inside the evaluation.
5. **Dispatch** (`notify.ts`): the `Dispatcher` claims due intents with a lease (`locked_until`), sends to each recipient through the configured transports (SMTP, Web Push), records every attempt in `notification_attempts` and retries with backoff. Channels without configuration leave intents pending.

## Tenancy and security

- Tenant-scoped work runs in a transaction that first sets `app.tenant_id` (`set_config('app.tenant_id', id, true)`). Row-level security on the tenant tables limits rows to that tenant. RLS is defence in depth: handlers also check membership and role (`requireTenant`), and must not rely on RLS alone. The policies also allow access when `app.tenant_id` is unset, which jobs that span tenants use.
- Roles, from least to most: `read_only_manager`, `analyst`, `tenant_admin` (`auth.ts`).
- Users sign in with a password (scrypt) and get a 15-minute JWT and a rotating refresh token. Agents never hold user tokens: each has its own revocable credential, stored only as a SHA-256 hash.
- Secrets never go on a command line, in a log line or in an audit entry. In production they are read from `*_FILE` paths.

## Background work inside the API

- **Evaluation** after ingest (above).
- **Notification dispatch** on an interval and when an evaluation opens an incident.
- **Lifecycle jobs** (`lifecycle.ts`): retention and due tenant deletions, every 6 hours by default, guarded by a PostgreSQL advisory lock so only one instance runs them. They are dry runs until `RETENTION_ENFORCEMENT_ENABLED=true`.
- The same jobs can be run by hand: `npm run jobs -- dispatch | retention | deletions | purge-tenant` (`jobs.ts`).

## Database migrations

Plain SQL files in `services/api/src/migrations`, applied in order by `npm run migrate` (`migrate.ts`) and, in production, by the one-shot `migrate` service before the API starts. They are additive and idempotent (`IF NOT EXISTS`, `DROP ... IF EXISTS` before re-creating a policy), because an application rollback runs the previous code against the newer schema. There are no down-migrations.

The list of migration files is written out in several places, so a new migration must be added to each: `src/migrate.ts`, `src/testkit.ts`, `src/server.test.ts`, `src/dashboard.test.ts`, `scripts/alert-e2e-evidence.ts` and `scripts/verify-postgres-restore.sh` (repository root).

## Where to change things

- **A new API route:** `server.ts`. Validate input with zod before any database work; call `requireTenant` with the lowest role that may use it; run tenant work in a transaction that sets `app.tenant_id`; write an audit entry for changes. Add an integration test in `server.test.ts` or `dashboard.test.ts`.
- **A new metric:** the agent collector, `METRIC_RULES` and the metric enums in `server.ts`, the `CHECK` constraints in a new migration, and the dashboard's metric labels.
- **A new notification channel:** a `Transport` in `notify.ts`, its configuration in `transportsFromEnv`, and the `channel` constraint in a migration.
- **Agent behaviour:** keep it to the standard library, read only `/proc` and `/sys`, and keep the spool bounded.

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to run the tests and open a pull request.
