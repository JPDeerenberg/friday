/**
 * Test/toetsweek detection parity: TS and Rust both run table-driven cases.
 * Rust half: `src-tauri/src/ai/test_detection.rs` tests.
 */
import test from "node:test";
import assert from "node:assert";

import { detectTest, type TestDetectionInput } from "./test-detection.ts";
import CASES_JSON from "../../shared/ai-spec/test-detection-cases.json" with { type: "json" };
import LEGACY_CASES from "../../shared/ai-spec/test-signals.cases.json" with { type: "json" };

interface CaseRow {
  name: string;
  input: TestDetectionInput;
  expected: {
    isTest: boolean;
    confidence: string | null;
    source: string | null;
  };
}

test("shared v2 case table has at least 40 cases", () => {
  const cases = CASES_JSON as CaseRow[];
  assert.ok(cases.length >= 40, `only ${cases.length} cases`);
});

test("shared v2 case table parity", () => {
  for (const c of CASES_JSON as CaseRow[]) {
    const got = detectTest(c.input);
    assert.strictEqual(got.isTest, c.expected.isTest, `${c.name}: isTest`);
    assert.strictEqual(
      got.confidence,
      c.expected.confidence,
      `${c.name}: confidence`,
    );
    assert.strictEqual(got.source, c.expected.source, `${c.name}: source`);
  }
});

test("legacy hint/source case table still passes", () => {
  interface LegacyCase {
    name: string;
    input: TestDetectionInput;
    expected: { isTest: boolean; source: string | null; hint: string | null };
  }
  for (const c of LEGACY_CASES as LegacyCase[]) {
    const got = detectTest(c.input);
    assert.strictEqual(got.isTest, c.expected.isTest, `${c.name}: isTest`);
    assert.strictEqual(got.source, c.expected.source, `${c.name}: source`);
    assert.strictEqual(got.hint, c.expected.hint, `${c.name}: hint`);
  }
});

test("old signal cases keep working", () => {
  assert.strictEqual(
    detectTest({ Type: 13, Opmerking: "Toets: BV4" }).confidence,
    "high",
  );
  assert.strictEqual(
    detectTest({ Type: 13, Opmerking: "geen toets deze week" }).isTest,
    false,
  );
  assert.strictEqual(
    detectTest({ Type: 1, Opmerking: "Toets wiskunde" }).isTest,
    false,
  );
});
