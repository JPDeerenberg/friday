/**
 * Shared golden fixtures for the notification diff (`shared/notify-spec/*.json`).
 * The Rust notifier runs the exact same fixtures in its unit/integration tests,
 * so TS and Rust cannot drift on titles, bodies, ids, relevance or seen-state.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { diffNotify } from "./notify-diff.ts";

const FIXTURE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../shared/notify-spec",
);
const files = readdirSync(FIXTURE_DIR)
  .filter((name) => name.endsWith(".json"))
  .sort();

function normalize(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

for (const file of files) {
  test(`shared notify fixture: ${file}`, () => {
    const fixture = JSON.parse(
      readFileSync(path.join(FIXTURE_DIR, file), "utf8"),
    );
    const result = diffNotify(
      fixture.previous,
      fixture.current,
      fixture.nowMs,
      fixture.options ?? {},
    );
    assert.deepEqual(normalize(result), fixture.expected);
  });
}

test("shared notify-spec contains the required cases", () => {
  const names = files.join("\n");
  for (const needle of [
    "first-run-baseline",
    "grades-hidden",
    "grades-opened",
    "hidden-grade-returns",
    "hidden-grade-expires",
    "missing-cijferid",
    "calendar-midnight-window",
  ]) {
    assert.ok(names.includes(needle), `missing fixture ${needle}`);
  }
});
