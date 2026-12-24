/**
 * AI parity test: the web implementation must match the shared spec.
 *
 * `shared/ai-spec/tools.json` is the single source of truth. Desktop consumes
 * it by construction (`src-tauri/src/ai/spec.rs` renders straight from it),
 * so drift can only enter on the web side — this test fails CI when it does.
 * Rust-side coverage lives in `src-tauri/src/ai/spec.rs` tests.
 *
 * Phase 9 of fixes/friday-ai-upgrade-plan.md (item 2).
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/ai-parity.test.ts
 * or: pnpm test
 */
import test from "node:test";
import assert from "node:assert";

import { WEB_TOOL_DEFS } from "./web-ai-tools.ts";
import {
  SECTION_NAMES,
  firstSentence,
  getPromptSections,
  getToolsSpec,
  parsePromptSections,
  renderDynamicBlock,
  renderStaticPrompt,
  renderToolList,
} from "./ai-spec.ts";
import PROMPT_MD from "../../shared/ai-spec/prompt.nl.md?raw";
import TOOLS_JSON from "../../shared/ai-spec/tools.json" with { type: "json" };
import COMPACT_JSON from "../../shared/ai-spec/compact.json" with { type: "json" };

// ─── Tool definitions ──────────────────────────────────────────────────────

test("spec holds 54 versioned tools", () => {
  const spec = getToolsSpec();
  assert.strictEqual(spec.version, 1);
  assert.strictEqual(spec.tools.length, 54);
  assert.deepStrictEqual(TOOLS_JSON, spec);
});

test("WEB_TOOL_DEFS equals the spec exactly (names, order, schemas)", () => {
  const spec = getToolsSpec();
  assert.strictEqual(WEB_TOOL_DEFS.length, spec.tools.length);
  for (let i = 0; i < spec.tools.length; i++) {
    assert.strictEqual(
      WEB_TOOL_DEFS[i].name,
      spec.tools[i].name,
      `order drift at ${i}`,
    );
    assert.strictEqual(
      WEB_TOOL_DEFS[i].description,
      spec.tools[i].description,
      `desc drift: ${spec.tools[i].name}`,
    );
    assert.deepStrictEqual(
      WEB_TOOL_DEFS[i].parameters,
      spec.tools[i].parameters,
      `schema drift: ${spec.tools[i].name}`,
    );
  }
});

test("every tool has a usable schema", () => {
  for (const t of getToolsSpec().tools) {
    const params = t.parameters as Record<string, unknown>;
    assert.strictEqual(params["type"], "object", t.name);
    assert.ok(Array.isArray(params["required"] ?? []), t.name);
    assert.ok(
      typeof t.description === "string" && t.description.length > 10,
      t.name,
    );
  }
});

