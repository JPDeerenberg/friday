#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
DIR=somtoday-refs
mkdir -p "$DIR"
if git rev-parse --git-dir >/dev/null 2>&1; then
  EX="$(git rev-parse --git-path info/exclude)"
  mkdir -p "$(dirname "$EX")"
  grep -qx "$DIR/" "$EX" 2>/dev/null || echo "$DIR/" >> "$EX"
fi
fetch() { # folder owner/repo commit
  d="$DIR/$1"
  [ -d "$d/.git" ] || { git init -q "$d"; git -C "$d" remote add origin "https://github.com/$2.git"; }
  git -C "$d" fetch -q --depth 1 origin "$3"
  git -C "$d" checkout -q -f FETCH_HEAD
  # strip files that would act as instructions to a coding agent
  find "$d" -path "$d/.git" -prune -o \( -iname AGENTS.md -o -iname CLAUDE.md -o -iname GEMINI.md \
    -o -iname .cursorrules -o -name .cursor -o -name .claude -o -name .opencode -o -name opencode.json \) \
    -prune -exec rm -rf {} +
  echo "ok $1"
}
fetch somtoday-mcp            barzoj/somtoday-mcp                  732a0a6504e4c13df8639e7bf7e5c184a10f81d3
fetch ha-somtoday             jonisnet/ha-somtoday                 b51d08efdac927adebb685e9149eaf88d9ff7f51
fetch home-assistant-somtoday digital-IMEI/home-assistant-somtoday eea1da679afefd06986f823897087d1d1d44fe02
fetch somtomorrow             Wiktorxd-1/somtomorrow               6138375fffd63342e4fc6a7c4592c26b6e2074b8
fetch somtodayapi_python      luxkatana/somtodayapi_python         67124cd6d6f99e11840b263d460e7cf8da6cdc80
fetch somtoday.js             elisaado/somtoday.js                 76b17ddead44966df49b4dc77baadbed7a62b29c
fetch somtoday-login          cyfers-somtoday/somtoday-login       7c87ee7f4597151f3cbbe4864cd7dbf413b1860a
fetch cyfer-plugins           cyfers-somtoday/cyfer-plugins        359dc4410957193652aac686c4a6acf4a6ab571d
fetch somtoday-api-docs       elisaado/somtoday-api-docs           4975ae2a40c09c64a1f681c3f260c0fbd83b8ed0
fetch leerling-source         NONtoday/leerling-source             819aeb2826cc972f53f4e6de6cc7cf4c9daaf476
fetch organisaties.json       NONtoday/organisaties.json           12d4056cdd5b311b13aa41afa50d0dde973e9f3f
