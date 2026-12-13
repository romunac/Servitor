# Agent releases, install, update, and rollback

## Release artifacts

Push a version tag such as `v0.2.0` to run `.github/workflows/release-agent.yml`. The tag must be `vMAJOR.MINOR.PATCH` or `vMAJOR.MINOR.PATCH-rc.N` and must point at a commit on `main`; the workflow then runs the full CI suite (`.github/workflows/ci.yml`) and stops before building if any check fails. A `-rc.N` tag is published as a GitHub pre-release. The workflow is configured to build versioned Linux amd64 and arm64 tarballs with Go 1.26, emit `SHA256SUMS`, create a GitHub Release, and attach GitHub build provenance attestations. No release artifact exists until this workflow has completed for a tag.

Each package contains `servitor-agent` and a `VERSION` file. The binary reports the tag as its agent version. Verify a downloaded artifact and its provenance before installation:

```sh
sha256sum -c SHA256SUMS
gh attestation verify servitor-agent-v0.2.0-linux-amd64.tar.gz --repo romunac/Servitor
```

Replace the example version and architecture with the artifact being installed. Install `gh` and authenticate it as required to verify the attestation.

## Install or update

The installer supports Linux x86_64 and ARM64, verifies the downloaded asset against the release checksum manifest and GitHub build provenance, installs it under `/opt/servitor-agent/releases/<version>`, and atomically switches `/opt/servitor-agent/current` to the new binary. It requires `curl`, `awk`, `sha256sum`, `tar`, and an authenticated GitHub CLI (`gh`). It retains prior version directories and does not stop or restart a service.

```sh
sudo bash scripts/install-agent.sh install v0.2.0
/opt/servitor-agent/current --api https://api.example.invalid --host-id <host-uuid>
```

Use the hardened systemd unit in `deploy/systemd/servitor-agent.service`. It runs `/opt/servitor-agent/current` as the `servitor-agent` user and keeps the credential and offline spool in `/var/lib/servitor-agent`, outside the release directories, so upgrades and rollbacks never touch them. Settings go in `/etc/servitor-agent/agent.env` (`SERVITOR_API`, `SERVITOR_HOST_ID`).

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin servitor-agent
sudo install -m 0644 deploy/systemd/servitor-agent.service /etc/systemd/system/
sudo install -d -m 0750 /etc/servitor-agent
printf 'SERVITOR_API=https://api.example.invalid\nSERVITOR_HOST_ID=<host-uuid>\n' | sudo tee /etc/servitor-agent/agent.env >/dev/null
sudo chown root:servitor-agent /etc/servitor-agent/agent.env && sudo chmod 0640 /etc/servitor-agent/agent.env
sudo install -d -o servitor-agent -g servitor-agent -m 0700 /var/lib/servitor-agent
# Enroll once, in the foreground, as the service user. Paste the one-time token at the
# prompt (it stays out of shell history), then stop the agent with Ctrl-C once
# /var/lib/servitor-agent/agent-credential exists.
# The token travels in the environment, never on the command line (argv is visible to every user).
read -rsp 'Enrollment token: ' SERVITOR_ENROLL_TOKEN; echo; export SERVITOR_ENROLL_TOKEN
sudo --preserve-env=SERVITOR_ENROLL_TOKEN -u servitor-agent /opt/servitor-agent/current \
  --api https://api.example.invalid --host-id <host-uuid> \
  --credential-file /var/lib/servitor-agent/agent-credential --spool /var/lib/servitor-agent/spool.jsonl
