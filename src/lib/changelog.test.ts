import assert from "node:assert/strict";
import test from "node:test";
import { latestChangelog, parseChangelog } from "./changelog.ts";

const sample = `# Changelog

## 2.24.1

De opruimupdate.

- Kleiner.

## 2.24.0

Ouder.
`;

test("parseChangelog splits version sections", () => {
  const entries = parseChangelog(sample);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].version, "2.24.1");
  assert.match(entries[0].body, /opruimupdate/);
  assert.equal(entries[1].version, "2.24.0");
});

test("latestChangelog returns the first section", () => {
  assert.equal(latestChangelog(sample)?.version, "2.24.1");
  assert.equal(latestChangelog("# Changelog\n"), null);
});
