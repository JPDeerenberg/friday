/**
 * Unit tests for the web AI prompt builder (src/lib/ai.ts).
 * Store/proxy paths need IndexedDB + network — covered live instead.
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/ai.test.ts
 * or: pnpm test
 */
import test from "node:test";
import assert from "node:assert";

import {
  aiChatWithTools,
  buildWebSystemPrompt,
  confirmPendingAction,
} from "./ai.ts";
import { addDays, todayAmsterdam } from "./ai-time.ts";

test("system prompt carries real date and no-hallucination rule", () => {
  const today = todayAmsterdam();
  const p = buildWebSystemPrompt(undefined, true);
  assert.ok(p.includes("NU:"), "NOW block");
  assert.ok(p.includes(today), "real date, not a placeholder");
  assert.ok(p.includes("Verzin niets"), "grounding rule");
});

test("tool-enabled prompt lists web tools, including schedule tools", () => {
  const p = buildWebSystemPrompt(undefined, true);
  for (const t of [
    "get_calendar_events",
    "get_calendar_event_detail",
    "read_notes",
    "append_note",
    "calculate_grade_scenario",
    "send_message",
    "get_today_summary",
    "get_ai_schedule",
    "create_ai_schedule_item",
    "list_files",
    "read_attachment_text",
    "run_update_ai_schedule",
    "undo_last_ai_plan_change",
  ]) {
    assert.ok(p.includes(t), `missing ${t}`);
  }
});

test("plain prompt has no tool section, keeps page context and NOW block", () => {
  const p = buildWebSystemPrompt("Pagina: Cijfers\nData: {}", false);
  assert.ok(
    !p.includes("toegang tot de volgende tools"),
    "no tool section when disabled",
  );
  assert.ok(p.includes("Pagina: Cijfers"), "page context kept");
  assert.ok(p.includes("NU:"), "NOW block present without tools too");
});

test("set_ai_config invoke uses camelCase note flags", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./ai.ts", import.meta.url), "utf8");
  const start = source.indexOf('invoke("set_ai_config"');
  assert.ok(start >= 0, "set_ai_config invoke present");
  const block = source.slice(start, start + 500);
  assert.match(block, /aiNotesAiCanEdit/);
  assert.match(block, /aiNotesUseInChats/);
  assert.doesNotMatch(block, /ai_notes_ai_can_edit\s*[,}:]/);
  assert.doesNotMatch(block, /ai_notes_use_in_chats\s*[,}:]/);
});

// ─── Web loop: layout, compact expansion, ordering and Settings test path ──

import "fake-indexeddb/auto";
import {
  buildWebStaticPrompt,
  filterGradeOverviewByVak,
  webToolPolicy,
} from "./ai.ts";
import { saveWebAiConfig, clearWebAiConfig } from "./web-ai-store.ts";
import { saveWebSession, clearWebSession } from "./web-session.ts";
import {
  __clearPendingForTests,
  __pendingForTests,
  executeWebTool,
} from "./web-ai-tools.ts";
import { __clearUndoForTests } from "./ai-schedule.ts";
import {
  loadScheduleItems,
  saveScheduleItems,
} from "./web-ai-schedule-store.ts";
import { formatResult } from "./ai-format.ts";
import { traceBlock } from "./ai-chats.ts";
import { WEB_TOOL_DEFS } from "./web-ai-tools.ts";

const memoryStorage = (() => {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  } as Storage;
})();

interface FakeModelResponse {
  content?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: unknown }>;
  error?: string;
}

interface CapturedAiRequest {
  url: string;
  body: {
    messages: Array<Record<string, unknown>>;
    tools: Array<Record<string, unknown>>;
    [key: string]: unknown;
  };
}

