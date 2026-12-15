#!/usr/bin/env bash
# Smoke test of the public edge image (Caddy + web dashboard) with the
# production Caddyfile. Needs Docker. Run from anywhere:
#
#   docker build -f services/dashboard/Dockerfile -t servitor-edge:ci services/dashboard
#   bash scripts/smoke-edge.sh servitor-edge:ci
#
# A stand-in "api" container answers every request with a marker text, so
# the test shows which paths reach the API and which the dashboard serves.
# The edge listens on plain HTTP here (SERVITOR_DOMAIN=":80"); certificates
# are not part of this test.
set -euo pipefail

image="${1:?usage: smoke-edge.sh <edge-image>}"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
suffix="$$-$RANDOM"
network="servitor-edge-smoke-$suffix"
api="servitor-edge-smoke-api-$suffix"
edge="servitor-edge-smoke-edge-$suffix"
port="${SMOKE_EDGE_PORT:-18080}"
api_marker="servitor-api-stand-in"

cleanup() {
  docker rm -f "$edge" "$api" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  docker logs "$edge" >&2 || true
  exit 1
}

docker network create "$network" >/dev/null
docker run -d --name "$api" --network "$network" --network-alias api "$image" \
  caddy respond --listen :8080 "$api_marker" >/dev/null
docker run -d --name "$edge" --network "$network" -p "127.0.0.1:$port:80" \
  -e SERVITOR_DOMAIN=":80" -e ACME_EMAIL="ops@example.invalid" \
  -v "$repo_root/deploy/production/Caddyfile:/etc/caddy/Caddyfile:ro" "$image" >/dev/null

base="http://127.0.0.1:$port"
for _ in $(seq 1 30); do
  curl -fsS -o /dev/null "$base/" 2>/dev/null && break
  sleep 1
done

check() {
  local path="$1" want_status="$2" want_body="$3"
  local headers body status
  headers="$(mktemp)"
  body="$(curl -sS -D "$headers" "$base$path")" || fail "$path: request failed"
  status="$(head -n1 "$headers" | awk '{print $2}')"
  [[ "$status" == "$want_status" ]] || fail "$path: status $status, want $want_status"
  if [[ -n "$want_body" ]]; then
    grep -qF -- "$want_body" <<<"$body" || fail "$path: body does not contain '$want_body'"
  fi
  cat "$headers"
  rm -f "$headers"
}

header_has() {
  grep -iq -- "$2" <<<"$1" || fail "$3: missing header matching '$2'"
}

echo "dashboard index"
h="$(check / 200 '<div id="root">')"
header_has "$h" '^content-security-policy: default-src .self.' /
header_has "$h" '^cache-control: no-cache' /
header_has "$h" '^strict-transport-security:' /
grep -q "$api_marker" < <(curl -sS "$base/") && fail "/ was sent to the API"

echo "unknown dashboard path falls back to index.html"
check /some/deep/link 200 '<div id="root">' >/dev/null

echo "hashed assets are cached for a year"
asset="$(curl -sS "$base/" | grep -oE '/assets/[^"]+\.js' | head -n1)"
[[ -n "$asset" ]] || fail "no script asset referenced from index.html"
h="$(check "$asset" 200 '')"
header_has "$h" '^cache-control: public, max-age=31536000, immutable' "$asset"

echo "API paths reach the API"
for path in /v1/me /v1/tenants/x/fleet /health /ready; do
  check "$path" 200 "$api_marker" >/dev/null
done

echo "metrics stay private"
check /metrics 404 '' >/dev/null

echo "edge smoke test passed"
