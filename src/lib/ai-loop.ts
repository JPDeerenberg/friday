/**
 * Provider-agnostic AI tool loop core.
 *
 * Phase 6 of fixes/friday-ai-upgrade-plan.md (items 1–5, part of 6).
 * The web loop (`ai.ts`) wires this to the Tier-A proxy; the desktop loop
 * (`src-tauri/src/commands/ai.rs`) mirrors the same policy in Rust.
 *
 * Per turn: up to 8 rounds of chat → execute tools → feed results back.
 * - Every tool call gets a result (per-tool timeout, failures become
 *   `{error, retryable}` payloads, never a thrown turn).
 * - Malformed/unknown tools fail gracefully with a Dutch retry hint.
 * - Independent (read) calls run concurrently; staged writes stay sequential.
 * - Identical calls within a turn are deduped from a cache + note.
 * - Rounds exhausted or budget tripped → one final tools-disabled call
 *   with a Dutch nudge instead of a canned fallback.
 * - Context-overflow → trim history and retry the call once.
 * - AbortSignal stops the turn, keeping partial text + stopped flag.
 */

import {
  abortError,
  classifyAiError,
  dedupeKey,
  parseRateLimit,
  parseToolArgs,
  withRetry,
} from "./ai-errors.ts";
import { expandCall } from "./ai-compact.ts";
import { formatResult } from "./ai-format.ts";
import { resolveToolName } from "./ai-args.ts";

/** Per-tool timeout (plan item 1). */
export const TOOL_TIMEOUT_MS = 15000;
/** File reads get longer (plan item 1). */
export const FILE_READ_TIMEOUT_MS = 30000;
export const FILE_READ_TOOLS = new Set([
  "read_attachment_text",
  "download_file",
]);
/**
 * Planner + grade overview fetch calendar + assignments and easily exceed
 * the flat timeout under 429 backoff. Mirrored in Rust (`tool_timeout_secs`).
 */
export const LONG_TOOL_TIMEOUT_MS = 45000;
export const LONG_TIMEOUT_TOOLS = new Set([
  "run_update_ai_schedule",
  "get_full_grade_overview",
]);
/** Default rounds per turn (plan item 5). */
export const MAX_ROUNDS = 8;
/** Final tools-disabled nudge (plan item 5). */
export const FINAL_NUDGE =
  "Geef nu je beste antwoord met wat je hebt; zeg wat ontbreekt.";
/** Empty-content last resort (only when even the final call is blank). */
export const EMPTY_FALLBACK =
  "Ik kon geen antwoord formuleren. Probeer het opnieuw.";

export function toolTimeoutMs(name: string): number {
  if (FILE_READ_TOOLS.has(name)) return FILE_READ_TIMEOUT_MS;
  if (LONG_TIMEOUT_TOOLS.has(name)) return LONG_TOOL_TIMEOUT_MS;
  return TOOL_TIMEOUT_MS;
}

export interface LoopToolCall {
  id: string;
  name: string;
  arguments: unknown;
  /** Gemini 3 thought signature; echoed verbatim in the assistant replay. */
  thoughtSignature?: string;
}

export interface LoopChatResponse {
  content: string;
  toolCalls: LoopToolCall[];
}

export interface LoopToolRequest {
  id: string;
  name: string;
  args: Record<string, unknown>;
  thoughtSignature?: string;
}

export interface LoopToolOutcome {
  /** Model-facing text for this tool result. */
  text: string;
  /** Staged write payload (pending_user_confirmation), if any. */
  staged?: unknown;
}

export interface LoopChatMessage {
  role: string;
  content: string;
  tool_call_id?: string;
  name?: string;
  tool_calls?: LoopToolRequest[];
}

export interface LoopCallTrace {
  name: string;
  args: unknown;
  ok: boolean;
  /** Model-facing / compact preview text (persisted traces from older builds carry JSON here). */
  text: string;
  /** Structured payload (or error object) kept alongside the preview. */
  data?: unknown;
}

export interface LoopTurnTrace {
  /** Assistant text of the turn (may be empty when thinking). */
  text: string;
  calls: LoopCallTrace[];
}

