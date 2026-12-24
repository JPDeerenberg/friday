/**
 * Compact tool layer: six small tools replace the full 54-tool schema on
 * tight token budgets (Groq/free tiers, lite profile).
 *
 * Definitions live in `shared/ai-spec/compact.json`; the Rust twin is
 * `src-tauri/src/ai/compact.rs` and both run `shared/ai-spec/compact-cases.json`.
 * The `run` tool's description is generated from `tools.json` so it always
 * matches the tools the user's settings allow.
 *
 * Pure functions only: no clock, no network. `cijfers` returns placeholders
 * (`{{schoolyear_id}}`, `{{today}}`) that the executor fills in.
 */

import COMPACT_JSON from "../../shared/ai-spec/compact.json" with { type: "json" };
import TOOLS_JSON from "../../shared/ai-spec/tools.json" with { type: "json" };

interface ToolSpecDef {
  name: string;
  description: string;
  parameters: unknown;
}

interface ToolsSpec {
  version: number;
  tools: ToolSpecDef[];
}

export interface CompactToolDef {
  name: string;
  description: string;
  parameters: unknown;
}

export interface CompactCall {
  name: string;
  args: Record<string, unknown>;
}

export type ExpandResult = { calls: CompactCall[] } | { error: string };

/** Placeholder for the current school year id (resolved from get_schoolyears). */
export const SCHOOLYEAR_PLACEHOLDER = "{{schoolyear_id}}";
/** Placeholder for today's Amsterdam date (yyyy-MM-dd). */
export const TODAY_PLACEHOLDER = "{{today}}";

interface CompactSpecFile {
  version: number;
  tools: CompactToolDef[];
}

const COMPACT_SPEC = COMPACT_JSON as CompactSpecFile;
const TOOLS_SPEC = TOOLS_JSON as ToolsSpec;

/** Real tools already covered by the five domain compact tools. */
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

function realTool(name: string): ToolSpecDef | undefined {
  return TOOLS_SPEC.tools.find((t) => t.name === name);
}

function compactDef(name: string): CompactToolDef | undefined {
  return COMPACT_SPEC.tools.find((t) => t.name === name);
}

function toolSignature(tool: ToolSpecDef): string {
  const params = (tool.parameters ?? {}) as {
    properties?: unknown;
    required?: unknown;
  };
  const properties =
    params.properties &&
    typeof params.properties === "object" &&
    !Array.isArray(params.properties)
      ? Object.keys(params.properties as Record<string, unknown>)
      : [];
  const required = new Set(
    Array.isArray(params.required)
      ? params.required.filter((k): k is string => typeof k === "string")
      : [],
  );
  const args = properties.map((key) => (required.has(key) ? key : `${key}?`));
  return `${tool.name}(${args.join(",")})`;
}

function runDescription(allowed: ReadonlySet<string>): string {
  const base = compactDef("run")?.description ?? "";
  const lines = TOOLS_SPEC.tools
    .filter((t) => allowed.has(t.name) && !COVERED_TOOLS.has(t.name))
    .map(toolSignature);
  return lines.length > 0 ? `${base}\n${lines.join("\n")}` : base;
}

/**
 * The six compact definitions in fixed order. `allowedDefs` is the
 * settings-filtered real tool list; it only affects the generated `run` list.
 */
export function compactToolDefs(
  allowedDefs: ReadonlyArray<{ name: string }>,
): CompactToolDef[] {
  const allowed = new Set(allowedDefs.map((t) => t.name));
  return COMPACT_SPEC.tools.map((def) => ({
    name: def.name,
    description: def.name === "run" ? runDescription(allowed) : def.description,
    parameters: def.parameters,
  }));
}

function unknownError(name: string): string {
  return `Onbekende tool: ${name}. Kies een tool uit de lijst of gebruik run.`;
}

function disabledError(name: string): string {
  return `Tool '${name}' is niet ingeschakeld in de huidige instellingen.`;
}

function schemaJson(schema: unknown): string {
  return JSON.stringify(schema ?? {});
}

