#!/usr/bin/env bash
# Print a markdown size report for an Android APK.
#
# Usage: scripts/apk-size-report.sh path/to/app.apk
#
# Sections: APK file size, top 40 entries by uncompressed size, totals per
# group (lib/, assets/, classes*.dex, res/, resources.arsc, other) and the
# native libraries. Reused by CI (release.yml) and the app-size plan.
set -euo pipefail

apk="${1:-}"
if [ -z "$apk" ] || [ ! -f "$apk" ]; then
  echo "usage: $0 path/to/app.apk" >&2
  exit 1
fi

LC_ALL=C
export LC_ALL

file_size=$(stat -c %s "$apk")
tmp=$(mktemp)
sorted=$(mktemp)
trap 'rm -f "$tmp" "$sorted"' EXIT

# unzip -lv columns: Length, Method, Size, Cmpr, Date, Time, CRC-32, Name
unzip -lv "$apk" | awk '
  $1 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/ && NF >= 8 {
    name = $8
    for (i = 9; i <= NF; i++) name = name " " $i
    if (name ~ /\/$/) next  # skip directory entries
    printf "%s\t%s\t%s\n", $1, $3, name
  }
' >"$tmp"

if [ ! -s "$tmp" ]; then
  echo "error: could not read entries from $apk" >&2
  exit 1
fi

total_uncompressed=$(awk -F'\t' '{ s += $1 } END { print s + 0 }' "$tmp")
total_compressed=$(awk -F'\t' '{ s += $2 } END { print s + 0 }' "$tmp")
file_count=$(wc -l <"$tmp" | tr -d ' ')

mib() {
  awk -v n="$1" 'BEGIN { printf "%.2f", n / 1048576 }'
}

echo "## APK size report"
echo
echo "- APK: \`$apk\`"
echo "- APK file size: ${file_size} bytes ($(mib "$file_size") MiB)"
echo "- Entries: ${file_count}"
echo "- Sum of uncompressed entries: ${total_uncompressed} bytes ($(mib "$total_uncompressed") MiB)"
echo "- Sum of compressed entries: ${total_compressed} bytes ($(mib "$total_compressed") MiB)"
echo

echo "### Top 40 entries by uncompressed size"
echo
echo "| # | Entry | Uncompressed | Compressed |"
echo "|---|-------|-------------:|-----------:|"
sort -t $'\t' -k1,1nr "$tmp" >"$sorted"
head -40 "$sorted" | awk -F'\t' '
  {
    printf "| %d | `%s` | %s B (%.2f MiB) | %s B |\n", NR, $3, $1, $1 / 1048576, $2
  }
'
echo

echo "### Totals per group"
echo
echo "| Group | Files | Uncompressed | Compressed |"
echo "|-------|------:|-------------:|-----------:|"
awk -F'\t' '
  function group(n) {
    if (n ~ /^lib\//) return "lib/ (native)"
    if (n ~ /^assets\//) return "assets/"
    if (n ~ /^classes[0-9]*\.dex$/) return "classes*.dex"
    if (n ~ /^res\//) return "res/"
    if (n == "resources.arsc") return "resources.arsc"
    return "other"
  }
  {
    g = group($3)
    files[g]++
    uncomp[g] += $1
    comp[g] += $2
    order[g] = 1
  }
  END {
    split("lib/ (native)|assets/|classes*.dex|res/|resources.arsc|other", groups, "|")
    for (i = 1; i <= 6; i++) {
      g = groups[i]
      if (!(g in order)) continue
      printf "| %s | %d | %d B (%.2f MiB) | %d B |\n", g, files[g], uncomp[g], uncomp[g] / 1048576, comp[g]
    }
  }
' "$tmp"
echo

if awk -F'\t' '$3 ~ /^lib\// { found = 1 } END { exit !found }' "$tmp"; then
  echo "### Native libraries"
  echo
  echo "| Library | Uncompressed | Compressed |"
  echo "|---------|-------------:|-----------:|"
  awk -F'\t' '$3 ~ /^lib\//' "$tmp" | sort -t $'\t' -k1,1nr >"$sorted"
  awk -F'\t' '
    { printf "| `%s` | %s B (%.2f MiB) | %s B |\n", $3, $1, $1 / 1048576, $2 }
  ' "$sorted"
  echo
fi
