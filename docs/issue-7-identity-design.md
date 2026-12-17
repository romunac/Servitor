# Issue #7 — Identity and tenancy design

Status: implemented and merged to `main` (PR #11). This is the design record from 2026-12-06; since then the agent's `--enroll-token` and `--token` flags were removed, because command-line secrets are visible to every local user: use `SERVITOR_ENROLL_TOKEN` or `--enroll-token-file`, and `SERVITOR_AGENT_TOKEN` or `--token-file`. See "Implementation status" below. Do not treat this as production-ready — TLS and retention/backup controls remain open.

## Implementation status (2026-12-06)

Implemented on branch `issue-7-identity-tenancy`, later merged to `main` as PR #11:
- Migration `002_identity.sql`: `enrollment_tokens`, `agent_credentials`, `users`, `tenant_memberships`, `refresh_tokens`, plus forced row-level security on `hosts`, `metric_samples`, `incidents`, `enrollment_tokens`, and `agent_credentials`, keyed to a per-request `app.tenant_id` (application checks remain the primary enforcement; RLS is defence in depth).
- `services/api/src/auth.ts` (new) and `services/api/src/server.ts`: enrollment (`POST /v1/admin/enrollments`, `POST /v1/agents/enroll`), per-agent telemetry auth, credential rotation and revocation, user register/login/refresh/logout, tenant RBAC, and tenant-scoped host reads (`GET /v1/tenants/:tenantId/hosts`). Shared `AGENT_TOKEN` only in development with `ALLOW_DEV_SHARED_TOKEN=true`.
- Agent: `--enroll-token` and `--credential-file` (0600); `--token` kept only as the development fallback.
- Tests: `services/api/src/auth.test.ts` and `src/server.test.ts` (10 tests, all passing, against a real PostgreSQL 16 database), plus Go tests in `agent/cmd/servitor-agent/main_test.go` (`go test ./...` and `go vet` pass, `tsc --noEmit` passes). A live smoke test of the running API also passed.

Deviations from this design, decided to avoid adding new dependencies without review:
- Passwords use scrypt (`node:crypto`) instead of bcrypt; JWTs are HS256 implemented with `node:crypto` HMAC instead of a JWT library. No new npm or Go dependencies were added.
- RLS policies need an explicit `WITH CHECK` clause (a `USING`-only policy blocks inserts) and `COALESCE(current_setting('app.tenant_id', true), '')`, because `current_setting` returns NULL, not `''`, when the setting is unset. Both are in migration 002.
- `POST /v1/auth/register` is bootstrap-only: the first user becomes `tenant_admin` of a new tenant; afterwards a `tenant_admin` adds users via `POST /v1/admin/users` (or the register endpoint with an admin token).

Still open (not part of this issue): TLS, retention/backup controls, threshold evaluation, alert delivery, dashboard, and the rest of the issue #8–#10 roadmap.

## Current state (main, commit e75c31a)

- `services/api/src/server.ts`: one shared `AGENT_TOKEN` (SHA-256 compared, timing-safe). Any bearer with that token can post telemetry for any `hostId`.
- Telemetry upserts hosts into the fixed tenant `00000000-0000-4000-8000-000000000001` ("Local development") and writes samples under that tenant, regardless of caller.
- No user authentication, no tenant memberships, no RBAC. `tenants`, `hosts`, `metric_batches`, `metric_samples`, `incidents`, `audit_events` exist in `services/api/src/migrations/001_initial.sql`, but there is no per-agent credential, enrollment, or tenant-authorization table.
- Agent (`agent/cmd/servitor-agent/main.go`): `--token` is a bearer sent on every telemetry POST; `--host-id` is caller-supplied, not verified against the credential. Spool file holds the same bearer token in payloads only as a header at send time.
- Blueprint `docs/SERVITOR_PRODUCT_ARCHITECTURE_BLUEPRINT.md` §2.5 already specifies the target: tenant-scoped RBAC (IT Manager read-only, Support Analyst incident/threshold work, Tenant Admin membership/enrollment), short-lived JWTs, per-agent revocable device credentials, single-use short-lived enrollment tokens, tenant scoping on every API/data path, and PostgreSQL row-level security as defence in depth.

## Threats this issue must close

1. One leaked shared token impersonates every agent and can inject telemetry for any host/tenant.
2. A caller can claim any `hostId` and pollute another tenant/host history.
3. No user identity, so no accountability for who enrolled an agent, changed a threshold, or acknowledged an incident.
4. No tenant isolation in queries — a future dashboard/API read could leak cross-tenant data if it trusts caller-supplied IDs.

Out of scope (v2): predictive analytics, automated remediation hooks, environment discovery.

## Data model (proposed migration 002)

Additive tables, no changes to existing rows except removing the fixed-tenant insert in `server.ts`:

- `enrollment_tokens(id uuid PK, tenant_id FK, host_id uuid NULL, token_hash text NOT NULL, expires_at timestamptz NOT NULL, used_at timestamptz NULL, created_by uuid NULL, created_at timestamptz)` — single-use, short-lived (15 minutes), `token_hash` is SHA-256 of the presented token, never the token itself.
- `agent_credentials(id uuid PK, tenant_id FK, host_id FK, credential_hash text NOT NULL, created_at, expires_at NULL, rotated_from uuid NULL, revoked_at timestamptz NULL, last_used_at NULL)` — one row per agent credential; a host may have at most one active credential at a time (partial unique index on active rows).
- `users(id uuid PK, email text UNIQUE, password_hash text NOT NULL, created_at)` — bcrypt hashes only, never plaintext.
- `tenant_memberships(tenant_id FK, user_id FK, role text CHECK (role IN (tenant_admin,analyst,read_only_manager)), created_at, PK(tenant_id, user_id))`.
- Extend `audit_events` use (already exists): log enrollment creation/use, credential rotation/revocation, login, role changes, and cross-tenant denials, with `actor_id`, `tenant_id`, and no secrets in `details`.
- Defence in depth: PostgreSQL row-level security policies on `hosts`, `metric_samples`, `incidents`, and the new tables, keyed to a session `app.tenant_id` set by the API per request, plus application-level checks (RLS must never be the only check).

## Enrollment and agent auth (proposed)

1. A Tenant Admin (authenticated user, see below) creates an enrollment token for a tenant and a specific `hostId`, via `POST /v1/admin/enrollments`. Response returns the token once only.
2. Agent enrols once: `POST /v1/agents/enroll` with the enrollment token and its `hostId`. Server verifies token hash, expiry, unused, and tenant/host match; marks it used atomically (`used_at`, single UPDATE … WHERE used_at IS NULL); creates the host (if new, in that tenant) and an `agent_credentials` row, returning a long-lived (revocable) per-agent credential once only.
3. Telemetry: `POST /v1/telemetry` accepts only a per-agent credential. Server hashes the bearer, looks up the active credential, checks `revoked_at IS NULL` and expiry, and requires `batch.hostId = credential.host_id` and sample `tenant_id = credential.tenant_id`. Mismatch → 401/403, audit-logged, no data written. Replay of an enrollment token → 401, token already used.
4. Rotation: `POST /v1/admin/agents/:hostId/rotate` (Tenant Admin) creates a new credential and revokes the old one atomically; the agent must re-enrol or accept the new credential via its local credential file (0600). Revocation: `POST /v1/admin/agents/:hostId/revoke` sets `revoked_at = now()`; subsequent telemetry is rejected immediately.
5. Agent change: add `--enroll-token` (one-time) and `--credential-file` (default `./data/agent-credential`, 0600). On first run with an enrollment token, enrol, store the returned credential, then use it for telemetry. Never log the credential. Keep `--token` only as a dev fallback (see below).

## User auth and RBAC (proposed)

- `POST /v1/auth/login` with email/password → short-lived JWT (15 minutes, issuer/audience/expiry/`kid` validated) plus a rotating refresh token stored hashed in the database. `POST /v1/auth/refresh` rotates the refresh token; `POST /v1/auth/logout` revokes it.
- `GET /v1/me` (any signed-in user) → the user's id and email and the tenants they belong to, each with its name and the user's role. Tenants scheduled for deletion are left out. The web dashboard uses it to pick a tenant after login.
- Roles, least privilege (per blueprint §2.5):
  - `read_only_manager`: view fleet, incidents, analytics.
  - `analyst`: all of the above, plus acknowledge/add notes, configure thresholds and alert routes.
  - `tenant_admin`: all of the above, plus manage users/roles and agent enrollment/rotation/revocation.
- Every user endpoint requires a valid JWT and a `tenant_memberships` row for the requested tenant; the tenant in the URL/body must match the membership. Cross-tenant access → 403, audit-logged.
- Passwords: bcrypt, minimum length, no passwords in logs or audit details.

## Shared-token dev path (proposed, isolated only)

- `AGENT_TOKEN` is accepted only when `NODE_ENV=development` AND `ALLOW_DEV_SHARED_TOKEN=true`, and the server logs a startup warning. In any other environment it is rejected, even if set.
- Dev path still writes only to the fixed local-development tenant, and the README must say so. Production must use enrollment + per-agent credentials and TLS; the dev API must never be exposed to the internet.

## Tests (implemented and passing, 2026-12-06)

In `services/api`, unit/integration tests (against a real PostgreSQL 16 test database) covering:
- enrolment happy path, expired token, replayed token, wrong host;
- telemetry with a valid per-agent credential, revoked credential, rotated (old) credential, and host/tenant mismatch;
- user login, wrong password, refresh-token rotation and logout, expired JWT, role permissions per endpoint, and cross-tenant denial;
- dev shared token rejected outside development mode.
Go agent tests cover credential-file storage (0600, round-trip) and the enrol-then-telemetry flow against a stub server. Run with `npm test` (API) and `go test ./...` (agent). Wrong-tenant enrollment is enforced by the same host/tenant checks as wrong-host (a token is bound to one tenant and one host).

## Rollout / next steps

1. Review this design and the implementation with Lucas; the JWT/password work is stdlib-only (HS256 HMAC, scrypt) with no new dependencies — confirm that choice, or ask for a library-based replacement.
2. Lucas already gave the go-ahead to run/build/test the local checkout (2026-12-06); tests were run and pass.
3. Do not merge to `main` until the design review is complete.
