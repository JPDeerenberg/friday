/**
 * Shared AI spec: single source of truth for tools + system prompt.
 *
 * `shared/ai-spec/tools.json` holds every tool definition; `prompt.nl.md`
 * holds the Dutch system prompt as sections. Static layouts:
 * `full` = HEAD + all PACK sections + TAIL_SHARED;
 * `compact` = HEAD + COMPACT + TAIL_SHARED.
 * Volatile input (NOW sentence, NOTES, CONTEXT) lives in DYNAMIC and is
 * rendered separately per turn. Desktop consumes the same files
 * (`src-tauri/src/ai/spec.rs`); `ai-parity.test.ts` fails CI on drift.
 */

import TOOLS_JSON from "../../shared/ai-spec/tools.json" with { type: "json" };
import PROMPT_MD from "../../shared/ai-spec/prompt.nl.md?raw";

export interface ToolSpecDef {
  name: string;
  /** Router pack this tool belongs to (shared/ai-spec/router.json). */
  pack?: string;
  description: string;
  parameters: unknown;
}

export interface ToolsSpec {
  version: number;
  tools: ToolSpecDef[];
}

export interface PromptSections {
  head: string;
  dynamic: string;
  tools: string;
  no_tools: string;
  compact: string;
  tail_shared: string;
  /** PACK_<NAME> sections keyed by lowercase name ("plan", "tests", …). */
  packs: Record<string, string>;
}

export const SECTION_NAMES = [
  "HEAD",
  "DYNAMIC",
  "TOOLS",
  "NO_TOOLS",
  "PACK_CALENDAR",
  "PACK_HOMEWORK",
  "PACK_TESTS",
  "PACK_GRADES",
  "PACK_MESSAGES",
  "PACK_PLAN",
  "PACK_NOTES",
  "PACK_REMINDERS",
  "PACK_INFO",
  "PACK_SEARCH",
  "COMPACT",
  "TAIL_SHARED",
] as const;

export type PromptLayout = "full" | "compact";

const MARKER_RE = /^<!-- SECTION:([A-Z_]+) -->$/;

/** Split the template into its named sections (pure: `md` injectable). */
export function parsePromptSections(md: string): PromptSections {
  const parts = new Map<string, string[]>();
  let current: string | null = null;
  for (const rawLine of md.split("\n")) {
    const line = rawLine.trim();
    const m = MARKER_RE.exec(line);
    if (m) {
      current = m[1];
      parts.set(current, []);
      continue;
    }
    if (current !== null) parts.get(current)?.push(rawLine);
  }
  const get = (name: string): string =>
    (parts.get(name) ?? []).join("\n").trim();
  const packs: Record<string, string> = {};
  for (const [name, lines] of parts) {
    if (name.startsWith("PACK_")) {
      packs[name.slice("PACK_".length).toLowerCase()] = lines.join("\n").trim();
    }
  }
  return {
    head: get("HEAD"),
    dynamic: get("DYNAMIC"),
    tools: get("TOOLS"),
    no_tools: get("NO_TOOLS"),
    compact: get("COMPACT"),
    tail_shared: get("TAIL_SHARED"),
    packs,
  };
}

/** First sentence of a description (tool-list rendering, both platforms). */
export function firstSentence(description: string): string {
  return description.split(".")[0];
}

/**
 * `- name: first sentence` lines, given order. Callers pass their
 * settings-filtered defs so listed tools always match offered tools.
 */
export function renderToolList(
  tools: Array<{ name: string; description: string }>,
): string {
  return tools
    .map((t) => `- ${t.name}: ${firstSentence(t.description)}`)
    .join("\n");
}

export function getToolsSpec(): ToolsSpec {
  return TOOLS_JSON as ToolsSpec;
}

export function getPromptSections(): PromptSections {
  return parsePromptSections(PROMPT_MD);
}

export interface DynamicPromptInput {
  now: string;
  /** Formatted notes block, or null when disabled/unavailable. */
  notes: string | null;
  /** Page context text, or null when absent. */
  context: string | null;
}

/** Static prompt for a layout; contains no date, time or per-turn input. */
export function renderStaticPrompt(
  layout: PromptLayout,
  sections: PromptSections = getPromptSections(),
): string {
  const parts: string[] = [sections.head];
  if (layout === "compact") {
    if (sections.compact) parts.push(sections.compact);
  } else {
    for (const body of Object.values(sections.packs)) {
      if (body) parts.push(body);
    }
  }
  parts.push(sections.tail_shared);
  return parts.filter((p) => p.trim().length > 0).join("\n\n");
}

/** Per-turn block: NOW sentence, notes and screen context (empty parts skipped). */
export function renderDynamicBlock(
  input: DynamicPromptInput,
  sections: PromptSections = getPromptSections(),
): string {
  const keep = (p: string): boolean => {
    if (p.includes("{{NOW}}") && !input.now) return false;
    if (p.includes("{{NOTES}}") && !input.notes) return false;
    if (p.includes("{{CONTEXT}}") && !input.context) return false;
    return true;
  };
  const fill = (p: string): string =>
    p
      .replace("{{NOW}}", input.now)
      .replace("{{NOTES}}", input.notes ?? "")
      .replace("{{CONTEXT}}", input.context ?? "");
  return sections.dynamic
    .split("\n\n")
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && keep(p))
    .map(fill)
    .join("\n\n");
}