/** Activity for the UI liveness line. `tool` is the raw tool name. */
export interface LoopActivity {
  kind: "answer" | "tool" | "idle";
  tool?: string;
}

const TOOL_ACTIVITY: Array<[RegExp, string]> = [
  [/^get_calendar/, "Rooster ophalen…"],
  [/^get_grades|^get_full_grade_overview/, "Cijfers ophalen…"],
  [/^get_assignment/, "Opdrachten ophalen…"],
  [/^get_messages|^get_message_content/, "Berichten ophalen…"],
  [/^get_today_summary/, "Dagoverzicht ophalen…"],
  [/^get_ai_schedule/, "Planning ophalen…"],
  [
    /^(create|update|move|complete|dismiss|delete)_ai_schedule/,
    "Planning bijwerken…",
  ],
  [/^set_homework_duration/, "Duur opslaan…"],
  [/^run_update_ai_schedule/, "Planning herberekenen…"],
  [/^read_notes/, "Notities lezen…"],
  [/^(append|edit|replace)_note/, "Notitie opslaan…"],
  [/^read_attachment_text|^list_files|^download_file/, "Bijlage lezen…"],
  [/^calculate_grade_scenario/, "Cijfers berekenen…"],
  [
    /^send_message|^mark_messages_read|^create_calendar_event/,
    "Actie voorbereiden…",
  ],
  [
    /^update_calendar|^delete_calendar|^undo_last_calendar/,
    "Agenda bijwerken…",
  ],
  [/^get_current_time/, "Tijd opzoeken…"],
  [/^search_|^find_upcoming_tests|^get_unfinished_homework/, "Zoeken…"],
  [/^get_day_overview|^get_week_overview/, "Overzicht ophalen…"],
  [/^list_subjects|^list_teachers/, "Lijst ophalen…"],
];

/** Dutch liveness message for a tool call. Pure — shared with desktop UI. */
export function activityForTool(name: string): string {
  for (const [re, msg] of TOOL_ACTIVITY) {
    if (re.test(name)) return msg;
  }
  return "Gegevens ophalen…";
}

export interface LoopResult {
  content: string;
  staged: unknown[];
  stopped: boolean;
  roundsUsed: number;
  /** Compact per-turn tool trace for persistence (item 4). */
  trace: LoopTurnTrace[];
}

