/**
 * Shared formatting cases for `src/lib/ai-format.ts` and
 * `src-tauri/src/ai/format.rs`. Both read `shared/ai-spec/format-cases.json`.
 */
import test from "node:test";
import assert from "node:assert";

import CASES from "../../shared/ai-spec/format-cases.json" with { type: "json" };
import { formatResult } from "./ai-format.ts";

test("formatResult matches every shared case", () => {
  for (const c of CASES.cases) {
    const got = formatResult(c.input, c.maxChars);
    assert.strictEqual(got, c.expected, c.name);
  }
});

test("30-lesson fixture is at most 45% of its JSON.stringify length", () => {
  const ratioCases = CASES.cases.filter((c) => "maxRatio" in c);
  assert.ok(ratioCases.length > 0, "30-lesson ratio case must exist");
  for (const c of ratioCases) {
    const got = formatResult(c.input, c.maxChars);
    const json = JSON.stringify(c.input);
    const ratio = got.length / json.length;
    const maxRatio = (c as { maxRatio: number }).maxRatio;
    assert.ok(
      ratio <= maxRatio,
      `${c.name}: ${got.length}/${json.length} = ${ratio.toFixed(3)} > ${maxRatio}`,
    );
  }
});
