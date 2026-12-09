#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: $0 install <version-tag> | activate <installed-version-tag>" >&2
}

action="${1:-}"
version="${2:-}"
if [[ "$action" != "install" && "$action" != "activate" ]] ||
  ! [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]]; then
  usage
  exit 2
fi
if [[ "$EUID" -ne 0 ]]; then
  echo "Run this command as root (for example, with sudo)." >&2
  exit 1
fi

install_root="/opt/servitor-agent"
release_dir="$install_root/releases/$version"
if [[ "$action" == "install" ]]; then
  case "$(uname -m)" in
    x86_64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    *)
      echo "Unsupported architecture: $(uname -m)" >&2
      exit 1
      ;;
  esac

  asset="servitor-agent-${version}-linux-${arch}.tar.gz"
  release_url="https://github.com/romunac/Servitor/releases/download/${version}"
  temp_dir="$(mktemp -d)"
  trap 'rm -rf "$temp_dir"' EXIT

  curl --fail --location --silent --show-error "$release_url/$asset" --output "$temp_dir/$asset"
  curl --fail --location --silent --show-error "$release_url/SHA256SUMS" --output "$temp_dir/SHA256SUMS"
  awk -v asset="$asset" '$2 == asset { print; found = 1 } END { if (!found) exit 1 }' \
    "$temp_dir/SHA256SUMS" > "$temp_dir/checksum"
  (cd "$temp_dir" && sha256sum --check checksum)
  gh attestation verify "$temp_dir/$asset" --repo romunac/Servitor
  mkdir -p "$release_dir"
  tar --extract --gzip --file "$temp_dir/$asset" --directory "$release_dir" \
    --no-same-owner --no-same-permissions VERSION servitor-agent
  chmod 0755 "$release_dir/servitor-agent"
  if [[ "$(cat "$release_dir/VERSION")" != "$version" ]]; then
    echo "Package version does not match the requested version." >&2
    exit 1
  fi
fi

if [[ ! -x "$release_dir/servitor-agent" ]]; then
  echo "Installed agent version not found: $version" >&2
  exit 1
fi

mkdir -p "$install_root"
link_tmp="$install_root/.current-${version}-$$"
ln -s "releases/$version/servitor-agent" "$link_tmp"
mv -Tf "$link_tmp" "$install_root/current"
printf 'Activated Servitor agent %s at %s/current\n' "$version" "$install_root"
