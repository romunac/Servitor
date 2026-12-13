# Tenant data lifecycle: retention and deletion

Issue #20 (jobs), with the operational side in #19. Code: `services/api/src/lifecycle.ts`; tests: `services/api/src/lifecycle.test.ts`.

## Policy status

The retention periods below are **configuration defaults, not an approved policy**. The actual periods, and any legal hold or contractual requirement, are a product and legal decision that is still **TBD**. Until that decision is recorded here, keep `RETENTION_ENFORCEMENT_ENABLED=false`: the scheduled jobs then run as dry runs, counting and logging what would be deleted without deleting anything.

| Data | Default | Setting | What expires |
|---|---|---|---|
| Telemetry samples | 90 days | `RETENTION_TELEMETRY_DAYS` | Samples received (`received_at`, server clock) before the cutoff. Batch records go once all their samples are gone. |
| Incidents | 365 days | `RETENTION_INCIDENT_DAYS` | **Resolved** incidents whose `resolved_at` is before the cutoff, with their notes, timeline events, notification intents and attempts. Open and in-progress incidents never expire. |
| Audit events | 365 days | `RETENTION_AUDIT_DAYS` | Events created before the cutoff. |
| Reports | n/a | — | PDF reporting is not implemented and no report data is stored, so there is nothing to expire yet. |

A tenant admin can override any period for their own tenant (`PUT /v1/tenants/:tenantId/retention` with `telemetryDays`, `incidentDays` and `auditDays`, each 1–3650 or `null` for the default). The change is audited. `GET /v1/tenants/:tenantId/retention` shows the effective policy, where each value comes from, whether enforcement is on, recent job runs, and any pending deletion.

Old batch records are deleted with their samples, so the batch-id deduplication window equals the telemetry retention period. The agent spool is bounded at 5 MiB, so it never replays batches that old.

## Configured versus enforced

| State | Meaning |
|---|---|
| Policy configured | The defaults and tenant overrides above exist. They say what *should* be kept. |
| Enforcement on | `RETENTION_ENFORCEMENT_ENABLED=true`, and a `lifecycle_job_runs` row with `job=retention`, `dry_run=false`, `status=succeeded` exists for the tenant. |
| Verified | Someone has checked, after a non-dry run, that nothing older than the cutoff remains (a count query or a dry run returning zero), and recorded it below. |

Only the last row may be described to a customer as "data is deleted after N days".

## Tenant deletion

1. A tenant admin requests deletion: `POST /v1/tenants/:tenantId/deletion-request` with body `{"confirmTenantId": "<tenantId>"}`. The request runs after a grace period (`TENANT_DELETION_GRACE_DAYS`, default 30) and is audited. Only one pending request can exist per tenant.
2. During the grace period it can be cancelled with `DELETE /v1/tenants/:tenantId/deletion-request`.
3. When the request is due, the job deletes every row the tenant owns, in foreign-key-safe order: notifications, incidents and their children, policies, telemetry, agent credentials, enrollment tokens, push subscriptions, hosts, retention overrides, audit events, and memberships. Users who belonged only to this tenant are deleted. Users who are also members of another tenant are kept and only lose this membership.
4. What remains is a tombstone: the `tenants` row (name replaced by `[deleted]`, `deleted_at` set), the deletion request, and the job-run log. These hold ids, timestamps and counts, and no customer content.

Deletion also runs as a dry run unless enforcement is on. Operators can preview a tenant purge with `npm run jobs -- purge-tenant --tenant <uuid>`. Adding `--apply` bypasses the grace period, so use it only with written approval.

## Isolation guarantees and how they are tested

- Each job takes one tenant id. Every read and delete statement filters on that tenant id (batches, which have no tenant column, go through the tenant's hosts). Each transaction also sets `app.tenant_id`, so row-level security applies as a second layer.
- Tests seed two tenants with identical data, run each job for one of them, and check that the other tenant's row counts are unchanged in every table the job touches. There are separate tests for a user shared between tenants, and for push recipients.
- `audit_events` stays append-only. `UPDATE` is always refused, and `DELETE` is refused unless the transaction set `servitor.lifecycle_purge = 'on'`, which only the lifecycle jobs do. A test checks that a plain delete or update still fails.

## Scheduling and observability

- The API runs retention for every active tenant, then due deletions, every `LIFECYCLE_JOB_INTERVAL_MS` (default 6 h; first run one minute after start). A PostgreSQL advisory lock makes sure only one instance runs them. Set `LIFECYCLE_JOBS_ENABLED=false` to run them from an external scheduler instead (for example cron or a Kubernetes CronJob calling `npm run jobs:prod -- retention --apply`).
- Every run writes a `lifecycle_job_runs` row: tenant, job, dry run or not, status, start and finish, per-table counts, and an error message on failure. The API logs one `lifecycle_jobs` line per cycle.
- `/metrics` exposes `servitor_lifecycle_last_success_timestamp_seconds{lifecycle_job}`, `servitor_lifecycle_failed_runs_24h{lifecycle_job}` and `servitor_retention_enforcement_enabled`, with matching alerts in `deploy/monitoring/servitor-alerts.yml`. `ServitorRetentionStale` only fires while enforcement is on, because dry runs never count as a success.

### Dry run and verification

```sh
cd services/api
npm run jobs -- retention                       # dry run, all tenants
npm run jobs -- retention --tenant <uuid>       # dry run, one tenant
npm run jobs -- deletions                       # dry run of due deletion requests
npm run jobs -- retention --apply               # enforce (operators)
```

Tenant admins can request a dry run for their own tenant with `POST /v1/tenants/:tenantId/retention/dry-run`. After an enforced run, a second dry run should report zero for every category. Record that result in the table below.

## Failures and retries

Deletes run in batches (5,000 rows), each in its own transaction. If a run fails part-way, the rows already deleted stay deleted, the run is recorded as `failed`, and the next run continues where it stopped. Re-running a completed job deletes nothing more; tests cover both. One tenant's failure does not stop the others. `ServitorLifecycleJobFailed` alerts on any failure in the last 24 hours.

## Verification log

| Date | Environment | Job | Result |
|---|---|---|---|
| 2026-12-10 | CI-style test database (`lifecycle.test.ts`) | retention, tenant purge, deletion requests | Passed. Not a production run. |
| — | Production | retention (enforced) | **Not yet run.** Enforcement is off until the retention periods are approved. |
