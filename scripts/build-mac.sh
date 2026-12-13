#!/usr/bin/env bash
# Build Friday for macOS as a universal (Intel + Apple silicon) .app/.dmg
# with an ad-hoc signature. No paid Developer ID and no notarization, so
# Gatekeeper warnings on other Macs are expected (see docs/INSTALL.md,
# "macOS — local ad-hoc build").
#
# Usage: scripts/build-mac.sh [--help]
#
# The app version comes from package.json (the version field in
# src-tauri/tauri.conf.json is deliberately stale, see AGENTS.md §8), so
# this script temporarily syncs it into tauri.conf.json for the bundler
# and restores the original file on exit.
#
# Exit codes: 0 = built and signed, 1 = prerequisite or build failure,
# 2 = bad usage. No secrets are read or needed.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/build-mac.sh [--help]

Builds a universal macOS app + DMG (ad-hoc signed, not notarized):
  pnpm tauri build --target universal-apple-darwin --bundles app,dmg

Prerequisites:
  - macOS (codesign ships with Xcode and the Command Line Tools)
  - Node 22+, pnpm 9+, stable Rust via rustup
  - rustup target add aarch64-apple-darwin x86_64-apple-darwin

The version is read from package.json and printed with the artifact
paths at the end. On another Mac the app still needs the quarantine
removal described in docs/INSTALL.md.
EOF
}

case "${1:-}" in
  "") ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    echo "error: unknown argument: $1" >&2
    usage >&2
    exit 2
    ;;
esac
if [ "$#" -gt 1 ]; then
  echo "error: expected at most one argument" >&2
  usage >&2
  exit 2
fi

# Always work from the repo root, wherever the script is invoked from.
cd "$(dirname "$0")/.." || exit 1

if [ "$(uname -s)" != "Darwin" ]; then
  echo "error: build-mac.sh must run on macOS (got $(uname -s)); use the macos-latest CI job instead" >&2
  exit 1
fi

missing=""
for tool in node pnpm rustup codesign; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    missing="${missing}  - ${tool} not found in PATH
"
  fi
done
if [ -z "$missing" ]; then
  installed=$(rustup target list --installed)
  for target in aarch64-apple-darwin x86_64-apple-darwin; do
    case "$installed" in
      *"$target"*) ;;
      *) missing="${missing}  - Rust target ${target} not installed (run: rustup target add ${target})
" ;;
    esac
  done
fi
if [ -n "$missing" ]; then
  echo "error: missing prerequisites for the macOS build:" >&2
  printf '%s' "$missing" >&2
  exit 1
fi

if ! version=$(node -p "require('./package.json').version"); then
  echo "error: could not read the version from package.json" >&2
  exit 1
fi
case "$version" in
  [0-9]*.[0-9]*.[0-9]*)
    ;;
  *)
    echo "error: package.json version does not look like X.Y.Z (got '${version:-}')" >&2
    exit 1
    ;;
esac
echo "Building Friday ${version} (universal-apple-darwin, bundles app+dmg)..."

# Sync the version into tauri.conf.json for this build only (the bundler
# takes the version from there, not from package.json), restoring the
# original file on exit — same sync as .github/workflows/release.yml.
conf="src-tauri/tauri.conf.json"
conf_backup=""
restore_conf() {
  if [ -n "$conf_backup" ] && [ -f "$conf_backup" ]; then
    cp "$conf_backup" "$conf"
    rm -f "$conf_backup"
    conf_backup=""
  fi
}
trap restore_conf EXIT

conf_backup=$(mktemp)
cp "$conf" "$conf_backup"
FRIDAY_VERSION="$version" node - <<'NODE'
const fs = require('fs');
const path = 'src-tauri/tauri.conf.json';
const conf = JSON.parse(fs.readFileSync(path, 'utf8'));
conf.version = process.env.FRIDAY_VERSION;
fs.writeFileSync(path, JSON.stringify(conf, null, 2) + '\n');
NODE

pnpm tauri build --target universal-apple-darwin --bundles app,dmg

bundle_dir="src-tauri/target/universal-apple-darwin/release/bundle"
if [ ! -d "$bundle_dir/macos" ]; then
  echo "error: bundle directory $bundle_dir/macos not found after the build" >&2
  ls -R "$bundle_dir" >&2 || true
  exit 1
fi
app_path=$(find "$bundle_dir/macos" -maxdepth 1 -name '*.app' -type d | sort | awk 'NR == 1')
if [ -z "$app_path" ]; then
  echo "error: no .app found under $bundle_dir/macos after the build" >&2
  exit 1
fi

# Ad-hoc sign (identity "-"). Tauri usually signs ad-hoc already; signing
# again guarantees the .app that ships has a valid local signature.
codesign --force --deep -s - "$app_path"
codesign --verify --deep --strict "$app_path"

if [ ! -d "$bundle_dir/dmg" ]; then
  echo "error: bundle directory $bundle_dir/dmg not found after the build" >&2
  ls -R "$bundle_dir" >&2 || true
  exit 1
fi
dmg_path=$(find "$bundle_dir/dmg" -maxdepth 1 -name '*.dmg' -type f | sort | awk 'NR == 1')
if [ -z "$dmg_path" ]; then
  echo "error: no .dmg found under $bundle_dir/dmg after the build" >&2
  exit 1
fi

echo "macOS build artifacts (ad-hoc signed, not notarized):"
echo "  app: $app_path"
echo "  dmg: $dmg_path"
