# Servitor

**Lightweight infrastructure observability and thermal protection for small and medium-sized businesses.**

Servitor is designed for teams that depend on on-premise and hybrid servers but do not have a dedicated 24/7 infrastructure team. Its local agent collects thermal and resource signals, buffers data during network interruptions, and sends telemetry to a focused control plane so teams can spot risk and respond before a server outage.

> **Status:** this repository now contains an MVP engineering foundation for Linux telemetry collection and API ingestion. The product goals below are targets; the full SaaS experience is not yet implemented.

## Product goals

- **Low-overhead collection:** target under 1% average CPU and 50 MB resident memory across supported host classes.
- **Fast thermal warning:** target alert dispatch under five seconds after a qualifying sample when host connectivity and the delivery path are healthy.
- **Actionable operations:** bring temperature, CPU, RAM, heartbeat, and incident response into one fleet view.
- **SME-friendly deployment:** use a lightweight Linux agent with outbound telemetry and an understandable operational workflow.

These figures are engineering goals, not validated service guarantees. Sensor availability and safe thermal thresholds vary by hardware.

## MVP foundation in this repository

| Component | Current foundation |
|---|---|
| Linux agent | Go prototype sampling CPU and memory from `/proc`, temperature from supported `hwmon` and thermal-zone files, and keeping a bounded offline spool. |
| Ingestion API | Node.js, TypeScript, and Express endpoints for health/readiness and authenticated telemetry batches. Payloads are validated and batch IDs make retries idempotent. Per-agent enrollment and revocable credentials, user authentication (short-lived JWT + rotating refresh tokens), and tenant RBAC (tenant_admin / analyst / read_only_manager) are implemented; see `docs/issue-7-identity-design.md`. |
| Persistence | PostgreSQL migration for tenant, host, sample, batch, incident, and audit entities. Telemetry batches and samples are persisted transactionally. |
| Runtime dependencies | Docker Compose configuration for local PostgreSQL and Redis. Redis is currently used for readiness checks; queue-based alert processing is future work. |

### Implemented versus planned

