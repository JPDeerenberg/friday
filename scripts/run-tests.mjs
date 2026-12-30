#!/usr/bin/env node
/**
 * Test runner for the Friday frontend suites.
 *
 * Discovers every *.test.ts file under src (no hand-maintained list, no early
 * exit on the first failure), runs each in its own Node process with the
 * resolve hook only for the files that need it, prints a summary and exits
 * non-zero when anything failed.
 *
 * Usage:
 *   node scripts/run-tests.mjs
 *   node scripts/run-tests.mjs --tz Europe/Amsterdam,UTC,America/Los_Angeles,Pacific/Auckland
 */
import { readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK_IMPORT = "./src/lib/test-hooks-register.ts";

// Files that used `node --import ./src/lib/test-hooks-register.ts` in the old
// package.json chain (dompurify stub + `?raw` loader). Kept explicit so tests
// that do not need the hook stay plain Node.
const HOOK_FILES = new Set([
  "src/lib/sanitize.test.ts",
  "src/lib/web-tier-b.test.ts",
  "src/lib/web-ai-tools.test.ts",
  "src/lib/ai.test.ts",
  "src/lib/ai-time.test.ts",
  "src/lib/ai-budget.test.ts",
  "src/lib/ai-errors.test.ts",
  "src/lib/ai-loop.test.ts",
  "src/lib/ai-golden.test.ts",
  "src/lib/ai-notes.test.ts",
  "src/lib/ai-files.test.ts",
  "src/lib/ai-diagnostics.test.ts",
  "src/lib/ai-stream.test.ts",
  "src/lib/ai-parity.test.ts",
  "src/lib/ai-chats.test.ts",
  "src/lib/sync-codec.test.ts",
  "src/lib/sync-service.test.ts",
  "src/lib/sync-e2e.test.ts",
  "src/lib/web-planner.test.ts",
  "src/lib/web-stores.test.ts",
  "src/lib/cache.test.ts",
  "src/lib/offline.test.ts",
  "src/lib/web-circuit.test.ts",
  "src/lib/hidden-grades.test.ts",
  "src/lib/calendar-changes.test.ts",
  "src/lib/web-session.test.ts",
  "src/lib/backend-parse.test.ts",
  "src/lib/test-detection.test.ts",
  "src/lib/ai-profile.test.ts",
  "src/lib/ai-router.test.ts",
  "src/lib/ai-args.test.ts",
  "src/lib/notify-diff.test.ts",
  "src/lib/notify-engine.test.ts",
  "src/lib/notify-adapters.test.ts",
  "src/lib/demo/demo.test.ts",
  "src/lib/plan-ics.test.ts",
  "src/lib/somtoday-data.test.ts",
]);

function parseArgs(argv) {
  let tzArg = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tz") {
      tzArg = argv[++i] ?? "";
    } else if (arg.startsWith("--tz=")) {
      tzArg = arg.slice("--tz=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/run-tests.mjs [--tz Europe/Amsterdam,UTC,...]",
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (tzArg !== null) {
    const zones = tzArg
      .split(",")
      .map((z) => z.trim())
      .filter(Boolean);
    if (zones.length === 0) {
      console.error("--tz needs a comma-separated list of timezones");
      process.exit(2);
    }
    return zones;
  }
  return [process.env.TZ || null];
}

function discoverTests(dir = ROOT) {
  const srcDir = path.join(dir, "src");
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".test.ts")) {
        out.push(path.relative(ROOT, full).split(path.sep).join("/"));
      }
    }
  };
  walk(srcDir);
  return out.sort();
}

function runOne(file, tz) {
  return new Promise((resolve) => {
    const args = [];
    if (HOOK_FILES.has(file)) args.push("--import", HOOK_IMPORT);
    args.push(file);
    const env = { ...process.env };
    if (tz) env.TZ = tz;
    else delete env.TZ;
    const started = Date.now();
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", (err) => {
      resolve({
        file,
        ok: false,
        ms: Date.now() - started,
        output: `${output}${err.stack ?? err}`,
      });
    });
    child.on("close", (code, signal) => {
      resolve({
        file,
        ok: code === 0 && !signal,
        ms: Date.now() - started,
        output: code === 0 && !signal ? "" : output,
      });
    });
  });
}

async function runZone(files, tz) {
  const label = tz ?? process.env.TZ ?? "system";
  const started = Date.now();
  const results = [];
  const concurrency = Math.max(1, Math.min(4, availableParallelism()));
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const file = files[next++];
      results.push(await runOne(file, tz));
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  results.sort((a, b) => a.file.localeCompare(b.file));
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) {
    console.error(`\nFAIL [${label}] ${r.file}`);
    console.error(r.output.trimEnd());
  }
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `[${label}] ${results.length} files: ${results.length - failed.length} passed, ${failed.length} failed (${elapsed}s)`,
  );
  return { label, total: results.length, failed };
}

const zones = parseArgs(process.argv.slice(2));
const files = discoverTests();
if (files.length === 0) {
  console.error("No test files found under src/");
  process.exit(1);
}
if (new Set(files).size !== files.length) {
  console.error("Duplicate test files discovered");
  process.exit(1);
}

let totalFailed = 0;
const summaries = [];
for (const tz of zones) {
  const summary = await runZone(files, tz);
  summaries.push(summary);
  totalFailed += summary.failed.length;
}

if (zones.length > 1) {
  console.log("\nTimezone matrix summary:");
  for (const s of summaries) {
    console.log(`  ${s.label}: ${s.total - s.failed.length}/${s.total} passed`);
  }
}
if (totalFailed > 0) {
  console.error(`\n${totalFailed} test file run(s) failed.`);
  process.exit(1);
}
console.log(`\nAll ${files.length} test files passed.`);
