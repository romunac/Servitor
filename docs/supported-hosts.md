# Supported host and sensor matrix

The agent currently contains Linux collectors only. The table below separates build/CI evidence from runtime support: a successful cross-build does not prove that the agent runs correctly on a representative physical host. No production host class is declared supported until the corresponding runtime and benchmark evidence is recorded.

## Host matrix

| Operating system / architecture | Current evidence | Support status |
|---|---|---|
| Linux x86_64 (amd64) | CI is configured to run agent tests and release builds on Ubuntu x86_64. This does not validate any particular distribution, kernel, or hardware; no workflow result is recorded for this change yet. | CI workflow configured; result pending; production support not established. |
| Linux ARM64 (arm64) | CI is configured to cross-compile the release binary. No ARM64 runtime or sensor run has been recorded. | Cross-build workflow configured; runtime unverified. |
| Other Linux architectures, Windows, macOS, BSD | No collector implementation or CI evidence. | Not supported / not validated. |

Candidate physical benchmark profiles are listed in [the agent benchmark procedure](agent-benchmark-baseline.md). They remain candidates, not approved support tiers.

## Sensor sources

| Metric | Linux source | Current behavior | Evidence status |
|---|---|---|---|
| CPU utilization | `/proc/stat` | Reads aggregate CPU counters and computes a sample over a short interval. `guest` and `guest_nice` are excluded from the total because the kernel already counts them in `user` and `nice`. | Implemented; hardware/profile performance not measured. |
| Memory utilization | `/proc/meminfo` | Uses `MemTotal` and `MemAvailable`. | Implemented; hardware/profile performance not measured. |
| Temperature | `/sys/class/hwmon/hwmon*/temp*_input` and `/sys/class/thermal/thermal_zone*/temp` | Reads available values, converts millidegrees Celsius, and drops values outside -40..200 C. Each reading's `source` names one sensor: `hwmonN/<chip name>/<kernel label or tempN>` (for example `hwmon0/coretemp/Core 0`) or `thermal_zoneN/<type>`. `hwmonN` numbering can change across reboots, so compare the chip name and label rather than the number. It does not interpret sensor meaning or apply hardware-specific thresholds. | Implemented; sensor/vendor compatibility not validated. |

No sensor is guaranteed to be present or enabled. Missing temperature inputs must be reported as unavailable; they must not be interpreted as a safe temperature. Alert policies are operational aids and do not replace hardware thermal protection.

## Evidence required to change support status

For each proposed host class, record the exact distribution and release, kernel, architecture, CPU model/count, memory, Go version, agent commit, sampling interval, sensor availability, and repeated benchmark output. Run the enrollment/telemetry smoke test on that class. Keep unsupported combinations explicitly marked unverified rather than inferring compatibility from a successful build.