**Present in the starter code:** a Linux collection prototype; payload validation; PostgreSQL persistence; batch deduplication; and local database/cache configuration. Per-agent enrollment with single-use 15-minute enrollment tokens, revocable/rotatable per-agent credentials, user authentication and tenant RBAC, and tenant-scoped host reads are implemented (issue #7, merged as PR #11). Tenant-scoped fleet and host views with health states (healthy / stale / offline / sensor missing), versioned warning/critical alert policies with sustained-duration, hysteresis and recovery, asynchronous rule evaluation with incident deduplication, the incident workflow (acknowledge, assign, notes, severity, resolve), append-only audit history, notification intents with recorded delivery attempts, an SSE live fleet stream, and a CSV fleet export are implemented (issue #8, branch `issue-8-dashboard`). Alerts are an operational aid, not guaranteed hardware protection; email/Web Push delivery is not implemented yet — notification intents are recorded with attempts marked `skipped`. The shared `AGENT_TOKEN` is now accepted only when `NODE_ENV=development` and `ALLOW_DEV_SHARED_TOKEN=true`, and only for the local-development tenant.

**Still to build:** email/Web Push delivery; dashboard UI and WebSocket streaming (the API for fleet views, SSE live stream, and CSV export is implemented in issue #8); PDF reporting; and production TLS, retention, backups, monitoring, and service objectives.

The `<1% CPU`, `<50 MB RAM`, and `<5 second alert` figures must be benchmarked before they are presented as measured performance. The current starter does not send alerts and must not be represented as providing automatic hardware protection.

## Quick start (development)

Requirements: Node.js 20+, npm, Go 1.22+, and Docker Compose v2.

1. Start the local PostgreSQL and Redis dependencies from the repository root:

   ```sh
   docker compose -f deploy/compose.yaml up -d
   ```

2. Copy `services/api/.env.example` to `services/api/.env`. Set a long random `JWT_SECRET`, and a long random development `AGENT_TOKEN` only if you need the dev fallback (`ALLOW_DEV_SHARED_TOKEN=true`). Keep this file private; it is ignored by Git.

3. Install and start the API:

   ```sh
   cd services/api
   npm install
   npm run migrate
   npm run dev
   ```

   The API listens on port 8080. `GET /health` checks process health; `GET /ready` checks PostgreSQL and Redis; `POST /v1/telemetry` accepts authenticated batches.

4. In another terminal, build and run the Linux agent from the repository root. First create a tenant admin and an enrollment token (see `docs/issue-7-identity-design.md` for the endpoints), then enrol the agent once:

   ```sh
   cd agent
   go build -o servitor-agent ./cmd/servitor-agent
   SERVITOR_ENROLL_TOKEN=<one-time-enrollment-token> ./servitor-agent --api http://localhost:8080 --host-id <host-uuid>
   ```

Secrets are never passed as command-line arguments, because any local user can read them with `ps`. Give the enrollment token in `SERVITOR_ENROLL_TOKEN` or a file named by `--enroll-token-file`. The agent stores the returned per-agent credential in `./data/agent-credential` (0600, in a 0700 directory) and reuses it; it refuses a credential file that other users can read. A development token (`SERVITOR_AGENT_TOKEN` or `--token-file`) remains only as a development fallback, accepted by the API only with `ALLOW_DEV_SHARED_TOKEN=true`. Replace `<host-uuid>` with a UUID. HTTP on localhost is for local development only. Put the API behind TLS before any non-local use.

## Repository map

- [Servitor product website](services/web/README.md) — static, dependency-free landing page for the product vision and MVP status.
- [Product and architecture blueprint](docs/SERVITOR_PRODUCT_ARCHITECTURE_BLUEPRINT.md)
- [Linux host preparation guide](Servitor_Linux_Host_Guide.md)
- [Agent entry point](agent/cmd/servitor-agent/main.go) and [Linux collectors](agent/internal/collect/collect_linux.go)
- [API service](services/api/src/server.ts), [database migration](services/api/src/migrations/001_initial.sql), and [local environment template](services/api/.env.example)
- [Local PostgreSQL and Redis services](deploy/compose.yaml)
- [PostgreSQL backup, restore, and verification procedure](docs/postgres-backup-restore.md)
- [Agent benchmark baseline and measurement procedure](docs/agent-benchmark-baseline.md)
- [Supported host and sensor matrix](docs/supported-hosts.md)
- [Agent release, install, update, and rollback](docs/agent-release.md)
- The original [Ubuntu Server project PDF](Projeto%20Ubuntu%20Server.pdf) is retained as historical source material; the Servitor blueprint is the current product direction.

## CI and release evidence

GitHub Actions is configured to run the API typecheck/build and PostgreSQL-backed test suite, Go formatting/vet/tests, and Linux amd64/arm64 builds on pull requests and pushes to `main`. Dependency review, npm audit, Go vulnerability checks, and source secret scanning are included. Local equivalents are the commands in `services/api/package.json` and, from `agent`, `gofmt -w cmd/servitor-agent/*.go internal/collect/*.go`, `go vet ./...`, and `go test ./...`. The first workflow result is pending.

Pushing a `v*` tag builds versioned Linux agent packages, checksums, and provenance attestations. The supported-host matrix distinguishes CI build evidence from physical-host validation. No representative hardware benchmark or provider-delivered alert evidence is currently recorded; an API integration test covers telemetry-to-incident processing and asserts notification attempts remain `skipped` until a delivery channel is implemented.

## Validation status

Issue #7 was built and tested on branch `issue-7-identity-tenancy`: `tsc --noEmit` passes, `npm test` passes (10 tests: auth unit tests plus integration tests against a real PostgreSQL 16 database covering enrollment, replay/expiry/host mismatch, telemetry auth, rotation, revocation, RBAC and cross-tenant denial), `go vet` and `go test ./...` pass, and a live smoke test of the API (register, enrollment, enrolment, telemetry, dev-token rejection, host listing) passed. Go, PostgreSQL and Redis were installed in the verification environment for this; Docker was not used.

Issue #8 was built and tested on branch `issue-8-dashboard` (base: main `c1ed9f81`, PR #11 merged): `tsc --noEmit` passes, `npm test` passes (18 tests: the 10 from issue #7 plus 8 dashboard tests against a real PostgreSQL 16 database covering fleet/health states, policy validation and versioning, evaluation open/dedup/escalate/de-escalate/recover with hysteresis, sustained-duration gating, notification intent dedup, the incident workflow, audit append-only enforcement, CSV export, and SSE auth), `go vet`, `go test ./...` and `go build` pass, and a live smoke test of the API (register, policy create, telemetry 202 with auto-evaluation opening an incident, fleet view, incident acknowledge/resolve) passed.

## Security boundary

Per-agent credentials, enrollment, user authentication and RBAC are now implemented (issue #7): telemetry requires a per-agent credential bound to one host and tenant, enrollment tokens are single-use and short-lived, credentials can be rotated and revoked immediately, and user endpoints enforce tenant membership and least-privilege roles. The shared `AGENT_TOKEN` is accepted only in development with `ALLOW_DEV_SHARED_TOKEN=true`, and only for the local-development tenant. Still to do before customer use: configure TLS, and establish retention and backup controls. Never commit real credentials or expose the development API directly to the internet.

## Roadmap

The v2 direction includes explainable predictive thermal anomaly detection, customer-approved remediation hooks, and read-only discovery of container and cloud context. These are future capabilities, not part of the current MVP code.
