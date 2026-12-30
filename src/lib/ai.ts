import { invoke } from "@tauri-apps/api/core";
import { WebApiError } from "./backend.ts";
import { isDemoMode } from "./demo-mode.ts";
import { loadWebSession, sessionTierA, webBackend } from "./web-session.ts";
import {
  loadWebAiConfig,
  saveWebAiConfig,
  toPublicConfig,
} from "./web-ai-store.ts";
import {
  MAX_PLAN_WRITES_PER_TURN,
  NOTES_TOOLS,
  NOTES_WRITE_TOOLS,
  PLAN_BATCH_THRESHOLD,
  PLAN_WRITE_TOOLS,
  WEB_TOOL_DEFS,
  confirmWebPendingAction,
  executeWebTool,
  stagePlanAddBatch,
} from "./web-ai-tools.ts";
import { loadSettings } from "./stores.ts";
import { formatNowBlock, todayAmsterdam } from "./ai-time.ts";
import { loadGradeRevealState } from "./grade-reveal.ts";
import { formatNotesBlock, getNotes, type NotesPrompt } from "./ai-notes.ts";
import {
  getPromptSections,
  getToolsSpec,
  renderDynamicBlock,
  renderStaticPrompt,
  renderToolList,
  type PromptLayout,
} from "./ai-spec.ts";
import { TurnBudget, estimateTokens } from "./ai-budget.ts";
import { repairToolArgs } from "./ai-args.ts";
import {
  SCHOOLYEAR_PLACEHOLDER,
  TODAY_PLACEHOLDER,
  compactToolDefs,
} from "./ai-compact.ts";
import { formatResult } from "./ai-format.ts";
import {
  PREFETCH_MAX_CHARS,
  formatPrefetchBlock,
  planPrefetch,
} from "./ai-prefetch.ts";
import {
  downgrade,
  pickProfile,
  profileForLayout,
  toolLayout,
  type AiMode,
  type AiProfile,
} from "./ai-profile.ts";
import {
  runToolLoop,
  toolTimeoutMs,
  withToolTimeout,
  type LoopActivity,
  type LoopCallTrace,
  type LoopToolCall,
  type LoopTurnTrace,
} from "./ai-loop.ts";
import {
  clearAiDiagnostics as clearLocalDiag,
  getAiDiagnostics as getLocalDiag,
  providerTypeOf,
  recordAiDiag,
  shapeOfMessage,
  type AiDiagEntry,
} from "./ai-diagnostics.ts";
import { classifyAiError } from "./ai-errors.ts";
import type { AiErrorInfo } from "./ai-errors.ts";

function isWeb(): boolean {
  return (
    isDemoMode() ||
    (typeof window !== "undefined" && !(window as any).__TAURI__)
  );
}

export type AiProviderType =
  | "openai"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "mistral"
  | "openai_compatible";

export interface AiConfig {
  api_key: string;
  base_url: string;
  model: string;
  enabled: boolean;
  provider: AiProviderType;
  use_data_access: boolean;
  /** User override for the model profile; "auto" follows provider/model. */
  ai_mode: AiMode;
  /** True when an API key is stored (the key itself is never sent to the frontend). */
  has_api_key: boolean;
  /** Whether the AI may edit AI-Geheugen notes (default on, switch in Settings). */
  ai_notes_ai_can_edit: boolean;
  /** Whether notes are injected into new chats (default on, switch in Settings). */
  ai_notes_use_in_chats: boolean;
}

export interface AiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    name: string;
    arguments: any;
    status: "Pending" | "Completed" | "Failed";
    /** Gemini 3 thought signature, echoed verbatim on replay. */
    thoughtSignature?: string;
  }>;
  /** Set on failed turns (item 9): rendered as an error bubble with retry. */
  error?: AiErrorInfo;
  /** Set when the user stopped generation mid-turn (item 7). */
  stopped?: boolean;
  /** Compact tool trace of the turn that produced this message (Phase 5). */
  trace?: LoopTurnTrace[];
}

/**
 * Web proxy chat request. `inputTargetTokens` is the profile's context target
 * (0 = unchanged); the web-api mirror uses it for the same Groq wire trim as
 * the native `openai.rs` path. Provider sessions (`chatId`) stay per-request
 * and are never persisted in chat history.
 */
export interface WebAiChatRequest {
  provider: AiProviderType;
  baseUrl: string;
  model: string;
  apiKey: string;
  maxTokens: number;
  temperature: number;
  parallelToolCalls?: boolean | null;
  inputTargetTokens: number;
  chatId?: string;
  messages: unknown[];
  tools: unknown[];
}

export interface PendingActionEvent {
  id?: number | null;
  omschrijving?: string;
  start?: string;
  einde?: string;
}

/** A side-effecting action the AI staged that still awaits user confirmation. */
export interface PendingActionInfo {
  status: string;
  action_id: string;
  action_type: string;
  recipients?: Array<{ id: number; type?: string }>;
  subject?: string;
  body?: string;
  message_ids?: number[];
  message?: string;
  start?: string;
  einde?: string;
  omschrijving?: string;
  id?: number;
  ids?: number[];
  events?: PendingActionEvent[];
  changes?: Record<string, unknown>;
  snapshot?: PendingActionEvent;
  undo_action?: string;
  count?: number | null;
  items?: Array<{
    title: string;
    start: string;
    end: string;
    item_type?: string;
  }>;
}

/** Live callbacks for a turn: streamed text deltas + liveness line. */
export interface AiChatHooks {
  onTextDelta?: (delta: string) => void;
  onActivity?: (activity: LoopActivity) => void;
  /** User-facing one-liner from the loop (e.g. auto-downgrade notice). */
  onNotice?: (text: string) => void;
}

