# Production operations

Issue #19. This page separates what is **specified**, what is **tested** (in CI or a recorded drill), and what is **deployed**. Nothing is described as deployed until it is running in a production environment and the evidence is linked here.

## Status

| Control | Specified | Tested | Deployed |
|---|---|---|---|
| API container image (non-root, read-only rootfs, healthcheck) | `services/api/Dockerfile` | Built in CI on every change (`ops` job) | No |
| Production deployment (TLS edge, secrets, least privilege, migrations) | `deploy/production/` | `docker compose config` passes locally and is added to CI; not run end to end | No |
| TLS 1.2+/1.3 with automatic certificates and HSTS | `deploy/production/Caddyfile` | `caddy validate` in CI (`ops` job); certificates not tested (needs a public domain) | No |
| Secret handling (`*_FILE` secrets, nothing in images or Git) | `services/api/src/config.ts`, compose `secrets:` | Build and compose validation only | No |
| Database migrations and migration rollback | Below | Migrations re-apply on a restored copy (restore drill) | No |
| PostgreSQL backup and restore | [Backup and restore](postgres-backup-restore.md) | Restore drill passed locally on 2026-12-10; added to CI (`ops` job) | No production backups configured |
| Monitoring and alerting | `deploy/monitoring/` | `promtool check config`, `check rules` and the alert unit tests (`servitor-alerts.test.yml`) run in CI (`ops` job); `/metrics` covered by API tests | No |
| Data retention and tenant deletion | [Data lifecycle](data-lifecycle.md) | Integration tests | No; enforcement off by default |
| Email and Web Push delivery | [Alert delivery](alert-delivery.md) | Integration tests; local end-to-end evidence | No provider configured |
| Agent service, upgrade and rollback | [Agent release](agent-release.md) | Local drill passed on 2026-12-10; added to CI | No installed fleet |
| Customer pricing and plans | TBD | — | — |

## Deployment

`deploy/production/compose.yaml` is the reference single-host deployment.

