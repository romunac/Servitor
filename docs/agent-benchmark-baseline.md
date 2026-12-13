# Agent benchmark baseline

## Baseline definition

The current engineering goals are **under 1% average CPU** and **under 50 MiB resident memory** for the agent. These are targets, not measured results or service guarantees. Report CPU as a percentage of one logical core; report resident set size (RSS), not Go heap allocation alone.

Use the same agent commit and sampling interval for every run. The harness defaults to a 60-second warmup followed by 300 seconds of measurement at a 1-second collection interval. It sends telemetry to a local HTTP stub that returns `202`, keeping provider, network, and API/database load out of the agent measurement. The script samples the agent's Linux `/proc` CPU time and RSS once per second.

## Host conditions and coverage

Run on an otherwise idle, supported Linux host. Record the distro/release, kernel, CPU architecture and model, logical CPU count, installed memory, agent commit, Go version, sensor count/availability, and sampling interval. Keep power/performance settings and background load stable; repeat noisy runs and report each result rather than selecting only the best.

The following are candidate reference profiles for establishing coverage, not yet an approved support matrix:

| Profile | Suggested host |
|---|---|
| Small x86_64 | 2 vCPU, 4 GiB RAM |
| Standard x86_64 | 4 vCPU, 8 GiB RAM |
| ARM64 | 4 vCPU, 8 GiB RAM |

Run each profile at least three times. Preserve the raw output with the host metadata, and report the median average CPU and median/maximum RSS across runs. Do not combine different architectures or host classes into one result.

## Run

From the repository root on Linux with Go, Python 3, and curl installed:

```sh
BENCHMARK_HOST_CLASS="small-x86_64" \
BENCHMARK_WARMUP_SECONDS=60 \
BENCHMARK_DURATION_SECONDS=300 \
BENCHMARK_INTERVAL=1s \
bash scripts/benchmark-agent.sh | tee benchmark-small-x86_64.txt
```

Use a distinct `BENCHMARK_HOST_CLASS` and output file for every host/run. The output includes detected kernel, architecture, CPU count, memory, agent commit, Go version, CPU percentage, average RSS, and peak RSS. If an HTTP stub or sensor is unavailable, record that condition; do not treat missing temperature sensors as a representative hardware run.

## Collecting evidence for a host profile

`scripts/collect-host-evidence.sh` wraps the benchmark for one host profile. It records:

- host metadata: OS, kernel, CPU, memory, virtualization type, DMI vendor and model (serial numbers are not read);
- the agent's sensor discovery report (`servitor-agent --list-sensors`);
- `EVIDENCE_RUNS` benchmark runs (default 3).

It writes everything to `evidence/<host-class>-<timestamp>/`, with a `summary.md` showing the median, minimum and maximum against the targets.

```sh
BENCHMARK_HOST_CLASS=standard-x86_64 EVIDENCE_RUNS=3 \
BENCHMARK_NOTES="idle 1U server, ambient ~22 C, performance governor, no other agents" \
bash scripts/collect-host-evidence.sh
```

To measure the release that is installed on the host rather than a build of this checkout, set `SERVITOR_AGENT_BIN`. The host then needs only the repository's scripts, Python 3 and curl, not Go or git, and the evidence records the binary's version and SHA-256 so it can be matched to the release's `SHA256SUMS`:

```sh
SERVITOR_AGENT_BIN=/opt/servitor-agent/current BENCHMARK_HOST_CLASS=standard-x86_64 \
bash scripts/collect-host-evidence.sh
```

`scripts/benchmark-agent.sh` takes the same variable.

Each benchmark output now also records start and finish times (UTC), virtualization (`systemd-detect-virt`), CPU governor, load average, agent version and free-text notes. The summary marks any run where `virtualization` is not `none` as **not physical-host evidence**. Review the directory before committing it, and link it from the table below.

## Measurement status

| Profile | Host and conditions | Runs | Median CPU (% of one core) | Median / max RSS | Sensors | Status |
|---|---|---|---|---|---|---|
| Small x86_64 | — | 0 | — | — | — | **Unvalidated** |
| Standard x86_64 | — | 0 | — | — | — | **Unvalidated** |
| ARM64 | — | 0 | — | — | — | **Unvalidated** |

No physical-host measurement has been recorded yet. This work was done in a cloud development container, not a supported physical host, so its results are not entered above. As a check that the harness works, a 2 × 4-second smoke run there (`virtualization=docker`) measured about 0.1% CPU and 8.7 MiB RSS, with no temperature inputs found. That is not evidence for any profile.

CI builds and tests the agent on GitHub-hosted runners, and those runners are not reference hardware either. Capture and keep at least three runs per profile, with the host metadata, before presenting the targets as measured performance.

### Known limitations

- The harness measures agent CPU and RSS against a local stub. It does not measure API or database load, policy evaluation, or notification delivery. For those, see [alert delivery evidence](alert-delivery.md#evidence-recorded).
- Each collection cycle reads `/proc/stat` twice, 100 ms apart. CPU cost scales with the sampling interval (default 5 s in production, 1 s in the benchmark), so the benchmark is deliberately pessimistic.
- Results from VMs, containers or CI runners must be labelled as such and never stand in for a physical profile.