export interface LoopDeps {
  systemPrompt: string;
  initialMessages: LoopChatMessage[];
  maxRounds?: number | (() => number);
  chat: (
    messages: LoopChatMessage[],
    opts: {
      toolsEnabled: boolean;
      signal?: AbortSignal;
      attempt: number;
      onTextDelta?: (delta: string) => void;
    },
  ) => Promise<LoopChatResponse>;
  executeTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{
    ok: boolean;
    data: unknown;
    error?: string;
    staged?: unknown;
    /** Args actually used after executor repairs/placeholder resolution (for trace). */
    args?: Record<string, unknown>;
  }>;
  /** Staged-write tools run sequentially; everything else concurrently. */
  isWriteTool?: (name: string) => boolean;
  /**
   * Real tool names the user's settings allow. When present, every model
   * call is expanded (compact tools -> real tools) and validated here,
   * before write detection, caps, staging, scope checks, diagnostics and trace.
   */
  allowedTools?: string[];
  /** Known real tool names for fuzzy misspelling repair (resolveToolName). */
  knownTools?: string[];
  /** Names actually offered to the model (for tool_use_failed hints). */
  offeredTools?: string[];
  /** Formats a structured tool payload for the model (default formatResult 6000). */
  formatToolResult?: (value: unknown) => string;
  onBudgetAccount: (data: unknown) => { payload: unknown; budgetHit: boolean };
  /** Liveness line for the UI ("Rooster ophalen…", answer, idle). */
  onActivity?: (activity: LoopActivity) => void;
  /** Streamed text deltas, forwarded into the provider call. */
  onTextDelta?: (delta: string) => void;
  /** Provider asked us to wait before retrying (token limit). */
  onWait?: (ms: number) => void;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

/** Race a promise against a timeout and an abort; late rejections stay handled. */
export function withToolTimeout<T>(
  promise: Promise<T>,
  ms: number,
  toolName: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError());
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      done();
      reject(abortError());
    };
    timer = setTimeout(() => {
      done();
      reject(new Error(`Time-out bij tool ${toolName} (>${ms / 1000}s)`));
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        done();
        resolve(v);
      },
      (e) => {
        done();
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/**
 * Trim an over-long history for one recovery retry: keep the system prompt
 * plus the last few turns. (Phase 5 will upgrade this to a rolling summary.)
 *
 * The kept tail never starts with a `tool` message or an assistant message
 * whose tool results were cut (strict providers reject orphan tool results):
 * it advances to the first `user` message, or to a plain assistant message
 * (content, no tool calls) when no user message survived the window.
 */
export function trimHistory(
  messages: LoopChatMessage[],
  keep = 4,
): LoopChatMessage[] {
  if (messages.length === 0) return messages;
  // Keep every leading system message: the main prompt and the rolling
  // conversation summary both live there. Dropping the summary on a retry
  // made the assistant forget the start of the conversation.
  let systemCount = 0;
  while (
    systemCount < messages.length &&
    messages[systemCount].role === "system"
  ) {
    systemCount += 1;
  }
  const head = messages.slice(0, systemCount);
  let tail = messages.slice(systemCount).slice(-keep);
  while (tail.length > 0) {
    const first = tail[0];
    if (first.role === "tool") {
      tail = tail.slice(1);
      continue;
    }
    if (
      first.role === "assistant" &&
      first.tool_calls !== undefined &&
      first.tool_calls.length > 0
    ) {
      tail = tail.slice(1);
      continue;
    }
    break;
  }
  return [...head, ...tail];
}

/**
 * Client-side twin of the server sanitiser (`openai_messages`): drop
 * assistant messages with blank content and no tool calls, drop nameless
 * tool calls (and the now-empty call list), and drop tool messages whose id
 * has no preceding assistant call. Used for the one-shot self-heal retry on
 * `invalid_assistant_message` — same shape rules, no content inspection.
 */
export function sanitizeHistory(
  messages: LoopChatMessage[],
): LoopChatMessage[] {
  const out: LoopChatMessage[] = [];
  const precedingIds = new Set<string>();
  const emptyRenames: string[] = [];
  let counter = 0;
  const freshId = (): string => {
    do {
      counter += 1;
    } while (precedingIds.has(`call_${counter}`));
    return `call_${counter}`;
  };
  for (const m of messages) {
    if (m.role === "assistant") {
      const calls = (m.tool_calls ?? []).filter((tc) => tc.name !== "");
      const renamed = calls.map((tc) => {
        if (tc.id === "" || precedingIds.has(tc.id)) {
          const fresh = freshId();
          if (tc.id === "") emptyRenames.push(fresh);
          precedingIds.add(fresh);
          return { ...tc, id: fresh };
        }
        precedingIds.add(tc.id);
        return tc;
      });
      if (m.content.trim() === "" && renamed.length === 0) continue;
      out.push({
        ...m,
        tool_calls: renamed.length > 0 ? renamed : undefined,
      });
    } else if (m.role === "tool") {
      let tid = m.tool_call_id ?? "";
      if (tid === "") {
        const relinked = emptyRenames.shift();
        if (relinked === undefined) continue;
        tid = relinked;
      }
      if (!precedingIds.has(tid)) continue;
      out.push({ ...m, tool_call_id: tid });
    } else {
      out.push(m);
    }
  }
  return out;
}

function errorTextOf(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error ?? "");
}

function isToolUseFailed(error: unknown): boolean {
  return /tool_use_failed/i.test(errorTextOf(error));
}

/**
 * Dutch system hint for one Groq `tool_use_failed` retry.
 * Unknown tool -> point at `run`; bad arguments -> echo the error; a tool call
 * on the closing (tools-disabled) round -> ask for plain text.
 */
export function toolUseFailedHint(
  error: unknown,
  opts: { closing: boolean; offeredTools?: ReadonlyArray<string> },
): string {
  if (opts.closing) return "Geef nu antwoord alleen in tekst, zonder tools.";
  const raw = errorTextOf(error);
  const lower = raw.toLowerCase();
  const unknown =
    lower.includes("not in request.tools") ||
    lower.includes("not in tools") ||
    lower.includes("unknown tool") ||
    lower.includes("onbekende tool") ||
    lower.includes("tool not found") ||
    lower.includes("no such tool") ||
    lower.includes("does not exist") ||
    lower.includes("invalid tool") ||
    lower.includes("unrecognized tool") ||
    lower.includes("is not available");
  if (unknown) {
    return (
      "De vorige tool-aanroep mislukte: onbekende tool. " +
      "Kies een aangeboden tool of gebruik run."
    );
  }
  const detail = raw.replace(/\s+/g, " ").trim().slice(0, 500);
  return (
    `De vorige tool-aanroep had ongeldige argumenten: ${detail}. ` +
    "Controleer de argumenten en probeer opnieuw, of gebruik run."
  );
}

interface FailureInfo {
  text: string;
  retryable: boolean;
  data: unknown;
}

function failureText(tool: string, error: unknown): FailureInfo {
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as Record<string, unknown>)["error"] === "string"
  ) {
    const data = error as Record<string, unknown>;
    const retryable = data["retryable"] === true;
    const payload = { tool, error: data["error"], retryable };
    return {
      text: JSON.stringify(payload),
      retryable,
      data: payload,
    };
  }
  const reason =
    error instanceof Error ? error.message : String(error ?? "Onbekende fout");
  const retryable = classifyAiError(error).retryable;
  if (retryable) {
    const payload = { tool, error: reason, retryable: true };
    return { text: JSON.stringify(payload), retryable, data: payload };
  }
  return {
    text: `Fout bij ophalen van data: ${reason}`,
    retryable,
    data: { tool, error: reason, retryable },
  };
}