test("descriptions survive first-sentence rendering", () => {
  for (const t of getToolsSpec().tools) {
    const first = firstSentence(t.description);
    assert.ok(
      !/\((bijv|bv|e\.g)\.?$/i.test(first),
      `${t.name} truncates mid-abbreviation: ${first.slice(-40)}`,
    );
    assert.ok(first.length > 10, t.name);
  }
});

// ─── Prompt template ───────────────────────────────────────────────────────

test("template parses into ordered sections and packs", () => {
  const sections = getPromptSections();
  for (const name of [
    "head",
    "dynamic",
    "tools",
    "no_tools",
    "compact",
    "tail_shared",
  ] as const) {
    assert.ok(sections[name].length > 0, `section ${name} missing`);
  }
  for (const pack of [
    "calendar",
    "homework",
    "tests",
    "grades",
    "messages",
    "plan",
    "notes",
    "reminders",
    "info",
    "search",
  ]) {
    assert.ok(sections.packs[pack]?.length > 0, `pack ${pack} missing`);
  }
  const idx = (marker: string): number =>
    PROMPT_MD.indexOf(`<!-- SECTION:${marker} -->`);
  const order = SECTION_NAMES.map(idx);
  assert.deepStrictEqual(
    [...order].sort((a, b) => a - b),
    order,
  );
  assert.ok(order.every((i) => i >= 0));
});

test("each placeholder occurs exactly once", () => {
  for (const ph of ["{{NOW}}", "{{NOTES}}", "{{CONTEXT}}", "{{TOOL_LIST}}"]) {
    const count = PROMPT_MD.split(ph).length - 1;
    assert.strictEqual(count, 1, `${ph} occurs ${count}x`);
  }
});

test("full layout renders every section in order, no leftovers", () => {
  const list = renderToolList(getToolsSpec().tools);
  assert.strictEqual(list.split("\n").length, 54);
  const out = [
    renderStaticPrompt("full"),
    renderDynamicBlock({
      now: "NU: vrijdag 2 oktober 2026, 14:35 (Europe/Amsterdam, week 40, 2026-10-02)",
      notes: '<notities bewerkt_door="gebruiker" revisie="1">\nx\n</notities>',
      context: "Huidige pagina: Agenda",
    }),
    list,
  ].join("\n\n");
  for (const needle of [
    "NU: vrijdag 2 oktober 2026",
    "Je bent Friday AI",
    "<notities",
    "Huidige context van de app:",
    "Huidige pagina: Agenda",
    "- get_calendar_events:",
    "- undo_last_ai_plan_change:",
    "Agenda: gebruik get_calendar_events",
    "Huiswerk: gebruik get_assignments",
    "Toetsen: lessen met",
    "Friday's Plan is een aparte",
    "Veiligheid:",
    "Vraag of doe:",
    "Verzin niets",
  ]) {
    assert.ok(out.includes(needle), `missing: ${needle}`);
  }
  assert.ok(!out.includes("{{"));
  assert.ok(!out.includes("SECTION:"));
  assert.ok(!out.includes("Geen directe toegang"));
  const positions = [
    "Je bent Friday AI",
    "Agenda: gebruik get_calendar_events",
    "Friday's Plan is een aparte",
    "Veiligheid:",
    "Vraag of doe:",
    "<notities",
    "Huidige context van de app:",
    "- get_calendar_events:",
  ].map((s) => out.indexOf(s));
  assert.deepStrictEqual(
    [...positions].sort((a, b) => a - b),
    positions,
  );
});

test("no-tools mode keeps notes, drops tools-only sections", () => {
  const sections = getPromptSections();
  const out = [
    [sections.head, sections.no_tools, sections.tail_shared].join("\n\n"),
    renderDynamicBlock({
      now: "NU: ...",
      notes: "<notities/>",
      context: null,
    }),
  ].join("\n\n");
  assert.ok(out.includes("geen directe toegang"));
  assert.ok(out.includes("<notities/>"));
  assert.ok(out.includes("Veiligheid:"));
  assert.ok(!out.includes("{{"));
  assert.ok(!out.includes("Je hebt toegang tot de volgende tools"));
  assert.ok(!out.includes("Agenda: gebruik get_calendar_events"));
});

test("empty notes/context sections are skipped, never blank", () => {
  const out = [
    renderStaticPrompt("full"),
    renderDynamicBlock({
      now: "NU: ...",
      notes: null,
      context: null,
    }),
  ].join("\n\n");
  assert.ok(!out.includes("<notities"));
  assert.ok(!out.includes("Huidige context van de app:"));
  assert.ok(!/\n{3,}/.test(out), "no triple blank lines");
});

test("compact layout omits pack sections and the prompt tool list", () => {
  const out = [
    renderStaticPrompt("compact"),
    renderDynamicBlock({
      now: "NU: ...",
      notes: null,
      context: null,
    }),
  ].join("\n\n");
  assert.ok(out.includes(COMPACT_TEXT));
  assert.ok(!out.includes("Agenda: gebruik get_calendar_events"));
  assert.ok(!out.includes("Cijfers: gebruik eerst get_schoolyears"));
  assert.ok(!out.includes("Je hebt toegang tot de volgende tools"));
  assert.ok(out.includes("Veiligheid:"));
});

test("full layout includes plan + tests packs without embedded tool list", () => {
  const out = [
    renderStaticPrompt("full"),
    renderDynamicBlock({
      now: "NU: ...",
      notes: null,
      context: null,
    }),
  ].join("\n\n");
  assert.ok(out.includes("Friday's Plan is een aparte"));
  assert.ok(out.includes("Toetsen: lessen met"));
  assert.ok(out.includes("Cijfers: gebruik eerst get_schoolyears"));
  assert.ok(!out.includes("Je hebt toegang tot de volgende tools"));
});

test("parse is total: garbage yields empty sections, never throws", () => {
  const sections = parsePromptSections("geen markers hier");
  const { packs, ...scalars } = sections;
  assert.strictEqual(
    Object.values(scalars).every((s) => s === ""),
    true,
  );
  assert.deepStrictEqual(packs, {});
});

// ─── WP5: static layouts, dynamic block, examples ─────────────────────────

const COMPACT_TEXT =
  "Tools: gebruik `agenda` voor rooster, toetsen, huiswerk en planblokken; `zoek` als je niet weet waar iets staat; `cijfers` voor cijfers en gemiddelden; `plan_toevoegen` (alle blokken in één aanroep) en `plan_wijzig` voor Friday's Plan; `run` voor al het andere. Staan de gegevens al onder 'Vooraf opgehaald', antwoord dan direct zonder tool.";

test("static layouts match HEAD + packs/COMPACT + TAIL_SHARED", () => {
  const sections = getPromptSections();
  const full = [
    sections.head,
    ...Object.values(sections.packs),
    sections.tail_shared,
  ].join("\n\n");
  const compact = [sections.head, sections.compact, sections.tail_shared].join(
    "\n\n",
  );
  assert.strictEqual(renderStaticPrompt("full"), full);
  assert.strictEqual(renderStaticPrompt("compact"), compact);
  assert.strictEqual(sections.compact, COMPACT_TEXT);
  assert.strictEqual(renderStaticPrompt("full"), renderStaticPrompt("full"));
});

test("static prompt contains no date or time", () => {
  const dateOrTime = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}\b/;
  for (const layout of ["full", "compact"] as const) {
    const prompt = renderStaticPrompt(layout);
    assert.ok(!prompt.includes("{{"), `${layout} has placeholder left`);
    assert.ok(!prompt.includes("SECTION:"), `${layout} has marker left`);
    assert.ok(!prompt.includes("NU:"), `${layout} has dynamic now`);
    assert.ok(
      !prompt.includes("Huidige context van de app:"),
      `${layout} has dynamic context`,
    );
    assert.ok(
      !dateOrTime.test(prompt),
      `${layout} static prompt contains a date or time`,
    );
  }
});

