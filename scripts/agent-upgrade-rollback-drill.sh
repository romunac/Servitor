#!/usr/bin/env bash
# Agent install -> upgrade -> rollback drill (issue #18).
#
# Exercises scripts/install-agent.sh exactly as an operator would, against a
# throwaway install root and a local telemetry stub, and checks after each
# step that:
#   - the active binary reports the expected version and sends telemetry;
#   - the agent credential file is unchanged (same bytes, mode 0600) and is
#     the credential the agent actually presents;
#   - telemetry spooled while the API was unreachable is delivered after the
#     version switch, with its original agentVersion;
#   - the configuration (agent arguments) is unchanged across the switch.
#
# Modes:
#   DRILL_MODE=local    build two versions from this checkout (default).
#                       Packages have checksums but no provenance: this
#                       proves the procedure, not a published release.
#   DRILL_MODE=release  use downloaded release assets in DRILL_PACKAGE_DIR
#                       (tarballs + SHA256SUMS for DRILL_FROM and DRILL_TO);
#                       checksums AND provenance are verified (needs gh).
#
# The drill runs the agent as a child process. On a real host, run the same
# install-agent.sh commands and restart the systemd unit instead; the
# checklist in docs/agent-release.md covers that.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mode="${DRILL_MODE:-local}"
from="${DRILL_FROM:-v0.0.1-drill.1}"
to="${DRILL_TO:-v0.0.1-drill.2}"
work="$(mktemp -d)"
install_root="$work/install"
state="$work/state"
packages="$work/packages"
stub_pid=""
agent_pid=""
report="$work/report.txt"

cleanup() {
  [[ -n "$agent_pid" ]] && { kill "$agent_pid" 2>/dev/null || true; wait "$agent_pid" 2>/dev/null || true; }
  [[ -n "$stub_pid" ]] && { kill "$stub_pid" 2>/dev/null || true; wait "$stub_pid" 2>/dev/null || true; }
  if [[ "${DRILL_KEEP:-0}" == "1" ]]; then echo "Kept drill directory: $work" >&2; else rm -rf "$work"; fi
}
trap cleanup EXIT

log() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$report" >&2; }
fail() { log "FAIL: $*"; exit 1; }

case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "unsupported architecture $(uname -m)" ;;
esac
mkdir -p "$state" "$packages"

# --- Packages ---------------------------------------------------------------
if [[ "$mode" == "local" ]]; then
  export SERVITOR_SKIP_PROVENANCE=1
  for v in "$from" "$to"; do
    d="$work/build-$v"
    mkdir -p "$d"
    printf '%s\n' "$v" >"$d/VERSION"
    (cd "$repo_root/agent" && CGO_ENABLED=0 go build -trimpath -buildvcs=false \
      -ldflags "-s -w -X main.version=$v" -o "$d/servitor-agent" ./cmd/servitor-agent)
    tar --sort=name --owner=0 --group=0 --numeric-owner -C "$d" -cf - VERSION servitor-agent |
      gzip -n >"$packages/servitor-agent-$v-linux-$arch.tar.gz"
  done
  (cd "$packages" && sha256sum servitor-agent-*.tar.gz >SHA256SUMS)
elif [[ "$mode" == "release" ]]; then
  src="${DRILL_PACKAGE_DIR:?set DRILL_PACKAGE_DIR to the downloaded release assets}"
  cp "$src"/servitor-agent-"$from"-linux-"$arch".tar.gz "$src"/servitor-agent-"$to"-linux-"$arch".tar.gz "$packages"/
  cat "$src"/SHA256SUMS* >"$packages/SHA256SUMS"
else
  fail "DRILL_MODE must be local or release"
fi