unset SERVITOR_ENROLL_TOKEN
sudo systemctl daemon-reload && sudo systemctl enable --now servitor-agent
```

Do not put enrollment tokens or agent credentials in command history or unit files.

For hosts without GitHub access, download the package and `SHA256SUMS` elsewhere and use `install-file`. The checksum is always verified, and provenance too when `gh` is available:

```sh
sudo bash scripts/install-agent.sh install-file v0.2.0 servitor-agent-v0.2.0-linux-amd64.tar.gz SHA256SUMS
```

`install-agent.sh current` prints the active version and `list` lists the installed ones. Activation refuses a binary that does not report the requested version (`--version`).

## Roll back

Use a previously installed version (`install-agent.sh list` shows them). Activation validates that the release binary exists before switching the symlink:

```sh
sudo bash scripts/install-agent.sh activate v0.2.0-rc.2   # the version you are rolling back to
```

Then `sudo systemctl restart servitor-agent`, and verify: `/opt/servitor-agent/current --version`, `systemctl status servitor-agent`, and the host's `lastSeenAt`/`agentVersion` in the fleet view. Keep at least one known-good release installed until the rollback is verified.

## Upgrade and rollback drill

`scripts/agent-upgrade-rollback-drill.sh` performs install → API outage (agent spools) → upgrade → spool drains → rollback → refused activation of a broken release, all through `install-agent.sh`. After each step it checks that:

- the active binary reports the expected version and sends telemetry;
- the credential file is byte-identical, mode 0600, and is the credential the agent presents;
- the agent arguments are unchanged;
- every batch spooled before the upgrade is delivered afterwards, with its original `agentVersion`.

```sh
bash scripts/agent-upgrade-rollback-drill.sh                       # two locally built versions (runs in CI)
DRILL_MODE=release DRILL_FROM=v0.2.0-rc.2 DRILL_TO=v0.2.0-rc.3 \
  DRILL_PACKAGE_DIR=./downloaded-assets bash scripts/agent-upgrade-rollback-drill.sh   # published assets
```

`release` mode needs two published releases. Today only `v0.2.0-rc.2` has assets (the `v0.2.0-rc.1` tag failed CI and was never published), so this example works once `v0.2.0-rc.3` or a later release exists. Every release names its manifest `SHA256SUMS`, so download each release's tarball and manifest into its own folder and combine the manifests into `DRILL_PACKAGE_DIR`:

```sh
mkdir -p downloaded-assets
for v in v0.2.0-rc.2 v0.2.0-rc.3; do
  gh release download "$v" --repo romunac/Servitor --dir "assets-$v" \
    --pattern "servitor-agent-$v-linux-$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/').tar.gz" --pattern SHA256SUMS
  cp "assets-$v"/*.tar.gz downloaded-assets/
  cat "assets-$v/SHA256SUMS" >>downloaded-assets/SHA256SUMS.all
done
```

**Checklist for an installed host** (the drill runs the agent as a child process; on a real host, use the service):

The host needs a Servitor API to enroll against and send telemetry to. Until a production API is deployed (#19), run one with the README's local setup on a machine the host can reach, and point `SERVITOR_API` at it.

1. Record the host profile (`scripts/collect-host-evidence.sh` output), the two release tags, and the artifact checksums.
2. `install v_old`, then `systemctl restart`. Confirm telemetry arrives with `agentVersion=v_old`, and note `sha256sum /var/lib/servitor-agent/agent-credential`.
3. Block the API (for example with a firewall rule) for at least two intervals, and confirm `/var/lib/servitor-agent/spool.jsonl` grows.
4. `install v_new`, then `systemctl restart`, then unblock the API. Confirm `agentVersion=v_new`, that the spool drains, that the spooled batches appear, and that the credential hash is unchanged.
5. `activate v_old`, then `systemctl restart`. Confirm `agentVersion=v_old`, health, and the credential hash.
6. Record each command, the times and the outcome in the table below, along with any failure and how it was recovered.

| Date (UTC) | Mode | Host | From → to | Result |
|---|---|---|---|---|
| 2026-12-10 | `local` drill (development container, amd64; not a supported-host run) | Ubuntu 24.04 container | v0.0.1-drill.1 → v0.0.1-drill.2 → rollback | Passed: 3 spooled batches delivered after upgrade, credential and config unchanged, broken release refused |

### Found during the drill work

The release workflow injected the version with `-X github.com/servitor/agent/cmd/servitor-agent.version=…`. Go ignores that for a `main` package, so released binaries would have reported `0.1.0`. It now uses `-X main.version=…`, and the workflow fails if the built binary does not report the tag.

## Release limitations

The workflow is configured for reproducible Go builds and to publish checksums and provenance. The first release run published `v0.2.0-rc.2` as a pre-release on 2026-12-11, with amd64 and arm64 tarballs and `SHA256SUMS`. Installed-host verification on a supported host, provenance verification from a clean customer environment, and a `release`-mode drill on an installed host remain open (#18). A GitHub-hosted CI build, or the local drill, is not hardware compatibility evidence.
