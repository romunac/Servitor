#!/usr/bin/env bash
# Repeatable PostgreSQL backup -> restore drill (issues #19 and #20).
#
# Applies every checked-in migration to a disposable database, inserts
# linked tenant data across the main tables, takes a custom-format dump,
# restores it into a fresh database, and verifies row counts, row-level
# security, the audit append-only trigger, and that the API's migrations
# re-apply cleanly on the restored copy. It prints timings so the drill
# result can be recorded (docs/postgres-backup-restore.md).
#
# Modes:
#   default        a disposable postgres:16 container (needs Docker); it is
#                  started without a published port and removed on exit.
#   DRILL_PG_ADMIN_URL=postgres://user:pass@host:5432/postgres
#                  an existing disposable server where the user may create
#                  and drop databases. Two databases with a unique suffix are
#                  created and dropped. Never point this at production.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Every NNN_name.sql migration, in order, as the API applies them (src/schema.ts).
mapfile -t migrations < <(find "$repo_root/services/api/src/migrations" -maxdepth 1 -name '[0-9][0-9][0-9]_*.sql' -printf '%f\n' | sort)
if [[ ${#migrations[@]} -eq 0 ]]; then echo "no migrations found" >&2; exit 1; fi
suffix="$(date +%s)_$$"
src_db="servitor_drill_src_$suffix"
dst_db="servitor_drill_dst_$suffix"
dump_dir="$(mktemp -d)"
container=""

now_ms() { date +%s%3N; }
export PGOPTIONS="-c client_min_messages=warning"

if [[ -n "${DRILL_PG_ADMIN_URL:-}" ]]; then
  base_url="${DRILL_PG_ADMIN_URL%/*}"
  run_psql() { local db="$1"; shift; psql -v ON_ERROR_STOP=1 -X -q "$base_url/$db" "$@"; }
  run_dump() { pg_dump --format=custom --no-owner --no-acl --file="$dump_dir/drill.dump" "$base_url/$src_db"; }
  run_restore() { pg_restore --exit-on-error --no-owner --no-acl --dbname="$base_url/$dst_db" "$dump_dir/drill.dump"; }
  cleanup() {
    for db in "$src_db" "$dst_db"; do
      psql -X -q "$DRILL_PG_ADMIN_URL" -c "DROP DATABASE IF EXISTS $db" >/dev/null 2>&1 || true
    done
    rm -rf "$dump_dir"
  }
  trap cleanup EXIT
  psql -X -q -v ON_ERROR_STOP=1 "$DRILL_PG_ADMIN_URL" -c "CREATE DATABASE $src_db" -c "CREATE DATABASE $dst_db" >/dev/null
else
  postgres_image="${POSTGRES_IMAGE:-public.ecr.aws/docker/library/postgres:16-alpine}"
  container="servitor-restore-verify-$$"
  cleanup() {
    docker rm -f "$container" >/dev/null 2>&1 || true
    rm -rf "$dump_dir"
  }
  trap cleanup EXIT
  docker run --detach --name "$container" \
    --env POSTGRES_DB=postgres --env POSTGRES_USER=servitor --env POSTGRES_PASSWORD=restore-test-only \
    "$postgres_image" >/dev/null
  ready=false
  for _ in $(seq 1 60); do
    if docker exec "$container" pg_isready -U servitor -d postgres >/dev/null 2>&1; then ready=true; break; fi
    sleep 1
  done
  if [[ "$ready" != true ]]; then docker logs "$container" >&2; echo "PostgreSQL did not become ready" >&2; exit 1; fi
  sleep 1
  docker exec "$container" createdb -U servitor "$src_db"
  docker exec "$container" createdb -U servitor "$dst_db"
  run_psql() { local db="$1"; shift; docker exec -i -e PGOPTIONS "$container" psql -v ON_ERROR_STOP=1 -X -q -U servitor -d "$db" "$@"; }
  run_dump() {
    docker exec "$container" pg_dump -U servitor --format=custom --no-owner --no-acl --file=/tmp/drill.dump "$src_db"
  }
  run_restore() {
    docker exec "$container" pg_restore -U servitor --exit-on-error --no-owner --no-acl --dbname="$dst_db" /tmp/drill.dump
  }
fi

apply_migrations() {
  local db="$1"
  for m in "${migrations[@]}"; do
    run_psql "$db" <"$repo_root/services/api/src/migrations/$m"
  done
}

apply_migrations "$src_db"

run_psql "$src_db" <<'SQL'
INSERT INTO tenants (id, name) VALUES ('00000000-0000-4000-8000-0000000000a1', 'restore-drill');
INSERT INTO users (id, email, password_hash) VALUES ('00000000-0000-4000-8000-0000000000b1', 'drill@example.invalid', 'not-a-real-hash');
INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b1', 'tenant_admin');
INSERT INTO hosts (id, tenant_id, name, agent_version, last_seen_at)
VALUES ('00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-0000000000a1', 'restore-verification', 'restore-test', now());
INSERT INTO metric_batches (batch_id, host_id, sequence) VALUES ('00000000-0000-4000-8000-000000000020', '00000000-0000-4000-8000-000000000010', 1);
INSERT INTO metric_samples (tenant_id, host_id, batch_id, name, value, unit, source, observed_at)
SELECT '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000020',
       'cpu_percent', 12.5, 'percent', 'restore-verification', now() - (g * interval '1 second')
FROM generate_series(1, 1000) g;
INSERT INTO alert_policies (id, tenant_id, name, metric, warning_threshold, critical_threshold)
VALUES ('00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000a1', 'drill', 'temperature_c', 70, 80);
INSERT INTO incidents (id, tenant_id, host_id, rule_key, severity, status, policy_id, metric, current_value)
VALUES ('00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-000000000010',
        'drill', 'critical', 'open', '00000000-0000-4000-8000-0000000000c1', 'temperature_c', 85);
INSERT INTO notification_intents (tenant_id, incident_id, channel, dedup_key, status)
VALUES ('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000d1', 'email', 'drill:critical', 'pending');
INSERT INTO tenant_retention_policies (tenant_id, telemetry_days) VALUES ('00000000-0000-4000-8000-0000000000a1', 30);
INSERT INTO audit_events (tenant_id, action, subject_type, subject_id) VALUES ('00000000-0000-4000-8000-0000000000a1', 'restore_drill', 'tenant', 'drill');
SQL

counts_sql="SELECT string_agg(t || '=' || n, ' ' ORDER BY t) FROM (
  SELECT 'tenants' t, count(*) n FROM tenants UNION ALL SELECT 'users', count(*) FROM users
  UNION ALL SELECT 'hosts', count(*) FROM hosts UNION ALL SELECT 'metric_samples', count(*) FROM metric_samples
  UNION ALL SELECT 'incidents', count(*) FROM incidents UNION ALL SELECT 'notification_intents', count(*) FROM notification_intents
  UNION ALL SELECT 'tenant_retention_policies', count(*) FROM tenant_retention_policies
  UNION ALL SELECT 'audit_events', count(*) FROM audit_events) x"
src_counts="$(run_psql "$src_db" -At -c "$counts_sql")"

t0="$(now_ms)"
run_dump
t1="$(now_ms)"
run_restore
t2="$(now_ms)"

dst_counts="$(run_psql "$dst_db" -At -c "$counts_sql")"
if [[ "$src_counts" != "$dst_counts" ]]; then
  echo "Row counts differ after restore:" >&2
  echo "  source:   $src_counts" >&2
  echo "  restored: $dst_counts" >&2
  exit 1
fi

rls_tables="$(run_psql "$dst_db" -At -c "SELECT count(*) FROM pg_class WHERE relname IN ('hosts','metric_samples','incidents','notification_intents','webpush_subscriptions','tenant_retention_policies') AND relrowsecurity AND relforcerowsecurity")"
[[ "$rls_tables" == 6 ]] || { echo "Row-level security not restored on all checked tables ($rls_tables/6)" >&2; exit 1; }
if run_psql "$dst_db" -c "DELETE FROM audit_events" >/dev/null 2>&1; then
  echo "Audit append-only trigger missing after restore" >&2
  exit 1
fi
# The API runs its migrations at deploy time; they must apply cleanly to a restored copy.
apply_migrations "$dst_db"
t3="$(now_ms)"

echo "PostgreSQL backup/restore drill passed."
echo "  migrations: ${migrations[*]}"
echo "  rows: $dst_counts"
echo "  dump_ms=$((t1 - t0)) restore_ms=$((t2 - t1)) verify_and_remigrate_ms=$((t3 - t2))"
echo "  checks: row counts equal; RLS enabled+forced on 6/6 checked tables; audit DELETE refused; migrations re-apply"