/** Result of a tools-enabled AI chat. */
export interface AiChatWithToolsResult {
  content: string;
  pending_actions: PendingActionInfo[];
  /** True when the user stopped generation mid-turn (partial content kept). */
  stopped: boolean;
  /** True when an AI plan mutation succeeded this turn (undo chip). */
  plan_changed: boolean;
  /** Compact per-turn tool trace for persistence (Phase 5 item 4). */
  trace: LoopTurnTrace[];
}

export const DEFAULT_AI_CONFIG: AiConfig = {
  api_key: "",
  base_url: "https://api.openai.com/v1",
  model: "gpt-4.1-mini",
  enabled: false,
  provider: "openai",
  use_data_access: true,
  ai_mode: "auto",
  has_api_key: false,
  ai_notes_ai_can_edit: true,
  ai_notes_use_in_chats: true,
};

/** Provider display names and default models */
export const AI_PROVIDERS: Record<
  AiProviderType,
  {
    label: string;
    defaultModel: string;
    /** Suggested model IDs for the Settings datalist (examples, not a whitelist). */
    models: string[];
    defaultBaseUrl: string;
    description: string;
  }
> = {
  openai: {
    label: "OpenAI",
    defaultModel: "gpt-4.1-mini",
    models: ["gpt-4.1-mini", "gpt-4.1", "gpt-4o-mini"],
    defaultBaseUrl: "https://api.openai.com/v1",
    description: "GPT-4.1, GPT-4.1-mini",
  },
  anthropic: {
    label: "Anthropic Claude",
    defaultModel: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-3-5-haiku-latest"],
    defaultBaseUrl: "https://api.anthropic.com",
    description: "Claude Sonnet 4.5, Claude Haiku",
  },
  gemini: {
    label: "Google Gemini",
    defaultModel: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
    defaultBaseUrl: "https://generativelanguage.googleapis.com",
    description: "Gemini 2.5 Flash, Gemini 2.5 Pro",
  },
  deepseek: {
    label: "DeepSeek",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat"],
    defaultBaseUrl: "https://api.deepseek.com/v1",
    description: "DeepSeek-V3, DeepSeek-R1",
  },
  mistral: {
    label: "Mistral",
    defaultModel: "mistral-large-latest",
    models: ["mistral-large-latest", "mistral-small-latest"],
    defaultBaseUrl: "https://api.mistral.ai/v1",
    description: "Mistral Large, Mistral Small, Codestral",
  },
  openai_compatible: {
    label: "OpenAI-compatibel (Groq, OpenRouter, Ollama, etc.)",
    defaultModel: "llama-3.3-70b-versatile",
    // Vrij model-ID: de lijst blijft leeg, het veld accepteert elke naam.
    models: [],
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    description: "Elke OpenAI-compatibele API",
  },
};

/**
 * Get the current AI configuration.
 * The API key is stored encrypted on disk via Rust.
 */
export async function getAiConfig(): Promise<AiConfig> {
  if (isWeb()) {
    try {
      return toPublicConfig(await loadWebAiConfig());
    } catch (e) {
      console.error("Failed to get AI config:", e);
      return DEFAULT_AI_CONFIG;
    }
  }
  try {
    return await invoke("get_ai_config");
  } catch (e) {
    console.error("Failed to get AI config:", e);
    return DEFAULT_AI_CONFIG;
  }
}

export const AI_CONFIG_CHANGED_EVENT = "friday:ai-config-changed";

function dispatchAiConfigChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new CustomEvent(AI_CONFIG_CHANGED_EVENT));
}

/**
 * Set the AI configuration.
 */
export async function setAiConfig(
  apiKey: string,
  baseUrl: string,
  model: string,
  enabled: boolean,
  provider?: string,
  useDataAccess?: boolean,
  notesAiCanEdit?: boolean,
  notesUseInChats?: boolean,
  aiMode?: AiMode,
): Promise<void> {
  // Demo AI is scripted; never persist a key or settings.
  if (isDemoMode()) return;
  if (isWeb()) {
    // Empty key keeps the stored one (Settings shows an empty field even
    // when a key is stored — same contract as desktop).
    await saveWebAiConfig({
      apiKey,
      baseUrl,
      model,
      enabled,
      provider: (provider as AiConfig["provider"]) || "openai",
      useDataAccess: useDataAccess ?? true,
      notesAiCanEdit: notesAiCanEdit ?? true,
      notesUseInChats: notesUseInChats ?? true,
      aiMode: aiMode ?? "auto",
    });
    dispatchAiConfigChanged();
    return;
  }
  await invoke("set_ai_config", {
    apiKey,
    baseUrl,
    model,
    enabled,
    provider: provider || "openai",
    useDataAccess: useDataAccess ?? true,
    aiNotesAiCanEdit: notesAiCanEdit ?? true,
    aiNotesUseInChats: notesUseInChats ?? true,
    aiMode: aiMode ?? "auto",
  });
  dispatchAiConfigChanged();
}

/**
 * Validate the configured API key by testing the connection.
 */
export async function validateAiKey(): Promise<boolean> {
  if (isWeb()) {
    try {
      const cfg = await loadWebAiConfig();
      if (!cfg.enabled || !cfg.apiKey.trim()) return false;
      const out = await webBackend().aiProxy<{ ok: boolean }>("validate", {
        provider: cfg.provider,
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        apiKey: cfg.apiKey,
      });
      return out.ok === true;
    } catch (e) {
      // Re-throw server failures with message + ref so the Settings test
      // button shows *why* (bad key? bad URL? provider down?) instead of a
      // generic "check key and URL". Only true network failures return false.
      if (e instanceof WebApiError) throw new Error(e.withRef());
      console.error("AI key validation failed:", e);
      return false;
    }
  }
  try {
    return await invoke("validate_ai_key");
  } catch (e) {
    console.error("AI key validation failed:", e);
    return false;
  }
}

/**
 * Resolve the AI-Geheugen prompt block for a chat. Never throws: without
 * memory the chat simply proceeds.
 */
