#!/usr/bin/env node
/**
 * Print the changelog section for one version from CHANGELOG.nl.md.
 *
 * Usage: node scripts/changelog-section.mjs <version> [file]
 * Example: node scripts/changelog-section.mjs 2.24.1
 *
 * The release workflow uses this for the GitHub release body and for
 * Fastlane/F-Droid `changelogs/<versionCode>.txt`, so there is one Dutch
 * source of truth (D10).
 */
import { readFileSync } from "node:fs";

const version = process.argv[2];
const file = process.argv[3] ?? "CHANGELOG.nl.md";
if (!version) {
  console.error("usage: changelog-section.mjs <version> [file]");
  process.exit(2);
}

const text = readFileSync(file, "utf8");
const lines = text.split(/\r?\n/);
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const startRe = new RegExp(`^##\\s+v?${escaped}\\s*$`);
const start = lines.findIndex((line) => startRe.test(line));
if (start < 0) {
  console.error(`changelog-section: version ${version} not found in ${file}`);
  process.exit(1);
}

let end = lines.length;
for (let i = start + 1; i < lines.length; i += 1) {
  if (/^##\s+/.test(lines[i])) {
    end = i;
    break;
  }
}

const section = lines
  .slice(start + 1, end)
  .join("\n")
  .replace(/^\s*\n/, "")
  .trimEnd();
process.stdout.write(`${section}\n`);
