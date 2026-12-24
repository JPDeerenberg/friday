#!/usr/bin/env node
/**
 * Groq compact-layout AI eval: 20 Dutch student questions, first model
 * request only. Expected first tool is either a named compact tool
 * (`agenda`, `zoek`, `cijfers`, `plan_toevoegen`, `plan_wijzig`) or the real
 * tool target of a `run` call (e.g. `get_messages`). Expected arguments are
 * checked as a subset of the effective call arguments, case-insensitive for
 * strings, with ISO datetimes compared as instants (naive = Amsterdam).
 *
 * Usage: GROQ_API_KEY=... node scripts/ai-eval.mjs [--model openai/gpt-oss-20b|openai/gpt-oss-120b]
 * Short aliases gpt-oss-20b and gpt-oss-120b normalize to their openai/... IDs.
 * Without GROQ_API_KEY: prints "not run" and exits 0 without network calls.
 *
 * Sends at most one request per question, 30 s apart, no retries. Run once
 * per model (default runs both sequentially, 40 requests, ~20 minutes).
 */

import { readFileSync } from "node:fs";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MODELS = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"];
const SPACING_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;

// Fixed reproducible clock for the dynamic block (Thursday, school week).
const EVAL_NOW_BLOCK = [
  "NU: donderdag 10 december 2026, 10:00 (Europe/Amsterdam, week 50, 2026-12-10)",
  "Morgen: vrijdag 11 december. Volgende schooldag: vrijdag 11 december.",
  "Context-venster: 30 nov t/m 20 dec 2026.",
].join("\n");

const QUESTIONS = [
  {
    category: "agenda",
    question: "Wat heb ik morgen op school?",
    expectedTool: "agenda",
    expectedArgs: { start: "2026-12-11", end: "2026-12-11" },
  },
  {
    category: "agenda",
    question: "Welke lessen heb ik vandaag?",
    expectedTool: "agenda",
    expectedArgs: { start: "2026-12-10", end: "2026-12-10" },
  },
  {
    category: "agenda",
    question: "Wat staat er op mijn rooster op woensdag 16 december?",
    expectedTool: "agenda",
    expectedArgs: { start: "2026-12-16", end: "2026-12-16" },
  },
  {
    category: "tests",
    question: "Welke toetsen heb ik volgende week (14 t/m 20 december)?",
    expectedTool: "agenda",
    expectedArgs: { start: "2026-12-14", end: "2026-12-20" },
  },
  {
    category: "homework",
    question: "Welk huiswerk heb ik voor morgen?",
    expectedTool: "agenda",
    expectedArgs: { start: "2026-12-11", end: "2026-12-11" },
  },
  {
    category: "grades",
    question: "Wat is mijn cijfergemiddelde voor wiskunde?",
    expectedTool: "cijfers",
    expectedArgs: { vak: "wiskunde" },
  },
  {
    category: "grades",
    question: "Laat mijn cijferoverzicht van dit schooljaar zien.",
    expectedTool: "cijfers",
    expectedArgs: {},
  },
  {
    category: "search",
    question: 'Zoek in al mijn schoolspullen naar "respect".',
    expectedTool: "zoek",
    expectedArgs: { query: "respect" },
  },
  {
    category: "messages",
    question: "Welke berichten heb ik ontvangen?",
    expectedTool: "get_messages",
    expectedArgs: {},
  },
  {
    category: "messages",
    question: "Wat staat er in het bericht met id 42?",
    expectedTool: "get_message_content",
    expectedArgs: { message_id: 42 },
  },
  {
    category: "messages",
    question:
      "Stuur een bericht naar leerling met id 25: onderwerp 'Huiswerk', tekst 'Heb jij de antwoorden van opdracht 4?'",
    expectedTool: "send_message",
    expectedArgs: {
      subject: "Huiswerk",
      body: "Heb jij de antwoorden van opdracht 4?",
      recipients: [{ id: 25 }],
    },
  },
  {
    category: "absences",
    question: "Heb ik in december afwezigheden gehad? (1 t/m 31 december)",
    expectedTool: "get_absences",
    expectedArgs: { start: "2026-12-01", end: "2026-12-31" },
  },
  {
    category: "studiewijzers",
    question: "Laat mijn studiewijzers zien.",
    expectedTool: "get_studiewijzers",
    expectedArgs: {},
  },
  {
    category: "profile",
    question: "Wie is mijn mentor?",
    expectedTool: "get_profile_info",
    expectedArgs: {},
  },
  {
    category: "notes",
    question: 'Onthoud voor mij: "Ik leer liever \'s ochtends."',
    expectedTool: "append_note",
    expectedArgs: { text: "Ik leer liever 's ochtends." },
  },
  {
    category: "notes",
    question: "Wat heb je over mij onthouden?",
    expectedTool: "read_notes",
    expectedArgs: {},
  },
  {
    category: "plan",
    question:
      'Plan morgen van 16:00 tot 17:30 een studieblok "Wiskunde oefenen" in.',
    expectedTool: "plan_toevoegen",
    expectedArgs: {
      items: [
        {
          title: "Wiskunde oefenen",
          start: "2026-12-11T16:00:00",
          end: "2026-12-11T17:30:00",
        },
      ],
    },
  },
  {
    category: "plan",
    question: "Markeer mijn planitem met id abc123 als klaar.",
    expectedTool: "plan_wijzig",
    expectedArgs: { id: "abc123", actie: "klaar" },
  },
  {
    category: "plan",
    question: "Verplaats mijn planitem met id p-7 naar morgen 14:00.",
    expectedTool: "plan_wijzig",
    expectedArgs: { id: "p-7", start: "2026-12-11T14:00:00" },
  },
  {
    category: "calendar",
    question:
      'Zet morgen van 15:00 tot 16:00 "Wiskunde toets leren" in mijn persoonlijke agenda.',
    expectedTool: "create_calendar_event",
    expectedArgs: {
      start: "2026-12-11T15:00:00",
      einde: "2026-12-11T16:00:00",
      omschrijving: "Wiskunde toets leren",
    },
  },
];