async function notesPromptFor(
  useInChats: boolean | undefined,
  canEdit: boolean | undefined,
): Promise<{
  prompt: NotesPrompt | null;
  writable: boolean;
  enabled: boolean;
}> {
  const enabled = useInChats !== false;
  const writable = enabled && canEdit !== false;
  if (!enabled) return { prompt: null, writable: false, enabled: false };
  try {
    const snap = await getNotes();
    return {
      prompt: {
        content: snap.content,
        revision: snap.revision,
        updatedBy: snap.updated_by,
        writable,
      },
      writable,
      enabled,
    };
  } catch {
    return { prompt: null, writable, enabled };
  }
}

/**
 * Subscribe to the desktop backend's `ai-activity` events for the duration
 * of `fn`, forwarding them to the turn hooks (same shape as the web loop's
 * onActivity/onTextDelta). Desktop-only; resolves `fn()` directly when the
 * caller passed no hooks.
 */
async function withDesktopActivity<T>(
  hooks: AiChatHooks | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!hooks || (!hooks.onTextDelta && !hooks.onActivity)) return fn();
  const { listen } = await import("@tauri-apps/api/event");
  const unlisten = await listen<{
    kind: string;
    tool?: string;
    delta?: string;
  }>("ai-activity", (e) => {
    const p = e.payload;
    if (p.kind === "text" && p.delta) hooks.onTextDelta?.(p.delta);
    else if (p.kind === "answer") hooks.onActivity?.({ kind: "answer" });
    else if (p.kind === "tool")
      hooks.onActivity?.({ kind: "tool", tool: p.tool });
    else if (p.kind === "idle") hooks.onActivity?.({ kind: "idle" });
  });
  try {
    return await fn();
  } finally {
    unlisten();
  }
}

/**
 * Send a chat message to the AI and get a response.
 * @param messages Array of chat messages
 * @param pageContext Optional context about the current page
 * @returns The AI response text
 */
export async function aiChat(
  messages: AiMessage[],
  pageContext?: string,
  signal?: AbortSignal,
  hooks?: AiChatHooks,
  chatId?: string,
): Promise<string> {
  if (isWeb()) {
    const cfg = await requireWebAi();
    const chosen = pickProfile(cfg.provider, cfg.model, cfg.aiMode);
    const layout = toolLayout(cfg.provider, cfg.baseUrl, chosen.name);
    const profile = profileForLayout(chosen, layout);
    const { prompt: notes } = await notesPromptFor(
      cfg.notesUseInChats,
      cfg.notesAiCanEdit,
    );
    const diagStart = Date.now();
    const turnAt = new Date();
    const systemPrompt = buildWebStaticPrompt(layout, false);
    const dynamicBlock = buildWebDynamicBlock(pageContext, notes, turnAt);
    const turnMessages = withDynamicBlock(
      messages.map((m) => ({ role: m.role, content: m.content })),
      dynamicBlock,
    );
    const estSystem = estimateTokens(`${systemPrompt}\n${dynamicBlock}`);
    try {
      const request: WebAiChatRequest = {
        provider: cfg.provider,
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        apiKey: cfg.apiKey,
        maxTokens: profile.maxTokens,
        temperature: profile.temperature,
        parallelToolCalls: profile.parallelToolCalls,
        inputTargetTokens: profile.inputTargetTokens,
        chatId,
        messages: [{ role: "system", content: systemPrompt }, ...turnMessages],
        tools: [],
      };
      const out = await webBackend().aiProxyStreamChat(request, {
        signal,
        onText: (delta) => hooks?.onTextDelta?.(delta),
      });
      recordAiDiag({
        provider: cfg.provider,
        model: cfg.model,
        op: "chat",
        status: "ok",
        durationMs: Date.now() - diagStart,
        profile: profile.name,
        estTokensSystem: estSystem,
        estTokensTools: 0,
        estTokensHistory: estimateTokens(
          messages.map((m) => m.content).join("\n"),
        ),
        nTools: 0,
        packs: [],
      });
      return out.content;
    } catch (e) {
      const kind = classifyAiError(e).kind;
      recordAiDiag({
        provider: cfg.provider,
        model: cfg.model,
        op: "chat",
        status: kind === "aborted" ? "aborted" : "error",
        durationMs: Date.now() - diagStart,
        errorClass: kind,
        // 4xx shape logging: roles + counts only, never content/keys.
        messageShape: ["system", ...messages.map((m) => shapeOfMessage(m))],
        providerType: providerTypeOf(e),
        profile: profile.name,
        estTokensSystem: estSystem,
        estTokensHistory: estimateTokens(
          messages.map((m) => m.content).join("\n"),
        ),
        nTools: 0,
        packs: [],
      });
      throw e;
    }
  }
  let result: string;
  try {
    result = await withDesktopActivity(hooks, () =>
      invoke("ai_chat", {
        messagesJson: JSON.stringify(messages),
        pageContext: pageContext || null,
        chatId: chatId || null,
      }),
    );
  } catch (e) {
    throw new Error(e as string);
  }
  return result;
}

/**
 * Send a chat message with full Magister data access via tool calling.
 * The AI can fetch real school data (schedule, grades, assignments, etc.)
 * @param messages Array of chat messages
 * @param pageContext Optional context about the current page
 * @param personId The person ID for fetching school data
 * @returns The AI response text plus any staged actions awaiting confirmation
 */
export async function aiChatWithTools(
  messages: AiMessage[],
  pageContext?: string,
  personId?: number,
  signal?: AbortSignal,
  hooks?: AiChatHooks,
  chatId?: string,
): Promise<AiChatWithToolsResult> {
  if (isWeb()) {
    return webChatWithToolsLoop(
      messages,
      pageContext,
      personId ?? 0,
      signal,
      hooks,
      chatId,
    );
  }
  let result: AiChatWithToolsResult;
  try {
    result = await withDesktopActivity(
      hooks,
      () =>
        invoke("ai_chat_with_tools", {
          messagesJson: JSON.stringify(messages),
          pageContext: pageContext || null,
          personId: personId || 0,
          // Frontend AI-Planning settings so the AI replan respects them.
          planSettings: loadSettings().aiSchedule ?? null,
          chatId: chatId || null,
          // Hidden-grade egress: only opened grade ids may leave through tools.
          openedGradeIds: loadGradeRevealState().opened,
        }) as Promise<AiChatWithToolsResult>,
    );
  } catch (e) {
    throw new Error(e as string);
  }
  return result;
}

