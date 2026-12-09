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

## Measurement status

No representative-host measurements are checked in yet. CI builds and tests the agent on GitHub-hosted Linux runners, but those runners are not the reference hardware profiles above. Capture and retain at least three runs per profile with the specified host metadata before presenting the targets as measured performance.

The harness measures agent CPU and RSS only. It does not measure database/API load, policy evaluation latency, notification dispatch, or provider delivery latency. For an end-to-end thermal test, record the time from the sample being accepted to the notification intent/dispatch outcome separately from any time a downstream email or push provider takes to deliver it. The current API records notification attempts as `skipped`; therefore there is no provider-delivery measurement to report.
