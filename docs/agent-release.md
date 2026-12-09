# Agent releases, install, update, and rollback

## Release artifacts

Push a version tag such as `v0.2.0` to run `.github/workflows/release-agent.yml`. The workflow is configured to build versioned Linux amd64 and arm64 tarballs with Go 1.22, emit `SHA256SUMS`, create a GitHub Release, and attach GitHub build provenance attestations. No release artifact exists until this workflow has completed for a tag.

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

Configure the actual service manager to use `/opt/servitor-agent/current` and the normal protected enrollment/credential-file flow. The repository does not yet ship a systemd unit or production service configuration. Do not put enrollment tokens or agent credentials in command history or unit files.

## Roll back

Use a previously installed version. Activation validates that the release binary exists before switching the symlink:

```sh
sudo bash scripts/install-agent.sh activate v0.1.0
```

Restart the agent using the deployment's service manager and verify telemetry/health after the switch. Keep at least one known-good release installed until the rollback is verified.

## Release limitations

The workflow is configured for reproducible Go builds and to publish checksums and provenance. The first release run, installed-host verification, signed package verification from a clean customer environment, and update/rollback drills remain unverified until performed and recorded. A GitHub-hosted CI build is not hardware compatibility evidence.