/**
 * Ask a running desktop tool loop to stop at the next checkpoint (plan
 * item 7). Best-effort and idempotent; no-op on web (AbortController
 * handles cancellation there).
 */
export async function cancelAiChat(): Promise<void> {
  if (isWeb()) return;
  try {
    await invoke("cancel_ai_chat");
  } catch {
    // The loop may already be done — stopping is best-effort.
  }
}

/** Buffered AI diagnostics, newest first (Settings > AI > Diagnose). */
export async function getAiDiagnostics(): Promise<AiDiagEntry[]> {
  if (isWeb()) return getLocalDiag();
  try {
    return (await invoke("get_ai_diagnostics")) as AiDiagEntry[];
  } catch {
    return [];
  }
}

export async function clearAiDiagnostics(): Promise<void> {
  if (isWeb()) {
    clearLocalDiag();
    return;
  }
  try {
    await invoke("clear_ai_diagnostics");
  } catch {
    // Best-effort.
  }
}

/**
 * Confirm and execute a previously-staged AI action (e.g. sending a message).
 * This is the only path that actually sends data on the user's behalf.
 * @param actionId The id of the staged action to confirm
 * @returns A JSON string describing the outcome
 */
export async function confirmPendingAction(actionId: string): Promise<string> {
  if (isWeb()) {
    const tokens = await loadWebSession();
    if (!tokens) throw new Error("Niet ingelogd.");
    const outcome = await confirmWebPendingAction(
      { be: sessionTierA(), tokens, personId: tokens.personId ?? 0 },
      actionId,
    );
    return JSON.stringify(outcome);
  }
  let result: string;
  try {
    result = await invoke("confirm_pending_action", { actionId });
  } catch (e) {
    throw new Error(e as string);
  }
  return result;
}

/**
 * Get a quick AI insight for a specific page with context data.
 * @param page The page name (e.g. "dashboard", "grades")
 * @param data The page data to analyze
 * @param query The question to ask about the data
 * @returns The AI insight text
 */
export async function aiPageInsight(
  page: string,
  data: any,
  query: string,
): Promise<string> {
  if (isWeb()) {
    const dataJson = JSON.stringify(data);
    const pageContext =
      page === "dashboard"
        ? `Pagina: Dashboard (overzicht)\nData: ${dataJson}\nVraag: ${query}`
        : page === "grades"
          ? `Pagina: Cijfers\nData: ${dataJson}\nVraag: ${query}`
          : `Pagina: ${page}\nData: ${dataJson}\nVraag: ${query}`;
    const cfg = await requireWebAi();
    const chosen = pickProfile(cfg.provider, cfg.model, cfg.aiMode);
    const layout = toolLayout(cfg.provider, cfg.baseUrl, chosen.name);
    const profile = profileForLayout(chosen, layout);
    const turnAt = new Date();
    const systemPrompt = buildWebStaticPrompt(layout, false);
    const dynamicBlock = buildWebDynamicBlock(pageContext, null, turnAt);
    const request: WebAiChatRequest = {
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey: cfg.apiKey,
      maxTokens: profile.maxTokens,
      temperature: profile.temperature,
      parallelToolCalls: profile.parallelToolCalls,
      inputTargetTokens: profile.inputTargetTokens,
      messages: [
        { role: "system", content: systemPrompt },
        ...withDynamicBlock([{ role: "user", content: query }], dynamicBlock),
      ],
      tools: [],
    };
    const out = await webBackend().aiProxy<{
      content: string;
      toolCalls: unknown[];
    }>("chat", request);
    return out.content;
  }
  let result: string;
  try {
    result = await invoke("ai_page_insight", {
      page,
      dataJson: JSON.stringify(data),
      query,
    });
  } catch (e) {
    throw new Error(e as string);
  }
  return result;
}

/**
 * List available models from the configured provider.
 */
export async function listAiModels(): Promise<string[]> {
  if (isWeb()) {
    try {
      const cfg = await loadWebAiConfig();
      if (!cfg.apiKey.trim()) return [];
      const out = await webBackend().aiProxy<{ models: string[] }>("models", {
        provider: cfg.provider,
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        apiKey: cfg.apiKey,
      });
      return Array.isArray(out.models) ? out.models : [];
    } catch (e) {
      console.warn("Failed to list AI models:", e);
      return [];
    }
  }
  try {
    return await invoke("list_ai_models");
  } catch (e) {
    console.warn("Failed to list AI models:", e);
    return [];
  }
}

/**
 * Get a system prompt for the AI assistant with school context.
 */
export function getDefaultSystemPrompt(): AiMessage {
  return {
    role: "system",
    content:
      "Je bent Friday AI, een behulpzame assistent voor scholieren in het Nederlandse middelbaar onderwijs. " +
      "Je helpt met schoolgerelateerde vragen, planning, studieadvies en uitleg. " +
      "Je spreekt altijd Nederlands en reageert bondig en helder. " +
      "Gebruik waar mogelijk opsommingen en concrete voorbeelden. " +
      "Wees aanmoedigend maar realistisch.",
  };
}

/**
 * Get a quick summary of data by asking the AI.
 * Handles the case where AI is not configured gracefully.
 */
export async function tryAiInsight(
  page: string,
  data: any,
  query: string,
): Promise<string | null> {
  try {
    const config = await getAiConfig();
    if (!config.enabled || !config.has_api_key) {
      return null; // AI not configured
    }
    return await aiPageInsight(page, data, query);
  } catch (e) {
    console.warn("AI insight failed:", e);
    return null;
  }
}