| Concern | How it is handled |
|---|---|
| Public TLS | Caddy is the only service with published ports (80 and 443). It gets and renews certificates automatically (ACME), redirects HTTP to HTTPS, sends HSTS, limits request bodies to 1 MB, and does not serve `/metrics` publicly. |
| Web dashboard | The `caddy` service runs the edge image built from `services/dashboard/Dockerfile`: Caddy plus the built dashboard at `/srv/dashboard`. On the one domain, `/v1/*`, `/health` and `/ready` go to the API and every other path serves the dashboard, so the browser talks to one origin and the API needs no CORS. Dashboard responses carry a strict Content-Security-Policy; hashed files under `/assets/` are cached for a year and `index.html` is revalidated, so a rebuilt image takes effect at once. `scripts/smoke-edge.sh` checks this routing in CI (`ops` job). |
| Least privilege | The API runs as the image's unprivileged `node` user, with a read-only root filesystem, `cap_drop: [ALL]` and `no-new-privileges`. Redis is on an internal-only network. The API's database role should own only the Servitor schema, and must not be a superuser: superusers bypass row-level security. |
| Secrets | `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `SMTP_URL`, `VAPID_PRIVATE_KEY`, `METRICS_TOKEN` and `SENTRY_DSN` are files under `deploy/production/secrets/` (mode 0600; the directory is ignored by Git), mounted as Docker secrets and read through `*_FILE` variables. On a managed platform, use its secret manager instead. |
| Health checks | `/health` (process) is used by the container healthcheck and by Caddy. `/ready` checks PostgreSQL and Redis. |
| PostgreSQL | A managed instance with encryption at rest, automated backups and point-in-time recovery (PITR), reached over TLS (`?sslmode=verify-full` in `DATABASE_URL`). |

Start or upgrade:

```sh
cp deploy/production/.env.example deploy/production/.env   # then edit
mkdir -p deploy/production/secrets && chmod 700 deploy/production/secrets
# write each secret file, chmod 600
docker compose -f deploy/production/compose.yaml --env-file deploy/production/.env up -d --build
```

## Upgrades, migrations and rollback

Migrations are additive and idempotent (`IF NOT EXISTS`, `ON CONFLICT`). The one-shot `migrate` service runs them before the API starts, and the API does not start if they fail.

1. Before an upgrade, take an on-demand backup or note the PITR timestamp. Then run the [restore drill](postgres-backup-restore.md) against the new migrations.
2. Deploy the new image (`SERVITOR_API_IMAGE=<tag>`). `migrate` runs first, then the API. On `SIGTERM` the old API stops taking connections, lets requests in flight and the notifier's current batch finish, ends dashboard streams with a `server_shutdown` event, and exits within 8 seconds (logged as `shutdown_started` and `shutdown_finished`). Keep Docker's stop grace period at 10 seconds or more.
3. **Application rollback:** redeploy the previous image tag. Because migrations only add columns, tables and constraints, the previous version runs against the newer schema.
4. **Schema rollback:** there are no down-migrations. If a migration itself must be undone, restore the pre-upgrade backup or PITR point into a new database, check it, and point `DATABASE_URL` at it. This loses writes made after the backup; record the decision and the gap.

## Monitoring and alerting

`GET /metrics` (Prometheus text format, bearer `METRICS_TOKEN`, 404 when no token is set) exposes:

- process, database and Redis status;
- which notification channels are configured;
- notification intents by channel and status, and the age of the oldest pending one;
- whether retention enforcement is on (`servitor_retention_enforcement_enabled`);
- telemetry batches by result (`servitor_telemetry_batches_total`, `result` is `accepted`, `duplicate`, `invalid`, `unauthorized`, `forbidden`, `rate_limited` or `error`; each agent credential may send `TELEMETRY_RATE_LIMIT_PER_MINUTE` batches a minute to each API instance, 600 by default, and an agent that gets `rate_limited` keeps the batch spooled and sends it later), samples stored (`servitor_telemetry_samples_total`), and the time to store an accepted or duplicate batch (`servitor_telemetry_ingest_duration_seconds`, a histogram). These are counted in each API process and start from zero when it restarts. A body that is not JSON or is over the size limit is refused before the route and is not counted;
- hosts by time since their last accepted batch (`servitor_hosts_by_heartbeat`, `heartbeat` is `recent` under 5 minutes, `late` from 5 to 30 minutes, `lost` after that), across all tenants;
- the last successful lifecycle job and failed runs in the last 24 hours, labelled `lifecycle_job` (`retention` or `tenant_deletion`). The label is not `job`, because Prometheus sets `job` to the scrape job and would rename an exposed `job` label to `exported_job`.

It contains no tenant ids.

### Host offline alerts

Alert policies are checked when telemetry arrives, so a host that stops sending telemetry never breaches one; it only shows as offline on the fleet screen. Set `HOST_OFFLINE_ALERT_AFTER_SECONDS` (for example `600`; allowed 120 to 604800) to have the API check every minute and open a critical incident, with the usual email and push notifications, for every host that has sent nothing for that long. The incident has rule `host_offline` and no policy or metric; its value is how many seconds the host had been silent. It resolves by itself when the host reports again. To retire a host, resolve its offline incident by hand: no new one opens until that host reports again. Empty or unset (the default) turns the check off. An invalid value stops the API at startup.

Every response carries an `X-Request-Id` header. The API keeps a client's own `X-Request-Id` when it is 1 to 64 letters, digits, `.`, `_` or `-`, and otherwise makes a new one. The id is in the `request_failed` and `request_rejected` log lines, so a failed request a client reports can be found in the logs. Use `deploy/monitoring/prometheus.yml` (scrape config plus an external HTTPS probe through a blackbox exporter) and `deploy/monitoring/servitor-alerts.yml`. `deploy/monitoring/servitor-alerts.test.yml` holds a unit test for each alert's firing and quiet cases; run it with `promtool test rules deploy/monitoring/servitor-alerts.test.yml` after changing a rule. The runbook for each alert is below.

### API down
`ServitorApiDown` or `ServitorPublicEndpointDown`. Check `docker compose ps`, the API logs (`startup_failed`, `request_failed`), and Caddy's logs (certificate or upstream errors). If the API restarts in a loop, check the `migrate` service's exit status.

### TLS
`ServitorTlsCertificateExpiring`. Caddy renews automatically. If it has not, check its logs for ACME errors, DNS records, and whether ports 80 and 443 are reachable.

### Database down
`ServitorDatabaseDown`. Check the managed instance's status, connection limits, and network path. Telemetry returns 500 while the database is unavailable; agents spool locally (bounded at 5 MiB) and resend. Each agent logs `telemetry delivery failing` once when an outage starts and `telemetry delivery recovered` when it ends. A spooled batch the API rejects as invalid (400, 413 or 422, for example one older than the 7-day ingest window) is dropped and logged, so it cannot block the batches behind it; batches refused with 401 or 403 are kept until the credential is fixed.

### Redis down
`ServitorRedisDown`. `/ready` returns 503. Restart the `redis` service. Redis currently holds no data that must survive.

### Notification backlog
`ServitorNotificationBacklog`. Check the API logs for `notification_dispatch_error`, and `GET /v1/tenants/:id/notifications` for `lastError`. If the provider is down, intents wait and retry; nothing is lost. If credentials were rotated, update the secret and restart the API.

### Notification failures
`ServitorNotificationFailures`. Look at the attempt `detail` values: SMTP `5xx` means a rejected address or sender (check the SPF/DKIM/DMARC setup for `NOTIFY_EMAIL_FROM`). Push `403` means a VAPID key mismatch.

### Notification config
`ServitorNoNotificationChannel`. No delivery channel is configured, so incidents are recorded but nobody is notified. See [alert delivery configuration](alert-delivery.md#configuration).

### Telemetry errors
`ServitorTelemetryErrors`. Batches have been answered 500 for 10 minutes, so telemetry is not being stored. Agents keep the batches spooled (bounded at 5 MiB) and resend them, so nothing is lost while the spool has room. Check the API logs for `telemetry_ingest_failed`, and whether `ServitorDatabaseDown` is also firing.

### Telemetry slow
`ServitorTelemetryIngestSlow`. The 95th percentile time to store a batch has been over 1 second for 15 minutes. Check database load and connection pool use, slow queries on `metric_samples`, and whether retention is keeping the table to its expected size.

## Pricing and plans

**TBD.** No customer-facing prices, plan limits, retention tiers or service-level objectives have been approved. Do not publish any until they are, and record the approval here. The README's performance and alert figures are engineering targets, not commitments.

## Outstanding

- A production environment, domain and managed PostgreSQL instance; then a full deployment from this configuration with the evidence linked above.
- Production backup configuration, and a restore of a *real* backup into an isolated instance, with recovery point (RPO) and recovery time (RTO) objectives agreed and measured.
- A Prometheus/Alertmanager deployment wired to an on-call destination, with each alert fired once in a test.
- An approved retention policy, then `RETENTION_ENFORCEMENT_ENABLED=true` and the first verified run.
- A provider sandbox delivery test (#17) and an installed-host upgrade and rollback drill of the published agent release (#18).