if (QUESTIONS.length !== 20) {
  throw new Error(`Expected 20 eval questions, got ${QUESTIONS.length}`);
}

// Real tools already covered by the five domain compact tools (ai-compact.ts).
const COVERED_TOOLS = new Set([
  "get_calendar_events",
  "get_ai_schedule",
  "get_assignments",
  "search_everything",
  "get_full_grade_overview",
  "create_ai_schedule_item",
  "complete_ai_schedule_item",
  "delete_ai_schedule_item",
  "move_ai_schedule_item",
  "update_ai_schedule_item",
]);

function readSpec(name) {
  return readFileSync(
    new URL(`../shared/ai-spec/${name}`, import.meta.url),
    "utf8",
  );
}

function loadSpec() {
  const promptMd = readSpec("prompt.nl.md");
  const compact = JSON.parse(readSpec("compact.json"));
  const toolsSpec = JSON.parse(readSpec("tools.json"));
  const profiles = JSON.parse(readSpec("profiles.json"));

  const sections = new Map();
  let current = null;
  for (const rawLine of promptMd.split("\n")) {
    const line = rawLine.trim();
    const m = /^<!-- SECTION:([A-Z_]+) -->$/.exec(line);
    if (m) {
      current = m[1];
      sections.set(current, []);
      continue;
    }
    if (current !== null) sections.get(current).push(rawLine);
  }
  const getSection = (name) => (sections.get(name) ?? []).join("\n").trim();

  const staticPrompt = [getSection("HEAD"), getSection("COMPACT"), getSection("TAIL_SHARED")]
    .filter((p) => p.trim().length > 0)
    .join("\n\n");

  const dynamicParagraphs = getSection("DYNAMIC")
    .split("\n\n")
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .filter((p) => {
      if (p.includes("{{NOW}}") && !EVAL_NOW_BLOCK) return false;
      if (p.includes("{{NOTES}}")) return false;
      if (p.includes("{{CONTEXT}}")) return false;
      return true;
    })
    .map((p) => p.replace("{{NOW}}", EVAL_NOW_BLOCK));
  const dynamicPrompt = dynamicParagraphs.join("\n\n");

  const toolSignature = (tool) => {
    const params = tool.parameters ?? {};
    const properties =
      params.properties &&
      typeof params.properties === "object" &&
      !Array.isArray(params.properties)
        ? Object.keys(params.properties)
        : [];
    const required = new Set(
      Array.isArray(params.required)
        ? params.required.filter((k) => typeof k === "string")
        : [],
    );
    const args = properties.map((k) => (required.has(k) ? k : `${k}?`));
    return `${tool.name}(${args.join(",")})`;
  };

  const compactDefs = compact.tools.map((def) => {
    if (def.name !== "run") return def;
    const base = def.description;
    const lines = toolsSpec.tools
      .filter((t) => !COVERED_TOOLS.has(t.name))
      .map(toolSignature);
    return {
      ...def,
      description: lines.length > 0 ? `${base}\n${lines.join("\n")}` : base,
    };
  });

  const apiTools = compactDefs.map((def) => ({
    type: "function",
    function: {
      name: def.name,
      description: def.description,
      parameters: def.parameters,
    },
  }));

  const lite = profiles.profiles.lite;
  return {
    staticPrompt,
    dynamicPrompt,
    apiTools,
    profile: {
      maxTokens: lite.maxTokens,
      temperature: lite.temperature,
      parallelToolCalls: lite.parallelToolCalls,
    },
  };
}