test("rules mention prefetched data and dynamic block renders per turn", () => {
  const sections = getPromptSections();
  assert.ok(
    sections.head.includes(
      "Gegevens onder 'Vooraf opgehaald' tellen als toolresultaat uit deze beurt.",
    ),
  );
  const input = {
    now: "NU: vrijdag 2 oktober 2026, 14:35",
    notes: "<notities/>",
    context: "Pagina: Agenda",
  };
  const block = renderDynamicBlock(input);
  assert.ok(block.startsWith(input.now));
  assert.ok(block.includes("Gebruik deze datum als 'vandaag'"));
  assert.ok(block.includes("<notities/>"));
  assert.ok(block.includes("Huidige context van de app:\nPagina: Agenda"));
  assert.ok(!block.includes("{{"));
  const minimal = renderDynamicBlock({
    now: input.now,
    notes: null,
    context: null,
  });
  assert.ok(minimal.includes(input.now));
  assert.ok(!minimal.includes("<notities"));
  assert.ok(!minimal.includes("Huidige context van de app:"));
  assert.ok(!/\n{3,}/.test(minimal));
});

test("every tool({...}) example matches tools.json/compact.json", () => {
  const defs = new Map<string, any>();
  for (const tool of [...TOOLS_JSON.tools, ...COMPACT_JSON.tools]) {
    defs.set(tool.name, tool);
  }
  const examples: Array<{ name: string; args: Record<string, unknown> }> = [];
  const re = /\b([a-z][a-z0-9_]*)\((\{[^`\n]*\})\)/g;
  for (const match of PROMPT_MD.matchAll(re)) {
    const name = match[1];
    const args = JSON.parse(match[2]) as Record<string, unknown>;
    examples.push({ name, args });
    const def = defs.get(name);
    assert.ok(def, `unknown example tool: ${name}`);
    const params = def.parameters as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    const props = params.properties ?? {};
    for (const key of Object.keys(args)) {
      assert.ok(key in props, `${name}: unknown parameter ${key}`);
    }
    for (const required of params.required ?? []) {
      assert.ok(required in args, `${name}: missing required ${required}`);
    }
  }
  assert.ok(examples.length >= 2, "expected prompt tool examples");
  const byName = new Map(examples.map((e) => [e.name, e.args]));
  assert.ok(byName.has("get_calendar_events"));
  assert.ok(byName.has("create_ai_schedule_item"));
  assert.deepStrictEqual(Object.keys(byName.get("get_calendar_events")!), [
    "start",
    "end",
  ]);
  assert.deepStrictEqual(Object.keys(byName.get("create_ai_schedule_item")!), [
    "title",
    "item_type",
    "start",
    "end",
  ]);
});
