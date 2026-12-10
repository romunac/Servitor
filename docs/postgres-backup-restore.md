# PostgreSQL backup and restore

The local Compose database is development data, not a production backup system. For production, enable the database provider's encrypted backups and point-in-time recovery, copy backups to an independent location, define retention and recovery objectives, and restrict access to backup credentials and files. Do not store production credentials in shell history or commit backup files.

## Create a local backup

From the repository root, create a custom-format dump with a timestamp:

```sh
mkdir -p backups
backup="backups/servitor-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose -f deploy/compose.yaml exec -T postgres \
  pg_dump -U servitor -d servitor --format=custom --no-owner --no-acl > "$backup"
```

For production, use the provider's recommended backup/PITR mechanism or run a compatible `pg_dump` against the production endpoint. Supply credentials through the provider's secret manager or a protected `PGPASSFILE`, not a command-line password. Encrypt exported dumps before transferring or retaining them off-host.

## Restore to a separate database

Never test a restore by overwriting the active database. Restore to a new, isolated database or disposable PostgreSQL instance, then validate schema and representative records before directing an application at it:

```sh
docker compose -f deploy/compose.yaml exec -T postgres \
  createdb -U servitor servitor_restore_check
docker compose -f deploy/compose.yaml exec -T postgres \
  pg_restore -U servitor -d servitor_restore_check \
  --exit-on-error --no-owner --no-acl < "$backup"
```

Compare expected tables, row counts, and recent records with the source or a known-good manifest. Run application readiness and migration checks against the restored instance. Keep the original backup unchanged until validation is complete; drop a temporary restore database only after confirming its exact name and that it is not in use.

## Repeatable restore drill

```sh
bash scripts/verify-postgres-restore.sh                       # disposable Docker container
DRILL_PG_ADMIN_URL=postgres://user:pass@host:5432/postgres \
  bash scripts/verify-postgres-restore.sh                     # an existing disposable server
```

The drill applies **every** checked-in migration (001–004) to a fresh database and inserts linked data: a tenant, user, membership, host, batch, 1,000 samples, policy, incident, notification intent, retention override, and audit event. It then takes a custom-format dump and restores it into a second fresh database. It checks that:

- row counts match in the main tables;
- row-level security is enabled and forced on the tenant tables;
- the audit append-only trigger still refuses `DELETE`;
- the migrations re-apply cleanly to the restored copy, as an upgrade would.

It prints the dump and restore times. The Docker mode removes only its uniquely named container; the server mode creates and drops two uniquely named databases. Never point `DRILL_PG_ADMIN_URL` at production. The drill runs in CI (`ops` job).

**Recovery assumptions.**

- Production uses the managed provider's automated encrypted backups with point-in-time recovery (PITR).
- Restores always go to a *new* instance or database, never over the live one.
- Agents buffer up to 5 MiB of telemetry while the API is unavailable, so a short outage during a restore loses no telemetry that fits in that spool.
- Recovery point and recovery time objectives (RPO/RTO) are **not yet agreed**.

| Date (UTC) | Where | Data | Dump | Restore | Result |
|---|---|---|---|---|---|
| 2026-12-10 | Local PostgreSQL 16 (server mode), development container | Drill fixture (1,000 samples) | 119 ms | 198 ms | Passed: counts equal, RLS 6/6, audit DELETE refused, migrations re-apply |

The drill shows the schema and the dump/restore path work. It does **not** verify production backups, encryption, PITR, retention, or disaster-recovery objectives. Restore a real backup into an isolated instance at least quarterly using the procedure above, and add a row to this table each time.