function jsonFailure(tool: string, error: string): FailureInfo {
  const payload = { tool, error, retryable: false };
  return { text: JSON.stringify(payload), retryable: false, data: payload };
}

interface CachedOutcome {
  /** Model-facing formatted text for this one expanded call. */
  formatted: string;
  ok: boolean;
  /** Structured payload (budget-limited success) or error object. */
  data: unknown;
  /** Executor-resolved args (e.g. filled placeholders) for trace. */
  args?: Record<string, unknown>;
}

const CACHE_NOTE =
  "[Notitie: identieke tool-aanroep als eerder deze beurt — cached resultaat hergebruikt.]";

function withCacheNote(out: CachedOutcome): CachedOutcome {
  return { ...out, formatted: `${out.formatted}\n${CACHE_NOTE}` };
}

export async function runToolLoop(deps: LoopDeps): Promise<LoopResult> {
  const maxRoundsNow = (): number =>
    typeof deps.maxRounds === "function"
      ? deps.maxRounds()
      : (deps.maxRounds ?? MAX_ROUNDS);
  const isWrite = deps.isWriteTool ?? (() => false);
  const messages: LoopChatMessage[] = [
    { role: "system", content: deps.systemPrompt },
    ...deps.initialMessages,
  ];
  const staged: unknown[] = [];
  const cache = new Map<string, CachedOutcome>();
  // In-flight dedupe: concurrent identical reads share one execution.
  const inflight = new Map<string, Promise<CachedOutcome>>();
  const trace: LoopTurnTrace[] = [];
  let finalContent = "";
  let roundsUsed = 0;
  let toolCallsSeen = false;
  let budgetTripped = false;
  let trimRetried = false;
  let sanitizeRetried = false;
  let toolUseFailedRetried = false;
  const formatOutcome = (value: unknown): string =>
    deps.formatToolResult
      ? deps.formatToolResult(value)
      : formatResult(value, 6000);

  try {
    for (let round = 0; round < maxRoundsNow(); round++) {
      throwIfAborted(deps.signal);
      let res: LoopChatResponse;
      try {
        deps.onActivity?.({ kind: "answer" });
        res = await withRetry(
          (attempt) =>
            deps.chat(messages, {
              toolsEnabled: true,
              signal: deps.signal,
              attempt,
              onTextDelta: deps.onTextDelta,
            }),
          {
            signal: deps.signal,
            sleep: deps.sleep,
            onRetry: (_attempt, delayMs, err) => {
              if (parseRateLimit(String(err))) deps.onWait?.(delayMs);
            },
          },
        );
      } catch (err) {
        if (isToolUseFailed(err) && !toolUseFailedRetried) {
          toolUseFailedRetried = true;
          messages.push({
            role: "system",
            content: toolUseFailedHint(err, {
              closing: false,
              offeredTools: deps.offeredTools ?? deps.allowedTools,
            }),
          });
          round -= 1;
          continue;
        }
        const kind = classifyAiError(err).kind;
        if (
          (kind === "context_too_long" || kind === "token_limit") &&
          !trimRetried
        ) {
          trimRetried = true;
          const trimmed = trimHistory(messages);
          messages.length = 0;
          messages.push(...trimmed);
          round -= 1;
          continue;
        }
        if (kind === "invalid_assistant_message" && !sanitizeRetried) {
          sanitizeRetried = true;
          const cleaned = sanitizeHistory(messages);
          messages.length = 0;
          messages.push(...cleaned);
          round -= 1;
          continue;
        }
        throw err;
      }
      if (res.content) finalContent = res.content;
      if (!res.toolCalls || res.toolCalls.length === 0) {
        break;
      }
      toolCallsSeen = true;
      roundsUsed = round + 1;

      // Parse args, then expand compact calls (or validate real names) BEFORE
      // dedupe/write detection/caps/staging/scope checks/diagnostics/trace.
      interface PlannedSub {
        name: string;
        args: Record<string, unknown>;
        key: string;
        unitIndex: number;
      }
      interface PlannedOriginal {
        call: LoopToolCall;
        parsedArgs: Record<string, unknown> | null;
        failure?: FailureInfo;
        subs: PlannedSub[];
      }
      const units: PlannedSub[] = [];
      const planned: PlannedOriginal[] = [];
      for (const call of res.toolCalls) {
        const parsed = parseToolArgs(call.arguments);
        if (!parsed.ok) {
          planned.push({
            call,
            parsedArgs: null,
            failure: {
              text: parsed.message,
              retryable: false,
              data: { tool: call.name, error: parsed.message },
            },
            subs: [],
          });
          continue;
        }
        let lookupName = call.name;
        if (deps.knownTools) {
          const repairedName = resolveToolName(call.name, deps.knownTools);
          if (repairedName) lookupName = repairedName.name;
        }
        let expanded: Array<{
          name: string;
          args: Record<string, unknown>;
        }>;
        if (deps.allowedTools) {
          const ex = expandCall(lookupName, parsed.args, deps.allowedTools);
          if ("error" in ex) {
            planned.push({
              call,
              parsedArgs: parsed.args,
              failure: jsonFailure(call.name, ex.error),
              subs: [],
            });
            continue;
          }
          expanded = ex.calls;
        } else {
          expanded = [{ name: lookupName, args: parsed.args }];
        }
        const entry: PlannedOriginal = {
          call,
          parsedArgs: parsed.args,
          subs: [],
        };
        for (const sub of expanded) {
          const unitIndex = units.length;
          const unit: PlannedSub = {
            name: sub.name,
            args: sub.args,
            key: dedupeKey(sub.name, sub.args),
            unitIndex,
          };
          units.push(unit);
          entry.subs.push(unit);
        }
        planned.push(entry);
      }

      // Replay the assistant turn WITH its original tool names + ids (compact
      // calls keep the name the model used), using parsed arguments.
      messages.push({
        role: "assistant",
        content: res.content,
        tool_calls: planned.map((p) => ({
          id: p.call.id,
          name: p.call.name,
          args: p.parsedArgs ?? {},
          // Keep Gemini 3's signature with the raw call — losing it makes the
          // follow-up request fail with "missing a thought_signature".
          ...(p.call.thoughtSignature !== undefined
            ? { thoughtSignature: p.call.thoughtSignature }
            : {}),
        })),
      });

      const outcomes = new Array<CachedOutcome | undefined>(units.length);
      const execFresh = async (unit: PlannedSub): Promise<CachedOutcome> => {
        deps.onActivity?.({ kind: "tool", tool: unit.name });
        let outcome: {
          ok: boolean;
          data: unknown;
          error?: string;
          staged?: unknown;
          args?: Record<string, unknown>;
        };
        try {
          outcome = await withToolTimeout(
            deps.executeTool(unit.name, unit.args),
            toolTimeoutMs(unit.name),
            unit.name,
            deps.signal,
          );
        } catch (e) {
          if (deps.signal?.aborted || classifyAiError(e).kind === "aborted")
            throw e;
          const f = failureText(unit.name, e);
          const out: CachedOutcome = {
            formatted: f.text,
            ok: false,
            data: f.data,
            args: unit.args,
          };
          cache.set(unit.key, out);
          return out;
        }
        if (!outcome.ok) {
          const f = failureText(
            unit.name,
            outcome.error ?? outcome.data,
          );
          const out: CachedOutcome = {
            formatted: f.text,
            ok: false,
            data: f.data,
            args: outcome.args ?? unit.args,
          };
          cache.set(unit.key, out);
          return out;
        }
        if (outcome.staged !== undefined) staged.push(outcome.staged);
        const { payload, budgetHit } = deps.onBudgetAccount(outcome.data);
        if (budgetHit) budgetTripped = true;
        const out: CachedOutcome = {
          formatted: formatOutcome(payload),
          ok: true,
          data: payload,
          args: outcome.args ?? unit.args,
        };
        cache.set(unit.key, out);
        return out;
      };

      const runUnit = async (
        unit: PlannedSub,
        index: number,
      ): Promise<void> => {
        throwIfAborted(deps.signal);
        const cached = cache.get(unit.key);
        if (cached !== undefined) {
          outcomes[index] = withCacheNote(cached);
          return;
        }
        const ongoing = inflight.get(unit.key);
        if (ongoing !== undefined) {
          const shared = await ongoing;
          throwIfAborted(deps.signal);
          outcomes[index] = withCacheNote(shared);
          return;
        }
        // Fresh execution shared with concurrent twins.
        let release!: (out: CachedOutcome) => void;
        const shared = new Promise<CachedOutcome>((resolve) => {
          release = resolve;
        });
        inflight.set(unit.key, shared);
        try {
          const out = await execFresh(unit);
          outcomes[index] = out;
          release(out);
        } catch (e) {
          inflight.delete(unit.key);
          release({ formatted: "", ok: false, data: null });
          throw e;
        }
        inflight.delete(unit.key);
      };

      // Expanded reads run concurrently, expanded writes sequentially.
      const readIndexes = units
        .map((u, i) => ({ u, i }))
        .filter((x) => !isWrite(x.u.name))
        .map((x) => x.i);
      const writeIndexes = units
        .map((u, i) => ({ u, i }))
        .filter((x) => isWrite(x.u.name))
        .map((x) => x.i);
      const settlements = await Promise.allSettled(
        readIndexes.map((i) => runUnit(units[i], i)),
      );
      for (const s of settlements) {
        if (s.status === "rejected") throw s.reason;
      }
      for (const i of writeIndexes) await runUnit(units[i], i);

      const texts = new Array<string>(planned.length);
      const roundTraceCalls: LoopCallTrace[] = [];
      planned.forEach((p, oi) => {
        if (p.failure) {
          texts[oi] = p.failure.text;
          roundTraceCalls.push({
            name: p.call.name,
            args: p.parsedArgs ?? p.call.arguments ?? {},
            ok: false,
            text: p.failure.text,
            data: p.failure.data,
          });
          return;
        }
        const subOutcomes = p.subs.map(
          (s) => outcomes[s.unitIndex] ?? {
            formatted: "Fout bij ophalen van data: Onbekende fout",
            ok: false,
            data: { error: "Onbekende fout" },
          },
        );
        p.subs.forEach((sub, si) => {
          const out = subOutcomes[si];
          roundTraceCalls.push({
            name: sub.name,
            args: out.args ?? sub.args,
            ok: out.ok,
            text: out.formatted,
            data: out.data,
          });
        });
        const notes: string[] = [];
        if (p.call.name === "agenda" && deps.allowedTools) {
          const allowed = new Set(deps.allowedTools);
          for (const target of [
            "get_calendar_events",
            "get_ai_schedule",
            "get_assignments",
          ]) {
            if (!allowed.has(target))
              notes.push(`Niet ingeschakeld: ${target}.`);
          }
        }
        let text: string;
        if (subOutcomes.length === 1) {
          text = subOutcomes[0].formatted;
        } else {
          const sections: string[] = [];
          for (let si = 0; si < subOutcomes.length; si++) {
            const out = subOutcomes[si];
            const sub = p.subs[si];
            if (out.ok) sections.push(`## ${sub.name}\n${out.formatted}`);
            else notes.push(`${sub.name} mislukt: ${out.formatted}`);
          }
          text = sections.length > 0 ? sections.join("\n\n") : "Geen resultaten.";
        }
        if (notes.length > 0) text += `\n\nNotitie: ${notes.join(" ")}`;
        texts[oi] = text;
      });

      planned.forEach((p, i) => {
        messages.push({
          role: "tool",
          content: texts[i] ?? "Fout bij ophalen van data: Onbekende fout",
          tool_call_id: p.call.id,
          name: p.call.name,
        });
      });

      trace.push({ text: res.content, calls: roundTraceCalls });

      if (round === maxRoundsNow() - 1) break;
    }
  } catch (err) {
    if (deps.signal?.aborted || classifyAiError(err).kind === "aborted") {
      deps.onActivity?.({ kind: "idle" });
      return {
        content: finalContent,
        staged,
        stopped: true,
        roundsUsed,
        trace,
      };
    }
    deps.onActivity?.({ kind: "idle" });
    throw err;
  }

  const hitLimit = toolCallsSeen && roundsUsed >= maxRoundsNow();
  // The closing call salvages a turn that is still owed an answer: the round
  // limit hit with tools pending, or a budget trip after which the model went
  // quiet without answering. A natural end with content needs nothing.
  const trippedQuiet = budgetTripped && !finalContent;
  if (toolCallsSeen && (hitLimit || trippedQuiet)) {
    const closingMessages: LoopChatMessage[] = [
      ...messages,
      { role: "system", content: FINAL_NUDGE },
    ];
    let closingToolUseRetried = false;
    try {
      for (;;) {
        throwIfAborted(deps.signal);
        deps.onActivity?.({ kind: "answer" });
        let closing: LoopChatResponse;
        try {
          closing = await withRetry(
            (attempt) =>
              deps.chat(closingMessages, {
                toolsEnabled: false,
                signal: deps.signal,
                attempt,
                onTextDelta: deps.onTextDelta,
              }),
            { signal: deps.signal, sleep: deps.sleep },
          );
        } catch (err) {
          if (isToolUseFailed(err) && !closingToolUseRetried) {
            closingToolUseRetried = true;
            closingMessages.push({
              role: "system",
              content: toolUseFailedHint(err, { closing: true }),
            });
            continue;
          }
          throw err;
        }
        if (closing.content) finalContent = closing.content;
        break;
      }
    } catch (err) {
      if (deps.signal?.aborted || classifyAiError(err).kind === "aborted") {
        deps.onActivity?.({ kind: "idle" });
        return {
          content: finalContent,
          staged,
          stopped: true,
          roundsUsed,
          trace,
        };
      }
      if (!finalContent) throw err;
      // Keep what we have; the closing call is best-effort.
    }
  }

  if (!finalContent) finalContent = EMPTY_FALLBACK;
  deps.onActivity?.({ kind: "idle" });
  return { content: finalContent, staged, stopped: false, roundsUsed, trace };
}