# --- Telemetry stub ---------------------------------------------------------
# Records every batch (agentVersion, batchId, sha256 of the bearer) and
# answers 503 while $work/offline exists, so the agent spools.
python3 -u - "$work" <<'PY' >"$work/stub.log" 2>&1 &
import hashlib, json, os, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
work = sys.argv[1]
class H(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        if os.path.exists(os.path.join(work, "offline")):
            self.send_response(503); self.end_headers(); return
        batch = json.loads(body)
        bearer = self.headers.get("Authorization", "").removeprefix("Bearer ")
        with open(os.path.join(work, "received.jsonl"), "a") as f:
            f.write(json.dumps({"agentVersion": batch["agentVersion"], "batchId": batch["batchId"],
                                "credentialSha256": hashlib.sha256(bearer.encode()).hexdigest()}) + "\n")
        self.send_response(202); self.end_headers()
    def log_message(self, *_): pass
s = HTTPServer(("127.0.0.1", 0), H)
open(os.path.join(work, "port"), "w").write(str(s.server_port))
s.serve_forever()
PY
stub_pid=$!
for _ in $(seq 1 50); do [[ -s "$work/port" ]] && break; sleep 0.1; done
[[ -s "$work/port" ]] || fail "stub did not start"
api="http://127.0.0.1:$(cat "$work/port")"
host_id="00000000-0000-4000-8000-0000000000d1"

# Pre-provisioned credential (stands in for the one enrollment stores).
umask 077
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$state/agent-credential"
printf '\n' >>"$state/agent-credential"
cred_sha="$(sha256sum "$state/agent-credential" | cut -d' ' -f1)"
presented_sha="$(tr -d '\n' <"$state/agent-credential" | sha256sum | cut -d' ' -f1)"
agent_args=(--api "$api" --host-id "$host_id" --interval 1s --credential-file "$state/agent-credential" --spool "$state/spool.jsonl")
args_sha="$(printf '%s\n' "${agent_args[@]}" | sha256sum | cut -d' ' -f1)"

installer() { SERVITOR_INSTALL_ROOT="$install_root" bash "$repo_root/scripts/install-agent.sh" "$@"; }
start_agent() { "$install_root/current" "${agent_args[@]}" >>"$work/agent.log" 2>&1 & agent_pid=$!; }
stop_agent() { kill "$agent_pid"; wait "$agent_pid" 2>/dev/null || true; agent_pid=""; }
received_count() { local v="$1"; [[ -f "$work/received.jsonl" ]] || { echo 0; return; }; grep -c "\"agentVersion\": \"$v\"" "$work/received.jsonl" || true; }
wait_for_batches() {
  local v="$1" min="$2"
  for _ in $(seq 1 100); do (( $(received_count "$v") >= min )) && return 0; sleep 0.1; done
  fail "expected at least $min batches from $v, got $(received_count "$v")"
}
check_state() {
  local step="$1"
  [[ "$(sha256sum "$state/agent-credential" | cut -d' ' -f1)" == "$cred_sha" ]] || fail "$step: credential file changed"
  [[ "$(stat -c %a "$state/agent-credential")" == "600" ]] || fail "$step: credential mode is not 0600"
  if grep -v "\"credentialSha256\": \"$presented_sha\"" "$work/received.jsonl" | grep -q .; then
    fail "$step: a batch was sent with a different credential"
  fi
  [[ "$(printf '%s\n' "${agent_args[@]}" | sha256sum | cut -d' ' -f1)" == "$args_sha" ]] || fail "$step: configuration changed"
  log "$step: credential unchanged (sha256 $cred_sha, mode 600), configuration unchanged"
}

log "Drill mode=$mode arch=$arch from=$from to=$to commit=$(git -C "$repo_root" rev-parse --short HEAD)"

# 1. Install and run the first version.
installer install-file "$from" "$packages/servitor-agent-$from-linux-$arch.tar.gz" "$packages/SHA256SUMS" | tee -a "$report" >&2
[[ "$("$install_root/current" --version)" == "$from" ]] || fail "active binary is not $from"
start_agent
wait_for_batches "$from" 2
check_state "install $from"

# 2. API outage: the agent spools.
touch "$work/offline"
sleep 3.5
[[ -s "$state/spool.jsonl" ]] || fail "agent did not spool during the outage"
spooled="$(wc -l <"$state/spool.jsonl")"
log "outage: $spooled batches spooled by $from"
stop_agent

# 3. Upgrade while batches are still spooled, then restore the API.
installer install-file "$to" "$packages/servitor-agent-$to-linux-$arch.tar.gz" "$packages/SHA256SUMS" | tee -a "$report" >&2
[[ "$("$install_root/current" --version)" == "$to" ]] || fail "active binary is not $to after upgrade"
before_from="$(received_count "$from")"
rm -f "$work/offline"
start_agent
wait_for_batches "$to" 2
for _ in $(seq 1 50); do [[ ! -s "$state/spool.jsonl" ]] && break; sleep 0.1; done
[[ ! -s "$state/spool.jsonl" ]] || fail "spool not drained after upgrade"
delivered=$(( $(received_count "$from") - before_from ))
(( delivered >= spooled )) || fail "only $delivered of $spooled spooled $from batches delivered after upgrade"
log "upgrade $from -> $to: $to sending; $delivered spooled $from batches delivered with their original version"
check_state "upgrade to $to"
stop_agent

# 4. Roll back.
installer activate "$from" | tee -a "$report" >&2
[[ "$("$install_root/current" --version)" == "$from" ]] || fail "active binary is not $from after rollback"
before_rollback="$(received_count "$from")"
start_agent
wait_for_batches "$from" $(( before_rollback + 2 ))
check_state "rollback to $from"
stop_agent

# 5. A broken target is refused and the active version is kept.
mkdir -p "$install_root/releases/v9.9.9-broken"
printf '#!/bin/sh\nexit 1\n' >"$install_root/releases/v9.9.9-broken/servitor-agent"
chmod 0755 "$install_root/releases/v9.9.9-broken/servitor-agent"
if installer activate v9.9.9-broken >/dev/null 2>&1; then fail "a broken release was activated"; fi
[[ "$(installer current)" == "$from" ]] || fail "active version changed after a refused activation"
log "refused activation of a broken release; $from still active"

total="$(wc -l <"$work/received.jsonl")"
dupes="$(cut -d'"' -f8 "$work/received.jsonl" | sort | uniq -d | wc -l)"
log "PASS: $total batches received, $dupes duplicate batch ids, installed: $(installer list | tr '\n' ' ')"
echo
cat "$report"