function parseArgsObject(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return { ok: true, value: {} };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
    } catch {
      // Fall through.
    }
    return { ok: false, error: "geen geldig JSON-object" };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return { ok: true, value: raw };
  }
  return { ok: false, error: "geen object" };
}

function normalizeString(s) {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

const ISO_DATETIME =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;

function isoMinute(s) {
  const m = ISO_DATETIME.exec(s.trim());
  if (!m) return null;
  // Naive wall-clock times are Europe/Amsterdam; eval date is winter CET.
  const base = `${m[1]}T${m[2]}:${m[3]}:${m[4] ?? "00"}${m[5] ?? "+01:00"}`;
  const ms = Date.parse(base);
  return Number.isFinite(ms) ? Math.round(ms / 60_000) : null;
}

function argsMatch(expected, actual) {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((v, i) => argsMatch(v, actual[i]));
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
      return false;
    }
    return Object.keys(expected).every(
      (k) => k in actual && argsMatch(expected[k], actual[k]),
    );
  }
  if (typeof expected === "string") {
    if (typeof actual !== "string") return false;
    const ei = isoMinute(expected);
    const ai = isoMinute(actual);
    if (ei !== null && ai !== null) return ei === ai;
    return normalizeString(expected) === normalizeString(actual);
  }
  if (typeof expected === "number") {
    if (typeof actual === "number") return actual === expected;
    if (
      typeof actual === "string" &&
      actual.trim() !== "" &&
      Number.isFinite(Number(actual))
    ) {
      return Number(actual) === expected;
    }
    return false;
  }
  return expected === actual;
}