// ─── Web-only internals (BYO key + browser tool loop) ──────────────────────

async function requireWebAi() {
  const cfg = await loadWebAiConfig();
  if (!cfg.enabled || !cfg.apiKey.trim()) {
    // AIAssistant maps "niet geconfigureerd" to its Settings hint — keep it.
    throw new Error(
      "AI is niet geconfigureerd: vul een API-sleutel in bij Instellingen > AI Assistent.",
    );
  }
  if (!cfg.model.trim())
    throw new Error("AI is niet geconfigureerd: kies een model.");
  return cfg;
}

/** Static system prompt for a layout; no date, time or per-turn input. */
export function buildWebStaticPrompt(
  layout: PromptLayout,
  toolsEnabled: boolean = true,
): string {
  if (toolsEnabled) return renderStaticPrompt(layout);
  const sections = getPromptSections();
  return [sections.head, sections.no_tools, sections.tail_shared]
    .filter((p) => p.trim().length > 0)
    .join("\n\n");
}

/** Per-turn dynamic block: NOW sentence, notes and screen context. */
export function buildWebDynamicBlock(
  pageContext: string | undefined,
  notes?: NotesPrompt | null,
  at: Date = new Date(),
): string {
  return renderDynamicBlock({
    now: formatNowBlock(at),
    notes: notes
      ? formatNotesBlock(
          notes.content,
          notes.revision,
          notes.updatedBy,
          notes.writable,
        )
      : null,
    context: pageContext || null,
  });
}

/** Insert the per-turn dynamic system block before the newest user message. */
function withDynamicBlock<T extends { role: string; content: string }>(
  messages: T[],
  block: string,
): T[] {
  const out = [...messages];
  if (!block) return out;
  let at = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].role === "user") {
      at = i;
      break;
    }
  }
  const msg = { role: "system", content: block } as T;
  if (at >= 0) out.splice(at, 0, msg);
  else out.push(msg);
  return out;
}

export interface WebToolPolicy {
  layout: PromptLayout;
  profile: AiProfile;
  allowedDefs: Array<{
    name: string;
    pack?: string;
    description: string;
    parameters: unknown;
  }>;
  tools: Array<{
    name: string;
    description: string;
    parameters: unknown;
    pack?: string;
  }>;
}

/**
 * Tool selection + profile/layout for one web turn. `full` offers every tool
 * the settings allow; `compact` offers the six compact tools. No pack routing.
 */
export function webToolPolicy(
  config: {
    provider: string;
    baseUrl: string;
    model: string;
    aiMode?: AiMode;
  },
  notes: { enabled: boolean; writable: boolean },
  overrideProfile?: AiProfile,
): WebToolPolicy {
  const chosen =
    overrideProfile ??
    pickProfile(config.provider, config.model, config.aiMode ?? "auto");
  const layout = toolLayout(config.provider, config.baseUrl, chosen.name);
  const profile = profileForLayout(chosen, layout);
  const allowedDefs = WEB_TOOL_DEFS.filter(
    (t) => notes.enabled || !NOTES_TOOLS.includes(t.name),
  ).filter((t) => notes.writable || !NOTES_WRITE_TOOLS.includes(t.name));
  const tools =
    layout === "compact"
      ? compactToolDefs(allowedDefs).map((d) => ({
          name: d.name,
          description: d.description,
          parameters: d.parameters,
        }))
      : [
          ...allowedDefs.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
            pack: t.pack,
          })),
          // Full layout also offers the compact bulk-add tool (same semantics).
          ...(allowedDefs.some((t) => t.name === "create_ai_schedule_item")
            ? compactToolDefs(allowedDefs)
                .filter((d) => d.name === "plan_toevoegen")
                .map((d) => ({
                  name: d.name,
                  description: d.description,
                  parameters: d.parameters,
                  pack: "compact",
                }))
            : []),
        ];
  return { layout, profile, allowedDefs, tools };
}