function installWebTestEnv() {
  const g = globalThis as Record<string, unknown>;
  g["window"] = g["window"] ?? {};
  g["localStorage"] = memoryStorage;
  const realFetch = globalThis.fetch;
  let script: FakeModelResponse[] = [];
  let step = 0;
  const requests: CapturedAiRequest[] = [];
  const magisterCalls: string[] = [];
  let magisterRoutes: Array<[string, unknown]> = [];

  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/ai/chat")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      requests.push({ url, body });
      const r = script[Math.min(step, script.length - 1)] ?? {
        content: "OK",
        toolCalls: [],
      };
      step += 1;
      if (r.error) {
        return new Response(JSON.stringify({ error: r.error }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          content: r.content ?? "",
          toolCalls: r.toolCalls ?? [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/magister/")) {
      magisterCalls.push(url);
      for (const [needle, payload] of magisterRoutes) {
        if (url.includes(needle)) {
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return new Response(JSON.stringify({ error: `unexpected ${url}` }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  return {
    setScript(next: FakeModelResponse[]) {
      script = next;
      step = 0;
    },
    setMagisterRoutes(next: Array<[string, unknown]>) {
      magisterRoutes = next;
    },
    requests,
    magisterCalls,
    restore() {
      globalThis.fetch = realFetch;
    },
  };
}

async function configureWeb(
  provider: "openai" | "openai_compatible",
  extra: Record<string, unknown> = {},
) {
  __clearPendingForTests();
  memoryStorage.clear();
  await saveWebSession({
    accessToken: "test-access",
    refreshToken: "test-refresh",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    apiEndpoint: "https://example.invalid",
    personId: 7,
  });
  await saveWebAiConfig({
    apiKey: "test-key",
    baseUrl:
      provider === "openai"
        ? "https://api.openai.com/v1"
        : "https://api.groq.com/openai/v1",
    model: provider === "openai" ? "gpt-4.1" : "llama-3.3-70b-versatile",
    enabled: true,
    provider,
    useDataAccess: true,
    notesAiCanEdit: true,
    notesUseInChats: true,
    aiMode: provider === "openai" ? "full" : "full",
    ...extra,
  });
}

test("web loop: run send_message only stages the message", async () => {
  const env = installWebTestEnv();
  try {
    await configureWeb("openai_compatible");
    env.setScript([
      {
        content: "",
        toolCalls: [
          {
            id: "r1",
            name: "run",
            arguments: {
              tool: "send_message",
              args: {
                subject: "Hallo",
                body: "Testbericht",
                recipients: [{ id: 1, type: "leerling" }],
              },
            },
          },
        ],
      },
      { content: "Het bericht staat klaar.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Stuur een bericht naar mijn docent." }],
      "Test",
      7,
    );
    assert.strictEqual(out.content, "Het bericht staat klaar.");
    assert.strictEqual(out.pending_actions.length, 1);
    assert.strictEqual(out.pending_actions[0].action_type, "send_message");
    assert.strictEqual(out.pending_actions[0].subject, "Hallo");
    assert.strictEqual(__pendingForTests().size, 1);
    assert.strictEqual(env.magisterCalls.length, 0, "nothing sent to Magister");
    // Model sees its original call name/id with exactly one merged result.
    const second = env.requests[1].body.messages;
    const assistant = second.find((m) => m.role === "assistant") as
      { tool_calls?: Array<{ id: string; name: string }> } | undefined;
    assert.deepStrictEqual(
      assistant?.tool_calls?.map((c) => ({ id: c.id, name: c.name })),
      [{ id: "r1", name: "run" }],
    );
    const tools = second.filter((m) => m.role === "tool");
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0]["tool_call_id"], "r1");
    assert.strictEqual(tools[0]["name"], "run");
    assert.match(String(tools[0]["content"]), /pending_user_confirmation/);
    // Trace keeps the expanded real tool + structured payload, never raw JSON text only.
    assert.strictEqual(out.trace[0].calls[0].name, "send_message");
    assert.ok(out.trace[0].calls[0].data);
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: disabled tool is refused through run", async () => {
  const env = installWebTestEnv();
  try {
    await configureWeb("openai_compatible", { notesAiCanEdit: false });
    env.setScript([
      {
        content: "",
        toolCalls: [
          {
            id: "r1",
            name: "run",
            arguments: {
              tool: "append_note",
              args: { section: "Over mij", text: "geheim" },
            },
          },
        ],
      },
      { content: "Dat kan niet.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Onthoud iets" }],
      "Test",
      7,
    );
    assert.strictEqual(out.content, "Dat kan niet.");
    assert.strictEqual(out.pending_actions.length, 0);
    const toolMsg = env.requests[1].body.messages.find(
      (m) => m.role === "tool",
    );
    assert.match(String(toolMsg?.["content"]), /niet ingeschakeld/);
    assert.strictEqual(env.magisterCalls.length, 0);
    // Refusal happens before execution/plan writes.
    assert.strictEqual(env.requests[0].body.messages.length >= 2, true);
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: two consecutive turns send byte-identical static prompt and tools", async () => {
  const env = installWebTestEnv();
  try {
    await configureWeb("openai_compatible");
    env.setScript([
      { content: "Eerste antwoord.", toolCalls: [] },
      { content: "Tweede antwoord.", toolCalls: [] },
    ]);
    await aiChatWithTools(
      [{ role: "user", content: "Wanneer is mijn volgende toets?" }],
      "Agenda",
      7,
    );
    await aiChatWithTools(
      [
        { role: "user", content: "Wanneer is mijn volgende toets?" },
        { role: "assistant", content: "Eerste antwoord." },
        { role: "user", content: "ja, doe maar" },
      ],
      "Agenda",
      7,
    );
    const first = env.requests[0].body;
    const second = env.requests[1].body;
    assert.strictEqual(
      String(first.messages[0]["content"]),
      buildWebStaticPrompt("compact"),
    );
    assert.strictEqual(
      JSON.stringify(first.messages[0]),
      JSON.stringify(second.messages[0]),
    );
    assert.strictEqual(
      JSON.stringify(first.tools),
      JSON.stringify(second.tools),
    );
    assert.ok(
      !String(first.messages[0]["content"]).includes("NU:"),
      "static system prompt has no date/time",
    );
    // Dynamic block is a separate system message placed before the newest user.
    const msgs = second.messages.map((m) => m.role);
    const lastUser = msgs.lastIndexOf("user");
    assert.strictEqual(msgs[lastUser - 1], "system");
    assert.match(String(second.messages[lastUser - 1]["content"]), /NU:/);
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: both test questions get the full tool set of their layout", async () => {
  const env = installWebTestEnv();
  try {
    await configureWeb("openai");
    env.setScript([
      { content: "Antwoord 1.", toolCalls: [] },
      { content: "Antwoord 2.", toolCalls: [] },
    ]);
    await aiChatWithTools(
      [{ role: "user", content: "Wanneer is mijn volgende toets?" }],
      undefined,
      7,
    );
    await aiChatWithTools(
      [{ role: "user", content: "ja, doe maar" }],
      undefined,
      7,
    );
    const fullNames = env.requests.map((r) =>
      r.body.tools.map((t) => t["name"]),
    );
    assert.strictEqual(fullNames[0].length, WEB_TOOL_DEFS.length + 1);
    assert.deepStrictEqual(fullNames[0], fullNames[1]);
    assert.deepStrictEqual(fullNames[0], [
      ...WEB_TOOL_DEFS.map((t) => t.name),
      "plan_toevoegen",
    ]);

    await configureWeb("openai_compatible");
    env.setScript([
      { content: "Antwoord 3.", toolCalls: [] },
      { content: "Antwoord 4.", toolCalls: [] },
    ]);
    const before = env.requests.length;
    await aiChatWithTools(
      [{ role: "user", content: "Wanneer is mijn volgende toets?" }],
      undefined,
      7,
    );
    await aiChatWithTools(
      [{ role: "user", content: "ja, doe maar" }],
      undefined,
      7,
    );
    const compactNames = env.requests
      .slice(before)
      .map((r) => r.body.tools.map((t) => t["name"]));
    assert.deepStrictEqual(compactNames[0], [
      "agenda",
      "zoek",
      "cijfers",
      "plan_toevoegen",
      "plan_wijzig",
      "run",
    ]);
    assert.deepStrictEqual(compactNames[0], compactNames[1]);
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: Settings Test met tools uses the same layout", async () => {
  const env = installWebTestEnv();
  try {
    await configureWeb("openai_compatible");
    env.setScript([{ content: "OK", toolCalls: [] }]);
    await aiChatWithTools(
      [
        {
          role: "user",
          content:
            "Roep de tool get_today_summary aan en antwoord daarna met precies: OK.",
        },
      ],
      "Test vanuit Instellingen: controleer of tool calling werkt.",
      7,
    );
    const body = env.requests[0].body;
    assert.deepStrictEqual(
      body.tools.map((t) => t["name"]),
      webToolPolicy(
        {
          provider: "openai_compatible",
          baseUrl: "https://api.groq.com/openai/v1",
          model: "llama-3.3-70b-versatile",
          aiMode: "full",
        },
        { enabled: true, writable: true },
      ).tools.map((t) => t.name),
    );
    assert.strictEqual(
      body.messages[0]["content"],
      buildWebStaticPrompt("compact"),
    );
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: compact cijfers resolves placeholders and filters by vak", async () => {
  const env = installWebTestEnv();
  try {
    await configureWeb("openai_compatible");
    env.setMagisterRoutes([
      [
        "/leerlingen/7/aanmeldingen",
        {
          Items: [
            {
              Id: 99,
              Begin: "2026-08-01",
              Einde: "2027-07-31",
              IsActief: true,
              Studie: { Code: "vwo" },
            },
          ],
        },
      ],
      [
        "/cijferoverzichtvooraanmelding",
        {
          CijferVakken: [
            {
              Vak: { Omschrijving: "Wiskunde", Afkorting: "wis" },
              Cijfers: [
                {
                  CijferId: 1,
                  CijferStr: "7,5",
                  Weging: 1,
                  CijferKolom: { Titel: "SO" },
                  DatumIngevoerd: "2026-10-01",
                },
              ],
            },
            {
              Vak: { Omschrijving: "Frans", Afkorting: "fra" },
              Cijfers: [
                {
                  CijferId: 2,
                  CijferStr: "6,0",
                  Weging: 1,
                  CijferKolom: { Titel: "SO" },
                  DatumIngevoerd: "2026-10-01",
                },
              ],
            },
          ],
        },
      ],
    ]);
    env.setScript([
      {
        content: "",
        toolCalls: [
          { id: "c1", name: "cijfers", arguments: { vak: "wiskunde" } },
        ],
      },
      { content: "Je hebt een 7,5 voor wiskunde.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Wat is mijn cijfer voor wiskunde?" }],
      undefined,
      7,
    );
    assert.strictEqual(out.content, "Je hebt een 7,5 voor wiskunde.");
    assert.ok(
      env.magisterCalls.some((u) => u.includes("/aanmeldingen/99/cijfers/")),
      "current schoolyear placeholder resolved",
    );
    const toolMsg = env.requests[1].body.messages.find(
      (m) => m.role === "tool",
    );
    const content = String(toolMsg?.["content"]);
    assert.match(content, /Wiskunde/);
    assert.ok(!content.includes("Frans"), "vak filter applied to result");
    // Model-facing content is the compact formatResult text (not raw JSON).
    assert.ok(!content.trim().startsWith("{"));
    assert.strictEqual(out.trace[0].calls[0].name, "get_full_grade_overview");
    assert.deepStrictEqual(
      (
        out.trace[0].calls[0].data as { vakken: Array<{ vak: string }> }
      ).vakken.map((v) => v.vak),
      ["Wiskunde"],
    );
    const traceArgs = out.trace[0].calls[0].args as Record<string, unknown>;
    assert.strictEqual(traceArgs["schoolyear_id"], 99);
    assert.match(String(traceArgs["einde"]), /^\d{4}-\d{2}-\d{2}$/);
    assert.strictEqual(traceArgs["vak"], "wiskunde");
    assert.ok(!JSON.stringify(traceArgs).includes("{{"));
    const block = traceBlock(out.trace);
    assert.match(block, /"schoolyear_id":99/);
    assert.ok(!block.includes("{{schoolyear_id}}"));
    // The structured trace keeps the payload; formatResult is only for the model.
    assert.ok(content.includes("vakken:") || content.includes("Wiskunde"));
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: compact prefetches next test and answers in one model call", async () => {
  const env = installWebTestEnv();
  try {
    await configureWeb("openai_compatible");
    const testDay = addDays(todayAmsterdam(), 2);
    env.setMagisterRoutes([
      [
        "/afspraken",
        {
          Items: [
            {
              Id: 501,
              Start: `${testDay}T09:00:00`,
              Einde: `${testDay}T10:00:00`,
              Omschrijving: "Wiskunde proefwerk",
              Type: 0,
              InfoType: 2,
              Opmerking: "Proefwerk hoofdstuk 4",
              Aantekening: "",
              Inhoud: "",
              Status: 1,
              Afgerond: false,
              DuurtHeleDag: false,
              HeeftBijlagen: false,
              Vakken: [{ Naam: "Wiskunde" }],
            },
          ],
        },
      ],
    ]);
    env.setScript([
      {
        content: "Je volgende toets is het wiskunde proefwerk.",
        toolCalls: [],
      },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Wanneer is mijn volgende toets?" }],
      undefined,
      7,
    );
    assert.strictEqual(
      out.content,
      "Je volgende toets is het wiskunde proefwerk.",
    );
    assert.strictEqual(env.requests.length, 1, "answered in one model call");
    const msgs = env.requests[0].body.messages;
    const dynamic = msgs.find(
      (m) =>
        m.role === "system" &&
        String(m["content"]).includes("### find_upcoming_tests"),
    );
    assert.ok(dynamic, "dynamic block carries prefetched data");
    assert.match(String(dynamic["content"]), /Wiskunde proefwerk/);
    assert.ok(env.magisterCalls.some((u) => u.includes("/afspraken")));
    assert.strictEqual(out.trace[0].calls[0].name, "find_upcoming_tests");
    assert.strictEqual(out.trace[0].calls[0].ok, true);
    assert.deepStrictEqual(
      env.requests[0].body.tools.map((t) => t["name"]),
      ["agenda", "zoek", "cijfers", "plan_toevoegen", "plan_wijzig", "run"],
    );
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("filterGradeOverviewByVak matches case-insensitively and reports empty", () => {
  const data = {
    vakken: [
      { vak: "Wiskunde", cijfers: [] },
      { vak: "Frans", cijfers: [] },
    ],
    count: 2,
  };
  const out = filterGradeOverviewByVak(data, "WIS") as {
    vakken: Array<{ vak: string }>;
    count: number;
  };
  assert.deepStrictEqual(
    out.vakken.map((v) => v.vak),
    ["Wiskunde"],
  );
  assert.strictEqual(out.count, 1);
  const none = filterGradeOverviewByVak(data, "biologie") as {
    hint?: string;
  };
  assert.match(none.hint ?? "", /Geen cijfers/);
});

test("formatResult is the model-facing helper and keeps structured values", () => {
  const payload = { items: [{ id: 1, vak: "Wiskunde" }], count: 1 };
  const text = formatResult(payload, 3000);
  assert.match(text, /Wiskunde/);
  assert.ok(!text.trim().startsWith("{"));
});

test("web loop: message order is static, history, system blocks, newest user", async () => {
  const env = installWebTestEnv();
  try {
    await configureWeb("openai_compatible");
    env.setScript([{ content: "Oké.", toolCalls: [] }]);
    await aiChatWithTools(
      [
        { role: "user", content: "oude vraag" },
        { role: "assistant", content: "oud antwoord" },
        { role: "system", content: "Samenvatting van eerder gesprek" },
        { role: "system", content: "Feiten uit recente toolresultaten" },
        { role: "user", content: "nieuwe vraag" },
      ],
      "Agenda",
      7,
    );
    const msgs = env.requests[0].body.messages;
    assert.strictEqual(msgs[0]["role"], "system");
    assert.strictEqual(msgs[0]["content"], buildWebStaticPrompt("compact"));
    assert.deepStrictEqual(
      msgs.slice(1).map((m) => m["role"]),
      ["user", "assistant", "system", "system", "system", "user"],
    );
    assert.strictEqual(msgs[1]["content"], "oude vraag");
    assert.strictEqual(msgs[2]["content"], "oud antwoord");
    assert.strictEqual(msgs[3]["content"], "Samenvatting van eerder gesprek");
    assert.strictEqual(msgs[4]["content"], "Feiten uit recente toolresultaten");
    assert.match(String(msgs[5]["content"]), /NU:/);
    assert.strictEqual(msgs[6]["content"], "nieuwe vraag");
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: full-layout fuzzy tool name resolves like desktop", async () => {
  const env = installWebTestEnv();
  try {
    await configureWeb("openai");
    env.setMagisterRoutes([["/afspraken", { Items: [] }]]);
    env.setScript([
      {
        content: "",
        toolCalls: [
          {
            id: "c1",
            name: "get_calender_events",
            arguments: { start: "2026-10-05", end: "2026-10-05" },
          },
        ],
      },
      { content: "Geen lessen.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "wat heb ik op 5 oktober?" }],
      undefined,
      7,
    );
    assert.strictEqual(out.content, "Geen lessen.");
    assert.ok(
      env.magisterCalls.some((u) => u.includes("/afspraken")),
      "misspelled tool name executed the real tool",
    );
    const second = env.requests[1].body.messages;
    const assistant = second.find((m) => m.role === "assistant") as
      { tool_calls?: Array<{ id: string; name: string }> } | undefined;
    assert.deepStrictEqual(
      assistant?.tool_calls?.map((c) => ({ id: c.id, name: c.name })),
      [{ id: "c1", name: "get_calender_events" }],
    );
    assert.strictEqual(
      second.find((m) => m.role === "tool")?.["name"],
      "get_calender_events",
    );
    assert.strictEqual(out.trace[0].calls[0].name, "get_calendar_events");
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: downgrade to lite switches to compact tools and maxRounds 8", async () => {
  const env = installWebTestEnv();
  try {
    await configureWeb("openai", { aiMode: "standard" });
    const toolResponse = (i: number) => ({
      content: "",
      toolCalls: [
        {
          id: `t${i}`,
          name: "run",
          arguments: { tool: "get_current_time", args: {} },
        },
      ],
    });
    env.setScript([
      { error: "maximum context length exceeded" },
      ...Array.from({ length: 8 }, (_, i) => toolResponse(i)),
      { content: "klaar", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Hoe laat is het?" }],
      undefined,
      7,
    );
    assert.strictEqual(out.content, "klaar");
    assert.strictEqual(env.requests.length, 10);
    assert.strictEqual(
      env.requests[0].body.tools.length,
      WEB_TOOL_DEFS.length + 1,
      "initial standard/full layout",
    );
    assert.deepStrictEqual(
      env.requests[1].body.tools.map((t) => t["name"]),
      ["agenda", "zoek", "cijfers", "plan_toevoegen", "plan_wijzig", "run"],
      "downgraded to compact tools",
    );
    assert.strictEqual(
      env.requests[1].body.messages[0]["content"],
      buildWebStaticPrompt("compact"),
    );
    assert.strictEqual(env.requests[9].body.tools.length, 0);
    assert.strictEqual(out.trace.length, 8);
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

function batchItems(
  count: number,
  day: string,
): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    title: `Blok ${i + 1}`,
    start: `${day}T${String(8 + i).padStart(2, "0")}:00:00`,
    end: `${day}T${String(8 + i).padStart(2, "0")}:30:00`,
  }));
}

test("web loop: plan_toevoegen >3 stages one batch; confirm writes once, second fails, undo reverts all", async () => {
  const env = installWebTestEnv();
  try {
    await saveScheduleItems([]);
    __clearUndoForTests();
    await configureWeb("openai_compatible");
    env.setMagisterRoutes([["/afspraken", { Items: [] }]]);
    const seen = new Set<string>();
    const items = batchItems(4, addDays(todayAmsterdam(), 1));
    for (const it of items) seen.add(String(it["title"]));
    env.setScript([
      {
        content: "",
        toolCalls: [{ id: "p1", name: "plan_toevoegen", arguments: { items } }],
      },
      { content: "De blokken staan klaar voor bevestiging.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Plan 4 studieblokken." }],
      undefined,
      7,
    );
    assert.strictEqual(out.pending_actions.length, 1);
    assert.strictEqual(out.pending_actions[0].action_type, "plan_add_batch");
    assert.strictEqual(out.pending_actions[0].count, 4);
    assert.strictEqual(out.pending_actions[0].items?.length, 4);
    assert.strictEqual(
      (out.pending_actions[0].items ?? []).map((i) => i.title).join(","),
      [...seen].join(","),
    );
    assert.strictEqual(
      (await loadScheduleItems()).length,
      0,
      "staging writes nothing",
    );
    // Original model call name/id preserved, model told it is waiting.
    const second = env.requests[1].body.messages;
    const assistant = second.find((m) => m.role === "assistant") as
      { tool_calls?: Array<{ id: string; name: string }> } | undefined;
    assert.deepStrictEqual(
      assistant?.tool_calls?.map((c) => ({ id: c.id, name: c.name })),
      [{ id: "p1", name: "plan_toevoegen" }],
    );
    const toolMsgs = second.filter((m) => m.role === "tool");
    assert.strictEqual(toolMsgs.length, 1);
    const toolText = String(toolMsgs[0]["content"]);
    assert.match(toolText, /NIETS toegevoegd/);
    assert.match(toolText, /bevestiging/);

    const actionId = out.pending_actions[0].action_id;
    const confirmed = await confirmPendingAction(actionId);
    assert.match(confirmed, /toegevoegd/);
    const stored = await loadScheduleItems();
    assert.strictEqual(stored.length, 4);
    assert.deepStrictEqual(stored.map((i) => i.title).sort(), [...seen].sort());
    // Second confirm fails and writes nothing extra.
    await assert.rejects(
      () => confirmPendingAction(actionId),
      /niet meer beschikbaar|verlopen/,
    );
    assert.strictEqual((await loadScheduleItems()).length, 4);
    // One undo reverts the whole batch.
    const undo = await executeWebTool(
      {
        be: {} as never,
        tokens: {
          accessToken: "t",
          refreshToken: "r",
          expiresAt: "",
          apiEndpoint: "https://example.invalid",
          personId: 7,
        } as never,
        personId: 7,
      },
      "undo_last_ai_plan_change",
      {},
    );
    assert.strictEqual(undo.success, true, `undo failed: ${undo.error}`);
    assert.strictEqual((await loadScheduleItems()).length, 0);
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: batch cancel writes nothing; <=3 items write directly", async () => {
  const env = installWebTestEnv();
  try {
    await saveScheduleItems([]);
    __clearUndoForTests();
    await configureWeb("openai_compatible");
    env.setMagisterRoutes([["/afspraken", { Items: [] }]]);
    const day = addDays(todayAmsterdam(), 2);
    env.setScript([
      {
        content: "",
        toolCalls: [
          {
            id: "p1",
            name: "plan_toevoegen",
            arguments: { items: batchItems(4, day) },
          },
        ],
      },
      { content: "Wacht op bevestiging.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Plan 4 blokken." }],
      undefined,
      7,
    );
    assert.strictEqual(out.pending_actions.length, 1);
    const cancelledId = out.pending_actions[0].action_id;
    // Cancel = dismiss the card; nothing was written, stale confirm fails.
    __clearPendingForTests();
    await assert.rejects(
      () => confirmPendingAction(cancelledId),
      /verlopen|onbekend/,
    );
    assert.strictEqual((await loadScheduleItems()).length, 0);

    env.setScript([
      {
        content: "",
        toolCalls: [
          {
            id: "p2",
            name: "plan_toevoegen",
            arguments: { items: batchItems(3, day) },
          },
        ],
      },
      { content: "Toegevoegd.", toolCalls: [] },
    ]);
    const direct = await aiChatWithTools(
      [{ role: "user", content: "Plan 3 blokken." }],
      undefined,
      7,
    );
    assert.strictEqual(direct.pending_actions.length, 0);
    assert.strictEqual((await loadScheduleItems()).length, 3);
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: batch validation reports invalid items and caps at 25", async () => {
  const env = installWebTestEnv();
  try {
    await saveScheduleItems([]);
    await configureWeb("openai_compatible");
    const day = addDays(todayAmsterdam(), 3);
    const bad = batchItems(4, day);
    bad[1]["end"] = `${day}T07:00:00`; // before start
    env.setScript([
      {
        content: "",
        toolCalls: [
          { id: "p1", name: "plan_toevoegen", arguments: { items: bad } },
        ],
      },
      { content: "Ongeldig.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Plan 4 blokken." }],
      undefined,
      7,
    );
    assert.strictEqual(out.pending_actions.length, 0);
    assert.strictEqual((await loadScheduleItems()).length, 0);
    const toolText = String(
      env.requests[1].body.messages.find((m) => m.role === "tool")?.["content"],
    );
    assert.match(toolText, /ongeldige items/);
    assert.match(toolText, /item 2: Eind moet na start liggen/);

    const tooMany = batchItems(26, day);
    env.setScript([
      {
        content: "",
        toolCalls: [
          { id: "p2", name: "plan_toevoegen", arguments: { items: tooMany } },
        ],
      },
      { content: "Teveel.", toolCalls: [] },
    ]);
    const out2 = await aiChatWithTools(
      [{ role: "user", content: "Plan 26 blokken." }],
      undefined,
      7,
    );
    assert.strictEqual(out2.pending_actions.length, 0);
    assert.strictEqual((await loadScheduleItems()).length, 0);
    const toolText2 = String(
      env.requests[3].body.messages.find((m) => m.role === "tool")?.["content"],
    );
    assert.match(toolText2, /maximaal 25 items/);
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: full layout offers plan_toevoegen and handles it as batch", async () => {
  const env = installWebTestEnv();
  try {
    await saveScheduleItems([]);
    await configureWeb("openai");
    env.setMagisterRoutes([["/afspraken", { Items: [] }]]);
    const day = addDays(todayAmsterdam(), 4);
    env.setScript([
      {
        content: "",
        toolCalls: [
          {
            id: "p1",
            name: "plan_toevoegen",
            arguments: { items: batchItems(4, day) },
          },
        ],
      },
      { content: "Klaar.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Plan 4 blokken." }],
      undefined,
      7,
    );
    const names = env.requests[0].body.tools.map((t) => t["name"]);
    assert.ok(
      names.includes("plan_toevoegen"),
      "full layout offers plan_toevoegen",
    );
    assert.ok(
      names.includes("create_ai_schedule_item"),
      "real plan tool still offered",
    );
    assert.strictEqual(out.pending_actions.length, 1);
    assert.strictEqual(out.pending_actions[0].action_type, "plan_add_batch");
    assert.strictEqual((await loadScheduleItems()).length, 0);
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: missing required field batch preserves original call and returns error", async () => {
  const env = installWebTestEnv();
  try {
    await saveScheduleItems([]);
    __clearUndoForTests();
    await configureWeb("openai_compatible");
    env.setMagisterRoutes([["/afspraken", { Items: [] }]]);
    const day = addDays(todayAmsterdam(), 1);
    const items = batchItems(4, day);
    delete items[1]["end"];
    const originalArgs = { items };
    env.setScript([
      {
        content: "",
        toolCalls: [
          { id: "p1", name: "plan_toevoegen", arguments: originalArgs },
        ],
      },
      { content: "Ongeldig.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Plan 4 blokken." }],
      undefined,
      7,
    );
    assert.strictEqual(out.pending_actions.length, 0);
    assert.strictEqual((await loadScheduleItems()).length, 0);
    const second = env.requests[1].body.messages;
    const assistant = second.find((m) => m.role === "assistant") as
      | {
          tool_calls?: Array<{
            id: string;
            name: string;
            args?: Record<string, unknown>;
          }>;
        }
      | undefined;
    assert.strictEqual(assistant?.tool_calls?.length, 1);
    assert.strictEqual(assistant?.tool_calls?.[0].id, "p1");
    assert.strictEqual(assistant?.tool_calls?.[0].name, "plan_toevoegen");
    assert.deepStrictEqual(assistant?.tool_calls?.[0].args, originalArgs);
    const toolMsgs = second.filter((m) => m.role === "tool");
    assert.strictEqual(toolMsgs.length, 1);
    assert.strictEqual(toolMsgs[0]["tool_call_id"], "p1");
    assert.strictEqual(toolMsgs[0]["name"], "plan_toevoegen");
    assert.match(
      String(toolMsgs[0]["content"]),
      /Ontbrekende verplichte argumenten/,
    );
    assert.match(String(toolMsgs[0]["content"]), /item 2/);
    assert.match(String(toolMsgs[0]["content"]), /end/);
    assert.strictEqual(out.trace[0].calls[0].name, "plan_toevoegen");
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: date-repaired first batch item still stages preview", async () => {
  const env = installWebTestEnv();
  try {
    await saveScheduleItems([]);
    __clearUndoForTests();
    await configureWeb("openai_compatible");
    env.setMagisterRoutes([["/afspraken", { Items: [] }]]);
    const day = addDays(todayAmsterdam(), 1);
    const items = [
      { title: "Blok 1", start: "morgen", end: `${day}T09:00:00` },
      ...batchItems(3, day).map((it, i) => ({
        ...it,
        title: `Blok ${i + 2}`,
        start: `${day}T${String(10 + i).padStart(2, "0")}:00:00`,
        end: `${day}T${String(10 + i).padStart(2, "0")}:30:00`,
      })),
    ];
    env.setScript([
      {
        content: "",
        toolCalls: [{ id: "p1", name: "plan_toevoegen", arguments: { items } }],
      },
      { content: "Klaar voor bevestiging.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Plan 4 blokken." }],
      undefined,
      7,
    );
    assert.strictEqual(out.pending_actions.length, 1);
    assert.strictEqual(out.pending_actions[0].action_type, "plan_add_batch");
    assert.strictEqual(out.pending_actions[0].count, 4);
    assert.strictEqual(
      out.pending_actions[0].items?.[0].start,
      `${day}T00:00:00`,
    );
    assert.strictEqual((await loadScheduleItems()).length, 0);
    const second = env.requests[1].body.messages;
    const assistant = second.find((m) => m.role === "assistant") as
      | {
          tool_calls?: Array<{
            id: string;
            name: string;
            args?: Record<string, unknown>;
          }>;
        }
      | undefined;
    assert.strictEqual(assistant?.tool_calls?.[0].name, "plan_toevoegen");
    const replayItems = (
      assistant?.tool_calls?.[0].args as {
        items?: Array<Record<string, unknown>>;
      }
    )?.items;
    assert.strictEqual(replayItems?.[0]["start"], "morgen");
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});

test("web loop: cached first batch item still stages preview without direct writes", async () => {
  const env = installWebTestEnv();
  try {
    await saveScheduleItems([]);
    __clearUndoForTests();
    await configureWeb("openai_compatible");
    env.setMagisterRoutes([["/afspraken", { Items: [] }]]);
    const day = addDays(todayAmsterdam(), 2);
    const items = batchItems(4, day);
    env.setScript([
      {
        content: "",
        toolCalls: [
          {
            id: "c1",
            name: "create_ai_schedule_item",
            arguments: { ...items[0], item_type: "study_block" },
          },
        ],
      },
      {
        content: "",
        toolCalls: [{ id: "p1", name: "plan_toevoegen", arguments: { items } }],
      },
      { content: "Wacht op bevestiging.", toolCalls: [] },
    ]);
    const out = await aiChatWithTools(
      [{ role: "user", content: "Plan 4 blokken." }],
      undefined,
      7,
    );
    assert.strictEqual(out.pending_actions.length, 1);
    assert.strictEqual(out.pending_actions[0].action_type, "plan_add_batch");
    assert.strictEqual(out.pending_actions[0].count, 4);
    let stored = await loadScheduleItems();
    assert.strictEqual(
      stored.length,
      1,
      "only the direct first item was written",
    );
    assert.strictEqual(stored[0].title, "Blok 1");
    const lastRequest = env.requests[2].body.messages;
    const assistants = lastRequest.filter(
      (m) => m.role === "assistant",
    ) as Array<{
      tool_calls?: Array<{
        id: string;
        name: string;
        args?: Record<string, unknown>;
      }>;
    }>;
    const assistant = assistants.reverse().find((m) => m.tool_calls?.length);
    assert.strictEqual(assistant?.tool_calls?.[0].name, "plan_toevoegen");
    const replayItems = (
      assistant?.tool_calls?.[0].args as {
        items?: Array<Record<string, unknown>>;
      }
    )?.items;
    assert.strictEqual(replayItems?.[0]["title"], "Blok 1");

    const actionId = out.pending_actions[0].action_id;
    const confirmed = await confirmPendingAction(actionId);
    assert.match(confirmed, /toegevoegd/);
    stored = await loadScheduleItems();
    assert.strictEqual(stored.length, 4);
    assert.deepStrictEqual(stored.map((i) => i.title).sort(), [
      "Blok 1",
      "Blok 2",
      "Blok 3",
      "Blok 4",
    ]);
    const undo = await executeWebTool(
      {
        be: {} as never,
        tokens: {
          accessToken: "t",
          refreshToken: "r",
          expiresAt: "",
          apiEndpoint: "https://example.invalid",
          personId: 7,
        } as never,
        personId: 7,
      },
      "undo_last_ai_plan_change",
      {},
    );
    assert.strictEqual(undo.success, true, `undo failed: ${undo.error}`);
    assert.strictEqual((await loadScheduleItems()).length, 1);
  } finally {
    env.restore();
    await clearWebAiConfig();
    await clearWebSession();
  }
});
