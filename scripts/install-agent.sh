#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<USAGE
Usage: $0 install <version-tag>
       $0 install-file <version-tag> <package.tar.gz> <SHA256SUMS>
       $0 activate <installed-version-tag>
       $0 current
       $0 list

install       download a GitHub release, verify its checksum and provenance, activate it
install-file  install an already-downloaded package (offline hosts, drills); the
              checksum is always verified, and provenance too unless
              SERVITOR_SKIP_PROVENANCE=1 (only for locally built drill packages)
activate      switch to an installed version (upgrade or rollback)
current       print the active version
list          list installed versions

SERVITOR_INSTALL_ROOT overrides /opt/servitor-agent (drills and tests only).
The service is not restarted: restart it with your service manager.
USAGE
}

action="${1:-}"
version="${2:-}"
case "$action" in
  current | list) ;;
  install | install-file | activate)
    if ! [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]]; then
      usage
      exit 2
    fi
    ;;
  *)
    usage
    exit 2
    ;;
esac

install_root="${SERVITOR_INSTALL_ROOT:-/opt/servitor-agent}"
if [[ "$install_root" == "/opt/servitor-agent" && "$EUID" -ne 0 && "$action" != "current" && "$action" != "list" ]]; then
  echo "Run this command as root (for example, with sudo)." >&2
  exit 1
fi

if [[ "$action" == "current" ]]; then
  target="$(readlink "$install_root/current" 2>/dev/null || true)"
  if [[ -z "$target" ]]; then
    echo "No active version" >&2
    exit 1
  fi
  basename "$(dirname "$target")"
  exit 0
fi
if [[ "$action" == "list" ]]; then
  ls -1 "$install_root/releases" 2>/dev/null || true
  exit 0
fi

release_dir="$install_root/releases/$version"

# Unpack a package whose checksum (and provenance) were already verified.
unpack() {
  local package="$1"
  mkdir -p "$release_dir"
  tar --extract --gzip --file "$package" --directory "$release_dir" \
    --no-same-owner --no-same-permissions VERSION servitor-agent
  chmod 0755 "$release_dir/servitor-agent"
  if [[ "$(cat "$release_dir/VERSION")" != "$version" ]]; then
    echo "Package version does not match the requested version." >&2
    rm -rf "$release_dir"
    exit 1
  fi
}

# Verify `asset` in `dir` against the SHA256SUMS file `sums`.
verify_checksum() {
  local dir="$1" asset="$2" sums="$3"
  awk -v asset="$asset" '$2 == asset { print; found = 1 } END { if (!found) exit 1 }' \
    "$sums" > "$dir/checksum" || {
    echo "No checksum for $asset" >&2
    exit 1
  }
  (cd "$dir" && sha256sum --check checksum)
}

if [[ "$action" == "install" || "$action" == "install-file" ]]; then
  case "$(uname -m)" in
    x86_64) arch="amd64" ;;
    aarch64 | arm64) arch="arm64" ;;
    *)
      echo "Unsupported architecture: $(uname -m)" >&2
      exit 1
      ;;
  esac
  asset="servitor-agent-${version}-linux-${arch}.tar.gz"
  temp_dir="$(mktemp -d)"
  trap 'rm -rf "$temp_dir"' EXIT

  if [[ "$action" == "install" ]]; then
    release_url="https://github.com/romunac/Servitor/releases/download/${version}"
    curl --fail --location --silent --show-error "$release_url/$asset" --output "$temp_dir/$asset"
    curl --fail --location --silent --show-error "$release_url/SHA256SUMS" --output "$temp_dir/SHA256SUMS"
    verify_checksum "$temp_dir" "$asset" "$temp_dir/SHA256SUMS"
    gh attestation verify "$temp_dir/$asset" --repo romunac/Servitor
  else
    package="${3:-}"
    sums="${4:-}"
    if [[ ! -f "$package" || ! -f "$sums" ]]; then
      usage
      exit 2
    fi
    if [[ "$(basename "$package")" != "$asset" ]]; then
      echo "Expected package $asset for this host, got $(basename "$package")" >&2
      exit 1
    fi
    cp "$package" "$temp_dir/$asset"
    verify_checksum "$temp_dir" "$asset" "$sums"
    if [[ "${SERVITOR_SKIP_PROVENANCE:-0}" == "1" ]]; then
      echo "WARNING: provenance not verified (SERVITOR_SKIP_PROVENANCE=1); drill packages only." >&2
    else
      gh attestation verify "$temp_dir/$asset" --repo romunac/Servitor
    fi
  fi
  unpack "$temp_dir/$asset"
fi

if [[ ! -x "$release_dir/servitor-agent" ]]; then
  echo "Installed agent version not found: $version" >&2
  exit 1
fi
if [[ "$("$release_dir/servitor-agent" --version 2>/dev/null || true)" != "$version" ]]; then
  echo "Binary in $release_dir does not report version $version; not activating." >&2
  exit 1
fi

mkdir -p "$install_root"
previous="$(readlink "$install_root/current" 2>/dev/null || true)"
link_tmp="$install_root/.current-${version}-$$"
ln -s "releases/$version/servitor-agent" "$link_tmp"
mv -Tf "$link_tmp" "$install_root/current"
printf 'Activated Servitor agent %s at %s/current (previous: %s)\n' "$version" "$install_root" "${previous:-none}"
printf 'Restart the agent service to run it, for example: systemctl restart servitor-agent\n'
