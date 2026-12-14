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

macOS widget (best-effort): if xcodegen and full Xcode are available, the
FridayMacWidget WidgetKit extension (src-tauri/gen/macos-widget/) is built
and embedded into the .app (Contents/PlugIns/) before signing, and the DMG
is rebuilt so it contains the widget. Without those tools the widget is
skipped with a warning and the plain app+DMG still build. Set
FRIDAY_REQUIRE_MAC_WIDGET=1 to make a widget failure fatal (CI does this).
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
mac_widget_tmp=""

cleanup_mac_widget_tmp() {
  if [ -n "${mac_widget_tmp:-}" ] && [ -d "$mac_widget_tmp" ]; then
    rm -rf "$mac_widget_tmp"
  fi
  mac_widget_tmp=""
}

trap 'restore_conf; cleanup_mac_widget_tmp' EXIT

conf_backup=$(mktemp)
cp "$conf" "$conf_backup"
FRIDAY_VERSION="$version" node - <<'NODE'
const fs = require('fs');
const path = 'src-tauri/tauri.conf.json';
const conf = JSON.parse(fs.readFileSync(path, 'utf8'));
conf.version = process.env.FRIDAY_VERSION;
fs.writeFileSync(path, JSON.stringify(conf, null, 2) + '\n');
NODE

# Build the macOS widget extension (src-tauri/gen/macos-widget/) and embed
# its .appex into the Tauri-built .app. Best-effort by design: every step
# returns 1 on failure (this runs in an `if` condition, where `set -e` is
# suppressed, so each command checks explicitly) and the caller falls back
# to the plain app+DMG unless FRIDAY_REQUIRE_MAC_WIDGET=1.
mac_widget_dir="src-tauri/gen/macos-widget"

embed_mac_widget() {
  local app_path_arg="$1"
  local appex_src=""
  local appex_dst="$app_path_arg/Contents/PlugIns/FridayMacWidget.appex"
  local tool=""
  for tool in xcodegen xcodebuild; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      echo "warning: macOS widget: $tool not found — skipping widget embedding (needed: brew install xcodegen + full Xcode for xcodebuild)" >&2
      return 1
    fi
  done
  if [ ! -d "$mac_widget_dir/FridayMacWidget" ]; then
    echo "warning: macOS widget: $mac_widget_dir/FridayMacWidget not found — skipping widget embedding" >&2
    return 1
  fi
  mac_widget_tmp=$(mktemp -d) || return 1
  echo "Building macOS widget extension (xcodegen + xcodebuild)..."
  (cd "$mac_widget_dir" && xcodegen generate) || {
    echo "warning: macOS widget: xcodegen generate failed in $mac_widget_dir" >&2
    return 1
  }
  xcodebuild -project "$mac_widget_dir/FridayMacWidget.xcodeproj" \
    -scheme FridayMacWidget \
    -configuration Release \
    -derivedDataPath "$mac_widget_tmp/derived" \
    CODE_SIGN_IDENTITY="-" \
    CODE_SIGNING_REQUIRED=YES \
    CODE_SIGNING_ALLOWED=YES \
    ARCHS="arm64 x86_64" \
    ONLY_ACTIVE_ARCH=NO \
    build || {
    echo "warning: macOS widget: xcodebuild failed (see log above)" >&2
    return 1
  }
  appex_src="$mac_widget_tmp/derived/Build/Products/Release/FridayMacWidget.appex"
  if [ ! -d "$appex_src" ]; then
    echo "warning: macOS widget: built extension not found at $appex_src" >&2
    return 1
  fi
  mkdir -p "$app_path_arg/Contents/PlugIns" || return 1
  rm -rf "$appex_dst" || return 1
  cp -R "$appex_src" "$appex_dst" || return 1
  echo "Embedded macOS widget: $appex_dst"
  return 0
}