function missingRequired(
  schema: unknown,
  args: Record<string, unknown>,
): string[] {
  const required = (schema as { required?: unknown } | null)?.required;
  if (!Array.isArray(required)) return [];
  return required.filter(
    (key): key is string =>
      typeof key === "string" &&
      (args[key] === undefined || args[key] === null),
  );
}

function missingError(
  toolName: string,
  missing: string[],
  schema: unknown,
): string {
  return `Ontbrekende verplichte argumenten voor ${toolName}: ${missing.join(", ")}. Parameters: ${schemaJson(schema)}`;
}

function asObject(args: unknown): Record<string, unknown> | null {
  if (args === undefined || args === null) return {};
  if (typeof args === "object" && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  return null;
}

function optArg(
  args: Record<string, unknown>,
  key: string,
): unknown | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  return value;
}

function parseRunArgs(
  raw: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, args: {} };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return { ok: true, args: {} };
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ok: true, args: parsed as Record<string, unknown> };
      }
    } catch {
      // Fall through to the shared error.
    }
    return { ok: false, error: "run: args moet een JSON-object zijn." };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return { ok: true, args: raw as Record<string, unknown> };
  }
  return { ok: false, error: "run: args moet een JSON-object zijn." };
}

/**
 * Expand one model tool call into real tool calls, or return a Dutch error.
 *
 * - Real, allowed tool names pass through unchanged.
 * - Unknown, disabled, nested and incomplete calls are refused; missing
 *   required arguments include the full parameter schema.
 */
export function expandCall(
  name: string,
  args: Record<string, unknown> | null | undefined,
  allowedNames: ReadonlyArray<string>,
): ExpandResult {
  const allowed = new Set(allowedNames);
  const compact = compactDef(name);
  if (compact) {
    const argMap = asObject(args);
    if (!argMap) {
      return { error: `Argumenten voor ${name} moeten een object zijn.` };
    }
    const missing = missingRequired(compact.parameters, argMap);
    if (missing.length > 0) {
      return { error: missingError(name, missing, compact.parameters) };
    }
    return expandCompact(compact, argMap, allowed);
  }

  const real = realTool(name);
  if (!real) return { error: unknownError(name) };
  if (!allowed.has(name)) return { error: disabledError(name) };
  const argMap = asObject(args);
  if (!argMap) {
    return { error: `Argumenten voor ${name} moeten een object zijn.` };
  }
  return { calls: [{ name, args: argMap }] };
}

