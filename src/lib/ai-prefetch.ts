/**
 * Compact-layout prefetch (WP9): fetch likely data for the newest user
 * message before the first model call, so a small model can answer in one
 * request. Rules live in `shared/ai-spec/prefetch.json`; the Rust twin is
 * `src-tauri/src/ai/prefetch.rs` and both run `prefetch-cases.json`.
 *
 * Pure functions only: no clock, no network. Callers execute the returned
 * read-only tool calls and pass the results to `formatPrefetchBlock`.
 */

import PREFETCH_JSON from "../../shared/ai-spec/prefetch.json" with { type: "json" };
import { addDays } from "./ai-time.ts";
import type { PromptLayout } from "./ai-spec.ts";

export interface PrefetchCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface PrefetchFetch {
  id: string;
  calls: PrefetchCall[];
}

interface PrefetchRule {
  id: string;
  patterns: string[];
  calls: PrefetchCall[];
}

interface PrefetchSpec {
  version: number;
  maxFetches: number;
  maxChars: number;
  rules: PrefetchRule[];
}

const SPEC = PREFETCH_JSON as PrefetchSpec;

export const PREFETCH_MAX_FETCHES = SPEC.maxFetches;
export const PREFETCH_MAX_CHARS = SPEC.maxChars;

let compiled: Array<{
  id: string;
  patterns: RegExp[];
  calls: PrefetchCall[];
}> | null = null;

function compiledRules() {
  if (!compiled) {
    compiled = SPEC.rules.map((rule) => ({
      id: rule.id,
      patterns: rule.patterns.map((p) => new RegExp(p, "i")),
      calls: rule.calls,
    }));
  }
  return compiled;
}

function substituteValue(value: unknown, today: string, end: string): unknown {
  if (typeof value === "string") {
    return value.replaceAll("{{today+7}}", end).replaceAll("{{today}}", today);
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteValue(item, today, end));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = substituteValue(item, today, end);
    }
    return out;
  }
  return value;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Plan at most `maxFetches` prefetches for the newest user message. Only the
 * compact layout prefetches; `allowedTools` is the settings-filtered list of
 * real tools (disabled tools are skipped and do not use a fetch slot).
 */
export function planPrefetch(
  message: string,
  layout: PromptLayout | string,
  today: string,
  allowedTools: ReadonlyArray<string>,
): PrefetchFetch[] {
  if (layout !== "compact" || !message) return [];
  const allowed = new Set(allowedTools);
  const end = addDays(today, 7);
  const seen = new Set<string>();
  const fetches: PrefetchFetch[] = [];
  for (const rule of compiledRules()) {
    if (fetches.length >= SPEC.maxFetches) break;
    if (!rule.patterns.some((re) => re.test(message))) continue;
    const calls: PrefetchCall[] = [];
    for (const call of rule.calls) {
      if (!allowed.has(call.tool)) continue;
      const args = substituteValue(call.args, today, end) as Record<
        string,
        unknown
      >;
      const key = `${call.tool}\n${canonical(args)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push({ tool: call.tool, args });
    }
    if (calls.length === 0) continue;
    fetches.push({ id: rule.id, calls });
  }
  return fetches;
}

function capText(s: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = Array.from(s);
  if (chars.length <= maxChars) return s;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

/** Render prefetched results under the Dutch "Vooraf opgehaald" heading. */
export function formatPrefetchBlock(
  entries: ReadonlyArray<{ tool: string; text: string }>,
): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const text = capText(entry.text ?? "", SPEC.maxChars);
    if (!text.trim()) continue;
    lines.push(`### ${entry.tool}`);
    lines.push(text);
  }
  if (lines.length === 0) return "";
  return `Vooraf opgehaald:\n${lines.join("\n")}`;
}
