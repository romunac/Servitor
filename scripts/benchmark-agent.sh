#!/usr/bin/env bash
# Measure the agent's CPU and resident memory against a local telemetry stub.
# By default it builds the agent from this checkout (needs Go). Set
# SERVITOR_AGENT_BIN to measure an existing binary instead, for example an
# installed release: SERVITOR_AGENT_BIN=/opt/servitor-agent/current
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
agent_dir="$repo_root/agent"
warmup_seconds="${BENCHMARK_WARMUP_SECONDS:-60}"
duration_seconds="${BENCHMARK_DURATION_SECONDS:-300}"
interval="${BENCHMARK_INTERVAL:-1s}"
host_class="${BENCHMARK_HOST_CLASS:-unspecified}"
notes="${BENCHMARK_NOTES:-}"
temp_dir="$(mktemp -d)"
agent_pid=""
stub_pid=""
port_file="$temp_dir/port"

cleanup() {
  if [[ -n "$agent_pid" ]]; then
    kill "$agent_pid" 2>/dev/null || true
    wait "$agent_pid" 2>/dev/null || true
  fi
  if [[ -n "$stub_pid" ]]; then
    kill "$stub_pid" 2>/dev/null || true
    wait "$stub_pid" 2>/dev/null || true
  fi
  rm -rf "$temp_dir"
}
trap cleanup EXIT

if ! [[ "$warmup_seconds" =~ ^[1-9][0-9]*$ && "$duration_seconds" =~ ^[1-9][0-9]*$ ]]; then
  echo "BENCHMARK_WARMUP_SECONDS and BENCHMARK_DURATION_SECONDS must be positive integers" >&2
  exit 2
fi
if ! [[ "$interval" =~ ^[1-9][0-9]*(s|m|h)$ ]]; then
  echo "BENCHMARK_INTERVAL must be a Go duration of at least one second (for example 1s)" >&2
  exit 2
fi

agent_bin="${SERVITOR_AGENT_BIN:-}"
if [[ -n "$agent_bin" ]]; then
  if [[ ! -f "$agent_bin" || ! -x "$agent_bin" ]]; then
    echo "SERVITOR_AGENT_BIN must point at an executable agent binary: $agent_bin" >&2
    exit 2
  fi
  agent_source=binary
else
  (cd "$agent_dir" && go build -trimpath -o "$temp_dir/servitor-agent" ./cmd/servitor-agent)
  agent_bin="$temp_dir/servitor-agent"
  agent_source=source
fi

python3 -u - "$port_file" <<'PY' >"$temp_dir/stub.log" 2>&1 &
from http.server import BaseHTTPRequestHandler, HTTPServer
import sys

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.send_response(202)
        self.end_headers()

    def log_message(self, *_):
        pass

