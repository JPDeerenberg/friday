#!/usr/bin/env node
/**
 * Read-only smoke test for Friday's built-in MCP HTTP server.
 *
 * Usage:
 *   node scripts/mcp-smoke.mjs --url http://127.0.0.1:4721/mcp --token "$FRIDAY_MCP_TOKEN"
 *   FRIDAY_MCP_URL=http://127.0.0.1:4721/mcp FRIDAY_MCP_TOKEN=... node scripts/mcp-smoke.mjs
 *
 * Steps: initialize → notifications/initialized → tools/list (validate every
 * inputSchema JSON-Schema-ish shape; only read tools expected) →
 * get_server_info → one tools/call per read tool with harmless placeholder
 * arguments. Exits non-zero on HTTP/JSON-RPC/schema failures; per-tool data
 * errors (offline, not logged in, unknown id) are reported but do not fail.
 */
import process from "node:process";

const USAGE = `Usage: node scripts/mcp-smoke.mjs [options]

Options:
  --url, -u <url>       MCP endpoint (default: $FRIDAY_MCP_URL or http://127.0.0.1:4721/mcp)
  --token, -t <token>   Bearer token (default: $FRIDAY_MCP_TOKEN)
  --timeout <ms>        Per-request timeout in ms (default: 30000)
  --help, -h            Show this help

The token should be configured read-only (Settings → MCP, write access off).
`;

