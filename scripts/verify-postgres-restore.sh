#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
postgres_image="${POSTGRES_IMAGE:-postgres:16-alpine}"
container="servitor-restore-verify-$$"

cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run --detach \
  --name "$container" \
  --env POSTGRES_DB=servitor \
  --env POSTGRES_USER=servitor \
  --env POSTGRES_PASSWORD=restore-test-only \
  "$postgres_image" >/dev/null

ready=false
for _ in $(seq 1 60); do
  if docker exec "$container" pg_isready -U servitor -d servitor >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "$ready" != true ]]; then
  docker logs "$container" >&2
  echo "PostgreSQL did not become ready" >&2
  exit 1
fi

docker exec -i "$container" psql -v ON_ERROR_STOP=1 -U servitor -d servitor \
  < "$repo_root/services/api/src/migrations/001_initial.sql"

docker exec -i "$container" psql -v ON_ERROR_STOP=1 -U servitor -d servitor <<'SQL'
INSERT INTO hosts (id, tenant_id, name, agent_version, last_seen_at)
VALUES (
  '00000000-0000-4000-8000-000000000010',
  '00000000-0000-4000-8000-000000000001',
  'restore-verification',
  'restore-test',
  now()
);
INSERT INTO metric_batches (batch_id, host_id, sequence)
VALUES (
  '00000000-0000-4000-8000-000000000020',
  '00000000-0000-4000-8000-000000000010',
  1
);
INSERT INTO metric_samples (
  tenant_id, host_id, batch_id, name, value, unit, source, observed_at
)
VALUES (
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000010',
  '00000000-0000-4000-8000-000000000020',
  'cpu_percent',
  12.5,
  'percent',
  'restore-verification',
  now()
);
SQL

docker exec "$container" pg_dump \
  --username=servitor \
  --dbname=servitor \
  --format=custom \
  --no-owner \
  --no-acl \
  --file=/tmp/servitor-restore-verify.dump
docker exec "$container" createdb -U servitor servitor_restore_verify
docker exec "$container" pg_restore \
  --exit-on-error \
  --no-owner \
  --no-acl \
  --dbname=servitor_restore_verify \
  /tmp/servitor-restore-verify.dump

tenant_count="$(docker exec "$container" psql -At -U servitor -d servitor_restore_verify \
  -c "SELECT count(*) FROM tenants WHERE id = '00000000-0000-4000-8000-000000000001'")"
sample_count="$(docker exec "$container" psql -At -U servitor -d servitor_restore_verify \
  -c "SELECT count(*) FROM metric_samples s JOIN hosts h ON h.id = s.host_id JOIN metric_batches b ON b.batch_id = s.batch_id WHERE h.name = 'restore-verification' AND s.value = 12.5 AND s.source = 'restore-verification'")"

if [[ "$tenant_count" != 1 || "$sample_count" != 1 ]]; then
  echo "Restore verification failed (tenant_count=$tenant_count, sample_count=$sample_count)" >&2
  exit 1
fi

echo "PostgreSQL dump/restore verification passed: schema and linked telemetry data restored."
