/**
 * Compact tool layer: shared cases run on both TS and Rust
 * (`src-tauri/src/ai/compact.rs`).
 */
import test from "node:test";
import assert from "node:assert";

import CASES_JSON from "../../shared/ai-spec/compact-cases.json" with { type: "json" };
import COMPACT_JSON from "../../shared/ai-spec/compact.json" with { type: "json" };
import TOOLS_JSON from "../../shared/ai-spec/tools.json" with { type: "json" };
import {
  SCHOOLYEAR_PLACEHOLDER,
  TODAY_PLACEHOLDER,
  compactToolDefs,
  expandCall,
} from "./ai-compact.ts";

interface RunDescriptionCase {
  name: string;
  allowed?: string[];
  expected: string;
}

interface ExpandCase {
  name: string;
  call: string;
  args?: Record<string, unknown>;
  allowed?: string[];
  expected: unknown;
}

interface CasesFile {
  version: number;
  runDescriptionCases: RunDescriptionCase[];
  cases: ExpandCase[];
}

interface ToolSpec {
  name: string;
  description: string;
  parameters: unknown;
}

interface ToolsFile {
  version: number;
  tools: ToolSpec[];
}

const CASES = CASES_JSON as CasesFile;
const COMPACT = COMPACT_JSON as { version: number; tools: ToolSpec[] };
const TOOLS = TOOLS_JSON as ToolsFile;
const ALL_NAMES = TOOLS.tools.map((t) => t.name);

function hasStrictAdditionalProperties(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasStrictAdditionalProperties);
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (rec["additionalProperties"] === false) return true;
    return Object.values(rec).some(hasStrictAdditionalProperties);
  }
  return false;
}

function allowedTools(allowed: string[] | undefined): ToolSpec[] {
  return allowed === undefined
    ? TOOLS.tools
    : TOOLS.tools.filter((t) => allowed.includes(t.name));
}

test("compact defs: six tools in fixed order with lenient schemas", () => {
  const defs = compactToolDefs(TOOLS.tools);
  assert.deepStrictEqual(
    defs.map((d) => d.name),
    ["agenda", "zoek", "cijfers", "plan_toevoegen", "plan_wijzig", "run"],
  );
  assert.deepStrictEqual(
    defs.slice(0, 5).map((d) => d.name),
    COMPACT.tools.slice(0, 5).map((d) => d.name),
  );
  for (const def of defs) {
    assert.ok(def.description.length > 0, def.name);
    assert.strictEqual(typeof def.parameters, "object", def.name);
    assert.strictEqual(
      hasStrictAdditionalProperties(def.parameters),
      false,
      `${def.name} must not use additionalProperties: false`,
    );
  }
});

test("run description follows allowedDefs and excludes covered tools", () => {
  assert.ok(CASES.runDescriptionCases.length >= 3);
  for (const c of CASES.runDescriptionCases) {
    const defs = compactToolDefs(allowedTools(c.allowed));
    const run = defs.find((d) => d.name === "run");
    assert.ok(run, c.name);
    assert.strictEqual(run.description, c.expected, c.name);
  }
  // Input order must not change the generated list.
  const forward = compactToolDefs(TOOLS.tools).find((d) => d.name === "run");
  const reversed = compactToolDefs([...TOOLS.tools].reverse()).find(
    (d) => d.name === "run",
  );
  assert.deepStrictEqual(reversed, forward);
});

test("shared compact cases expand identically", () => {
  assert.ok(CASES.cases.length > 0);
  for (const c of CASES.cases) {
    const allowed = c.allowed ?? ALL_NAMES;
    const got = expandCall(c.call, c.args ?? {}, allowed);
    assert.deepStrictEqual(got, c.expected, c.name);
  }
});

test("cases cover every compact row, each refusal and string args", () => {
  const called = new Set(CASES.cases.map((c) => c.call));
  for (const name of [
    "agenda",
    "zoek",
    "cijfers",
    "plan_toevoegen",
    "plan_wijzig",
    "run",
  ]) {
    assert.ok(called.has(name), `no case calls ${name}`);
  }
  const errors = CASES.cases
    .map((c) => (c.expected as { error?: string }).error ?? "")
    .filter(Boolean);
  assert.ok(errors.some((e) => e.startsWith("Onbekende tool")));
  assert.ok(errors.some((e) => e.includes("is niet ingeschakeld")));
  assert.ok(errors.some((e) => e.includes("run mag niet opnieuw run")));
  assert.ok(
    errors.some((e) => e.startsWith("Ontbrekende verplichte argumenten")),
  );
  assert.ok(
    CASES.cases.some(
      (c) =>
        c.call === "run" &&
        typeof c.args?.["args"] === "string" &&
        Array.isArray((c.expected as { calls?: unknown[] }).calls),
    ),
    "run args as JSON string case missing",
  );
});

test("placeholders are stable for the executor", () => {
  assert.strictEqual(SCHOOLYEAR_PLACEHOLDER, "{{schoolyear_id}}");
  assert.strictEqual(TODAY_PLACEHOLDER, "{{today}}");
});

test("expandCall is pure and leaves the input args untouched", () => {
  const args = {
    items: [
      {
        title: "Wiskunde",
        start: "2026-12-07T16:00:00",
        end: "2026-12-07T17:00:00",
      },
    ],
  };
  const before = JSON.stringify(args);
  const result = expandCall("plan_toevoegen", args, ALL_NAMES);
  assert.ok("calls" in result);
  assert.strictEqual(JSON.stringify(args), before);
});
