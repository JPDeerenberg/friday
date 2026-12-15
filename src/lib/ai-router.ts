/**
 * Deterministic tool router (no LLM call).
 *
 * Rules live in `shared/ai-spec/router.json`; Rust mirrors this file in
 * `src-tauri/src/ai/router.rs` and both run `router-cases.json`.
 */

import ROUTER_JSON from "../../shared/ai-spec/router.json" with { type: "json" };
import { getToolsSpec } from "./ai-spec.ts";

interface RouterRule {
  pack: string;
  patterns: string[];
}

interface RouterSpec {
  version: number;
  screenPacks: Record<string, string[]>;
  rules: RouterRule[];
  defaultPacks: string[];
  maxPacks: number;
  stickyTurns: number;
}

const SPEC = ROUTER_JSON as RouterSpec;

export const ROUTER_PACKS = [
  "core",
  "grades",
  "calendar",
  "homework",
  "tests",
  "messages",
  "plan",
  "notes",
  "reminders",
  "info",
  "search",
] as const;

export type RouterPack = (typeof ROUTER_PACKS)[number];

let compiled: Array<{ pack: string; patterns: RegExp[] }> | null = null;

function compiledRules() {
  if (!compiled) {
    compiled = SPEC.rules.map((r) => ({
      pack: r.pack,
      patterns: r.patterns.map((p) => new RegExp(p, "i")),
    }));
  }
  return compiled;
}

/** Number of tool definitions per pack (tests has tools only after Phase 3). */
export function toolCountByPack(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const tool of getToolsSpec().tools) {
    const pack = tool.pack ?? "core";
    out[pack] = (out[pack] ?? 0) + 1;
  }
  return out;
}

export function packForTool(name: string): string {
  return getToolsSpec().tools.find((t) => t.name === name)?.pack ?? "core";
}

function screenPacksFor(pageContext: string | undefined): string[] {
  if (!pageContext) return [];
  const text = pageContext.toLowerCase();
  const out: string[] = [];
  for (const [screen, packs] of Object.entries(SPEC.screenPacks)) {
    const words = screen.split("-");
    if (words.every((w) => text.includes(w))) out.push(...packs);
  }
  // Dutch page labels from AIAssistant.getPageContext().
  if (/cijfers|grades/.test(text)) out.push("grades");
  if (/friday's plan|ai-planning|ai-schedule/.test(text)) {
    out.push("plan", "tests", "homework");
  }
  return out;
}

/**
 * Select tool packs for this turn. `previousPacks` keeps follow-ups ("en
 * morgen?") working for a couple of turns. Always includes `core`; unmatched
 * messages fall back to calendar + homework + plan.
 */
export function routePacks(
  message: string,
  pageContext?: string,
  previousPacks: string[] = [],
  maxTools = 999,
): RouterPack[] {
  const matched = new Set<string>();
  for (const rule of compiledRules()) {
    if (rule.patterns.some((re) => re.test(message))) matched.add(rule.pack);
  }
  for (const pack of screenPacksFor(pageContext)) matched.add(pack);
  for (const pack of previousPacks) matched.add(pack);

  let ordered: string[] = ["core"];
  for (const pack of ROUTER_PACKS) {
    if (pack !== "core" && matched.has(pack)) ordered.push(pack);
  }
  if (ordered.length === 1) {
    ordered = [...SPEC.defaultPacks];
  }
  ordered = [...new Set(ordered)].slice(0, SPEC.maxPacks);

  // Respect the profile's tool cap; `core` is always sent.
  const counts = toolCountByPack();
  const kept: string[] = [];
  let used = 0;
  for (const pack of ordered) {
    const n = counts[pack] ?? 0;
    if (kept.length > 0 && used + n > maxTools) continue;
    kept.push(pack);
    used += n;
  }
  return kept as RouterPack[];
}

/** Page slug (for the AIAssistant call site); keeps router logic centralized. */
export function screenPageOf(pageContext?: string): string | undefined {
  const m = /Huidige pagina: ([^\n(]+)(?: \(([^)]+)\))?/.exec(
    pageContext ?? "",
  );
  return m?.[2]?.trim() || m?.[1]?.trim();
}
