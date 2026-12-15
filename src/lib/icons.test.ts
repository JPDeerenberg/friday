/**
 * Icon registry tests (F7): every Settings section id maps to a distinct,
 * existing Lucide icon; unknown ids have no fallback and log in dev.
 *
 * The Lucide components are `.svelte` files, so plain Node cannot boot them.
 * A local resolve/load hook replaces `@lucide/svelte` with stub components;
 * test "exists" checks below validate the imports against the installed package.
 *
 * Run: node src/lib/icons.test.ts (or via pnpm test)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const iconsSource = readFileSync(
  new URL("./icons.ts", import.meta.url),
  "utf8",
);
const lucideImport = iconsSource.match(
  /import\s*\{([\s\S]*?)\}\s*from\s*"@lucide\/svelte"/,
);
assert.ok(lucideImport, "icons.ts must import Lucide components");
const lucideNames = lucideImport[1]
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@lucide/svelte") {
      return { url: "lucide-stub:icons", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "lucide-stub:icons") {
      return {
        format: "module",
        source: lucideNames
          .map((name) => `export const ${name} = function ${name}() {};`)
          .join("\n"),
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const icons = await import("./icons.ts");

function settingsSectionIds(): string[] {
  const src = readFileSync(
    new URL("../routes/settings/Settings.svelte", import.meta.url),
    "utf8",
  );
  const start = src.indexOf("const sections: any[] = [");
  assert.ok(start >= 0, "Settings.svelte sections array not found");
  const end = src.indexOf("\n  ];", start);
  assert.ok(end > start, "Settings.svelte sections array end not found");
  const block = src.slice(start, end);
  const ids = new Set<string>();
  // Top-level section objects use 6 spaces; nested `settings` entries use more.
  for (const match of block.matchAll(/^ {6}id: "([^"]+)",/gm)) {
    ids.add(match[1]);
  }
  for (const match of src.matchAll(/items\.push\(\{\s*id:\s*"([^"]+)"/g)) {
    ids.add(match[1]);
  }
  return [...ids];
}

test("Settings section ids are read from the source list", () => {
  const ids = settingsSectionIds();
  assert.ok(ids.length >= 13, `expected >= 13 sections, got ${ids.length}`);
  for (const id of [
    "ai",
    "aiSchedule",
    "sync",
    "mcp",
    "algemeen",
    "agenda",
    "data",
    "about",
    "demo",
  ]) {
    assert.ok(ids.includes(id), `section parser missed "${id}"`);
  }
});

test("every Settings section id has a distinct icon", () => {
  const ids = settingsSectionIds();
  for (const id of ids) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(icons.SECTION_ICONS, id),
      `missing section icon for "${id}"`,
    );
    const name = icons.sectionIcon(id);
    assert.ok(name, `sectionIcon("${id}") returned undefined`);
    assert.ok(
      Object.prototype.hasOwnProperty.call(icons.ICONS, name),
      `ICONS has no key "${name}" for section "${id}"`,
    );
    assert.strictEqual(
      typeof icons.ICONS[name],
      "function",
      `ICONS["${name}"] is not a Lucide component`,
    );
  }

  const values = Object.values(icons.SECTION_ICONS);
  assert.strictEqual(
    new Set(values).size,
    values.length,
    "two Settings sections share an icon",
  );
});

test("every imported Lucide icon exists in the installed package", () => {
  const lucideIndex = readFileSync(
    new URL(
      "../../node_modules/@lucide/svelte/dist/icons/index.js",
      import.meta.url,
    ),
    "utf8",
  );
  for (const name of lucideNames) {
    assert.ok(
      lucideIndex.includes(`export { default as ${name} }`),
      `Lucide icon "${name}" is not exported by @lucide/svelte`,
    );
  }
});

test("unknown section id has no fallback and logs in dev", () => {
  const originalError = console.error;
  const calls: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    calls.push(args);
  };
  try {
    assert.strictEqual(icons.sectionIcon("__unknown_section__"), undefined);
  } finally {
    console.error = originalError;
  }
  assert.strictEqual(calls.length, 1, "expected one console.error");
  assert.match(String(calls[0][0]), /__unknown_section__/);
});