server = HTTPServer(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w", encoding="ascii") as port_file:
    port_file.write(str(server.server_port))
server.serve_forever()
PY
stub_pid=$!

stub_ready=false
for _ in $(seq 1 30); do
  [[ -s "$port_file" ]] && break
  sleep 1
done
if [[ ! -s "$port_file" ]]; then
  cat "$temp_dir/stub.log" >&2
  echo "Local telemetry stub did not start" >&2
  exit 1
fi
port="$(cat "$port_file")"
for _ in $(seq 1 30); do
  if curl --silent --fail "http://127.0.0.1:$port/" >/dev/null; then
    stub_ready=true
    break
  fi
  sleep 1
done
if [[ "$stub_ready" != true ]]; then
  cat "$temp_dir/stub.log" >&2
  echo "Local telemetry stub did not become ready" >&2
  exit 1
fi

(
  cd "$agent_dir"
  SERVITOR_AGENT_TOKEN=benchmark-only exec "$agent_bin" \
    --api "http://127.0.0.1:$port" \
    --host-id 00000000-0000-4000-8000-000000000030 \
    --interval "$interval" \
    --spool "$temp_dir/spool.jsonl"
) >/dev/null 2>&1 &
agent_pid=$!

sleep 1
kill -0 "$agent_pid" 2>/dev/null || {
  echo "Agent exited before the benchmark started" >&2
  exit 1
}
sleep "$warmup_seconds"
kill -0 "$agent_pid" 2>/dev/null || {
  echo "Agent exited during warmup" >&2
  exit 1
}

ticks_per_second="$(getconf CLK_TCK)"
started_utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cpu_start="$(awk -v ticks="$ticks_per_second" '{ print ($14 + $15) / ticks }' "/proc/$agent_pid/stat")"
start_time="$(date +%s)"
rss_total_kib=0
rss_peak_kib=0
samples=0
end_time=$((start_time + duration_seconds))

while (( $(date +%s) < end_time )); do
  rss_kib="$(awk '/^VmRSS:/ { print $2 }' "/proc/$agent_pid/status")"
  if [[ -n "$rss_kib" ]]; then
    rss_total_kib=$((rss_total_kib + rss_kib))
    if (( rss_kib > rss_peak_kib )); then
      rss_peak_kib="$rss_kib"
    fi
    samples=$((samples + 1))
  else
    echo "Could not read agent resident memory from /proc" >&2
    exit 1
  fi
  sleep 1
done

cpu_end="$(awk -v ticks="$ticks_per_second" '{ print ($14 + $15) / ticks }' "/proc/$agent_pid/stat")"
wall_seconds=$(( $(date +%s) - start_time ))
if (( wall_seconds == 0 || samples == 0 )); then
  echo "Benchmark did not collect enough samples" >&2
  exit 1
fi

cpu_percent="$(awk -v start="$cpu_start" -v end="$cpu_end" -v wall="$wall_seconds" \
  'BEGIN { printf "%.3f", 100 * (end - start) / wall }')"
rss_average_mib="$(awk -v total="$rss_total_kib" -v count="$samples" \
  'BEGIN { printf "%.2f", total / count / 1024 }')"
rss_peak_mib="$(awk -v peak="$rss_peak_kib" \
  'BEGIN { printf "%.2f", peak / 1024 }')"

printf 'host_class=%s\n' "$host_class"
printf 'started_utc=%s\n' "$started_utc"
printf 'finished_utc=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# A physical-host result needs virtualization=none. CI runners, VMs and
# containers are recorded as such and are not physical-host evidence.
if command -v systemd-detect-virt >/dev/null 2>&1; then
  printf 'virtualization=%s\n' "$(systemd-detect-virt 2>/dev/null || true)"
else
  printf 'virtualization=unknown\n'
fi
if [[ -r /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor ]]; then
  printf 'cpu_governor=%s\n' "$(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor)"
fi
printf 'load_average_1_5_15=%s\n' "$(cut -d' ' -f1-3 /proc/loadavg)"
printf 'kernel=%s\n' "$(uname -sr)"
if [[ -r /etc/os-release ]]; then
  . /etc/os-release
  printf 'distribution=%s\n' "${PRETTY_NAME:-unknown}"
fi
printf 'architecture=%s\n' "$(uname -m)"
printf 'cpu_model=%s\n' "$(awk -F: '/^model name[[:space:]]*:/ { sub(/^[[:space:]]+/, "", $2); print $2; exit } /^Hardware[[:space:]]*:/ { sub(/^[[:space:]]+/, "", $2); print $2; exit }' /proc/cpuinfo)"
printf 'logical_cpus=%s\n' "$(getconf _NPROCESSORS_ONLN)"
printf 'memory_mib=%s\n' "$(awk '/MemTotal:/ { printf "%.0f", $2 / 1024 }' /proc/meminfo)"
sensor_count=0
for sensor in /sys/class/hwmon/hwmon*/temp*_input /sys/class/thermal/thermal_zone*/temp; do
  if [[ -r "$sensor" ]]; then
    sensor_count=$((sensor_count + 1))
  fi
done
printf 'temperature_sensors=%s\n' "$sensor_count"
printf 'agent_source=%s\n' "$agent_source"
if [[ "$agent_source" == source ]]; then
  printf 'agent_commit=%s\n' "$(git -C "$repo_root" rev-parse HEAD)"
  printf 'go_version=%s\n' "$(go version)"
else
  printf 'agent_binary=%s\n' "$(readlink -f "$agent_bin")"
  printf 'agent_sha256=%s\n' "$(sha256sum "$(readlink -f "$agent_bin")" | cut -d' ' -f1)"
fi
printf 'agent_version=%s\n' "$("$agent_bin" --version)"
printf 'notes=%s\n' "$notes"
printf 'interval=%s\n' "$interval"
printf 'warmup_seconds=%s\n' "$warmup_seconds"
printf 'measurement_seconds=%s\n' "$wall_seconds"
printf 'cpu_avg_percent_one_core=%s\n' "$cpu_percent"
printf 'rss_avg_mib=%s\n' "$rss_average_mib"
printf 'rss_peak_mib=%s\n' "$rss_peak_mib"