function parseArgs(argv) {
  const opts = {
    url: process.env.FRIDAY_MCP_URL || "http://127.0.0.1:4721/mcp",
    token: process.env.FRIDAY_MCP_TOKEN || "",
    timeout: 30000,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--url" || a === "-u") opts.url = argv[++i] || "";
    else if (a.startsWith("--url=")) opts.url = a.slice("--url=".length);
    else if (a === "--token" || a === "-t") opts.token = argv[++i] || "";
    else if (a.startsWith("--token=")) opts.token = a.slice("--token=".length);
    else if (a === "--timeout") opts.timeout = Number(argv[++i]) || 30000;
    else if (a.startsWith("--timeout="))
      opts.timeout = Number(a.slice("--timeout=".length)) || 30000;
    else {
      console.error(`Unknown argument: ${a}\n\n${USAGE}`);
      process.exit(2);
    }
  }
  return opts;
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function validateSchema(tool) {
  assert(
    typeof tool.name === "string" && tool.name.length > 0,
    "tool without name",
  );
  assert(
    typeof tool.description === "string",
    `${tool.name}: missing description`,
  );
  const schema = tool.inputSchema;
  assert(isPlainObject(schema), `${tool.name}: inputSchema is not an object`);
  assert(
    schema.type === "object",
    `${tool.name}: inputSchema.type must be object`,
  );
  if (schema.properties !== undefined) {
    assert(
      isPlainObject(schema.properties),
      `${tool.name}: properties must be an object`,
    );
    for (const [key, prop] of Object.entries(schema.properties)) {
      assert(
        isPlainObject(prop),
        `${tool.name}: property ${key} must be a schema object`,
      );
      assert(
        typeof prop.type === "string",
        `${tool.name}: property ${key} has no type`,
      );
    }
  }
  if (schema.required !== undefined) {
    assert(
      Array.isArray(schema.required),
      `${tool.name}: required must be an array`,
    );
    for (const req of schema.required) {
      assert(
        typeof req === "string",
        `${tool.name}: required item must be a string`,
      );
      if (schema.properties !== undefined) {
        assert(
          req in schema.properties,
          `${tool.name}: required '${req}' missing in properties`,
        );
      }
    }
  }
  assert(
    tool.annotations && typeof tool.annotations.readOnlyHint === "boolean",
    `${tool.name}: annotations.readOnlyHint missing`,
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  if (!opts.url) {
    console.error(`Missing MCP URL.\n\n${USAGE}`);
    process.exit(2);
  }
  if (!opts.token) {
    console.error(
      `Missing MCP token (--token or FRIDAY_MCP_TOKEN).\n\n${USAGE}`,
    );
    process.exit(2);
  }
  let nextId = 1;

  async function post(body) {
    const res = await fetch(opts.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.token}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeout),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, text, json };
  }

  async function rpc(method, params = {}) {
    const id = nextId++;
    const { status, text, json } = await post({
      jsonrpc: "2.0",
      id,
      method,
      params,
    });
    assert(status === 200, `${method}: HTTP ${status}: ${text.slice(0, 200)}`);
    assert(isPlainObject(json), `${method}: response is not JSON`);
    assert(
      json.jsonrpc === "2.0" && json.id === id,
      `${method}: bad JSON-RPC envelope`,
    );
    if (json.error) {
      throw new Error(
        `${method}: JSON-RPC error ${json.error.code}: ${json.error.message}`,
      );
    }
    assert("result" in json, `${method}: missing result`);
    return json.result;
  }

  async function callTool(name, args) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert(
      result && Array.isArray(result.content) && result.content.length > 0,
      `${name}: result.content missing`,
    );
    assert(
      typeof result.content[0].text === "string",
      `${name}: content[0].text missing`,
    );
    assert(typeof result.isError === "boolean", `${name}: isError missing`);
    return result;
  }

  // 1. initialize
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "friday-mcp-smoke", version: "1.0.0" },
  });
  assert(
    init?.serverInfo?.name === "friday-mcp",
    "initialize: unexpected serverInfo.name",
  );
  assert(
    typeof init.protocolVersion === "string",
    "initialize: missing protocolVersion",
  );

  // 2. notifications/initialized (no id → no response)
  const notif = await post({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert(
    notif.status === 202 || notif.status === 200,
    `notifications/initialized: HTTP ${notif.status}`,
  );

  // 3. tools/list + schema validation
  const list = await rpc("tools/list", {});
  assert(
    Array.isArray(list?.tools) && list.tools.length > 0,
    "tools/list: empty tools",
  );
  const names = new Set();
  for (const tool of list.tools) {
    assert(!names.has(tool.name), `duplicate tool in tools/list: ${tool.name}`);
    names.add(tool.name);
    validateSchema(tool);
  }
  const readTools = list.tools.filter(
    (t) => t.annotations.readOnlyHint === true,
  );
  const skippedWrite = list.tools.filter(
    (t) => t.annotations.readOnlyHint !== true,
  );
  if (skippedWrite.length > 0) {
    console.warn(
      `warning: token exposes ${skippedWrite.length} write tool(s); read-only smoke skips them: ${skippedWrite
        .map((t) => t.name)
        .join(", ")}`,
    );
  }

  // 4. get_server_info (meta.tz + tool_count)
  const infoRes = await callTool("get_server_info", {});
  assert(
    !infoRes.isError,
    `get_server_info returned error: ${infoRes.content[0].text}`,
  );
  let info;
  try {
    info = JSON.parse(infoRes.content[0].text);
  } catch {
    throw new Error("get_server_info: content is not JSON");
  }
  assert(
    info?.meta?.tz === "Europe/Amsterdam",
    "get_server_info: meta.tz mismatch",
  );
  assert(info?.tz === "Europe/Amsterdam", "get_server_info: tz mismatch");
  assert(typeof info?.now === "string", "get_server_info: now missing");
  assert(
    typeof info?.tool_count === "number",
    "get_server_info: tool_count missing",
  );
  assert(
    info.tool_count >= list.tools.length,
    `get_server_info: tool_count ${info.tool_count} < listed ${list.tools.length}`,
  );
  const today = info.now.slice(0, 10);
  const schoolyearId = Number(info?.current_schoolyear?.id || 1);

  const sampleArgs = (tool) => {
    const schema = tool.inputSchema;
    const required = Array.isArray(schema.required) ? schema.required : [];
    const known = {
      get_calendar_events: { start: today, end: today },
      get_calendar_event_detail: { id: 1, date: today },
      get_grades: {},
      get_full_grade_overview: { schoolyear_id: schoolyearId, einde: today },
      get_schoolyears: {},
      get_assignments: {},
      get_assignment_detail: { assignment_id: 1 },
      get_messages: {},
      get_message_content: { message_id: 1 },
      get_absences: {},
      get_studiewijzers: {},
      get_activities: {},
      get_bronnen: {},
      get_leermiddelen: {},
      get_profile_info: {},
      get_today_summary: {},
      get_server_info: {},
      read_notes: {},
      list_files: {},
      read_attachment_text: {},
      calculate_grade_scenario: {},
      download_file: { url: "" },
      get_ai_schedule: {},
      get_plan_settings: {},
      get_free_slots: { date: today },
      search_everything: { query: "test", scopes: ["leermiddelen"], limit: 1 },
      search_calendar: { start: today, end: today, limit: 1 },
      search_grades: { schoolyear_id: schoolyearId, limit: 1 },
      search_messages: { query: "test", limit: 1 },
      get_day_overview: { date: today },
      get_week_overview: {},
      find_upcoming_tests: { weeks: 1 },
      get_unfinished_homework: {},
      list_subjects: {},
      list_teachers: {},
    };
    if (known[tool.name]) return known[tool.name];
    const args = {};
    for (const req of required) {
      const prop = schema.properties?.[req] ?? {};
      if (prop.type === "integer" || prop.type === "number") args[req] = 1;
      else if (prop.type === "boolean") args[req] = false;
      else if (prop.type === "array") args[req] = [];
      else if (prop.type === "object") args[req] = {};
      else
        args[req] =
          prop.type === "string" && /date|start|end/.test(req) ? today : "test";
    }
    return args;
  };

  // 5. one call per read tool
  let okCount = 0;
  let dataErrorCount = 0;
  for (const tool of readTools) {
    const result = await callTool(tool.name, sampleArgs(tool));
    if (result.isError) {
      dataErrorCount += 1;
      const text = result.content[0].text.replace(/\s+/g, " ").slice(0, 140);
      console.log(`  ~ ${tool.name}: tool error (protocol ok): ${text}`);
    } else {
      okCount += 1;
      console.log(`  ✓ ${tool.name}`);
    }
  }
  console.log(
    `MCP smoke OK: initialized friday-mcp ${init.serverInfo.version}; ${list.tools.length} tools listed (${readTools.length} read, ${skippedWrite.length} write skipped); ${okCount} read calls returned data, ${dataErrorCount} returned tool errors.`,
  );
}

main().catch((e) => {
  console.error(
    `MCP smoke FAILED: ${e instanceof Error ? e.message : String(e)}`,
  );
  process.exit(1);
});
