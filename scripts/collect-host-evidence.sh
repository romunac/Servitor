#!/usr/bin/env bash
# Collect physical-host evidence for one host profile (issue #16):
#   - host metadata (OS, kernel, CPU, memory, virtualization)
#   - the agent's temperature sensor discovery report (--list-sensors)
#   - N sustained benchmark runs (scripts/benchmark-agent.sh)
#   - a summary: median CPU, median and maximum RSS, against the targets
#
# Output goes to evidence/<host-class>-<UTC timestamp>/. Review it before
# publishing: it contains hostnames-free hardware details only, but check
# for anything site-specific. The targets are engineering goals; a run that
# meets them on one host is a measurement for that host, not a guarantee.
#
# Usage (from the repository root, on the host being validated):
#   BENCHMARK_HOST_CLASS=standard-x86_64 EVIDENCE_RUNS=3 \
#   BENCHMARK_NOTES="idle rack server, ambient ~22C, performance governor" \
#   bash scripts/collect-host-evidence.sh
#
# By default the agent is built from this checkout (needs Go and git). To
# measure the release installed on the host instead, which needs neither:
#   SERVITOR_AGENT_BIN=/opt/servitor-agent/current BENCHMARK_HOST_CLASS=... \
#   bash scripts/collect-host-evidence.sh
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
host_class="${BENCHMARK_HOST_CLASS:?set BENCHMARK_HOST_CLASS, e.g. small-x86_64}"
runs="${EVIDENCE_RUNS:-3}"
if ! [[ "$host_class" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "BENCHMARK_HOST_CLASS may contain only letters, digits, '.', '_' and '-'" >&2
  exit 2
fi
if ! [[ "$runs" =~ ^[1-9][0-9]*$ ]]; then
  echo "EVIDENCE_RUNS must be a positive integer" >&2
  exit 2
fi

tmp_build=""
trap 'if [[ -n "$tmp_build" ]]; then rm -rf "$tmp_build"; fi' EXIT
if [[ -n "${SERVITOR_AGENT_BIN:-}" ]]; then
  if [[ ! -f "$SERVITOR_AGENT_BIN" || ! -x "$SERVITOR_AGENT_BIN" ]]; then
    echo "SERVITOR_AGENT_BIN must point at an executable agent binary: $SERVITOR_AGENT_BIN" >&2
    exit 2
  fi
  agent_bin="$SERVITOR_AGENT_BIN"
else
  tmp_build="$(mktemp -d)"
  agent_bin="$tmp_build/servitor-agent"
  (cd "$repo_root/agent" && go build -trimpath -o "$agent_bin" ./cmd/servitor-agent)
fi

out="$repo_root/evidence/${host_class}-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$out"
echo "Writing evidence to $out" >&2

{
  printf 'host_class=%s\n' "$host_class"
  printf 'collected_utc=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'kernel=%s\n' "$(uname -srm)"
  if [[ -r /etc/os-release ]]; then
    . /etc/os-release
    printf 'distribution=%s\n' "${PRETTY_NAME:-unknown}"
  fi
  if command -v systemd-detect-virt >/dev/null 2>&1; then
    printf 'virtualization=%s\n' "$(systemd-detect-virt 2>/dev/null || true)"
  else
    printf 'virtualization=unknown\n'
  fi
  printf 'logical_cpus=%s\n' "$(getconf _NPROCESSORS_ONLN)"
  printf 'memory_mib=%s\n' "$(awk '/MemTotal:/ { printf "%.0f", $2 / 1024 }' /proc/meminfo)"
  printf 'agent_version=%s\n' "$("$agent_bin" --version)"
  if [[ -n "${SERVITOR_AGENT_BIN:-}" ]]; then
    printf 'agent_source=binary\n'
    printf 'agent_binary=%s\n' "$(readlink -f "$agent_bin")"
    printf 'agent_sha256=%s\n' "$(sha256sum "$(readlink -f "$agent_bin")" | cut -d' ' -f1)"
  else
    printf 'agent_source=source\n'
    printf 'agent_commit=%s\n' "$(git -C "$repo_root" rev-parse HEAD)"
    printf 'go_version=%s\n' "$(go version)"
  fi
  printf 'notes=%s\n' "${BENCHMARK_NOTES:-}"
} >"$out/host.txt"
if command -v lscpu >/dev/null 2>&1; then
  lscpu >"$out/lscpu.txt"
fi
if [[ -r /sys/class/dmi/id/product_name ]]; then
  # Vendor/model only; serial numbers are not read.
  { cat /sys/class/dmi/id/sys_vendor 2>/dev/null || true; cat /sys/class/dmi/id/product_name; } >"$out/dmi.txt"
fi

"$agent_bin" --list-sensors >"$out/sensors.json"

# Every run measures the same binary the sensor report came from.
for i in $(seq 1 "$runs"); do
  echo "Benchmark run $i/$runs" >&2
  BENCHMARK_HOST_CLASS="$host_class" SERVITOR_AGENT_BIN="$agent_bin" \
    bash "$repo_root/scripts/benchmark-agent.sh" >"$out/benchmark-run-$i.txt"
done

python3 - "$out" "$runs" <<'PY' >"$out/summary.md"
import json, statistics, sys
from pathlib import Path

out, runs = Path(sys.argv[1]), int(sys.argv[2])
host = dict(l.split("=", 1) for l in (out / "host.txt").read_text().splitlines() if "=" in l)
results = []
for i in range(1, runs + 1):
    kv = dict(l.split("=", 1) for l in (out / f"benchmark-run-{i}.txt").read_text().splitlines() if "=" in l)
    results.append(kv)
cpu = [float(r["cpu_avg_percent_one_core"]) for r in results]
rss_avg = [float(r["rss_avg_mib"]) for r in results]
rss_peak = [float(r["rss_peak_mib"]) for r in results]
sensors = json.loads((out / "sensors.json").read_text())
statuses = {}
for s in sensors["sensors"]:
    statuses[s["status"]] = statuses.get(s["status"], 0) + 1

virt = host.get("virtualization", "unknown")
physical = virt == "none"
print(f"# Agent evidence: {host['host_class']}\n")
print(f"- Collected (UTC): {host['collected_utc']}")
print(f"- Distribution / kernel: {host.get('distribution', 'unknown')} / {host['kernel']}")
print(f"- Logical CPUs / memory: {host['logical_cpus']} / {host['memory_mib']} MiB")
print(f"- Virtualization: `{virt}`" + ("" if physical else " — **not a physical host; do not record as physical-host evidence**"))
if host.get("agent_source") == "binary":
    print(f"- Agent: `{host['agent_version']}`, prebuilt binary `{host['agent_binary']}` (sha256 `{host['agent_sha256']}`)")
else:
    print(f"- Agent: `{host['agent_version']}`, built from commit `{host['agent_commit']}` with {host['go_version']}")
print(f"- Runs: {runs} × {results[0]['measurement_seconds']} s measurement after {results[0]['warmup_seconds']} s warmup, interval {results[0]['interval']}")
print(f"- Notes: {host.get('notes') or '(none recorded)'}\n")
print("| Measure | Median | Min | Max | Target (goal, not a guarantee) |")
print("|---|---|---|---|---|")
print(f"| Average CPU, % of one core | {statistics.median(cpu):.3f} | {min(cpu):.3f} | {max(cpu):.3f} | < 1% |")
print(f"| Average RSS, MiB | {statistics.median(rss_avg):.2f} | {min(rss_avg):.2f} | {max(rss_avg):.2f} | < 50 MiB |")
print(f"| Peak RSS, MiB | {statistics.median(rss_peak):.2f} | {min(rss_peak):.2f} | {max(rss_peak):.2f} | < 50 MiB |")
print()
print(f"Temperature sensors: {sensors['usableSensors']} usable of {len(sensors['sensors'])} discovered; statuses {json.dumps(statuses) if statuses else '{} (no sensor inputs found)'}.")
if sensors["usableSensors"] == 0:
    print("No usable temperature sensor: the agent sends no temperature samples and the host shows as `sensor_missing`.")
print("\nRaw outputs: `host.txt`, `sensors.json`, `benchmark-run-*.txt` in this directory.")
PY
cat "$out/summary.md"
