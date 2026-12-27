/**
 * Regression guard for F13: deriving local calendar dates or wall-clock
 * strings with `toISOString().slice(...)` / `toISOString().split(...)` uses
 * UTC and shifts the day around midnight.
 *
 * True UTC instants are allowed only in an explicitly listed file and only
 * on a line (or directly after a line) carrying a `utc-safe:` comment.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const THIS_FILE = fileURLToPath(import.meta.url);
const SLICE_RE = new RegExp(
  "toISOString\\(\\)\\s*\\.\\s*(?:slice|split)\\b",
  "g",
);
const ALLOWED_FILES = new Set(["src/lib/notify-diff.ts"]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(?:ts|js|mjs|svelte)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function findOffenders(): string[] {
  const offenders: string[] = [];
  for (const full of walk(SRC_DIR)) {
    if (full === THIS_FILE) continue;
    const rel = path
      .relative(path.resolve(SRC_DIR, ".."), full)
      .split(path.sep)
      .join("/");
    const lines = readFileSync(full, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      SLICE_RE.lastIndex = 0;
      if (!SLICE_RE.test(lines[i])) continue;
      const hasMarker =
        lines[i].includes("utc-safe:") ||
        (i > 0 && lines[i - 1].includes("utc-safe:"));
      if (ALLOWED_FILES.has(rel) && hasMarker) continue;
      offenders.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
    }
  }
  return offenders;
}

test("no UTC date slices outside the explicit allow-list", () => {
  assert.deepEqual(
    findOffenders(),
    [],
    "Use localDateKey()/localIsoNoTz() from local-date.ts (or todayAmsterdam from ai-time.ts) instead of slicing toISOString().",
  );
});