function expandCompact(
  def: CompactToolDef,
  args: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): ExpandResult {
  switch (def.name) {
    case "agenda": {
      const calls: CompactCall[] = [];
      for (const target of [
        "get_calendar_events",
        "get_ai_schedule",
        "get_assignments",
      ]) {
        if (!allowed.has(target)) continue;
        calls.push({
          name: target,
          args: { start: args["start"], end: args["end"] },
        });
      }
      if (calls.length === 0) {
        return {
          error: "agenda: geen van de agenda-tools is ingeschakeld.",
        };
      }
      return { calls };
    }

    case "zoek": {
      if (!allowed.has("search_everything")) {
        return { error: disabledError("search_everything") };
      }
      const out: Record<string, unknown> = { query: args["query"] };
      const start = optArg(args, "start");
      if (start !== undefined) out["start"] = start;
      const end = optArg(args, "end");
      if (end !== undefined) out["end"] = end;
      return { calls: [{ name: "search_everything", args: out }] };
    }

    case "cijfers": {
      if (!allowed.has("get_full_grade_overview")) {
        return { error: disabledError("get_full_grade_overview") };
      }
      const out: Record<string, unknown> = {
        schoolyear_id: SCHOOLYEAR_PLACEHOLDER,
        einde: TODAY_PLACEHOLDER,
      };
      const vak = optArg(args, "vak");
      if (vak !== undefined) out["vak"] = vak;
      return { calls: [{ name: "get_full_grade_overview", args: out }] };
    }

    case "plan_toevoegen": {
      if (!allowed.has("create_ai_schedule_item")) {
        return { error: disabledError("create_ai_schedule_item") };
      }
      const items = args["items"];
      if (!Array.isArray(items)) {
        return { error: "plan_toevoegen: items moet een lijst zijn." };
      }
      if (items.length === 0) {
        return { error: "plan_toevoegen: items mag niet leeg zijn." };
      }
      const itemSchema =
        (
          (
            def.parameters as {
              properties?: { items?: { items?: unknown } };
            }
          ).properties?.items ?? {}
        ).items ?? {};
      const calls: CompactCall[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return {
            error: `plan_toevoegen: item ${i + 1} moet een object zijn.`,
          };
        }
        const rec = item as Record<string, unknown>;
        const missing = missingRequired(itemSchema, rec);
        if (missing.length > 0) {
          return {
            error: `Ontbrekende verplichte argumenten voor plan_toevoegen (item ${i + 1}): ${missing.join(", ")}. Parameters: ${schemaJson(def.parameters)}`,
          };
        }
        calls.push({
          name: "create_ai_schedule_item",
          args: {
            title: rec["title"],
            start: rec["start"],
            end: rec["end"],
            item_type: optArg(rec, "item_type") ?? "study_block",
          },
        });
      }
      return { calls };
    }

    case "plan_wijzig": {
      const id = args["id"];
      const actieRaw = optArg(args, "actie");
      let actie: "klaar" | "verwijder" | undefined;
      if (actieRaw !== undefined) {
        const low =
          typeof actieRaw === "string" ? actieRaw.trim().toLowerCase() : "";
        if (low !== "klaar" && low !== "verwijder") {
          return {
            error: "plan_wijzig: actie moet 'klaar' of 'verwijder' zijn.",
          };
        }
        actie = low;
      }
      if (actie === "klaar") {
        if (!allowed.has("complete_ai_schedule_item")) {
          return { error: disabledError("complete_ai_schedule_item") };
        }
        return {
          calls: [{ name: "complete_ai_schedule_item", args: { id } }],
        };
      }
      if (actie === "verwijder") {
        if (!allowed.has("delete_ai_schedule_item")) {
          return { error: disabledError("delete_ai_schedule_item") };
        }
        return { calls: [{ name: "delete_ai_schedule_item", args: { id } }] };
      }
      const start = optArg(args, "start");
      const end = optArg(args, "end");
      const title = optArg(args, "title");
      if (start !== undefined && end === undefined && title === undefined) {
        if (!allowed.has("move_ai_schedule_item")) {
          return { error: disabledError("move_ai_schedule_item") };
        }
        return {
          calls: [
            { name: "move_ai_schedule_item", args: { id, new_start: start } },
          ],
        };
      }
      if (!allowed.has("update_ai_schedule_item")) {
        return { error: disabledError("update_ai_schedule_item") };
      }
      const out: Record<string, unknown> = { id };
      if (start !== undefined) out["start"] = start;
      if (end !== undefined) out["end"] = end;
      if (title !== undefined) out["title"] = title;
      return { calls: [{ name: "update_ai_schedule_item", args: out }] };
    }

    case "run": {
      const rawTarget = args["tool"];
      if (typeof rawTarget !== "string") {
        return { error: "run: tool moet een tekst zijn." };
      }
      if (rawTarget === "run") {
        return {
          error: "run mag niet opnieuw run aanroepen. Kies een echte tool.",
        };
      }
      const real = realTool(rawTarget);
      if (!real) return { error: unknownError(rawTarget) };
      if (!allowed.has(rawTarget)) {
        return { error: disabledError(rawTarget) };
      }
      const parsed = parseRunArgs(args["args"]);
      if (!parsed.ok) return { error: parsed.error };
      const missing = missingRequired(real.parameters, parsed.args);
      if (missing.length > 0) {
        return { error: missingError(rawTarget, missing, real.parameters) };
      }
      return { calls: [{ name: rawTarget, args: parsed.args }] };
    }

    default:
      return { error: unknownError(def.name) };
  }
}