function foldVak(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/** Filter a grade overview payload on the optional `vak` argument. */
export function filterGradeOverviewByVak(
  data: unknown,
  vak: string | undefined,
): unknown {
  const query = foldVak(vak ?? "");
  if (!query) return data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const obj = data as Record<string, unknown>;
  const list = Array.isArray(obj["vakken"]) ? obj["vakken"] : null;
  if (!list) return data;
  const filtered = list.filter((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const name = foldVak(
      String((item as Record<string, unknown>)["vak"] ?? ""),
    );
    if (!name) return false;
    return name.includes(query) || query.includes(name);
  });
  const out: Record<string, unknown> = {
    ...obj,
    vakken: filtered,
    count: filtered.length,
  };
  if (filtered.length === 0) {
    out["hint"] = `Geen cijfers gevonden voor vak '${vak ?? ""}'.`;
  }
  return out;
}

/**
 * Legacy combined prompt helper (kept for callers/tests that render one
 * string). The loops use buildWebStaticPrompt + buildWebDynamicBlock as two
 * separate system messages; this never inserts a date into the static part.
 */
export function buildWebSystemPrompt(
  pageContext: string | undefined,
  toolsEnabled: boolean,
  notes?: NotesPrompt | null,
  toolDefs?: Array<{ name: string; description: string }>,
  profile?: AiProfile,
  _packs?: string[],
): string {
  const layout: PromptLayout = profile?.name === "lite" ? "compact" : "full";
  const parts = [buildWebStaticPrompt(layout, toolsEnabled)];
  if (toolsEnabled) {
    parts.push(`Tools:\n${renderToolList(toolDefs ?? getToolsSpec().tools)}`);
  }
  const dynamic = buildWebDynamicBlock(pageContext, notes);
  if (dynamic) parts.push(dynamic);
  return parts.join("\n\n");
}

/**
 * Browser twin of desktop `ai_chat_with_tools`: up to N rounds of
 * chat → execute tools locally via Tier-B → feed results back.
 * Write tools stage pending actions; nothing with side effects runs
 * without the user tapping confirm (same contract as desktop).
 */
async function webChatWithToolsLoop(
  messages: AiMessage[],
  pageContext: string | undefined,
  personId: number,
  signal?: AbortSignal,
  hooks?: AiChatHooks,
  chatId?: string,
): Promise<AiChatWithToolsResult> {
  const cfg = await requireWebAi();
  const tokens = await loadWebSession();
  if (!tokens) throw new Error("Niet ingelogd.");
  const backend = webBackend();
  const proxyBase = {
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    apiKey: cfg.apiKey,
    chatId,
  };
  const notes = await notesPromptFor(cfg.notesUseInChats, cfg.notesAiCanEdit);
  const notesAccess = { enabled: notes.enabled, writable: notes.writable };
  let policy = webToolPolicy(cfg, notesAccess);
  let tools = policy.tools;
  let profile = policy.profile;
  let layout = policy.layout;
  let staticPrompt = buildWebStaticPrompt(layout, true);
  const offeredToolNames = tools.map((t) => t.name);
  // Compute NOW once per turn, not per round.
  const turnAt = new Date();
  const turnToday = todayAmsterdam(turnAt);
  // Phase 3 budget: all successful tool payloads of this turn counted together.
  let budget = new TurnBudget(profile.turnMaxChars, profile.toolResultMaxChars);
  // Bulk cap + undo chip (plan item 5).
  let planWrites = 0;
  let planChanged = false;
  // Diagnostics (item 12): per-turn metadata only.
  const diagStart = Date.now();
  const diagTools: string[] = [];
  let schoolyearPromise: Promise<number> | null = null;
  const toolCtx = { be: sessionTierA(), tokens, personId };

  interface WebBatchDescriptor {
    items: Record<string, unknown>[];
    staged: boolean;
  }
  interface WebBatchUnit {
    kind: "direct" | "batch";
    key: string;
    descriptor?: WebBatchDescriptor;
  }
  const createPlanDef = WEB_TOOL_DEFS.find(
    (t) => t.name === "create_ai_schedule_item",
  );
  let batchUnits: WebBatchUnit[] = [];
  let batchCursor = 0;

  const parseCallArgs = (raw: unknown): Record<string, unknown> | null => {
    if (raw && typeof raw === "object" && !Array.isArray(raw))
      return raw as Record<string, unknown>;
    if (typeof raw === "string") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
          return parsed as Record<string, unknown>;
      } catch {
        // Malformed arguments are handled by the loop.
      }
    }
    return null;
  };

  const planCallKey = (args: Record<string, unknown>): string =>
    JSON.stringify([
      args["title"] ?? null,
      args["start"] ?? null,
      args["end"] ?? null,
      args["item_type"] ?? null,
    ]);

  const repairPlanArgs = (
    args: Record<string, unknown>,
  ): Record<string, unknown> =>
    repairToolArgs(args, createPlanDef?.parameters).args;

  const expandedPlanItem = (item: unknown): Record<string, unknown> | null => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    if (
      rec["title"] === undefined ||
      rec["title"] === null ||
      rec["start"] === undefined ||
      rec["start"] === null ||
      rec["end"] === undefined ||
      rec["end"] === null
    )
      return null;
    const rawType = rec["item_type"];
    const itemType =
      rawType === undefined ||
      rawType === null ||
      (typeof rawType === "string" && rawType.trim() === "")
        ? "study_block"
        : rawType;
    return {
      title: rec["title"],
      start: rec["start"],
      end: rec["end"],
      item_type: itemType,
    };
  };

  const preparePlanBatches = (toolCalls: LoopToolCall[]): void => {
    batchUnits = [];
    batchCursor = 0;
    for (const call of toolCalls) {
      if (call.name === "create_ai_schedule_item") {
        const parsed = parseCallArgs(call.arguments);
        if (!parsed) continue;
        batchUnits.push({
          kind: "direct",
          key: planCallKey(repairPlanArgs(parsed)),
        });
        continue;
      }
      if (call.name !== "plan_toevoegen") continue;
      const a = parseCallArgs(call.arguments);
      const items = a?.["items"];
      if (!Array.isArray(items)) continue;
      if (items.length <= PLAN_BATCH_THRESHOLD) {
        for (const item of items) {
          const expanded = expandedPlanItem(item);
          if (!expanded) continue;
          batchUnits.push({
            kind: "direct",
            key: planCallKey(repairPlanArgs(expanded)),
          });
        }
        continue;
      }
      const expandedItems = items.map(expandedPlanItem);
      if (expandedItems.some((it) => it === null)) {
        // Missing required fields: leave the original call untouched so the
        // loop's compact expansion returns the error for the original id.
        continue;
      }
      const repairedItems = expandedItems.map((it) =>
        repairPlanArgs(it as Record<string, unknown>),
      );
      const descriptor: WebBatchDescriptor = {
        items: repairedItems,
        staged: false,
      };
      for (const item of repairedItems) {
        batchUnits.push({
          kind: "batch",
          key: planCallKey(item),
          descriptor,
        });
      }
    }
  };

  const matchPlanUnit = (
    name: string,
    args: Record<string, unknown>,
  ): WebBatchUnit | null => {
    if (name !== "create_ai_schedule_item") return null;
    const key = planCallKey(args);
    for (let i = batchCursor; i < batchUnits.length; i++) {
      if (batchUnits[i].key !== key) continue;
      batchCursor = i + 1;
      return batchUnits[i];
    }
    return null;
  };

  const resolveCurrentSchoolyear = async (): Promise<number> => {
    const r = await executeWebTool(toolCtx, "get_schoolyears", {});
    if (!r.success) {
      throw new Error(r.error ?? "Schooljaar ophalen mislukt.");
    }
    const data = r.data as { items?: unknown[] } | null;
    const items = Array.isArray(data?.items) ? data.items : [];
    const rec = (v: unknown): Record<string, unknown> | null =>
      v && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : null;
    const current =
      items.find(
        (x) => rec(x)?.["is_current"] === true && rec(x)?.["id"] != null,
      ) ?? items.find((x) => rec(x)?.["id"] != null);
    const id = current ? rec(current)?.["id"] : undefined;
    const num = typeof id === "number" ? id : Number(id);
    if (!Number.isFinite(num)) {
      throw new Error("Geen geldig current schooljaar gevonden.");
    }
    return num;
  };

  const resolveToolArgs = async (
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    let out = args;
    for (const [key, value] of Object.entries(args)) {
      if (value === TODAY_PLACEHOLDER) {
        if (out === args) out = { ...args };
        out[key] = turnToday;
      } else if (value === SCHOOLYEAR_PLACEHOLDER) {
        schoolyearPromise ??= resolveCurrentSchoolyear();
        const id = await schoolyearPromise;
        if (out === args) out = { ...args };
        out[key] = id;
      }
    }
    return out;
  };

  // WP9: compact layout prefetches likely data for the newest user message
  // before the first model call. Read tools only, settings respected, errors
  // ignored; it never changes which tools are offered.
  const prefetchTrace: LoopTurnTrace[] = [];
  let prefetchBlock = "";
  const newestUser =
    [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  if (layout === "compact" && newestUser) {
    const fetches = planPrefetch(
      newestUser,
      layout,
      turnToday,
      policy.allowedDefs.map((t) => t.name),
    );
    const entries: Array<{ tool: string; text: string }> = [];
    const traceCalls: LoopCallTrace[] = [];
    for (const fetch of fetches) {
      const parts: string[] = [];
      for (const call of fetch.calls) {
        let ok = false;
        let data: unknown = null;
        let resolvedArgs = call.args;
        try {
          resolvedArgs = await resolveToolArgs(call.args);
          const r = await withToolTimeout(
            executeWebTool(toolCtx, call.tool, resolvedArgs),
            toolTimeoutMs(call.tool),
            call.tool,
            signal,
          );
          ok = r.success;
          data = r.data;
        } catch {
          // Prefetch errors are ignored; the model can still call the tool.
        }
        if (!diagTools.includes(call.tool)) diagTools.push(call.tool);
        const text = formatResult(data, PREFETCH_MAX_CHARS);
        traceCalls.push({
          name: call.tool,
          args: resolvedArgs,
          ok,
          text,
          data,
        });
        if (ok) {
          parts.push(
            fetch.calls.length > 1 ? `## ${call.tool}\n${text}` : text,
          );
        }
      }
      if (parts.length > 0) {
        const label = fetch.calls.length === 1 ? fetch.calls[0].tool : fetch.id;
        entries.push({ tool: label, text: parts.join("\n\n") });
      }
    }
    prefetchBlock = formatPrefetchBlock(entries);
    if (traceCalls.length > 0) {
      prefetchTrace.push({ text: "", calls: traceCalls });
    }
  }
  const baseDynamicBlock = buildWebDynamicBlock(
    pageContext,
    notes.prompt,
    turnAt,
  );
  const dynamicBlock = prefetchBlock
    ? `${baseDynamicBlock}\n\n${prefetchBlock}`
    : baseDynamicBlock;
  const initialMessages = withDynamicBlock(
    messages.map((m) => ({ role: m.role, content: m.content })),
    dynamicBlock,
  );

  const diagMeta = () => ({
    profile: profile.name,
    estTokensSystem: estimateTokens(`${staticPrompt}\n${dynamicBlock}`),
    estTokensTools: estimateTokens(JSON.stringify(tools)),
    estTokensHistory: estimateTokens(messages.map((m) => m.content).join("\n")),
    nTools: tools.length,
    packs: [] as string[],
  });

  const out = await runToolLoop({
    systemPrompt: staticPrompt,
    initialMessages,
    allowedTools: policy.allowedDefs.map((t) => t.name),
    knownTools: WEB_TOOL_DEFS.map((t) => t.name),
    offeredTools: offeredToolNames,
    formatToolResult: (value) =>
      formatResult(value, profile.toolResultMaxChars),
    chat: async (msgs, opts) => {
      for (let attempt = 0; ; attempt++) {
        try {
          const request: WebAiChatRequest = {
            ...proxyBase,
            messages: msgs,
            tools: opts.toolsEnabled ? tools : [],
            maxTokens: profile.maxTokens,
            temperature: profile.temperature,
            parallelToolCalls: profile.parallelToolCalls,
            inputTargetTokens: profile.inputTargetTokens,
          };
          const res = await backend.aiProxyStreamChat(request, {
            signal: opts.signal,
            onText: (delta) => opts.onTextDelta?.(delta),
          });
          const calls = (res.toolCalls ?? []) as LoopToolCall[];
          preparePlanBatches(calls);
          return {
            content: res.content ?? "",
            // The backend forwards Gemini's thoughtSignature verbatim even
            // though its fallback type does not list it yet (web-api mirror).
            toolCalls: calls,
          };
        } catch (e) {
          const info = classifyAiError(e);
          const text = `${info.message} ${info.detail ?? ""} ${String(e)}`;
          const oversize =
            info.kind === "context_too_long" ||
            (info.kind === "rate_limited" &&
              /token|tpm|per minuut|per minute|too large/i.test(text));
          if (!oversize || profile.name === "lite" || attempt > 0) throw e;
          const nextChosen = downgrade(profile);
          if (nextChosen.name === profile.name) throw e;
          policy = webToolPolicy(cfg, notesAccess, nextChosen);
          profile = policy.profile;
          layout = policy.layout;
          tools = policy.tools;
          offeredToolNames.splice(
            0,
            offeredToolNames.length,
            ...tools.map((t) => t.name),
          );
          staticPrompt = buildWebStaticPrompt(layout, true);
          budget = new TurnBudget(
            profile.turnMaxChars,
            profile.toolResultMaxChars,
          );
          if (msgs.length > 0 && msgs[0].role === "system") {
            msgs[0] = { ...msgs[0], content: staticPrompt };
          }
          hooks?.onNotice?.(
            "Ik schakel over naar zuinige modus omdat dit model weinig ruimte heeft.",
          );
        }
      }
    },
    executeTool: async (name, rawArgs) => {
      const def = WEB_TOOL_DEFS.find((t) => t.name === name);
      const repaired = repairToolArgs(rawArgs, def?.parameters);
      const args = repaired.args;
      const planUnit = matchPlanUnit(name, args);
      if (planUnit?.kind === "batch" && planUnit.descriptor) {
        const descriptor = planUnit.descriptor;
        if (descriptor.staged) {
          return { ok: true, data: "", args };
        }
        descriptor.staged = true;
        if (!diagTools.includes("plan_toevoegen"))
          diagTools.push("plan_toevoegen");
        if (planWrites >= MAX_PLAN_WRITES_PER_TURN) {
          const error =
            `Limiet planwijzigingen bereikt (max ${MAX_PLAN_WRITES_PER_TURN} per beurt). ` +
            "Vat samen wat je hebt gedaan en vraag de gebruiker welke wijzigingen eerst moeten.";
          return {
            ok: false,
            data: { error, retryable: false },
            error,
            args,
          };
        }
        planWrites += 1;
        const stagedResult = await stagePlanAddBatch(toolCtx, descriptor.items);
        if (stagedResult.success) {
          return {
            ok: true,
            data: stagedResult.data,
            staged: stagedResult.data as PendingActionInfo,
            args,
          };
        }
        return {
          ok: false,
          data: stagedResult.data,
          error: stagedResult.error ?? undefined,
          args,
        };
      }
      if (!diagTools.includes(name)) diagTools.push(name);
      // Bulk cap: max 10 AI plan item writes per turn, counted on attempts.
      if (PLAN_WRITE_TOOLS.includes(name)) {
        if (planWrites >= MAX_PLAN_WRITES_PER_TURN) {
          const error =
            `Limiet planwijzigingen bereikt (max ${MAX_PLAN_WRITES_PER_TURN} per beurt). ` +
            "Vat samen wat je hebt gedaan en vraag de gebruiker welke wijzigingen eerst moeten.";
          return {
            ok: false,
            data: { error, retryable: false },
            error,
            args,
          };
        }
        planWrites += 1;
      }
      let resolvedArgs: Record<string, unknown>;
      try {
        resolvedArgs = await resolveToolArgs(args);
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        return {
          ok: false,
          data: { error, retryable: false },
          error,
          args,
        };
      }
      let r = await executeWebTool(toolCtx, name, resolvedArgs);
      const vakArg = resolvedArgs["vak"];
      if (
        r.success &&
        name === "get_full_grade_overview" &&
        typeof vakArg === "string" &&
        vakArg.trim()
      ) {
        r = { ...r, data: filterGradeOverviewByVak(r.data, vakArg) };
      }
      const data = r.data as Record<string, unknown> | null;
      const staged =
        r.success && data && data["status"] === "pending_user_confirmation"
          ? (data as unknown as PendingActionInfo)
          : undefined;
      // Mirrors desktop: run_update_ai_schedule records no undo entries,
      // so it must not raise the undo chip (it would pop a stale entry or
      // throw "Niets om ongedaan te maken").
      if (r.success && PLAN_WRITE_TOOLS.includes(name)) {
        planChanged = true;
      }
      return {
        ok: r.success,
        data: r.data,
        error: r.error ?? undefined,
        staged,
        args: resolvedArgs,
      };
    },
    isWriteTool: (name) =>
      name === "send_message" ||
      name === "mark_messages_read" ||
      name === "create_calendar_event" ||
      name === "update_calendar_event" ||
      name === "delete_calendar_event" ||
      name === "delete_calendar_events" ||
      name === "undo_last_calendar_change" ||
      NOTES_WRITE_TOOLS.includes(name) ||
      PLAN_WRITE_TOOLS.includes(name) ||
      name === "run_update_ai_schedule" ||
      name === "undo_last_ai_plan_change",
    onBudgetAccount: (data) => budget.account(data),
    onActivity: (activity) => hooks?.onActivity?.(activity),
    onTextDelta: (delta) => hooks?.onTextDelta?.(delta),
    onWait: (ms) =>
      hooks?.onNotice?.(
        `Wachten op het tokenlimiet van de provider (${Math.max(1, Math.round(ms / 1000))} s)…`,
      ),
    maxRounds: () => profile.maxRounds,
    signal,
  }).then(
    (out) => {
      recordAiDiag({
        provider: cfg.provider,
        model: cfg.model,
        op: "tools",
        status: out.stopped ? "stopped" : "ok",
        durationMs: Date.now() - diagStart,
        toolNames: diagTools,
        ...diagMeta(),
      });
      return out;
    },
    (e) => {
      const kind = classifyAiError(e).kind;
      recordAiDiag({
        provider: cfg.provider,
        model: cfg.model,
        op: "tools",
        status: kind === "aborted" ? "aborted" : "error",
        durationMs: Date.now() - diagStart,
        errorClass: kind,
        toolNames: diagTools,
        // 4xx shape logging: roles + counts only, never content/keys.
        messageShape: ["system", ...messages.map((m) => shapeOfMessage(m))],
        providerType: providerTypeOf(e),
        ...diagMeta(),
      });
      throw e;
    },
  );

  return {
    content: out.content,
    pending_actions: out.staged as PendingActionInfo[],
    stopped: out.stopped,
    plan_changed: planChanged,
    trace: [...out.trace, ...prefetchTrace],
  };
}
