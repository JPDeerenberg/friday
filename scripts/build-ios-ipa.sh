#!/usr/bin/env bash
# Build an unsigned Friday IPA for sideloading (Sideloadly re-signs it
# with a free Apple ID). Two routes, in the order from docs/INSTALL.md:
#
# Route A (default, unsigned): build with Tauri's own --no-sign flag,
#   then publish the resulting IPA as build/Friday-<version>.ipa:
#     pnpm tauri ios init     # once; creates src-tauri/gen/apple
#     pnpm tauri ios build --target aarch64 --debug --no-sign
#   A raw `xcodebuild archive ... CODE_SIGNING_ALLOWED=NO` does NOT
#   work here: Tauri's generated project has a "Build Rust Code" phase
#   that runs `tauri ios xcode-script`, which requires
#   .tauri/cli-options-server.json written by a parent
#   `tauri ios build` process (raw xcodebuild fails with
#   "the `tauri ios dev` or `tauri ios build` command must be
#   running"), and signing-related env vars are not forwarded by the
#   Tauri CLI. Tauri already packs Payload/<App>.app into its .ipa.
#   `pnpm tauri ios init` requires XcodeGen (`xcodegen`), CocoaPods
#   (`pod`) and libimobiledevice (`idevice_id`) on PATH — normally via
#   Homebrew, but user-local installs (e.g. ~/.local/bin) work too.
#
# Route B (--debugging): let Tauri export a debugging IPA signed with a
#   free Personal Team:
#     pnpm tauri ios build --target aarch64 --export-method debugging
#   then copy the exported .ipa to build/Friday-<version>.ipa. The
#   Personal Team must be selected in Xcode first.
#
# Full Xcode is required (Command Line Tools alone provide neither
# xcodebuild nor simctl). On the 2026-12-13 spike machine Xcode.app was
# not installed and src-tauri/gen/apple did not exist (docs/BASELINE.md),
# so on that machine this script prints the missing prerequisites and
# exits 1 without building anything; neither route is verified there.
#
# Free Apple ID limits apply to both routes (see docs/INSTALL.md):
# roughly 7-day signing expiry and at most ~3 sideloaded apps.
#
# Exit codes: 0 = IPA written, 1 = missing prerequisites or build
# failure, 2 = bad usage. No secrets are read; signing happens later,
# on a Mac with your Apple ID (Sideloadly) or in Xcode (Route B).
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/build-ios-ipa.sh [--debugging] [--help]

Default (Route A, unsigned): runs
pnpm tauri ios build --target aarch64 --debug --no-sign (raw
xcodebuild archive fails: the Tauri "Build Rust Code" phase needs
.tauri/cli-options-server.json from a parent tauri ios build), then
publishes the produced IPA as build/Friday-<version>.ipa. Re-sign
that IPA with Sideloadly and a free Apple ID before installing it (see
docs/INSTALL.md, "Sideloadly checklist"). Free-account limits apply:
roughly 7-day signing expiry, at most ~3 sideloaded apps at a time.

--debugging (Route B): runs
  pnpm tauri ios build --target aarch64 --export-method debugging
which needs a free Personal Team selected in Xcode, then copies the
exported .ipa to build/Friday-<version>.ipa.

Prerequisites (the script lists everything missing and exits 1):
  - macOS with full Xcode: `xcodebuild -version` must succeed
    (Command Line Tools alone are not enough; see docs/BASELINE.md)
  - src-tauri/gen/apple exists: run `pnpm tauri ios init` once
  - rustup target add aarch64-apple-ios
  - node, pnpm, and (Route A) zip

The version is read from package.json. Like scripts/build-mac.sh, the
script temporarily syncs it into src-tauri/tauri.conf.json for the
build (that field stays stale in the repo, see AGENTS.md §8) and
restores the original file on exit.
EOF
}

route="unsigned"
case "${1:-}" in
  "") ;;
  -h | --help)
    usage
    exit 0
    ;;
  --debugging)
    route="debugging"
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
repo_root=$(pwd)

# Cleanup context for the EXIT trap (version sync + staging dir). Both
# start empty and are filled in only after the prerequisite checks pass.
conf="src-tauri/tauri.conf.json"
conf_backup=""
staging=""
cleanup() {
  if [ -n "$conf_backup" ] && [ -f "$conf_backup" ]; then
    cp "$conf_backup" "$conf"
    rm -f "$conf_backup"
    conf_backup=""
  fi
  if [ -n "$staging" ] && [ -d "$staging" ]; then
    rm -rf "$staging"
  fi
}
trap cleanup EXIT

missing=""
if [ "$(uname -s)" != "Darwin" ]; then
  missing="${missing}  - macOS (got $(uname -s)); run this on a Mac or use the macos-15 CI job