# Tauri creates the DMG during `tauri build`, i.e. before the widget is
# embedded above. Rebuild it from the signed .app (plus an /Applications
# symlink, like Tauri's DMG) into a temp file and only replace the original
# on success, so a hdiutil failure keeps Tauri's working DMG.
rebuild_dmg_with_widget() {
  local app_path_arg="$1"
  local dmg_path_arg="$2"
  local staging=""
  local volume_name=""
  volume_name=$(basename "$app_path_arg" .app) || return 1
  staging=$(mktemp -d) || return 1
  cp -R "$app_path_arg" "$staging/" || { rm -rf "$staging"; return 1; }
  ln -s /Applications "$staging/Applications" || { rm -rf "$staging"; return 1; }
  # hdiutil appends .dmg when the output name lacks it ("x.new" ->
  # "x.new.dmg"), so name the temp file with the suffix up front — a bare
  # "$dmg.new" mv silently misses the file hdiutil actually created.
  local tmp_dmg="${dmg_path_arg}.new.dmg"
  echo "Rebuilding DMG so it contains the embedded widget..."
  if hdiutil create -volname "$volume_name" -srcfolder "$staging" -ov -format UDZO "$tmp_dmg"; then
    mv "$tmp_dmg" "$dmg_path_arg" || { rm -rf "$staging"; rm -f "$tmp_dmg"; return 1; }
  else
    rm -f "$tmp_dmg"
    rm -rf "$staging"
    return 1
  fi
  rm -rf "$staging"
  return 0
}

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

# Embed the macOS widget (best-effort unless FRIDAY_REQUIRE_MAC_WIDGET=1,
# which CI sets), then ad-hoc sign AFTER embedding. Tauri usually signs
# ad-hoc already; signing again guarantees the .app that ships has a valid
# local signature. Order: deep sign first (covers the embedded .appex),
# then re-sign innermost-first with entitlements — the .appex with its
# widget entitlements, then the outer app with Friday.entitlements
# (application-groups, so the app can write snapshot.json into the shared
# group container at runtime). If any entitlements step fails, fall back
# to the plain deep ad-hoc signature (the widget then simply cannot read
# the group container under ad-hoc signing anyway — see docs/WIDGETS.md).
widget_embedded=0
entitlements_ok=1
if embed_mac_widget "$app_path"; then
  widget_embedded=1
  codesign --force --deep -s - "$app_path" || entitlements_ok=0
  if [ "$entitlements_ok" = 1 ]; then
    codesign --force -s - --entitlements "$mac_widget_dir/FridayMacWidget/FridayMacWidget.entitlements" "$app_path/Contents/PlugIns/FridayMacWidget.appex" || entitlements_ok=0
  fi
  if [ "$entitlements_ok" = 1 ]; then
    codesign --force -s - --entitlements "$mac_widget_dir/Friday.entitlements" "$app_path" || entitlements_ok=0
  fi
  if [ "$entitlements_ok" != 1 ]; then
    echo "warning: macOS widget: applying widget entitlements failed — falling back to plain ad-hoc deep signature" >&2
    codesign --force --deep -s - "$app_path"
  fi
else
  echo "warning: macOS widget not embedded (see above) — shipping app+DMG without the desktop widget" >&2
  codesign --force --deep -s - "$app_path"
fi
cleanup_mac_widget_tmp

if [ "${FRIDAY_REQUIRE_MAC_WIDGET:-}" = "1" ]; then
  if [ "$widget_embedded" != 1 ]; then
    echo "error: FRIDAY_REQUIRE_MAC_WIDGET=1 but the macOS widget was not embedded" >&2
    exit 1
  fi
  if [ "$entitlements_ok" != 1 ]; then
    echo "error: FRIDAY_REQUIRE_MAC_WIDGET=1 but applying the widget entitlements failed" >&2
    exit 1
  fi
fi

codesign --verify --deep --strict "$app_path"

# The DMG Tauri produced contains the pre-embedding .app; rebuild it from
# the signed, widget-embedded .app so the shipped DMG contains the widget.
# A rebuild failure keeps Tauri's original DMG (warning only — the CI job
# additionally verifies the DMG contents explicitly).
if [ "$widget_embedded" = 1 ]; then
  if ! rebuild_dmg_with_widget "$app_path" "$dmg_path"; then
    if [ "${FRIDAY_REQUIRE_MAC_WIDGET:-}" = "1" ]; then
      echo "error: FRIDAY_REQUIRE_MAC_WIDGET=1 but rebuilding the DMG with the embedded widget failed" >&2
      exit 1
    fi
    echo "warning: macOS widget: DMG rebuild failed — keeping Tauri's original DMG (without the embedded widget)" >&2
  fi
fi

echo "macOS build artifacts (ad-hoc signed, not notarized):"
echo "  app: $app_path"
echo "  dmg: $dmg_path"
if [ "$widget_embedded" = 1 ]; then
  echo "  macOS widget: embedded (Contents/PlugIns/FridayMacWidget.appex)"
else
  echo "  macOS widget: NOT embedded (best-effort skip — see docs/WIDGETS.md)"
fi
