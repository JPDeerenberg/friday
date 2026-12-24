/**
 * Shared prefetch cases (WP9). Mirrors `src-tauri/src/ai/prefetch.rs` tests;
 * both read `shared/ai-spec/prefetch-cases.json`.
 */
import test from "node:test";
import assert from "node:assert";

import {
  PREFETCH_MAX_CHARS,
  PREFETCH_MAX_FETCHES,
  formatPrefetchBlock,
  planPrefetch,
} from "./ai-prefetch.ts";
import CASES_JSON from "../../shared/ai-spec/prefetch-cases.json" with { type: "json" };

interface PlanCase {
  name: string;
  message: string;
  layout: string;
  today: string;
  allowedTools: string[];
  expected: Array<{
    id: string;
    calls: Array<{ tool: string; args: Record<string, unknown> }>;
  }>;
}

interface FormatCase {
  name: string;
  entries: Array<{ tool: string; text: string }>;
  expected: string;
}

const CASES = CASES_JSON as {
  cases: PlanCase[];
  formatCases: FormatCase[];
};

test("shared prefetch cases produce identical fetch plans", () => {
  for (const c of CASES.cases) {
    const got = planPrefetch(c.message, c.layout, c.today, c.allowedTools);
    assert.deepStrictEqual(got, c.expected, `case ${c.name}`);
  }
});

test("shared prefetch format cases render under Vooraf opgehaald", () => {
  for (const c of CASES.formatCases) {
    assert.strictEqual(
      formatPrefetchBlock(c.entries),
      c.expected,
      `format case ${c.name}`,
    );
  }
});

test("prefetch caps at two fetches and 1500 chars per entry", () => {
  assert.strictEqual(PREFETCH_MAX_FETCHES, 2);
  assert.strictEqual(PREFETCH_MAX_CHARS, 1500);
  const block = formatPrefetchBlock([{ tool: "x", text: "a".repeat(2000) }]);
  const text = block.replace(/^Vooraf opgehaald:\n### x\n/, "");
  assert.strictEqual(Array.from(text).length, 1500);
  assert.ok(text.endsWith("…"));
});
