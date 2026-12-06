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

## Repeatable restore verification

Run the repository's isolated smoke procedure with Docker available:

```sh
bash scripts/verify-postgres-restore.sh
```

The script starts a disposable PostgreSQL 16 container without publishing a host port, applies the checked-in initial migration, inserts linked tenant/host/batch/sample data, creates a custom-format dump, restores it into a fresh database, and checks that the expected tenant and telemetry row survived. It removes only its uniquely named test container on exit. This verifies the migration's current schema and basic dump/restore path; it does not verify a production backup, encryption, point-in-time recovery, retention, or disaster-recovery objectives. Restore actual backups periodically using the isolated procedure above.