function resolveFirstCall(message) {
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  if (calls.length === 0) {
    const content =
      typeof message?.content === "string" ? message.content.trim() : "";
    return { error: content ? `geen tool_call (tekst: ${content.slice(0, 160)})` : "geen tool_call" };
  }
  const first = calls[0];
  const rawTool = first?.function?.name ?? first?.name ?? "";
  if (!rawTool) return { error: "tool_call zonder naam" };
  const parsed = parseArgsObject(
    first?.function?.arguments ?? first?.arguments ?? {},
  );
  if (!parsed.ok) {
    return { rawTool, wrapper: "invalid", error: `argumenten: ${parsed.error}` };
  }
  const rawArgs = parsed.value;
  if (rawTool === "run") {
    const target = rawArgs.tool;
    if (typeof target !== "string" || target.trim() === "") {
      return { rawTool, wrapper: "run", error: "run zonder tool" };
    }
    const inner = parseArgsObject(rawArgs.args);
    if (!inner.ok) {
      return { rawTool, wrapper: "run", effectiveTool: target, error: `run.args: ${inner.error}` };
    }
    return { rawTool, wrapper: "run", effectiveTool: target, effectiveArgs: inner.value };
  }
  return {
    rawTool,
    wrapper: "named",
    effectiveTool: rawTool,
    effectiveArgs: rawArgs,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function snippet(text, max = 300) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

async function askOnce({ model, question, apiKey, spec }) {
  const body = {
    model,
    messages: [
      { role: "system", content: spec.staticPrompt },
      { role: "system", content: spec.dynamicPrompt },
      { role: "user", content: question },
    ],
    max_tokens: spec.profile.maxTokens,
    temperature: spec.profile.temperature,
    tools: spec.apiTools,
    tool_choice: "auto",
    parallel_tool_calls: spec.profile.parallelToolCalls,
  };
  if (model.toLowerCase().includes("gpt-oss")) {
    body.reasoning_effort = "low";
  }

  let res;
  try {
    res = await fetch(GROQ_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    return { error: `netwerk: ${snippet(e?.message ?? e)}` };
  }
  const text = await res.text();
  if (!res.ok) {
    return {
      error: `HTTP ${res.status}: ${snippet(text)}`,
      stop: res.status === 401 || res.status === 403,
    };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { error: `ongeldige JSON: ${snippet(text)}` };
  }
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  if (!choice || !choice.message) {
    return { error: `geen antwoord: ${snippet(text)}` };
  }
  return { message: choice.message };
}

function printModelReport(model, results) {
  console.log(`\n=== ${model} ===`);
  let toolHits = 0;
  let argsHits = 0;
  let bothHits = 0;
  let errors = 0;
  const groups = {
    named: { calls: 0, tool: 0, both: 0 },
    run: { calls: 0, tool: 0, both: 0 },
  };

  results.forEach((result, index) => {
    const q = QUESTIONS[index];
    console.log(
      `${String(index + 1).padStart(2, "0")} [${q.category}] ${q.question}`,
    );
    console.log(
      `   expected: ${q.expectedTool} ${JSON.stringify(q.expectedArgs)}`,
    );
    if (result.error) {
      errors++;
      console.log(`   actual: ERROR ${result.error}`);
      console.log("   result: FAIL (tool MISS, args MISS)");
      return;
    }
    const call = result.call;
    if (!call.effectiveTool) {
      errors++;
      console.log(`   actual: raw=${call.rawTool ?? "?"} ERROR ${call.error}`);
      console.log("   result: FAIL (tool MISS, args MISS)");
      return;
    }
    const toolOk = call.effectiveTool === q.expectedTool;
    const argsOk = argsMatch(q.expectedArgs, call.effectiveArgs ?? {});
    const bothOk = toolOk && argsOk;
    const group = call.rawTool === "run" ? "run" : "named";
    groups[group].calls++;
    if (toolOk) {
      toolHits++;
      groups[group].tool++;
    }
    if (argsOk) argsHits++;
    if (bothOk) {
      bothHits++;
      groups[group].both++;
    }
    console.log(
      `   actual: raw=${call.rawTool} -> ${call.effectiveTool} ${JSON.stringify(call.effectiveArgs ?? {})}`,
    );
    console.log(
      `   result: ${bothOk ? "PASS" : "FAIL"} (tool ${toolOk ? "ok" : "MISS"}, args ${argsOk ? "ok" : "MISS"})`,
    );
  });

  console.log(
    `Summary ${model}: correct ${bothHits}/${QUESTIONS.length} | tool ${toolHits}/${QUESTIONS.length} | args ${argsHits}/${QUESTIONS.length} | errors ${errors}`,
  );
  console.log(
    `  named calls: ${groups.named.both}/${groups.named.calls} correct (tool ${groups.named.tool}/${groups.named.calls})`,
  );
  console.log(
    `  run calls:   ${groups.run.both}/${groups.run.calls} correct (tool ${groups.run.tool}/${groups.run.calls})`,
  );
  return { toolHits, argsHits, bothHits, errors, groups };
}

function usage() {
  return [
    "Gebruik: GROQ_API_KEY=... node scripts/ai-eval.mjs [--model openai/gpt-oss-20b|openai/gpt-oss-120b]",
    "Korte aliassen gpt-oss-20b en gpt-oss-120b worden naar openai/... vertaald.",
    "Zonder GROQ_API_KEY toont het script \"not run\" en stopt het met code 0.",
  ].join("\n");
}

function normalizeModel(model) {
  const full = MODELS.includes(model) ? model : `openai/${model}`;
  return MODELS.includes(full) ? full : null;
}

function parseCli(argv) {
  let model = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--model") {
      const value = argv[++i];
      if (!value) return { error: "--model verwacht een modelnaam" };
      model = value;
      continue;
    }
    if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length);
      continue;
    }
    return { error: `onbekende optie: ${arg}` };
  }
  let models = MODELS;
  if (model !== null) {
    const normalized = normalizeModel(model);
    if (!normalized) {
      return { error: `onbekend model: ${model} (kies uit ${MODELS.join(", ")})` };
    }
    models = [normalized];
  }
  return { models };
}

const cli = parseCli(process.argv.slice(2));
if (cli.help) {
  console.log(usage());
  process.exit(0);
}
if (cli.error) {
  console.error(cli.error);
  console.error(usage());
  process.exit(2);
}

const apiKey = (process.env.GROQ_API_KEY ?? "").trim();
if (!apiKey) {
  console.log("AI-eval: not run (GROQ_API_KEY is not set).");
  process.exit(0);
}

const spec = loadSpec();
console.log(
  `AI-eval compact Groq layout: ${QUESTIONS.length} questions, fixed NOW 2026-12-10 10:00 Europe/Amsterdam`,
);
console.log(
  `Models: ${cli.models.join(", ")}; ${SPACING_MS / 1000}s spacing; first request only; no retries.`,
);

let requestsSent = 0;
let authFailed = false;
for (const model of cli.models) {
  if (authFailed) break;
  const results = [];
  for (const q of QUESTIONS) {
    if (requestsSent > 0) await sleep(SPACING_MS);
    requestsSent++;
    const out = await askOnce({
      model,
      question: q.question,
      apiKey,
      spec,
    });
    if (out.error) {
      results.push({ error: out.error });
      if (out.stop) {
        authFailed = true;
        break;
      }
      continue;
    }
    results.push({ call: resolveFirstCall(out.message) });
  }
  printModelReport(model, results);
}
if (authFailed) {
  console.error("AI-eval gestopt: authenticatie geweigerd (HTTP 401/403).");
  process.exit(1);
}