"
fi
for tool in node pnpm; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    missing="${missing}  - ${tool} not found in PATH
"
  fi
done
if [ "$route" = "unsigned" ] && ! command -v zip >/dev/null 2>&1; then
  missing="${missing}  - zip not found in PATH (needed to pack the IPA, Route A)
"
fi
if ! xcodebuild -version >/dev/null 2>&1; then
  missing="${missing}  - full Xcode: 'xcodebuild -version' fails (Command Line Tools alone are not enough; Xcode.app was not installed on the 2026-12-13 spike machine, see docs/BASELINE.md)
"
fi
if [ ! -d "src-tauri/gen/apple" ]; then
  missing="${missing}  - src-tauri/gen/apple missing (run: pnpm tauri ios init)
"
fi
if ! command -v rustup >/dev/null 2>&1; then
  missing="${missing}  - rustup not found in PATH (install stable Rust via rustup)
"
else
  installed=$(rustup target list --installed)
  case "$installed" in
    *aarch64-apple-ios*) ;;
    *) missing="${missing}  - Rust target aarch64-apple-ios not installed (run: rustup target add aarch64-apple-ios aarch64-apple-ios-sim)
" ;;
  esac
fi
if [ -n "$missing" ]; then
  echo "error: cannot build the IPA; missing prerequisites:" >&2
  printf '%s' "$missing" >&2
  echo "See docs/BASELINE.md (machine state) and docs/INSTALL.md (Apple sections)." >&2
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
ipa_rel="build/Friday-${version}.ipa"

# Sync the version into tauri.conf.json for this build only (same sync
# as .github/workflows/release.yml), restoring the original on exit.
conf_backup=$(mktemp)
cp "$conf" "$conf_backup"
FRIDAY_VERSION="$version" node - <<'NODE'
const fs = require('fs');
const path = 'src-tauri/tauri.conf.json';
const conf = JSON.parse(fs.readFileSync(path, 'utf8'));
conf.version = process.env.FRIDAY_VERSION;
fs.writeFileSync(path, JSON.stringify(conf, null, 2) + '\n');
NODE

mkdir -p build

if [ "$route" = "debugging" ]; then
  echo "Route B: building a debugging IPA (Personal Team) for Friday ${version}..."
  pnpm tauri ios build --target aarch64 --export-method debugging
  exported_ipa=$(find src-tauri/gen/apple -name '*.ipa' -type f | sort | awk 'NR == 1')
  if [ -z "$exported_ipa" ]; then
    echo "error: no .ipa found under src-tauri/gen/apple after the build" >&2
    exit 1
  fi
  cp "$exported_ipa" "$ipa_rel"
  echo "IPA: $ipa_rel"
  echo "Signed with your Personal Team; on a free account it still expires after roughly 7 days."
  exit 0
fi

echo "Route A: building an unsigned IPA for Friday ${version}..."

# IMPORTANT: do not drive this with a raw `xcodebuild archive`. Tauri's
# generated project has a "Build Rust Code" phase that runs
# `tauri ios xcode-script`, which requires .tauri/cli-options-server.json
# written by a parent `tauri ios build` process; raw xcodebuild fails
# with "the `tauri ios dev` or `tauri ios build` command must be running".
# Signing-related env vars (CODE_SIGNING_ALLOWED=NO ...) are likewise NOT
# forwarded by the Tauri CLI. The supported unsigned path (verified on
# Xcode 16.4, 2026-12-13) is Tauri's own `--no-sign` bundling flag.
# --debug is used so sideload-test builds are fast; drop it for a
# release-profile IPA.
if ! find src-tauri/gen/apple -maxdepth 1 -name '*.xcodeproj' -type d | grep -q .; then
  echo "error: no .xcodeproj found under src-tauri/gen/apple (run: pnpm tauri ios init)" >&2
  exit 1
fi

pnpm tauri ios build --target aarch64 --debug --no-sign

built_ipa="src-tauri/gen/apple/build/arm64/Friday.ipa"
if [ ! -f "$built_ipa" ]; then
  built_ipa=$(find src-tauri/gen/apple/build -name '*.ipa' -type f | sort | awk 'NR == 1')
fi
if [ -z "$built_ipa" ] || [ ! -f "$built_ipa" ]; then
  echo "error: no .ipa produced under src-tauri/gen/apple/build by tauri ios build" >&2
  exit 1
fi

# Tauri already packs Payload/<App>.app into its .ipa; publish it under
# the versioned name Sideloadly consumes.
rm -f "$ipa_rel"
cp "$built_ipa" "$ipa_rel"

echo "Unsigned IPA: $ipa_rel"
echo "Next: re-sign with Sideloadly + a free Apple ID (docs/INSTALL.md checklist); note the roughly 7-day expiry."
