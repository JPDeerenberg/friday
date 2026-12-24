/**
 * Browser port of `src-tauri/src/ai/tools.rs` (including the AI-Schedule
 * family since Phase 7): same tool names, same Dutch descriptions, same
 * argument shapes, same simplified/redacted result shapes, same
 * stage-then-confirm write semantics (15-min TTL pending store).
 *
 * Reads run against Tier-A raw JSON (like the Rust `client.get` calls);
 * privacy redaction of teacher names is applied before anything reaches the
 * model — the regular UI is unaffected.
 */

import type { MagisterMethod, SessionTokens } from "./backend.ts";
import type { TierA } from "./web-tier-b.ts";
import {
  addDays,
  attachMeta,
  currentTimeJson,
  diffDays,
  getContextWindow,
  isValidDateStr,
  magisterTimeToAmsterdamIso,
  nowAmsterdam,
  startOfWeek,
  todayAmsterdam,
  toAmsterdamIso,
  toAmsterdamWall,
} from "./ai-time.ts";
import PACKAGE_JSON from "../../package.json" with { type: "json" };
import {
  webAppendNote,
  webEditNote,
  webReadNotes,
  webReplaceNote,
} from "./ai-notes.ts";
import { getToolsSpec } from "./ai-spec.ts";
import {
  DEFAULT_PAGE_CHARS,
  MAX_DOWNLOAD_BYTES,
  cacheGet,
  cachePut,
  capExtracted,
  extractText,
  isEmptyText,
  isReadableExtension,
  pageText,
  registryGet,
  registryPut,
  unsupportedReason,
  validateAttachmentUrl,
} from "./ai-files.ts";
import { SYNC_DESCRIPTION } from "./sync-types.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";
import {
  aiCreatePlanItem,
  aiUpdatePlanItem,
  completeAiScheduleItem,
  deleteAiScheduleItem,
  dismissAiScheduleItem,
  dispatchScheduleChanged,
  findScheduleOverlap,
  getAiSchedule,
  getAiScheduleItem,
  getFreeSlots,
  getPlanSettings,
  moveAiScheduleItem,
  recordPlanBatchCreate,
  setHomeworkDuration,
  toPlanLessons,
  undoLastAiPlanChange,
  updateAiSchedule,
  validateScheduleItem,
  PlanGuardrailError,
} from "./ai-schedule.ts";
import {
  loadScheduleItems,
  saveScheduleItems,
} from "./web-ai-schedule-store.ts";
import { intervalsOverlapStr, type PlanLesson } from "./web-planner.ts";
import { detectTest } from "./test-detection.ts";
import { loadWebAiConfig } from "./web-ai-store.ts";

/** AI-Geheugen schrijftools (sequentieel uitvoeren, nooit parallel). */
export const NOTES_WRITE_TOOLS = ["append_note", "edit_note", "replace_notes"];

/** Alle AI-Geheugen tools (lezen + schrijven). */
export const NOTES_TOOLS = ["read_notes", ...NOTES_WRITE_TOOLS];

/** Max AI plan item writes per turn (bulk cap). Mirrors Rust. */
export const MAX_PLAN_WRITES_PER_TURN = 10;

/** Plan-mutating tools covered by the bulk cap (run_update excluded: single
 * planned op with already-bounded output). */
export const PLAN_WRITE_TOOLS = [
  "create_ai_schedule_item",
  "update_ai_schedule_item",
  "complete_ai_schedule_item",
  "dismiss_ai_schedule_item",
  "delete_ai_schedule_item",
  "move_ai_schedule_item",
  "set_homework_duration",
];

/** `plan_toevoegen` with more than this many items stages one batch card. */
export const PLAN_BATCH_THRESHOLD = 3;
/** Hard cap per batch (one plan write). Mirrors Rust. */
export const MAX_PLAN_BATCH_ITEMS = 25;

export interface PlanBatchItem {
  title: string;
  start: string;
  end: string;
  item_type: AiScheduleItem["item_type"];
}

const PLAN_ITEM_TYPES = [
  "assignment_work",
  "study_block",
  "homework_review",
  "custom",
  "break",
  "free_time",
  "sleep",
];

function normalizePlanBatchItems(rawItems: unknown[]): {
  items: PlanBatchItem[];
  invalid: Array<{ index: number; error: string }>;
} {
  const items: PlanBatchItem[] = [];
  const invalid: Array<{ index: number; error: string }> = [];
  for (let i = 0; i < rawItems.length; i++) {
    const rec = asRecord(rawItems[i]);
    if (!rec) {
      invalid.push({ index: i + 1, error: "moet een object zijn." });
      continue;
    }
    const title =
      typeof rec["title"] === "string" ? (rec["title"] as string).trim() : "";
    let reason = "";
    if (!title) reason = "Titel is verplicht.";
    let startWall = "";
    let endWall = "";
    if (!reason) {
      const startRaw =
        typeof rec["start"] === "string" ? (rec["start"] as string) : "";
      const endRaw =
        typeof rec["end"] === "string" ? (rec["end"] as string) : "";
      try {
        startWall = toAmsterdamWall(startRaw);
        endWall = toAmsterdamWall(endRaw);
      } catch {
        reason = "Ongeldige start/eind datum.";
      }
    }
    if (!reason && endWall <= startWall) reason = "Eind moet na start liggen.";
    if (reason) {
      invalid.push({ index: i + 1, error: reason });
      continue;
    }
    const rawType =
      typeof rec["item_type"] === "string"
        ? (rec["item_type"] as string).trim()
        : "";
    const itemType = !rawType
      ? "study_block"
      : PLAN_ITEM_TYPES.includes(rawType)
        ? rawType
        : "custom";
    items.push({
      title,
      start: startWall,
      end: endWall,
      item_type: itemType as AiScheduleItem["item_type"],
    });
  }
  return { items, invalid };
}

function planBatchError(
  invalid: Array<{ index: number; error: string }>,
): Record<string, unknown> {
  const lines = invalid
    .slice()
    .sort((a, b) => a.index - b.index)
    .map((x) => `item ${x.index}: ${x.error}`);
  return {
    error: `plan_toevoegen: ongeldige items: ${lines.join("; ")}.`,
    invalid_items: invalid,
  };
}

function lessonConflictLabel(lesson: PlanLesson): string {
  const oms = (lesson.omschrijving ?? "").trim();
  return oms || `les ${lesson.id}`;
}

function samePlanItem(
  a: Pick<AiScheduleItem, "title" | "start" | "end" | "item_type">,
  b: Pick<AiScheduleItem, "title" | "start" | "end" | "item_type">,
): boolean {
  return (
    a.title.trim() === b.title.trim() &&
    a.start === b.start &&
    a.end === b.end &&
    a.item_type === b.item_type
  );
}

function webPlanNowIso(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function newPlanBatchId(index: number): string {
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 8)
      : Math.floor(Math.random() * 0xffffffff).toString(16);
  return `ai-${Date.now()}-${index}-${rand}`;
}

/** Validate batch items (shape/dates + overlaps) as one all-or-nothing group. */
async function validatePlanBatch(
  ctx: WebToolContext,
  rawItems: unknown[],
): Promise<
  { items: PlanBatchItem[] } | { errorData: Record<string, unknown> }
> {
  const { items, invalid } = normalizePlanBatchItems(rawItems);
  if (invalid.length > 0) return { errorData: planBatchError(invalid) };
  if (items.length === 0) {
    return {
      errorData: { error: "plan_toevoegen: items mag niet leeg zijn." },
    };
  }
  const existing = await loadScheduleItems();
  const { lessons } = await fetchPlanLessons(
    ctx,
    items.reduce((m, it) => (it.start < m ? it.start : m), items[0].start),
    items.reduce((m, it) => (it.end > m ? it.end : m), items[0].end),
  );
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const exempt = item.item_type === "free_time" || item.item_type === "sleep";
    if (!exempt) {
      const conflict = findScheduleOverlap(
        existing,
        item.start,
        item.end,
        null,
      );
      if (conflict) {
        const existingItem = existing.find((it) => it.id === conflict);
        if (!existingItem || !samePlanItem(existingItem, item)) {
          invalid.push({
            index: i + 1,
            error: `Overlap met ai_item '${conflict}'.`,
          });
          continue;
        }
        // Identical item already exists (e.g. cached direct create earlier in
        // this turn): keep it in the preview but do not write a duplicate.
        continue;
      }
      let batchConflict = 0;
      for (let j = 0; j < i; j++) {
        const prev = items[j];
        if (prev.item_type === "free_time" || prev.item_type === "sleep")
          continue;
        if (intervalsOverlapStr(item.start, item.end, prev.start, prev.end)) {
          batchConflict = j + 1;
          break;
        }
      }
      if (batchConflict > 0) {
        invalid.push({
          index: i + 1,
          error: `Overlap met item ${batchConflict} in deze batch.`,
        });
        continue;
      }
    }
    for (const lesson of lessons) {
      if (lesson.status === 4 || lesson.status === 5) continue;
      if (
        intervalsOverlapStr(item.start, item.end, lesson.start, lesson.einde)
      ) {
        invalid.push({
          index: i + 1,
          error: `Overlap met les '${lessonConflictLabel(lesson)}'.`,
        });
        break;
      }
    }
  }
  if (invalid.length > 0) return { errorData: planBatchError(invalid) };
  return { items };
}

/**
 * Stage one `plan_add_batch` pending action for >3 `plan_toevoegen` items.
 * Writes nothing until the user confirms; validation is all-or-nothing.
 */
export async function stagePlanAddBatch(
  ctx: WebToolContext,
  rawItems: unknown[],
): Promise<WebToolResult> {
  const toolName = "plan_toevoegen";
  if (rawItems.length > MAX_PLAN_BATCH_ITEMS) {
    const data = {
      error: `plan_toevoegen: maximaal ${MAX_PLAN_BATCH_ITEMS} items per keer (kreeg ${rawItems.length}).`,
    };
    return { tool: toolName, success: false, data, error: data.error };
  }
  const validated = await validatePlanBatch(ctx, rawItems);
  if ("errorData" in validated) {
    const message = String(validated.errorData["error"]);
    return {
      tool: toolName,
      success: false,
      data: validated.errorData,
      error: message,
    };
  }
  const action_id = stageAction("plan_add_batch", { items: validated.items });
  const payload = {
    status: "pending_user_confirmation",
    action_id,
    action_type: "plan_add_batch",
    count: validated.items.length,
    items: validated.items,
    message: `Er zijn ${validated.items.length} planblokken klaargezet en ze wachten op bevestiging door de gebruiker. Er is nog NIETS toegevoegd aan Friday's Plan. Vertel de gebruiker dat er bevestiging nodig is.`,
  };
  return ok(toolName, payload);
}

/** Confirm a staged plan batch: atomic all-or-nothing write + grouped undo. */
async function confirmWebPlanAddBatch(
  ctx: WebToolContext,
  _actionId: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const rawItems = Array.isArray(args["items"])
    ? (args["items"] as unknown[])
    : [];
  const validated = await validatePlanBatch(ctx, rawItems);
  if ("errorData" in validated) {
    throw new Error(String(validated.errorData["error"]));
  }
  const existing = await loadScheduleItems();
  const items = validated.items.filter(
    (item) => !existing.some((ex) => samePlanItem(ex, item)),
  );
  const now = webPlanNowIso();
  const created: AiScheduleItem[] = items.map((item, index) => ({
    id: newPlanBatchId(index),
    title: item.title,
    description: null,
    item_type: item.item_type,
    start: item.start,
    end: item.end,
    status: "planned",
    urgency: 3,
    related_assignment_id: null,
    related_calendar_event_id: null,
    related_subject: null,
    estimated_minutes: null,
    duration_source: null,
    source: "ai_chat",
    created_at: now,
    updated_at: now,
    completed_at: null,
  }));
  for (const item of created) validateScheduleItem(item);
  if (created.length > 0) {
    try {
      await saveScheduleItems([...existing, ...created]);
    } catch (e) {
      // Explicit rollback: never leave a partial batch or undo entry behind.
      await saveScheduleItems(existing).catch(() => {});
      throw e;
    }
    dispatchScheduleChanged();
    recordPlanBatchCreate(created.map((it) => it.id));
  }
  return { status: "toegevoegd", count: created.length, items: created };
}

/** Setting-gate voor schrijfacties: uit = alleen lezen. Faalt open — de
 * opslagfout zelf is dan de zichtbare fout. */
async function notesWritable(): Promise<boolean> {
  try {
    return (await loadWebAiConfig()).notesAiCanEdit !== false;
  } catch {
    return true;
  }
}

/** Structured unreadable-file result (keeps the reason visible to the model). */
function unreadable(tool: string, reason: string): WebToolResult {
  return {
    tool,
    success: false,
    data: { readable: false, reason },
    error: reason,
  };
}

function baseNameOf(url: string): string {
  const clean = url.split("?")[0].split("#")[0];
  const last = clean.replace(/\/+$/, "").split("/").pop() ?? "";
  return last || "bijlage";
}

function subjectNameOf(v: unknown): string | null {
  if (typeof v === "string" && v.trim()) return v.trim();
  const r = asRecord(v);
  if (!r) return null;
  for (const k of ["Omschrijving", "Afkorting", "Naam"]) {
    const s = r[k];
    if (typeof s === "string" && s.trim()) return s.trim();
  }
  return null;
}

function extensionOf(name: string): string {
  const base = name.toLowerCase().split("?")[0];
  const dot = base.lastIndexOf(".");
  if (dot < 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1);
}

interface HarvestedFile {
  file_id: string;
  name: string;
  extension: string;
  size_bytes: number | null;
  source: string;
  context: {
    subject: string | null;
    title: string | null;
    due: string | null;
    date: string | null;
  };
  readable: boolean;
  url: string;
}

function harvestBijlagen(
  out: HarvestedFile[],
  source: string,
  parentId: string,
  bijlagen: unknown,
  context: HarvestedFile["context"],
): void {
  if (!Array.isArray(bijlagen)) return;
  bijlagen.forEach((b, idx) => {
    const r = asRecord(b) ?? {};
    const url =
      (r["Url"] as string | undefined) ??
      (r["url"] as string | undefined) ??
      "";
    if (!url) return;
    const name =
      (r["Naam"] as string | undefined) ??
      (r["naam"] as string | undefined) ??
      "bijlage";
    const rawId =
      (r["Id"] as number | undefined) ?? (r["id"] as number | undefined);
    const attachmentId = typeof rawId === "number" ? `${rawId}` : `idx${idx}`;
    const fileId = `${source.slice(0, 1)}:${parentId}:${attachmentId}`;
    const sizeRaw =
      (r["Grootte"] as number | undefined) ??
      (r["grootte"] as number | undefined);
    registryPut(fileId, { url, name, source });
    out.push({
      file_id: fileId,
      name,
      extension: extensionOf(name),
      size_bytes: typeof sizeRaw === "number" && sizeRaw >= 0 ? sizeRaw : null,
      source,
      context,
      readable: isReadableExtension(name, false),
      url,
    });
  });
}

/** Default-folder message list link (first folder, like get_messages). */
async function inboxMessageLink(ctx: WebToolContext): Promise<string> {
  const foldersData = await get(ctx.be, ctx.tokens, "berichten/mappen/alle");
  const folders = itemsOf(foldersData);
  const f = asRecord(folders[0]) ?? {};
  const arr = f["Links"];
  let link = "";
  if (Array.isArray(arr) && arr[0]) {
    const l0 = asRecord(arr[0]) ?? {};
    link = ((l0["Href"] ?? l0["href"]) as string | undefined) ?? "";
  }
  if (!link) {
    const fid = (f["Id"] ?? f["id"]) as number | undefined;
    if (typeof fid === "number" && fid !== 0)
      link = `berichten/mappen/${fid}/berichten`;
  } else {
    link = link.replace(/^\/api\//, "").replace(/^\//, "");
  }
  if (!link) throw new Error("Geen berichtenlink gevonden.");
  return link;
}

/** Fetch day lessons for plan guardrails (best-effort: empty + unchecked). */
async function fetchPlanLessons(
  ctx: WebToolContext,
  start?: string,
  end?: string,
): Promise<{ lessons: PlanLesson[]; checked: boolean }> {
  const van = (start ?? "").slice(0, 10);
  const tot = (end ?? van).slice(0, 10);
  if (!van) return { lessons: [], checked: false };
  try {
    const data = await get(
      ctx.be,
      ctx.tokens,
      `personen/${ctx.personId}/afspraken?tot=${tot}&van=${van}`,
    );
    return { lessons: toPlanLessons(itemsOf(data)), checked: true };
  } catch {
    return { lessons: [], checked: false };
  }
}

export interface WebToolDef {
  name: string;
  pack: string;
  description: string;
  parameters: unknown;
}

export interface WebToolResult {
  tool: string;
  success: boolean;
  data: unknown;
  error: string | null;
}

export interface WebToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface PendingAction {
  action_id: string;
  action_type: string;
  recipients?: Array<{ id: number; type?: string }>;
  subject?: string;
  body?: string;
  message?: string;
  message_ids?: number[];
  start?: string;
  einde?: string;
  omschrijving?: string;
  id?: number;
  ids?: number[];
  events?: Array<Record<string, unknown>>;
  changes?: Record<string, unknown>;
  snapshot?: Record<string, unknown>;
  undo_action?: string;
  count?: number | null;
  items?: PlanBatchItem[];
  // Raw staged args for replay on confirm.
  args: Record<string, unknown>;
  created_at: number;
}

export const PENDING_ACTION_TTL_SECS = 15 * 60;
const pendingActions = new Map<
  string,
  { action: PendingAction; args: Record<string, unknown>; createdAt: number }
>();

function generateActionId(): string {
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
      : Math.floor(Math.random() * 0xffffffff)
          .toString(16)
          .padStart(8, "0") +
        Math.floor(Math.random() * 0xffffffff)
          .toString(16)
          .padStart(8, "0");
  return `act-${Date.now().toString(16)}-${rand}`;
}

function prunePendingActions(): void {
  const now = Date.now() / 1000;
  for (const [id, entry] of pendingActions) {
    if (now - entry.createdAt > PENDING_ACTION_TTL_SECS)
      pendingActions.delete(id);
  }
}

function stageAction(
  actionType: string,
  args: Record<string, unknown>,
): string {
  prunePendingActions();
  const action_id = generateActionId();
  pendingActions.set(action_id, {
    action: {
      action_id,
      action_type: actionType,
      args,
      created_at: Date.now() / 1000,
    } as PendingAction,
    args,
    createdAt: Date.now() / 1000,
  });
  return action_id;
}

/** Test hook: inspect staged actions. */
export function __pendingForTests(): Map<
  string,
  { args: Record<string, unknown>; createdAt: number }
> {
  const out = new Map<
    string,
    { args: Record<string, unknown>; createdAt: number }
  >();
  for (const [id, entry] of pendingActions)
    out.set(id, { args: entry.args, createdAt: entry.createdAt });
  return out;
}

/** Test hook: clear staged actions. */
export function __clearPendingForTests(): void {
  pendingActions.clear();
}

// ─── Tool definitions (same names + Dutch copy as desktop) ─────────────────

// ─── Tool definitions (generated from shared/ai-spec/tools.json) ─────────────
// Single source of truth (see src/lib/ai-spec.ts). Do not hand-edit defs
// here — edit the spec; src/lib/ai-parity.test.ts fails CI on drift.
export const WEB_TOOL_DEFS: WebToolDef[] = getToolsSpec().tools.map((t) => ({
  name: t.name,
  pack: t.pack ?? "core",
  description: t.description,
  parameters: t.parameters,
}));

// ─── Privacy redaction (port of redact_docent & co.) ───────────────────────

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** Teacher object → {id, code?, naam: code-or-last-name}. Never full names to the model. */
export function redactDocent(v: unknown): Record<string, unknown> {
  const r = asRecord(v) ?? {};
  const code = asStr(r["Docentcode"])?.trim();
  const naam = asStr(r["Naam"])?.trim() ?? "";
  const redactedNaam =
    code && code.length > 0
      ? code
      : naam
        ? (() => {
            const last = naam.split(/\s+/).filter(Boolean).pop() ?? naam;
            return last.split(",")[0].replace(/^[(),]+|[(),]+$/g, "");
          })()
        : "";
  const id = r["Id"] ?? null;
  return code && code.length > 0
    ? { id, code, naam: redactedNaam }
    : { id, naam: redactedNaam };
}

export function redactDocentenArray(
  arr: unknown[] | null | undefined,
): unknown[] {
  if (!Array.isArray(arr)) return [];
  return arr.map(redactDocent);
}

/** Plain teacher-name string → code in parentheses, else last name only. */
export function redactTeacherNameStr(name: string): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "";
  const open = trimmed.lastIndexOf("(");
  const close = trimmed.lastIndexOf(")");
  if (open >= 0 && close > open + 1) {
    const code = trimmed.slice(open + 1, close).trim();
    if (code && code.length <= 10 && /^[A-Za-z0-9\-_]+$/.test(code))
      return code;
  }
  return trimmed;
}

// ─── Grade math (exact port of grade_calc.rs rules + formatting) ───────────

export interface GradePoint {
  value: number;
  weight: number;
}

export function weightedSum(points: GradePoint[]): [number, number] {
  let p = 0;
  let w = 0;
  for (const g of points) {
    p += g.value * g.weight;
    w += g.weight;
  }
  return [p, w];
}

export function parseDutchGrade(s: string): number | null {
  const v = Number(String(s).trim().replace(",", "."));
  return Number.isFinite(v) ? v : null;
}

function fmt(v: number, decimals: number): string {
  return v.toFixed(decimals);
}

export function requiredGrade(
  totalPoints: number,
  totalWeight: number,
  targetAverage: number,
  gradeWeight: number,
  simulation: GradePoint[],
  decimalPoints: number,
): string {
  if (totalWeight === 0) return "?";
  const [sp, sw] = weightedSum(simulation);
  const cp = totalPoints + sp;
  const cw = totalWeight + sw;
  const required = (targetAverage * (cw + gradeWeight) - cp) / gradeWeight;
  if (required > 10) return "Onmogelijk (>10)";
  if (required < 1) return "1.0";
  return fmt(required, decimalPoints);
}

export function predictedAverage(
  totalPoints: number,
  totalWeight: number,
  simulation: GradePoint[],
  includeSimulation: boolean,
  decimalPoints: number,
): string {
  const [sp, sw] = weightedSum(simulation);
  const tp = totalPoints + (includeSimulation ? sp : 0);
  const tw = totalWeight + (includeSimulation ? sw : 0);
  return tw > 0 ? fmt(tp / tw, decimalPoints) : "0";
}

export type MinGradeForPass =
  | { kind: "needed"; value: string }
  | { kind: "already_passing" }
  | { kind: "impossible" };

export function minGradeForPass(
  totalPoints: number,
  totalWeight: number,
  threshold: number,
): MinGradeForPass {
  if (totalWeight === 0) return { kind: "impossible" };
  const required = (threshold * (totalWeight + 1) - totalPoints) / 1;
  if (required <= 1) return { kind: "already_passing" };
  if (required > 10) return { kind: "impossible" };
  return { kind: "needed", value: required.toFixed(1) };
}

export function averageForGrade(
  totalPoints: number,
  totalWeight: number,
  grade: number,
  weight: number,
  decimalPoints: number,
): string {
  const tp = totalPoints + grade * weight;
  const tw = totalWeight + weight;
  return tw > 0 ? fmt(tp / tw, decimalPoints) : "0";
}

export function newOverallAverage(
  subjects: Array<[string, number]>,
  subjectName: string,
  replacementAvg: number,
  decimalPoints: number,
): string {
  const valid = subjects.filter(([, avg]) => avg > 0);
  if (valid.length === 0) return fmt(replacementAvg, decimalPoints);
  const total = valid.reduce(
    (s, [name, avg]) =>
      s +
      (name.toLowerCase() === subjectName.toLowerCase() ? replacementAvg : avg),
    0,
  );
  return fmt(total / valid.length, decimalPoints);
}

export function predictedEnd(
  totalPoints: number,
  totalWeight: number,
  remainingTests: number,
  expectedGrade: number,
): number {
  const pp = totalPoints + expectedGrade * remainingTests;
  const pw = totalWeight + remainingTests;
  return pw > 0 ? pp / pw : 0;
}

function numOrNull(v: number): number | null {
  return Number.isFinite(v) ? v : null;
}

// ─── Tool execution context ────────────────────────────────────────────────

export interface WebToolContext {
  be: TierA;
  tokens: SessionTokens;
  personId: number;
  /** Test/override hook; defaults to the opened set in grade-reveal localStorage. */
  openedGradeIds?: number[];
}

function ok(tool: string, data: unknown): WebToolResult {
  return { tool, success: true, data: attachMeta(data), error: null };
}

function fail(tool: string, error: unknown): WebToolResult {
  return {
    tool,
    success: false,
    data: null,
    error: error instanceof Error ? error.message : String(error),
  };
}

function itemsOf(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  const r = asRecord(data);
  if (!r) return [];
  if (Array.isArray(r["Items"])) return r["Items"] as unknown[];
  if (Array.isArray(r["items"])) return r["items"] as unknown[];
  return [];
}

/** Hidden cross-device sync chunks must never reach the model or be edited. */
function isHiddenSyncEvent(item: unknown): boolean {
  const r = asRecord(item) ?? {};
  const oms =
    typeof r["Omschrijving"] === "string"
      ? (r["Omschrijving"] as string).trim()
      : "";
  if (oms.toLowerCase() === "friday sync") return true;
  const inhoud =
    typeof r["Inhoud"] === "string" ? (r["Inhoud"] as string).trim() : "";
  return inhoud.startsWith("FSY2") || inhoud.startsWith("FSYIDX1|");
}

function isHiddenSync(item: unknown): boolean {
  return isHiddenSyncEvent(item);
}

async function get(
  be: TierA,
  tokens: SessionTokens,
  path: string,
): Promise<unknown> {
  return be.magister<unknown>(tokens, "GET", path);
}

function strArg(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  return typeof v === "string" ? v : "";
}

function intArg(
  args: Record<string, unknown>,
  key: string,
  fallback: number,
): number {
  const v = args[key];
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

/** Resolve scenario grades: explicit array, or overview lookup by schoolyear+subject. */
async function resolveScenarioGrades(
  ctx: WebToolContext,
  args: Record<string, unknown>,
  peildatum: string,
): Promise<{
  tp: number;
  tw: number;
  count: number;
  subjectName: string;
  allSubjects: Array<[string, number]>;
}> {
  let subjectName = strArg(args, "subject");
  const arr = args["grades"];
  if (Array.isArray(arr)) {
    const points: GradePoint[] = [];
    for (const g of arr) {
      const r = asRecord(g);
      if (!r) continue;
      let value: number | null = null;
      if (typeof r["value"] === "number") value = r["value"] as number;
      else if (typeof r["cijfer"] === "number") value = r["cijfer"] as number;
      else if (typeof r["cijfer"] === "string")
        value = parseDutchGrade(r["cijfer"] as string);
      if (value == null) continue;
      const weight =
        typeof r["weight"] === "number"
          ? (r["weight"] as number)
          : typeof r["weging"] === "number"
            ? (r["weging"] as number)
            : 1;
      points.push({ value, weight });
    }
    const [tp, tw] = weightedSum(points);
    return { tp, tw, count: points.length, subjectName, allSubjects: [] };
  }

  const schoolyearId = intArg(args, "schoolyear_id", 0);
  const query = subjectName.trim().toLowerCase();
  if (!schoolyearId || !query) {
    throw new Error(
      "Geef `grades` (lijst van {value, weight}) óf `schoolyear_id` + `subject` op.",
    );
  }
  const data = (await get(
    ctx.be,
    ctx.tokens,
    `personen/${ctx.personId}/aanmeldingen/${schoolyearId}/cijfers/cijferoverzichtvooraanmelding?actievePerioden=false&alleenBerekendeKolommen=false&alleenPTAKolommen=false&peildatum=${peildatum}`,
  )) as Record<string, unknown>;
  const rawVakken =
    data["CijferVakken"] ??
    asRecord(data["CijferOverzicht"])?.["CijferVakken"] ??
    [];
  const vakken = Array.isArray(rawVakken) ? rawVakken : [];

  const vakName = (vak: unknown): string =>
    (asRecord(asRecord(vak)?.["Vak"])?.["Omschrijving"] as
      string | undefined) ?? "";
  const vakAbbr = (vak: unknown): string =>
    (asRecord(asRecord(vak)?.["Vak"])?.["Afkorting"] as string | undefined) ??
    "";

  const allSubjects: Array<[string, number]> = [];
  for (const vak of vakken) {
    const [tp, tw] = subjectTotals(vak);
    const name = vakName(vak);
    if (tw > 0) allSubjects.push([name, tp / tw]);
  }
  const found = vakken.find((vak) => {
    const name = vakName(vak).toLowerCase();
    const abbr = vakAbbr(vak).toLowerCase();
    return (
      name === query ||
      abbr === query ||
      (name !== "" && name.includes(query)) ||
      (query !== "" && query.includes(name))
    );
  });
  if (!found) {
    const known = vakken.map(vakName).filter(Boolean).join(", ");
    throw new Error(
      `Vak '${query}' niet gevonden in het cijferoverzicht. Bekende vakken: ${known}`,
    );
  }
  subjectName = vakName(found) || subjectName;
  const [tp, tw, count] = subjectTotals(found);
  return { tp, tw, count, subjectName, allSubjects };
}

function subjectTotals(vak: unknown): [number, number, number] {
  let tp = 0;
  let tw = 0;
  let count = 0;
  const cijfers = asRecord(vak)?.["Cijfers"];
  if (!Array.isArray(cijfers)) return [tp, tw, count];
  for (const c of cijfers) {
    const r = asRecord(c);
    if (!r) continue;
    const s = asStr(r["CijferStr"]) ?? "";
    if (!s) continue;
    if (r["TeltMee"] === false) continue;
    const val = parseDutchGrade(s);
    if (val == null) continue;
    const w = typeof r["Weging"] === "number" ? (r["Weging"] as number) : 1;
    tp += val * w;
    tw += w;
    count += 1;
  }
  return [tp, tw, count];
}

/** Resolve an indirection link to bytes via the server __resolve + proxy. */
async function resolveToBytes(
  ctx: WebToolContext,
  url: string,
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  let path = url.replace(/^\/+/, "").replace(/^api\//, "");
  const endpoint = ctx.tokens.apiEndpoint.replace(/\/$/, "");
  if (/^https?:\/\//.test(path)) {
    if (!path.startsWith(endpoint)) return null;
    path = path.slice(endpoint.length).replace(/^\/+/, "");
  }
  const sep = path.includes("?") ? "&" : "?";
  try {
    const resolved = await ctx.be.magister<{ location?: string }>(
      ctx.tokens,
      "GET",
      `${path}${sep}__resolve=1`,
    );
    if (!resolved?.location) return null;
    let loc = resolved.location;
    if (loc.startsWith(endpoint))
      loc = loc.slice(endpoint.length).replace(/^\/+/, "");
    else if (/^https?:\/\//.test(loc)) return null; // foreign target: don't proxy blindly
    const bytes = await ctx.be.magisterBytes?.(ctx.tokens, loc);
    if (!bytes) return null;
    return { bytes, contentType: "application/octet-stream" };
  } catch {
    return null;
  }
}

// ─── Phase 2: agenda windowing + pagination (mirrors Rust tools.rs) ─────────

/** Max agenda span per get_calendar_events call (clamped, never an error). */
export const CALENDAR_MAX_SPAN_DAYS = 62;
/** Default page size for range tools. */
export const CALENDAR_DEFAULT_LIMIT = 60;
/** Hard cap per page. */
export const CALENDAR_MAX_LIMIT = 200;

export interface CalendarRange {
  /** Requested range after default-window fill, before clamping. */
  start: string;
  end: string;
  /** Effective end after the 62-day clamp. */
  effectiveEnd: string;
  clamped: boolean;
  windowDefault: { start: string; end: string };
}

/**
 * Resolve a (possibly partial) model-supplied range to the effective fetch
 * range. Omitted sides fall back to the 3-week default window; spans over
 * 62 days are clamped, never rejected. Throws on malformed dates.
 */
export function resolveCalendarRange(
  startArg: string,
  endArg: string,
  today: string,
): CalendarRange {
  const win = getContextWindow(today);
  const start = startArg || win.start;
  const end = endArg || win.end;
  if (!isValidDateStr(start) || !isValidDateStr(end)) {
    throw new Error(
      `Ongeldige datum (verwacht yyyy-MM-dd): '${startArg}' t/m '${endArg}'. Gebruik de NOW-datum uit de systeemprompt.`,
    );
  }
  if (diffDays(start, end) < 0) {
    throw new Error(
      `Einddatum ${end} ligt voor startdatum ${start}. Wissel ze om.`,
    );
  }
  let effectiveEnd = end;
  let clamped = false;
  if (diffDays(start, end) > CALENDAR_MAX_SPAN_DAYS) {
    effectiveEnd = addDays(start, CALENDAR_MAX_SPAN_DAYS);
    clamped = true;
  }
  return { start, end, effectiveEnd, clamped, windowDefault: win };
}

export interface Page<T> {
  page: T[];
  truncated: boolean;
  nextOffset: number | null;
}

/** Slice a sorted list into a page; `nextOffset` continues the round-trip. */
export function paginateItems<T>(
  items: T[],
  offset: number,
  limit: number,
): Page<T> {
  const safeOffset = Number.isFinite(offset)
    ? Math.max(0, Math.trunc(offset))
    : 0;
  const safeLimit = Number.isFinite(limit)
    ? Math.min(CALENDAR_MAX_LIMIT, Math.max(1, Math.trunc(limit)))
    : CALENDAR_DEFAULT_LIMIT;
  const page = items.slice(safeOffset, safeOffset + safeLimit);
  const truncated = safeOffset + safeLimit < items.length;
  return {
    page,
    truncated,
    nextOffset: truncated ? safeOffset + safeLimit : null,
  };
}

/** Cut to 120 chars without splitting a surrogate pair. */
function cut120(s: string): string {
  if (Array.from(s).length <= 120) return s;
  return `${Array.from(s).slice(0, 120).join("")}…`;
}

/** Cut to 200 chars without splitting a surrogate pair. */
function cut200(s: string): string {
  if (Array.from(s).length <= 200) return s;
  return `${Array.from(s).slice(0, 200).join("")}…`;
}

/**
 * Slim one raw afspraak to the compact model shape. Nulls/empties are
 * dropped; teacher names stay redacted; the long homework text (`Inhoud`)
 * lives behind get_calendar_event_detail.
 */
function normalizeMagisterEventTime(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  return magisterTimeToAmsterdamIso(raw) ?? raw;
}

export function slimCalendarEvent(item: unknown): Record<string, unknown> {
  const r = asRecord(item) ?? {};
  const out: Record<string, unknown> = {};
  const set = (k: string, v: unknown): void => {
    if (v === null || v === undefined || v === "") return;
    out[k] = v;
  };
  set("id", r["Id"] ?? null);
  const start = normalizeMagisterEventTime(r["Start"]);
  const einde = normalizeMagisterEventTime(r["Einde"]);
  if (/^\d{4}-\d{2}-\d{2}/.test(start)) {
    const date = start.slice(0, 10);
    if (isValidDateStr(date)) set("date", date);
  }
  set("start", start || null);
  set("end", einde || null);
  const vakken = r["Vakken"];
  if (Array.isArray(vakken)) set("vak", asRecord(vakken[0])?.["Naam"] ?? null);
  const docenten = r["Docenten"];
  if (Array.isArray(docenten) && docenten.length > 0) {
    const naam = redactDocent(docenten[0])["naam"];
    set("docent", typeof naam === "string" && naam ? naam : null);
  }
  const lokalen = r["Lokalen"];
  if (Array.isArray(lokalen))
    set("lokaal", asRecord(lokalen[0])?.["Naam"] ?? null);
  const omschrijving =
    typeof r["Omschrijving"] === "string" ? (r["Omschrijving"] as string) : "";
  if (omschrijving.trim()) set("omschrijving", cut120(omschrijving));
  const inhoud = typeof r["Inhoud"] === "string" ? (r["Inhoud"] as string) : "";
  out["huiswerk"] = inhoud.trim().length > 0;
  set("type", r["Type"] ?? null);
  set("afgerond", r["Afgerond"] ?? null);
  // Test/toetsweek detection: InfoType 2-5 (Proefwerk, Tentamen, SO,
  // Mondeling) plus test signals in Opmerking/Aantekening (shared spec).
  const infoType =
    typeof r["InfoType"] === "number" ? (r["InfoType"] as number) : 0;
  const eventType = typeof r["Type"] === "number" ? (r["Type"] as number) : 0;
  const opmerkingRaw =
    typeof r["Opmerking"] === "string" ? (r["Opmerking"] as string) : null;
  const aantekeningRaw =
    typeof r["Aantekening"] === "string" ? (r["Aantekening"] as string) : null;
  const detection = detectTest({
    Type: eventType,
    InfoType: infoType,
    Opmerking: opmerkingRaw,
    Aantekening: aantekeningRaw,
  });
  out["is_test"] = detection.isTest;
  set("aantekening", r["Aantekening"] ?? null);
  if (opmerkingRaw?.trim()) set("opmerking", cut200(opmerkingRaw.trim()));
  if (detection.hint) set("test_hint", cut200(detection.hint));
  return out;
}

// ─── Personal calendar writes (M-3, mirrors Rust ai/tools.rs) ───────────────

export const CALENDAR_BULK_DELETE_MAX = 50;
export const CALENDAR_UNDO_LIMIT = 10;

interface CalendarSnapshot {
  id: number | null;
  rawStart: string;
  rawEinde: string;
  start: string;
  einde: string;
  duurtHeleDag: boolean;
  omschrijving: string;
  lokatie: string | null;
  inhoud: string | null;
}

interface WebCalendarUndoEntry {
  action: "delete" | "update";
  snapshots?: CalendarSnapshot[];
  id?: number;
  before?: Record<string, unknown>;
}

const calendarUndoStore = new Map<number, WebCalendarUndoEntry[]>();

/** Test hook: clear the in-memory calendar undo stack. */
export function __clearCalendarUndoForTests(personId?: number): void {
  if (personId === undefined) calendarUndoStore.clear();
  else calendarUndoStore.delete(personId);
}

function pushCalendarUndo(personId: number, entry: WebCalendarUndoEntry): void {
  const list = calendarUndoStore.get(personId) ?? [];
  list.push(entry);
  while (list.length > CALENDAR_UNDO_LIMIT) list.shift();
  calendarUndoStore.set(personId, list);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function argInt(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^-?\d+$/.test(v.trim()))
    return Number(v.trim());
  return null;
}

function calendarArgId(args: Record<string, unknown>): number | null {
  const id = argInt(args["id"]);
  return id !== null && id > 0 ? id : null;
}

function parseCalendarIds(args: Record<string, unknown>): number[] {
  const arr = args["ids"];
  if (!Array.isArray(arr)) {
    throw new Error("ids is verplicht (lijst van agenda-item ID's).");
  }
  if (arr.length === 0) {
    throw new Error("Geen geldige agenda-item ID's opgegeven.");
  }
  const out: number[] = [];
  for (const v of arr) {
    const id = argInt(v);
    if (id === null) {
      throw new Error("Ongeldige ID in ids (verwacht gehele getallen).");
    }
    if (id <= 0) throw new Error(`Ongeldig agenda-item ID: ${id}.`);
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > CALENDAR_BULK_DELETE_MAX) {
    throw new Error(
      `Te veel agenda-items in één keer (max ${CALENDAR_BULK_DELETE_MAX}).`,
    );
  }
  return out;
}

function confirmFlag(args: Record<string, unknown>): boolean {
  const v = args["confirm"];
  return v === true || (typeof v === "string" && v.toLowerCase() === "true");
}

function calendarSnapshotFromRaw(
  raw: Record<string, unknown>,
): CalendarSnapshot {
  const rawStart =
    typeof raw["Start"] === "string" ? (raw["Start"] as string) : "";
  const rawEinde =
    typeof raw["Einde"] === "string" ? (raw["Einde"] as string) : "";
  const optStr = (key: string): string | null => {
    const v = raw[key];
    return typeof v === "string" && v.trim() ? v.trim() : null;
  };
  const rawId = raw["Id"];
  return {
    id: typeof rawId === "number" ? rawId : null,
    rawStart,
    rawEinde,
    start: normalizeMagisterEventTime(rawStart),
    einde: normalizeMagisterEventTime(rawEinde),
    duurtHeleDag: raw["DuurtHeleDag"] === true,
    omschrijving:
      typeof raw["Omschrijving"] === "string"
        ? (raw["Omschrijving"] as string).trim()
        : "",
    lokatie: optStr("Lokatie"),
    inhoud: optStr("Inhoud"),
  };
}

function snapshotJson(s: CalendarSnapshot): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: s.id,
    start: s.start,
    einde: s.einde,
    duurt_hele_dag: s.duurtHeleDag,
    omschrijving: s.omschrijving,
  };
  if (s.lokatie) out["lokatie"] = s.lokatie;
  if (s.inhoud) out["inhoud"] = s.inhoud;
  return out;
}

function snapshotCreateBody(s: CalendarSnapshot): Record<string, unknown> {
  const body: Record<string, unknown> = {
    Start: s.rawStart.trim() ? s.rawStart : s.start,
    Einde: s.rawEinde.trim() ? s.rawEinde : s.einde,
    DuurtHeleDag: s.duurtHeleDag,
    Omschrijving: s.omschrijving,
    Type: 1,
    Status: 2,
    InfoType: s.inhoud ? 6 : 0,
  };
  if (s.lokatie) body["Lokatie"] = s.lokatie;
  if (s.inhoud) body["Inhoud"] = s.inhoud;
  return body;
}

function guardPersonalEventForWrite(
  raw: Record<string, unknown>,
  action: string,
): void {
  if (isHiddenSyncEvent(raw)) {
    throw new Error(
      "De verborgen synchronisatie-afspraak (Friday Sync) kan niet via de AI worden gewijzigd of verwijderd.",
    );
  }
  const eventType =
    typeof raw["Type"] === "number" ? (raw["Type"] as number) : 0;
  if (eventType !== 1) {
    const kind =
      eventType === 13
        ? "een les"
        : eventType === 2 || eventType === 3
          ? "een schoolafspraak"
          : "geen persoonlijke afspraak";
    throw new Error(
      `Alleen eigen persoonlijke agenda-afspraken (Type 1) kunnen worden ${action}; dit is ${kind} (Type ${eventType}). Lessen en schoolafspraken zijn niet bewerkbaar via de AI.`,
    );
  }
}

function normalizeCalendarUpdateArgs(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const id = calendarArgId(args);
  if (!id) throw new Error("Geef een geldig agenda-item ID op.");
  const patch: Record<string, unknown> = { id };
  let fields = 0;
  for (const key of ["start", "einde"]) {
    if (key in args && args[key] != null) {
      const s =
        typeof args[key] === "string" ? (args[key] as string).trim() : "";
      if (!s) throw new Error(`${key} mag niet leeg zijn.`);
      patch[key] = toAmsterdamIso(s);
      fields += 1;
    }
  }
  if ("omschrijving" in args && args["omschrijving"] != null) {
    const s =
      typeof args["omschrijving"] === "string"
        ? (args["omschrijving"] as string).trim()
        : "";
    if (!s) throw new Error("Omschrijving mag niet leeg zijn.");
    patch["omschrijving"] = s;
    fields += 1;
  }
  if ("lokatie" in args && args["lokatie"] != null) {
    const s =
      typeof args["lokatie"] === "string"
        ? (args["lokatie"] as string).trim()
        : "";
    patch["lokatie"] = s;
    fields += 1;
  }
  if ("inhoud" in args && args["inhoud"] != null) {
    const s =
      typeof args["inhoud"] === "string"
        ? (args["inhoud"] as string).trim()
        : "";
    patch["inhoud"] = s;
    fields += 1;
  }
  if ("duurt_hele_dag" in args && args["duurt_hele_dag"] != null) {
    if (typeof args["duurt_hele_dag"] !== "boolean") {
      throw new Error("duurt_hele_dag moet true of false zijn.");
    }
    patch["duurt_hele_dag"] = args["duurt_hele_dag"];
    fields += 1;
  }
  if (fields === 0) {
    throw new Error(
      "Geef minstens één veld op om te wijzigen (start, einde, omschrijving, lokatie, inhoud of duurt_hele_dag).",
    );
  }
  return patch;
}

function applyCalendarPatch(
  raw: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...raw };
  if (typeof patch["start"] === "string") obj["Start"] = patch["start"];
  if (typeof patch["einde"] === "string") obj["Einde"] = patch["einde"];
  if (typeof patch["omschrijving"] === "string") {
    obj["Omschrijving"] = patch["omschrijving"];
  }
  if (typeof patch["duurt_hele_dag"] === "boolean") {
    obj["DuurtHeleDag"] = patch["duurt_hele_dag"];
  }
  if (typeof patch["lokatie"] === "string") {
    const l = (patch["lokatie"] as string).trim();
    if (l) obj["Lokatie"] = l;
    else delete obj["Lokatie"];
  }
  if (typeof patch["inhoud"] === "string") {
    const i = (patch["inhoud"] as string).trim();
    if (i) {
      obj["Inhoud"] = i;
      obj["InfoType"] = 6;
    } else {
      delete obj["Inhoud"];
      obj["InfoType"] = 0;
    }
  } else {
    const inhoud =
      typeof obj["Inhoud"] === "string" ? (obj["Inhoud"] as string).trim() : "";
    if (
      inhoud &&
      (typeof obj["InfoType"] !== "number" || obj["InfoType"] === 0)
    ) {
      obj["InfoType"] = 6;
    }
  }
  const start = Date.parse(normalizeMagisterEventTime(obj["Start"]));
  const einde = Date.parse(normalizeMagisterEventTime(obj["Einde"]));
  if (!Number.isNaN(start) && !Number.isNaN(einde) && einde <= start) {
    throw new Error("Einde moet na start liggen.");
  }
  return obj;
}

async function fetchCalendarEventRaw(
  ctx: WebToolContext,
  id: number,
): Promise<Record<string, unknown>> {
  try {
    const data = await get(
      ctx.be,
      ctx.tokens,
      `personen/${ctx.personId}/afspraken/${id}`,
    );
    const r = asRecord(data);
    if (!r) throw new Error(`Agenda-item ${id} niet gevonden.`);
    return r;
  } catch (e) {
    const msg = errText(e);
    if (msg.includes(`Agenda-item ${id} niet gevonden`)) throw e;
    if (/404|not found/i.test(msg)) {
      throw new Error(`Agenda-item ${id} niet gevonden.`);
    }
    throw new Error(`Kon agenda-item ${id} niet ophalen: ${msg}`);
  }
}

async function collectCalendarDeleteTargets(
  ctx: WebToolContext,
  ids: number[],
): Promise<Array<{ id: number; snapshot: CalendarSnapshot }>> {
  const out: Array<{ id: number; snapshot: CalendarSnapshot }> = [];
  for (const id of ids) {
    const raw = await fetchCalendarEventRaw(ctx, id);
    try {
      guardPersonalEventForWrite(raw, "verwijderd");
    } catch (e) {
      throw new Error(`Agenda-item ${id}: ${errText(e)}`);
    }
    out.push({ id, snapshot: calendarSnapshotFromRaw(raw) });
  }
  return out;
}

async function webCalendarUpdateDirect(
  ctx: WebToolContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const patch = normalizeCalendarUpdateArgs(args);
  const id = patch["id"] as number;
  const raw = await fetchCalendarEventRaw(ctx, id);
  guardPersonalEventForWrite(raw, "gewijzigd");
  const updated = applyCalendarPatch(raw, patch);
  const before = calendarSnapshotFromRaw(raw);
  await ctx.be.magister(
    ctx.tokens,
    "PUT",
    `personen/${ctx.personId}/afspraken/${id}`,
    updated,
  );
  pushCalendarUndo(ctx.personId, { action: "update", id, before: raw });
  const after = calendarSnapshotFromRaw(updated);
  return {
    status: "gewijzigd",
    id,
    omschrijving: after.omschrijving,
    start: after.start,
    einde: after.einde,
    snapshot: snapshotJson(before),
  };
}

async function webCalendarDeleteDirect(
  ctx: WebToolContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = calendarArgId(args);
  if (!id) throw new Error("Geef een geldig agenda-item ID op.");
  const raw = await fetchCalendarEventRaw(ctx, id);
  guardPersonalEventForWrite(raw, "verwijderd");
  const snapshot = calendarSnapshotFromRaw(raw);
  await ctx.be.magister(
    ctx.tokens,
    "DELETE",
    `personen/${ctx.personId}/afspraken/${id}`,
  );
  pushCalendarUndo(ctx.personId, {
    action: "delete",
    snapshots: [snapshot],
  });
  return {
    status: "verwijderd",
    id,
    snapshot: snapshotJson(snapshot),
    message:
      "De afspraak is verwijderd. Gebruik undo_last_calendar_change om dit ongedaan te maken.",
  };
}

async function webCalendarBulkDeleteDirect(
  ctx: WebToolContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ids = parseCalendarIds(args);
  const confirm = confirmFlag(args);
  const targets = await collectCalendarDeleteTargets(ctx, ids);
  const events = targets.map((t) => snapshotJson(t.snapshot));
  if (!confirm) {
    return {
      status: "preview",
      count: events.length,
      events,
      requires_confirmation: true,
      message:
        "Er is nog niets verwijderd. Laat de gebruiker dit bevestigen en roep delete_calendar_events opnieuw aan met confirm=true.",
    };
  }
  const deleted: CalendarSnapshot[] = [];
  for (const t of targets) {
    try {
      await ctx.be.magister(
        ctx.tokens,
        "DELETE",
        `personen/${ctx.personId}/afspraken/${t.id}`,
      );
      deleted.push(t.snapshot);
    } catch (e) {
      if (deleted.length > 0) {
        pushCalendarUndo(ctx.personId, {
          action: "delete",
          snapshots: deleted,
        });
      }
      throw new Error(
        `Verwijderen gestopt bij agenda-item ${t.id} (${deleted.length} verwijderd): ${errText(e)}`,
      );
    }
  }
  pushCalendarUndo(ctx.personId, { action: "delete", snapshots: deleted });
  return {
    status: "verwijderd",
    count: deleted.length,
    snapshots: deleted.map(snapshotJson),
    message:
      "De afspraken zijn verwijderd. Gebruik undo_last_calendar_change om dit ongedaan te maken.",
  };
}

async function webCalendarUndoDirect(
  ctx: WebToolContext,
): Promise<Record<string, unknown>> {
  const list = calendarUndoStore.get(ctx.personId);
  const entry = list?.pop();
  if (!entry) throw new Error("Niets om ongedaan te maken.");
  if (entry.action === "delete") {
    const remaining = [...(entry.snapshots ?? [])];
    const recreated: Array<Record<string, unknown>> = [];
    while (remaining.length > 0) {
      const snap = remaining[0];
      try {
        await ctx.be.magister(
          ctx.tokens,
          "POST",
          `personen/${ctx.personId}/afspraken`,
          snapshotCreateBody(snap),
        );
        recreated.push(snapshotJson(snap));
        remaining.shift();
      } catch (e) {
        if (remaining.length > 0) {
          pushCalendarUndo(ctx.personId, {
            action: "delete",
            snapshots: remaining,
          });
        }
        throw new Error(`Ongedaan maken mislukt: ${errText(e)}`);
      }
    }
    return {
      status: "ongedaan_gemaakt",
      action: "delete",
      count: recreated.length,
      recreated,
      message:
        "De verwijderde afspraak is opnieuw aangemaakt met dezelfde gegevens.",
    };
  }
  const id = entry.id ?? 0;
  const current = await fetchCalendarEventRaw(ctx, id).catch((e) => {
    throw new Error(`Kon agenda-item ${id} niet ophalen: ${errText(e)}`);
  });
  guardPersonalEventForWrite(current, "gewijzigd");
  const before = entry.before ?? {};
  await ctx.be.magister(
    ctx.tokens,
    "PUT",
    `personen/${ctx.personId}/afspraken/${id}`,
    before,
  );
  const snapshot = calendarSnapshotFromRaw(before);
  return {
    status: "ongedaan_gemaakt",
    action: "update",
    id,
    omschrijving: snapshot.omschrijving,
    snapshot: snapshotJson(snapshot),
  };
}

function serverLimits(): Record<string, unknown> {
  return {
    max_body_bytes: 1024 * 1024,
    calendar_max_span_days: CALENDAR_MAX_SPAN_DAYS,
    default_limit: CALENDAR_DEFAULT_LIMIT,
    max_limit: CALENDAR_MAX_LIMIT,
    auth_fail_limit_per_min: 10,
    auth_block_secs: 60,
    max_concurrent_connections: 16,
    header_timeout_secs: 5,
  };
}

function personFromProfile(
  personId: number,
  profile: Record<string, unknown> | null,
): Record<string, unknown> {
  let name: string | null = null;
  if (profile) {
    const first = String(
      profile["Roepnaam"] ?? profile["Voorletter"] ?? "",
    ).trim();
    const last = String(
      profile["Achternaam"] ?? profile["OfficieleAchternaam"] ?? "",
    ).trim();
    const full = `${first} ${last}`.trim();
    name = full || null;
  }
  let cls: string | null = null;
  if (profile) {
    const g = profile["Groep"];
    if (typeof g === "string" && g.trim()) cls = g.trim();
    else if (g && typeof g === "object" && !Array.isArray(g)) {
      const gr = g as Record<string, unknown>;
      const val = gr["Naam"] ?? gr["Omschrijving"];
      if (typeof val === "string" && val.trim()) cls = val.trim();
    }
  }
  return { id: personId, name, class: cls };
}

function pickCurrentSchoolyear(data: unknown, today: string): unknown {
  const arr = Array.isArray(data)
    ? data
    : (() => {
        const r = asRecord(data);
        if (!r) return null;
        if (Array.isArray(r["Items"])) return r["Items"] as unknown[];
        if (Array.isArray(r["items"])) return r["items"] as unknown[];
        return null;
      })();
  if (!arr || arr.length === 0) return null;
  const fields = (
    item: unknown,
  ): {
    id: unknown;
    naam: unknown;
    van: unknown;
    tot: unknown;
    actief: boolean | null;
  } => {
    const r = asRecord(item) ?? {};
    const studie = asRecord(r["Studie"] ?? r["studie"]);
    const id = r["Id"] ?? r["id"] ?? null;
    const naam =
      r["Naam"] ??
      r["naam"] ??
      studie?.["Code"] ??
      studie?.["Omschrijving"] ??
      null;
    const van = r["Van"] ?? r["van"] ?? r["Begin"] ?? r["begin"] ?? null;
    const tot = r["Tot"] ?? r["tot"] ?? r["Einde"] ?? r["einde"] ?? null;
    const actiefRaw = r["IsActief"] ?? r["is_actief"];
    const actief = typeof actiefRaw === "boolean" ? actiefRaw : null;
    return { id, naam, van, tot, actief };
  };
  const isCurrent = (item: unknown): boolean => {
    const f = fields(item);
    if (f.actief === true) return true;
    const van = typeof f.van === "string" ? f.van.slice(0, 10) : "";
    const tot = typeof f.tot === "string" ? f.tot.slice(0, 10) : "";
    return !!van && !!tot && van <= today && today <= tot;
  };
  const pick = arr.find(isCurrent) ?? arr[0];
  const f = fields(pick);
  return { id: f.id, naam: f.naam, van: f.van, tot: f.tot };
}

// ─── M-4 completeness, search and convenience helpers ───────────────────────

const SEARCH_STOPWORDS = new Set([
  "de",
  "het",
  "een",
  "en",
  "van",
  "op",
  "in",
  "is",
  "dat",
  "die",
  "voor",
  "met",
  "mijn",
  "wat",
  "waar",
  "wanneer",
  "hoe",
  "ik",
  "je",
  "te",
  "er",
  "zijn",
  "niet",
  "maar",
  "of",
  "aan",
  "als",
  "bij",
  "om",
  "uit",
  "heeft",
  "heb",
  "was",
  "worden",
  "dit",
  "deze",
  "naar",
  "over",
  "nog",
  "wel",
  "geen",
  "kan",
  "moet",
  "wie",
  "welk",
  "welke",
  "the",
  "a",
  "an",
  "to",
  "on",
  "for",
  "and",
  "or",
  "are",
  "were",
]);

/** Lowercase + strip diacritics (search normalisation). */
export function foldSearchText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function searchTokens(query: string): string[] {
  return foldSearchText(query)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0 && !SEARCH_STOPWORDS.has(t));
}

function withinOneEdit(a: string, b: string): boolean {
  const ac = Array.from(a);
  const bc = Array.from(b);
  if (Math.abs(ac.length - bc.length) > 1) return false;
  if (ac.length === bc.length) {
    const diffs: number[] = [];
    for (let i = 0; i < ac.length; i++) if (ac[i] !== bc[i]) diffs.push(i);
    if (diffs.length <= 1) return true;
    if (diffs.length === 2 && diffs[1] === diffs[0] + 1) {
      const i = diffs[0];
      return ac[i] === bc[i + 1] && ac[i + 1] === bc[i];
    }
    return false;
  }
  const [short, long] = ac.length < bc.length ? [ac, bc] : [bc, ac];
  let i = 0;
  let j = 0;
  let skipped = 0;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i += 1;
      j += 1;
    } else {
      skipped += 1;
      if (skipped > 1) return false;
      j += 1;
    }
  }
  return true;
}

function wordMatchQuality(token: string, folded: string): number | null {
  const words = folded.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length === 0) return null;
  if (words.some((w) => w === token)) return 1.0;
  if (words.some((w) => w.startsWith(token) && w.length > token.length))
    return 0.8;
  if (folded.includes(token)) return 0.6;
  if (
    Array.from(token).length >= 5 &&
    words.some((w) => withinOneEdit(token, w))
  )
    return 0.5;
  return null;
}

/** exact word (1.0) > prefix (0.8) > substring (0.6) > one typo (0.5). */
export function scoreSearchDocument(
  query: string,
  text: string,
): number | null {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return query.trim() === "" ? 1.0 : null;
  const folded = foldSearchText(text);
  let sum = 0;
  for (const token of tokens) {
    const q = wordMatchQuality(token, folded);
    if (q == null) return null;
    sum += q;
  }
  return Math.round((sum / tokens.length) * 1000) / 1000;
}

export function makeSearchSnippet(text: string, query: string): string {
  const clean = text.split(/\s+/).filter(Boolean).join(" ");
  if (!clean) return "";
  const orig = Array.from(clean);
  if (orig.length <= 160) return clean;
  const foldedChars = Array.from(foldSearchText(clean));
  let pos: number | null = null;
  for (const token of searchTokens(query)) {
    const tc = Array.from(token);
    if (tc.length === 0 || tc.length > foldedChars.length) continue;
    for (let i = 0; i <= foldedChars.length - tc.length; i++) {
      let match = true;
      for (let k = 0; k < tc.length; k++) {
        if (foldedChars[i + k] !== tc[k]) {
          match = false;
          break;
        }
      }
      if (match) {
        pos = pos == null ? i : Math.min(pos, i);
        break;
      }
    }
  }
  const start = pos == null ? 0 : Math.max(0, pos - 50);
  const end = Math.min(orig.length, start + 160);
  return `${start > 0 ? "…" : ""}${orig.slice(start, end).join("")}${end < orig.length ? "…" : ""}`;
}

function datePrefix(s: unknown): string {
  if (typeof s !== "string") return "";
  const d = s.slice(0, 10);
  return isValidDateStr(d) ? d : "";
}

function schoolyearNormalize(
  item: unknown,
  today: string,
): Record<string, unknown> {
  const r = asRecord(item) ?? {};
  const studie = asRecord(r["Studie"] ?? r["studie"]);
  const start = datePrefix(r["Begin"] ?? r["begin"] ?? r["Van"] ?? r["van"]);
  const einde = datePrefix(r["Einde"] ?? r["einde"] ?? r["Tot"] ?? r["tot"]);
  const actiefRaw = r["IsActief"] ?? r["is_actief"];
  const actief = typeof actiefRaw === "boolean" ? actiefRaw : null;
  const isCurrent =
    actief === true || (!!start && !!einde && start <= today && today <= einde);
  return {
    id: r["Id"] ?? r["id"] ?? null,
    naam:
      r["Naam"] ??
      r["naam"] ??
      studie?.["Code"] ??
      studie?.["Omschrijving"] ??
      null,
    start: start || null,
    einde: einde || null,
    is_current: isCurrent,
  };
}

async function fetchSchoolyearsNormalized(
  ctx: WebToolContext,
  startArg = "",
  endArg = "",
): Promise<Record<string, unknown>[]> {
  const today = todayAmsterdam();
  const start = isValidDateStr(startArg) ? startArg : "2013-01-01";
  const end = isValidDateStr(endArg) ? endArg : today;
  const data = await get(
    ctx.be,
    ctx.tokens,
    `leerlingen/${ctx.personId}/aanmeldingen?begin=${start}&einde=${end}`,
  );
  return itemsOf(data).map((item) => schoolyearNormalize(item, today));
}

async function resolveSchoolyearRange(
  ctx: WebToolContext,
  schoolyearId: number,
): Promise<{
  start: string;
  end: string;
  year: Record<string, unknown>;
} | null> {
  const list = await fetchSchoolyearsNormalized(ctx);
  const found = list.find((y) => Number(y["id"]) === schoolyearId);
  if (!found) return null;
  const start = typeof found["start"] === "string" ? found["start"] : "";
  const end = typeof found["einde"] === "string" ? found["einde"] : "";
  if (!start || !end) return null;
  return { start, end, year: found };
}

function schoolyearUnavailableHint(): string {
  return "Dit schooljaar is niet beschikbaar bij jouw school.";
}

function chunkDateRanges(start: string, end: string): Array<[string, string]> {
  if (!isValidDateStr(start) || !isValidDateStr(end)) {
    throw new Error(
      `Ongeldige datum (verwacht yyyy-MM-dd): '${start}' t/m '${end}'.`,
    );
  }
  if (end < start) {
    throw new Error(
      `Einddatum ${end} ligt voor startdatum ${start}. Wissel ze om.`,
    );
  }
  const out: Array<[string, string]> = [];
  let cur = start;
  for (;;) {
    const maxEnd = addDays(cur, CALENDAR_MAX_SPAN_DAYS);
    const chunkEnd = maxEnd > end ? end : maxEnd;
    out.push([cur, chunkEnd]);
    if (chunkEnd === end) break;
    cur = addDays(chunkEnd, 1);
  }
  return out;
}

interface CalendarFetchResult {
  items: Record<string, unknown>[];
  chunks: number;
  errors: string[];
}

const calendarChunkCaches = new WeakMap<
  object,
  Map<string, { at: number; items: Record<string, unknown>[] }>
>();
const CALENDAR_CACHE_TTL_MS = 300_000;

function calendarCacheFor(
  be: object,
): Map<string, { at: number; items: Record<string, unknown>[] }> {
  let cache = calendarChunkCaches.get(be);
  if (!cache) {
    cache = new Map();
    calendarChunkCaches.set(be, cache);
  }
  return cache;
}

async function fetchCalendarChunks(
  ctx: WebToolContext,
  start: string,
  end: string,
): Promise<CalendarFetchResult> {
  const chunks = chunkDateRanges(start, end);
  const items: Record<string, unknown>[] = [];
  const errors: string[] = [];
  const cache = calendarCacheFor(ctx.be);
  for (let bi = 0; bi < chunks.length; bi += 3) {
    const batch = chunks.slice(bi, bi + 3);
    const results = await Promise.all(
      batch.map(async ([cs, ce]) => {
        const key = `${ctx.personId}:${cs}:${ce}`;
        const cached = cache.get(key);
        if (cached && Date.now() - cached.at < CALENDAR_CACHE_TTL_MS) {
          return { ok: true as const, items: cached.items };
        }
        try {
          const data = await get(
            ctx.be,
            ctx.tokens,
            `personen/${ctx.personId}/afspraken?tot=${ce}&van=${cs}`,
          );
          const fetched = itemsOf(data)
            .filter((item) => !isHiddenSync(item))
            .map((item) => asRecord(item) ?? {});
          cache.set(key, { at: Date.now(), items: fetched });
          return { ok: true as const, items: fetched };
        } catch (e) {
          return { ok: false as const, error: `${cs}..${ce}: ${errText(e)}` };
        }
      }),
    );
    for (const r of results) {
      if (r.ok) items.push(...r.items);
      else errors.push(r.error);
    }
    if (bi + 3 < chunks.length) {
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  }
  const seen = new Set<unknown>();
  const deduped = items.filter((item) => {
    const id = item["Id"];
    if (id == null) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { items: deduped, chunks: chunks.length, errors };
}

function rawCalendarFields(raw: Record<string, unknown>): {
  vak: string;
  lokaal: string;
  docentRaw: string;
  docentRedacted: string;
} {
  const vakken = Array.isArray(raw["Vakken"]) ? raw["Vakken"] : [];
  const firstVak = asRecord(vakken[0]);
  const lokalen = Array.isArray(raw["Lokalen"]) ? raw["Lokalen"] : [];
  const firstLokaal = asRecord(lokalen[0]);
  const docenten = Array.isArray(raw["Docenten"]) ? raw["Docenten"] : [];
  const vak = asStr(firstVak?.["Naam"]) ?? "";
  const lokaal = asStr(firstLokaal?.["Naam"]) ?? asStr(raw["Lokatie"]) ?? "";
  const docentRaw = docenten
    .map((d) => asStr(asRecord(d)?.["Naam"]) ?? "")
    .filter(Boolean)
    .join(", ");
  const firstDoc = asRecord(docenten[0]);
  const docentRedacted = firstDoc
    ? (asStr(redactDocent(firstDoc)["naam"]) ?? "")
    : "";
  return { vak, lokaal, docentRaw, docentRedacted };
}

function rawCalendarDoc(raw: Record<string, unknown>): string {
  const f = rawCalendarFields(raw);
  return [
    asStr(raw["Omschrijving"]) ?? "",
    asStr(raw["Inhoud"]) ?? "",
    asStr(raw["Opmerking"]) ?? "",
    asStr(raw["Aantekening"]) ?? "",
    f.vak,
    f.lokaal,
    f.docentRedacted,
  ]
    .filter((s) => s.trim().length > 0)
    .join(" ");
}

function rawCalendarDate(raw: Record<string, unknown>): string {
  const start = asStr(raw["Start"]) ?? "";
  const iso = normalizeMagisterEventTime(start);
  return datePrefix(iso);
}

function gradeIdOf(item: Record<string, unknown>): number | null {
  for (const key of ["CijferId", "cijfer_id", "CijferID", "id", "Id"]) {
    const v = item[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && /^\d+$/.test(v.trim()))
      return Number(v.trim());
  }
  return null;
}

function simplifyGradeItem(
  item: Record<string, unknown>,
  vakOverride?: string,
): Record<string, unknown> {
  const vakObj = asRecord(item["Vak"]);
  const kolom = asRecord(item["CijferKolom"]);
  const dv = item["Docent"];
  let docent: unknown = null;
  if (typeof dv === "string") docent = redactTeacherNameStr(dv);
  else if (asRecord(dv)) docent = redactDocent(dv)["naam"] ?? null;
  return {
    id: gradeIdOf(item),
    vak:
      (vakOverride && vakOverride.trim() ? vakOverride : null) ??
      asStr(vakObj?.["Omschrijving"]) ??
      asStr(vakObj?.["Afkorting"]) ??
      (typeof item["Vak"] === "string" ? (item["Vak"] as string) : null),
    cijfer: item["CijferStr"] ?? null,
    datum: item["DatumIngevoerd"] ?? null,
    weging:
      item["Weging"] ??
      (kolom && typeof kolom === "object" ? kolom["Weging"] : null) ??
      null,
    docent,
    titel:
      kolom?.["Titel"] ??
      kolom?.["KolomNaam"] ??
      kolom?.["KolomOmschrijving"] ??
      null,
    telt_mee: item["TeltMee"] ?? null,
  };
}

function openedGradeIds(ctx: WebToolContext): Set<number> {
  if (ctx.openedGradeIds) {
    return new Set(ctx.openedGradeIds.filter((n) => Number.isFinite(n)));
  }
  const out = new Set<number>();
  try {
    if (typeof localStorage === "undefined") return out;
    const raw = localStorage.getItem("friday_grade_reveal_v2");
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    if (Array.isArray(parsed?.["opened"])) {
      for (const id of parsed["opened"] as unknown[]) {
        if (typeof id === "number" && Number.isFinite(id)) out.add(id);
      }
      return out;
    }
    const legacyRaw = localStorage.getItem("friday_grade_reveal");
    const legacy = legacyRaw
      ? (JSON.parse(legacyRaw) as Record<string, unknown>)
      : null;
    if (Array.isArray(legacy?.["opened"])) {
      for (const id of legacy["opened"] as unknown[]) {
        if (typeof id === "number" && Number.isFinite(id)) out.add(id);
      }
    }
  } catch {
    /* corrupt state: fail closed (empty set) */
  }
  return out;
}

function filterGradeItems(
  ctx: WebToolContext,
  items: Record<string, unknown>[],
): { kept: Record<string, unknown>[]; dropped: number } {
  const opened = openedGradeIds(ctx);
  const kept = items.filter((item) => {
    const id = gradeIdOf(item);
    return id != null && opened.has(id);
  });
  return { kept, dropped: items.length - kept.length };
}

async function fetchLatestGrades(
  ctx: WebToolContext,
  top: number,
  skip: number,
): Promise<Record<string, unknown>[]> {
  const data = await get(
    ctx.be,
    ctx.tokens,
    `personen/${ctx.personId}/cijfers/laatste?top=${top}&skip=${skip}`,
  );
  return itemsOf(data).map((item) => simplifyGradeItem(asRecord(item) ?? {}));
}

async function fetchGradesForSchoolyear(
  ctx: WebToolContext,
  schoolyearId: number,
  peildatum: string,
): Promise<Record<string, unknown>[]> {
  const data = (await get(
    ctx.be,
    ctx.tokens,
    `personen/${ctx.personId}/aanmeldingen/${schoolyearId}/cijfers/cijferoverzichtvooraanmelding?actievePerioden=false&alleenBerekendeKolommen=false&alleenPTAKolommen=false&peildatum=${peildatum}`,
  )) as Record<string, unknown>;
  const vakken =
    data["CijferVakken"] ??
    asRecord(data["CijferOverzicht"])?.["CijferVakken"] ??
    [];
  const out: Record<string, unknown>[] = [];
  if (Array.isArray(vakken) && vakken.length > 0) {
    for (const vakRaw of vakken) {
      const vak = asRecord(vakRaw) ?? {};
      const vv = asRecord(vak["Vak"]) ?? {};
      const naam = asStr(vv["Omschrijving"]) ?? asStr(vv["Afkorting"]) ?? "";
      const cijfers = Array.isArray(vak["Cijfers"]) ? vak["Cijfers"] : [];
      for (const c of cijfers) {
        out.push(simplifyGradeItem(asRecord(c) ?? {}, naam));
      }
    }
  } else {
    for (const item of itemsOf(data)) {
      out.push(simplifyGradeItem(asRecord(item) ?? {}));
    }
  }
  return out;
}

function simplifyAssignment(
  item: Record<string, unknown>,
): Record<string, unknown> {
  const bijlagen = Array.isArray(item["Bijlagen"])
    ? (item["Bijlagen"] as unknown[])
        .map((a) => asStr(asRecord(a)?.["Naam"]))
        .filter((n): n is string => !!n)
    : [];
  return {
    id: item["Id"] ?? null,
    titel: item["Titel"] ?? null,
    vak: item["Vak"] ?? null,
    inleveren_voor: item["InleverenVoor"] ?? null,
    ingeleverd_op: item["IngeleverdOp"] ?? null,
    afgesloten: item["Afgesloten"] ?? null,
    omschrijving: item["Omschrijving"] ?? null,
    type: item["Type"] ?? null,
    bijlagen,
  };
}

async function fetchAssignmentsRange(
  ctx: WebToolContext,
  start: string,
  end: string,
): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  const seen = new Set<number>();
  for (let page = 0; page < 40; page++) {
    const data = await get(
      ctx.be,
      ctx.tokens,
      `personen/${ctx.personId}/opdrachten?startdatum=${datePrefix(start)}&einddatum=${datePrefix(end)}&top=50&skip=${page * 50}`,
    );
    const rawItems = itemsOf(data);
    let added = 0;
    for (const raw of rawItems) {
      const r = asRecord(raw) ?? {};
      const id = typeof r["Id"] === "number" ? (r["Id"] as number) : null;
      if (id == null || !seen.has(id)) {
        if (id != null) seen.add(id);
        all.push(simplifyAssignment(r));
        added += 1;
      }
    }
    if (rawItems.length < 50 || added === 0) break;
  }
  return all;
}

async function fetchMessagesForSearch(
  ctx: WebToolContext,
  folderArg: string | undefined,
  top: number,
  trefwoorden: string | undefined,
): Promise<{ items: Record<string, unknown>[]; folder: string }> {
  const foldersData = await get(ctx.be, ctx.tokens, "berichten/mappen/alle");
  const folders = itemsOf(foldersData).map((f) => asRecord(f) ?? {});
  if (folders.length === 0) throw new Error("Geen mappen gevonden.");
  const wanted = (folderArg ?? "").trim();
  const folder =
    (wanted
      ? folders.find(
          (f) =>
            (asStr(f["Naam"]) ?? asStr(f["naam"]) ?? "").toLowerCase() ===
            wanted.toLowerCase(),
        )
      : null) ?? folders[0];
  const folderName = asStr(folder["Naam"]) ?? asStr(folder["naam"]) ?? "";
  const links = Array.isArray(folder["Links"]) ? folder["Links"] : [];
  const firstLink = asRecord(links[0]);
  let link =
    asStr(firstLink?.["Href"]) ??
    asStr(firstLink?.["href"]) ??
    asStr(asRecord(asRecord(folder["links"])?.["berichten"])?.["href"]) ??
    asStr(asRecord(asRecord(folder["Links"])?.["berichten"])?.["href"]) ??
    "";
  if (!link) {
    const fid = Number(folder["Id"] ?? folder["id"] ?? 0);
    if (fid) link = `berichten/mappen/${fid}/berichten`;
  }
  if (!link) throw new Error("Geen berichtenlink gevonden.");
  link = link.replace(/^\/api\//, "").replace(/^\//, "");
  let path = `${link}/berichten?top=${top}&skip=0`;
  if (trefwoorden && trefwoorden.trim()) {
    path += `&trefwoorden=${encodeURIComponent(trefwoorden.trim())}`;
  }
  const msgs = await get(ctx.be, ctx.tokens, path);
  const items = itemsOf(msgs).map((raw) => {
    const r = asRecord(raw) ?? {};
    const afz = asRecord(r["Afzender"] ?? r["afzender"]);
    return {
      id: r["Id"] ?? r["id"] ?? null,
      onderwerp: r["Onderwerp"] ?? r["onderwerp"] ?? null,
      afzender: afz?.["Naam"] ?? afz?.["naam"] ?? null,
      datum:
        r["DatumVerzonden"] ?? r["verzondenOp"] ?? r["VerzondenOp"] ?? null,
      gelezen: r["IsGelezen"] ?? r["isGelezen"] ?? null,
      prioriteit: r["Prioriteit"] ?? r["heeftPrioriteit"] ?? null,
    };
  });
  return { items, folder: folderName };
}

function pushSearchHit(
  hits: Array<Record<string, unknown>>,
  kind: string,
  id: unknown,
  date: string,
  title: string,
  snippet: string,
  score: number,
): void {
  hits.push({
    kind,
    id: id ?? null,
    date: date || null,
    title,
    snippet,
    score: Math.round(score * 1000) / 1000,
  });
}

function paginateHits(
  hits: Array<Record<string, unknown>>,
  offset: number,
  limit: number,
): {
  page: Array<Record<string, unknown>>;
  total: number;
  truncated: boolean;
  nextOffset: number | null;
} {
  hits.sort((a, b) => {
    const sa = Number(a["score"] ?? 0);
    const sb = Number(b["score"] ?? 0);
    if (sb !== sa) return sb - sa;
    return String(b["date"] ?? "").localeCompare(String(a["date"] ?? ""));
  });
  const total = hits.length;
  const lim = Math.max(1, Math.min(100, limit));
  const page = hits.slice(offset, offset + lim);
  const truncated = offset + page.length < total;
  return {
    page,
    total,
    truncated,
    nextOffset: truncated ? offset + page.length : null,
  };
}

function teacherAliasesFromLocalStorage(): Record<string, string> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem("user_settings");
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    const aliases = parsed?.["teacherAliases"];
    if (!aliases || typeof aliases !== "object" || Array.isArray(aliases))
      return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(aliases as Record<string, unknown>)) {
      const key = teacherKey(k);
      if (typeof v === "string" && v.trim() && key) out[key] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function teacherKey(name: string): string {
  return name
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

async function fetchTeachersWeb(
  ctx: WebToolContext,
): Promise<Array<Record<string, unknown>>> {
  const today = todayAmsterdam();
  const win = getContextWindow(today);
  const cal = await fetchCalendarChunks(ctx, win.start, win.end);
  const aliases = teacherAliasesFromLocalStorage();
  const seen = new Map<string, Record<string, unknown>>();
  const add = (d: Record<string, unknown>) => {
    const rawName = asStr(d["Naam"]) ?? "";
    const redacted = redactDocent(d);
    const code = asStr(redacted["code"]);
    const alias = aliases[teacherKey(rawName)];
    const naam = alias ?? asStr(redacted["naam"]) ?? "";
    if (!naam) return;
    const id = d["Id"] ?? null;
    const key =
      id != null ? `id:${String(id)}` : `naam:${foldSearchText(naam)}`;
    if (!seen.has(key)) {
      seen.set(key, { id, naam, code: code ?? null, editable: !!alias });
    }
  };
  for (const ev of cal.items) {
    if (Array.isArray(ev["Docenten"])) {
      for (const d of ev["Docenten"] as unknown[]) {
        const rec = asRecord(d);
        if (rec) add(rec);
      }
    }
  }
  try {
    const data = await get(
      ctx.be,
      ctx.tokens,
      `personen/${ctx.personId}/opdrachten?startdatum=${win.start}&einddatum=${win.end}&top=50&skip=0`,
    );
    for (const item of itemsOf(data)) {
      const r = asRecord(item) ?? {};
      if (Array.isArray(r["Docenten"])) {
        for (const d of r["Docenten"] as unknown[]) {
          const rec = asRecord(d);
          if (rec) add(rec);
        }
      }
    }
  } catch {
    /* partial result is fine */
  }
  return Array.from(seen.values()).sort((a, b) =>
    String(a["naam"] ?? "").localeCompare(String(b["naam"] ?? ""), "nl", {
      sensitivity: "base",
    }),
  );
}

function notesSnapshotDate(snapshot: Record<string, unknown>): string {
  return datePrefix(snapshot["updated_at"]);
}

function slotIso(s: Record<string, unknown>): Record<string, unknown> {
  const start = asStr(s["start"]) ?? "";
  const end = asStr(s["end"]) ?? "";
  return {
    start: start ? toAmsterdamIso(start) : null,
    end: end ? toAmsterdamIso(end) : null,
    minutes: s["minutes"] ?? null,
    date: s["date"] ?? datePrefix(start),
  };
}

async function daySlotsWeb(
  ctx: WebToolContext,
  date: string,
  lessons: PlanLesson[],
  checked: boolean,
): Promise<Array<Record<string, unknown>>> {
  try {
    const result = await getFreeSlots(date, date, 0, lessons, checked);
    return result.slots.map((s) =>
      slotIso(s as unknown as Record<string, unknown>),
    );
  } catch {
    return [];
  }
}

/** Main dispatch — mirrors Rust `execute_tool` arm for arm. */
export async function executeWebTool(
  ctx: WebToolContext,
  toolName: string,
  rawArgs: unknown,
): Promise<WebToolResult> {
  // Some providers send arguments as a JSON string; a model can send junk.
  // Never throw on it (plan item 2).
  let parsed: unknown = rawArgs;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return fail(
        toolName,
        "Ongeldige argumenten: geen geldige JSON, probeer opnieuw.",
      );
    }
  }
  const args = (asRecord(parsed) ?? {}) as Record<string, unknown>;
  const pid = ctx.personId;
  try {
    switch (toolName) {
      case "get_calendar_events": {
        const startArg = strArg(args, "start").slice(0, 10);
        const endArg = strArg(args, "end").slice(0, 10);
        const offset = intArg(args, "offset", 0);
        const limit = intArg(args, "limit", CALENDAR_DEFAULT_LIMIT);
        const schoolyearId = intArg(args, "schoolyear_id", 0);
        const today = todayAmsterdam();
        const win = getContextWindow(today);
        let fetchStart: string;
        let fetchEnd: string;
        let requested: Record<string, unknown>;
        let clamped = false;
        let schoolyearUsed: number | null = null;
        if (schoolyearId) {
          const resolved = await resolveSchoolyearRange(ctx, schoolyearId);
          if (!resolved) {
            return ok(toolName, {
              items: [],
              count: 0,
              days: [],
              meta: {
                requested: null,
                effective: null,
                clamped: false,
                returned: 0,
                total: 0,
                truncated: false,
                next_offset: null,
                window_default: win,
                schoolyear_id: schoolyearId,
              },
              hint: `${schoolyearUnavailableHint()} Probeer een ander schooljaar.`,
            });
          }
          fetchStart = resolved.start;
          fetchEnd = resolved.end;
          requested = { start: resolved.start, end: resolved.end };
          schoolyearUsed = schoolyearId;
        } else {
          let range: CalendarRange;
          try {
            range = resolveCalendarRange(startArg, endArg, today);
          } catch (e) {
            return fail(toolName, e);
          }
          fetchStart = range.start;
          fetchEnd = range.effectiveEnd;
          requested = { start: range.start, end: range.end };
          clamped = range.clamped;
        }
        let fetch: CalendarFetchResult;
        try {
          fetch = await fetchCalendarChunks(ctx, fetchStart, fetchEnd);
        } catch (e) {
          return fail(toolName, e);
        }
        const sorted = fetch.items.map(slimCalendarEvent).sort((a, b) => {
          const sa = String(a["start"] ?? "");
          const sb = String(b["start"] ?? "");
          return sa < sb ? -1 : sa > sb ? 1 : 0;
        });
        const { page, truncated, nextOffset } = paginateItems(
          sorted,
          offset,
          limit,
        );
        const days: Array<{ date: string; count: number }> = [];
        for (const item of page) {
          const d = item["date"];
          if (typeof d !== "string") continue;
          const last = days[days.length - 1];
          if (last && last.date === d) last.count += 1;
          else days.push({ date: d, count: 1 });
        }
        const meta: Record<string, unknown> = {
          requested,
          effective: { start: fetchStart, end: fetchEnd },
          clamped,
          returned: page.length,
          total: sorted.length,
          truncated,
          next_offset: nextOffset,
          window_default: win,
          chunks: fetch.chunks,
        };
        if (schoolyearUsed != null) meta["schoolyear_id"] = schoolyearUsed;
        if (fetch.errors.length > 0) meta["chunk_errors"] = fetch.errors;
        const out: Record<string, unknown> = {
          items: page,
          count: page.length,
          days,
          meta,
        };
        if (page.length === 0) {
          out["hint"] =
            schoolyearUsed != null
              ? "Geen agenda-items in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar."
              : "Geen agenda-items gevonden; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "get_calendar_event_detail": {
        const id = intArg(args, "id", 0);
        if (!id) return fail(toolName, "Geen geldig agenda-item ID opgegeven.");
        const dateArg = strArg(args, "date").slice(0, 10) || todayAmsterdam();
        if (!isValidDateStr(dateArg)) {
          return fail(
            toolName,
            `Ongeldige datum '${dateArg}' (verwacht yyyy-MM-dd).`,
          );
        }
        const data = await get(
          ctx.be,
          ctx.tokens,
          `personen/${pid}/afspraken?tot=${dateArg}&van=${dateArg}`,
        );
        const found = itemsOf(data).find(
          (item) => !isHiddenSync(item) && (asRecord(item) ?? {})["Id"] === id,
        );
        if (!found) {
          return fail(
            toolName,
            `Agenda-item ${id} niet gevonden op ${dateArg}. Roep get_calendar_events aan voor het juiste bereik en probeer opnieuw.`,
          );
        }
        const r = asRecord(found) ?? {};
        const docenten = r["Docenten"];
        const inhoud =
          typeof r["Inhoud"] === "string" ? (r["Inhoud"] as string) : "";
        const startNorm = normalizeMagisterEventTime(r["Start"]) || null;
        const endNorm = normalizeMagisterEventTime(r["Einde"]) || null;
        const startDate = startNorm?.slice(0, 10);
        return ok(toolName, {
          id: r["Id"] ?? null,
          date: startDate && isValidDateStr(startDate) ? startDate : dateArg,
          start: startNorm,
          end: endNorm,
          vak: Array.isArray(r["Vakken"])
            ? (asRecord(r["Vakken"][0])?.["Naam"] ?? null)
            : null,
          docent: Array.isArray(docenten) ? redactDocentenArray(docenten) : [],
          lokaal: Array.isArray(r["Lokalen"])
            ? (asRecord(r["Lokalen"][0])?.["Naam"] ?? null)
            : null,
          lesuur: r["LesuurVan"] ?? null,
          omschrijving: r["Omschrijving"] ?? null,
          inhoud: inhoud || null,
          huiswerk: inhoud.trim().length > 0,
          aantekening: r["Aantekening"] ?? null,
          opmerking: r["Opmerking"] ?? null,
          afgerond: r["Afgerond"] ?? null,
          type: r["Type"] ?? null,
          status: r["Status"] ?? null,
        });
      }

      case "get_grades": {
        const top = Math.max(1, Math.min(100, intArg(args, "top", 10)));
        const skip = Math.max(0, intArg(args, "skip", 0));
        const schoolyearId = intArg(args, "schoolyear_id", 0);
        const vakFilter = strArg(args, "vak").trim();
        const sinceRaw = strArg(args, "since").trim();
        const since = sinceRaw ? datePrefix(sinceRaw) : "";
        if (sinceRaw && !since) {
          return fail(
            toolName,
            `Ongeldige datum '${sinceRaw}' (verwacht yyyy-MM-dd).`,
          );
        }
        const today = todayAmsterdam();
        let source = "recent";
        let peildatum: string | null = null;
        let raw: Record<string, unknown>[] = [];
        if (schoolyearId) {
          const resolved = await resolveSchoolyearRange(ctx, schoolyearId);
          if (!resolved) {
            return ok(toolName, {
              items: [],
              count: 0,
              total: 0,
              truncated: false,
              next_offset: null,
              meta: {
                source: "schoolyear",
                schoolyear_id: schoolyearId,
                returned: 0,
                total: 0,
                truncated: false,
                next_offset: null,
              },
              hint: `${schoolyearUnavailableHint()} Probeer een ander schooljaar.`,
            });
          }
          source = "schoolyear";
          peildatum = today <= resolved.end ? today : resolved.end;
          raw = await fetchGradesForSchoolyear(ctx, schoolyearId, peildatum);
        } else {
          raw = await fetchLatestGrades(ctx, 100, 0);
        }
        const { kept, dropped } = filterGradeItems(ctx, raw);
        const filtered = kept.filter((g) => {
          if (vakFilter) {
            const vak = String(g["vak"] ?? "");
            if (!foldSearchText(vak).includes(foldSearchText(vakFilter)))
              return false;
          }
          if (since) {
            const d = datePrefix(g["datum"]);
            if (!d || d < since) return false;
          }
          return true;
        });
        if (source === "schoolyear") {
          filtered.sort((a, b) =>
            String(b["datum"] ?? "").localeCompare(String(a["datum"] ?? "")),
          );
        }
        const total = filtered.length;
        const page = filtered.slice(skip, skip + top);
        const truncated = skip + page.length < total;
        const nextOffset = truncated ? skip + page.length : null;
        const meta: Record<string, unknown> = {
          source,
          returned: page.length,
          total,
          truncated,
          next_offset: nextOffset,
          hidden_filtered: dropped,
        };
        if (schoolyearId) meta["schoolyear_id"] = schoolyearId;
        if (peildatum) meta["peildatum"] = peildatum;
        const out: Record<string, unknown> = {
          items: page,
          count: page.length,
          total,
          truncated,
          next_offset: nextOffset,
          meta,
        };
        if (page.length === 0) {
          out["hint"] =
            dropped > 0
              ? "Geen zichtbare cijfers: verborgen cijfers worden niet getoond."
              : schoolyearId
                ? "Geen cijfers in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar."
                : "Geen cijfers gevonden; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "get_full_grade_overview": {
        const schoolyearId = intArg(args, "schoolyear_id", 0);
        const einde = strArg(args, "einde");
        const peildatum = einde.length > 10 ? einde.slice(0, 10) : einde;
        const data = (await get(
          ctx.be,
          ctx.tokens,
          `personen/${pid}/aanmeldingen/${schoolyearId}/cijfers/cijferoverzichtvooraanmelding?actievePerioden=false&alleenBerekendeKolommen=false&alleenPTAKolommen=false&peildatum=${peildatum}`,
        )) as Record<string, unknown>;
        const rawVakken =
          data["CijferVakken"] ??
          asRecord(data["CijferOverzicht"])?.["CijferVakken"] ??
          [];
        const opened = openedGradeIds(ctx);
        const simplified = (Array.isArray(rawVakken) ? rawVakken : []).map(
          (vak) => {
            const v = asRecord(vak) ?? {};
            const vv = asRecord(v["Vak"]) ?? {};
            const cijfers = (
              Array.isArray(v["Cijfers"]) ? (v["Cijfers"] as unknown[]) : []
            )
              .filter((c) => {
                const id = gradeIdOf(asRecord(c) ?? {});
                return id != null && opened.has(id);
              })
              .map((c) => {
                const cc = asRecord(c) ?? {};
                const ck = asRecord(cc["CijferKolom"]) ?? {};
                return {
                  id: gradeIdOf(cc),
                  cijfer: cc["CijferStr"] ?? null,
                  datum: cc["DatumIngevoerd"] ?? null,
                  weging: cc["Weging"] ?? null,
                  titel: ck["Titel"] ?? null,
                };
              });
            return {
              vak: vv["Omschrijving"] ?? vv["Afkorting"] ?? null,
              // Average is derived from possibly hidden grades: fail-closed.
              gemiddelde: null,
              cijfers,
            };
          },
        );
        return ok(toolName, {
          vakken: simplified,
          count: simplified.length,
          peildatum,
        });
      }

      case "get_schoolyears": {
        const items = await fetchSchoolyearsNormalized(
          ctx,
          strArg(args, "start"),
          strArg(args, "end"),
        );
        const out: Record<string, unknown> = {
          items,
          count: items.length,
          meta: { count: items.length },
        };
        if (items.length === 0) {
          out["hint"] =
            "Geen schooljaren gevonden; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "get_assignments": {
        const today = todayAmsterdam();
        const win = getContextWindow(today);
        const schoolyearId = intArg(args, "schoolyear_id", 0);
        let start: string;
        let end: string;
        let source = "range";
        if (schoolyearId) {
          const resolved = await resolveSchoolyearRange(ctx, schoolyearId);
          if (!resolved) {
            return ok(toolName, {
              items: [],
              count: 0,
              meta: { source: "schoolyear", schoolyear_id: schoolyearId },
              hint: `${schoolyearUnavailableHint()} Probeer een ander schooljaar.`,
            });
          }
          start = resolved.start;
          end = resolved.end;
          source = "schoolyear";
        } else {
          const s = strArg(args, "start").trim();
          const e = strArg(args, "end").trim();
          start = s ? datePrefix(s) : win.start;
          end = e ? datePrefix(e) : win.end;
          if (!isValidDateStr(start) || !isValidDateStr(end)) {
            return fail(
              toolName,
              `Ongeldige datum (verwacht yyyy-MM-dd): '${s}' t/m '${e}'.`,
            );
          }
          if (end < start) {
            return fail(
              toolName,
              `Einddatum ${end} ligt voor startdatum ${start}. Wissel ze om.`,
            );
          }
        }
        const items = await fetchAssignmentsRange(ctx, start, end);
        const meta: Record<string, unknown> = {
          source,
          range: { start, end },
        };
        if (schoolyearId) meta["schoolyear_id"] = schoolyearId;
        const out: Record<string, unknown> = {
          items,
          count: items.length,
          meta,
        };
        if (items.length === 0) {
          out["hint"] = schoolyearId
            ? "Geen opdrachten in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar."
            : "Geen opdrachten gevonden; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "get_assignment_detail": {
        const assignmentId = intArg(args, "assignment_id", 0);
        const data = (await get(
          ctx.be,
          ctx.tokens,
          `personen/${pid}/opdrachten/${assignmentId}`,
        )) as Record<string, unknown>;
        const docenten = Array.isArray(data["Docenten"])
          ? redactDocentenArray(data["Docenten"] as unknown[])
          : [];
        const bijlagen = Array.isArray(data["Bijlagen"])
          ? (data["Bijlagen"] as unknown[]).map((a) => {
              const r = asRecord(a) ?? {};
              return {
                id: r["Id"] ?? null,
                naam: r["Naam"] ?? null,
                url: r["Url"] ?? null,
                grootte: r["Grootte"] ?? null,
                content_type: r["ContentType"] ?? null,
              };
            })
          : null;
        return ok(toolName, {
          id: data["Id"] ?? null,
          titel: data["Titel"] ?? null,
          vak: data["Vak"] ?? null,
          inleveren_voor: data["InleverenVoor"] ?? null,
          ingeleverd_op: data["IngeleverdOp"] ?? null,
          omschrijving: data["Omschrijving"] ?? null,
          bijlagen,
          docenten,
          beoordeling: data["Beoordeling"] ?? null,
          beoordeeld_op: data["BeoordeeldOp"] ?? null,
          status_laatste_opdracht_versie:
            data["StatusLaatsteOpdrachtVersie"] ?? null,
        });
      }

      case "get_messages": {
        const folderArg = strArg(args, "folder").trim() || null;
        const top = intArg(args, "top", 10);
        const foldersData = await get(
          ctx.be,
          ctx.tokens,
          "berichten/mappen/alle",
        );
        const folders = itemsOf(foldersData);
        if (folders.length === 0)
          return fail(toolName, "Geen mappen gevonden.");
        let folderItem = folders[0];
        if (folderArg) {
          folderItem =
            folders.find((f) => {
              const r = asRecord(f) ?? {};
              const n = (r["Naam"] ?? r["naam"]) as string | undefined;
              return (
                typeof n === "string" &&
                n.toLowerCase() === folderArg.toLowerCase()
              );
            }) ?? folders[0];
        }
        const fr = asRecord(folderItem) ?? {};
        const folderName =
          ((fr["Naam"] ?? fr["naam"]) as string | undefined) ?? "";
        let link = "";
        const linksArr = fr["Links"];
        if (Array.isArray(linksArr) && linksArr[0]) {
          const l0 = asRecord(linksArr[0]) ?? {};
          link = ((l0["Href"] ?? l0["href"]) as string | undefined) ?? "";
        }
        if (!link) {
          const lo = asRecord(fr["links"]) ?? {};
          link =
            (asRecord(lo["berichten"])?.["href"] as string | undefined) ?? "";
        }
        if (!link) {
          const lo = asRecord(fr["Links"]) ?? {};
          link =
            (asRecord(lo["berichten"])?.["href"] as string | undefined) ?? "";
        }
        if (!link) {
          const fid = (fr["Id"] ?? fr["id"]) as number | undefined;
          link =
            typeof fid === "number" && fid !== 0
              ? `berichten/mappen/${fid}/berichten`
              : "";
        } else {
          link = link.replace(/^\/api\//, "");
        }
        const msgs = await get(
          ctx.be,
          ctx.tokens,
          `${link.replace(/^\//, "")}/berichten?top=${top}`,
        );
        const simplified = itemsOf(msgs).map((item) => {
          const r = asRecord(item) ?? {};
          return {
            id: r["Id"] ?? r["id"] ?? null,
            onderwerp: r["Onderwerp"] ?? r["onderwerp"] ?? null,
            afzender:
              asRecord(r["Afzender"])?.["Naam"] ??
              asRecord(r["afzender"])?.["naam"] ??
              null,
            datum:
              r["DatumVerzonden"] ??
              r["verzondenOp"] ??
              r["VerzondenOp"] ??
              null,
            gelezen: r["IsGelezen"] ?? r["isGelezen"] ?? null,
            prioriteit: r["Prioriteit"] ?? r["heeftPrioriteit"] ?? null,
          };
        });
        return ok(toolName, {
          items: simplified,
          count: simplified.length,
          // The folder endpoint exposes no message total; total == returned.
          total: simplified.length,
          folder: folderName,
        });
      }

      case "get_message_content": {
        const messageId = intArg(args, "message_id", 0);
        const data = (await get(
          ctx.be,
          ctx.tokens,
          `berichten/${messageId}`,
        )) as Record<string, unknown>;
        return ok(toolName, {
          id: data["Id"] ?? null,
          onderwerp: data["Onderwerp"] ?? null,
          afzender: asRecord(data["Afzender"])?.["Naam"] ?? null,
          datum: data["DatumVerzonden"] ?? null,
          inhoud: data["Inhoud"] ?? null,
          bijlagen: data["Bijlagen"] ?? null,
          is_gelezen: data["IsGelezen"] ?? null,
        });
      }

      case "send_message": {
        const subject = strArg(args, "subject");
        const body = strArg(args, "body");
        const recipients = Array.isArray(args["recipients"])
          ? (args["recipients"] as unknown[])
          : [];
        if (!subject.trim() || !body.trim() || recipients.length === 0) {
          return fail(
            toolName,
            "Bericht ontbreekt: onderwerp, inhoud en minstens één ontvanger zijn verplicht.",
          );
        }
        const action_id = stageAction("send_message", args);
        return ok(toolName, {
          status: "pending_user_confirmation",
          action_id,
          action_type: "send_message",
          recipients,
          subject,
          body,
          message: `Het bericht '${subject}' is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS verzonden. Vertel de gebruiker dat het bericht klaarstaat en dat hij/zij het expliciet moet bevestigen voordat het daadwerkelijk wordt verstuurd.`,
        });
      }

      case "mark_messages_read": {
        const message_ids = (
          Array.isArray(args["message_ids"])
            ? (args["message_ids"] as unknown[])
            : []
        ).filter(
          (v): v is number => typeof v === "number" && Number.isInteger(v),
        );
        if (message_ids.length === 0)
          return fail(toolName, "Geen geldige bericht-ID's opgegeven.");
        const action_id = stageAction("mark_messages_read", args);
        return ok(toolName, {
          status: "pending_user_confirmation",
          action_id,
          action_type: "mark_messages_read",
          message_ids,
          message:
            "De berichten zijn klaargezet om als gelezen te markeren en wachten op bevestiging door de gebruiker. Er is nog NIETS gemarkeerd. Vertel de gebruiker dat er bevestiging nodig is.",
        });
      }

      case "get_absences": {
        const today = todayAmsterdam();
        const win = getContextWindow(today);
        const schoolyearId = intArg(args, "schoolyear_id", 0);
        let start: string;
        let end: string;
        if (schoolyearId) {
          const resolved = await resolveSchoolyearRange(ctx, schoolyearId);
          if (!resolved) {
            return ok(toolName, {
              items: [],
              count: 0,
              meta: { source: "schoolyear", schoolyear_id: schoolyearId },
              hint: `${schoolyearUnavailableHint()} Probeer een ander schooljaar.`,
            });
          }
          start = resolved.start;
          end = resolved.end;
        } else {
          const s = strArg(args, "start").trim();
          const e = strArg(args, "end").trim();
          start = s ? datePrefix(s) : win.start;
          end = e ? datePrefix(e) : win.end;
          if (!isValidDateStr(start) || !isValidDateStr(end)) {
            return fail(
              toolName,
              `Ongeldige datum (verwacht yyyy-MM-dd): '${s}' t/m '${e}'.`,
            );
          }
          if (end < start) {
            return fail(
              toolName,
              `Einddatum ${end} ligt voor startdatum ${start}. Wissel ze om.`,
            );
          }
        }
        const data = await get(
          ctx.be,
          ctx.tokens,
          `personen/${pid}/absenties?tot=${end}&van=${start}`,
        );
        const items = itemsOf(data);
        const meta: Record<string, unknown> = { range: { start, end } };
        if (schoolyearId) meta["schoolyear_id"] = schoolyearId;
        const out: Record<string, unknown> = {
          items,
          count: items.length,
          meta,
        };
        if (items.length === 0) {
          out["hint"] = schoolyearId
            ? "Geen absenties in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar."
            : "Geen absenties gevonden; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "get_studiewijzers": {
        // Studiewijzers live under leerlingen/ (not personen/) and carry
        // Titel/Van/TotEnMet/VakCodes — mirror of Rust ai/tools.rs.
        const data = await get(
          ctx.be,
          ctx.tokens,
          `leerlingen/${pid}/studiewijzers?peildatum=${todayAmsterdam()}`,
        );
        const simplified = itemsOf(data).map((item) => {
          const r = asRecord(item) ?? {};
          return {
            id: r["Id"] ?? null,
            titel: r["Titel"] ?? null,
            vakken: r["VakCodes"] ?? null,
            van: r["Van"] ?? null,
            tot: r["TotEnMet"] ?? null,
          };
        });
        return ok(toolName, { items: simplified, count: simplified.length });
      }

      case "get_activities": {
        const data = await get(
          ctx.be,
          ctx.tokens,
          `personen/${pid}/activiteiten`,
        );
        const simplified = itemsOf(data).map((item) => {
          const r = asRecord(item) ?? {};
          return {
            id: r["Id"] ?? null,
            naam: r["Naam"] ?? null,
            categorie: r["Categorie"] ?? null,
            begin: r["Begin"] ?? null,
            einde: r["Einde"] ?? null,
            status: r["Status"] ?? null,
          };
        });
        return ok(toolName, { items: simplified, count: simplified.length });
      }

      case "get_bronnen": {
        const data = await get(
          ctx.be,
          ctx.tokens,
          `personen/${pid}/bronnen?soort=0`,
        );
        const simplified = itemsOf(data).map((item) => {
          const r = asRecord(item) ?? {};
          return {
            id: r["Id"] ?? null,
            naam: r["Naam"] ?? null,
            bron_soort: r["BronSoort"] ?? null,
            url: r["Url"] ?? null,
            is_favoriet: r["IsFavoriet"] ?? null,
          };
        });
        return ok(toolName, { items: simplified, count: simplified.length });
      }

      case "get_leermiddelen": {
        const data = await get(
          ctx.be,
          ctx.tokens,
          `personen/${pid}/lesmateriaal`,
        );
        const simplified = itemsOf(data).map((item) => {
          const r = asRecord(item) ?? {};
          return {
            id: r["Id"] ?? null,
            titel: r["Titel"] ?? null,
            vak: r["VakNaam"] ?? null,
            uitgever: r["Uitgever"] ?? null,
            type: r["Type"] ?? null,
          };
        });
        return ok(toolName, { items: simplified, count: simplified.length });
      }

      case "get_profile_info": {
        // Privacy: no account, adressen, or geboortedatum to the model.
        const out: Record<string, unknown> = {};
        try {
          const profile = (await get(
            ctx.be,
            ctx.tokens,
            `personen/${pid}`,
          )) as Record<string, unknown>;
          out["persoon"] = {
            roepnaam: profile["Roepnaam"] ?? null,
            voorletter: profile["Voorletter"] ?? null,
            achternaam: profile["Achternaam"] ?? null,
            klas: profile["Groep"] ?? null,
          };
        } catch {
          // Partial results are fine.
        }
        try {
          const career = (await get(
            ctx.be,
            ctx.tokens,
            `personen/${pid}/opleidinggegevensprofiel`,
          )) as Record<string, unknown>;
          for (const key of [
            "Mentor",
            "mentor",
            "Docent",
            "docent",
            "Docenten",
          ]) {
            const doc = career[key];
            if (asRecord(doc)) career[key] = redactDocent(doc);
            else if (Array.isArray(doc)) career[key] = redactDocentenArray(doc);
          }
          out["opleiding"] = career;
        } catch {
          // Partial results are fine.
        }
        return ok(toolName, out);
      }

      case "search_calendar": {
        const query = strArg(args, "query").trim();
        const vakF = strArg(args, "vak").trim();
        const docentF = strArg(args, "docent").trim();
        const lokaalF = strArg(args, "lokaal").trim();
        const onlyTests = args["only_tests"] === true;
        const onlyHomework = args["only_homework"] === true;
        const limit = Math.max(1, Math.min(100, intArg(args, "limit", 20)));
        const offset = Math.max(0, intArg(args, "offset", 0));
        const today = todayAmsterdam();
        const win = getContextWindow(today);
        const schoolyearId = intArg(args, "schoolyear_id", 0);
        let start = win.start;
        let end = win.end;
        if (schoolyearId) {
          const resolved = await resolveSchoolyearRange(ctx, schoolyearId);
          if (!resolved) {
            return ok(toolName, {
              hits: [],
              count: 0,
              total: 0,
              truncated: false,
              next_offset: null,
              searched: {
                query,
                range: { start: null, end: null, schoolyear_id: schoolyearId },
                sources: [
                  {
                    name: "calendar",
                    status: "skipped",
                    covered: false,
                    items: 0,
                    matched: 0,
                    reason: schoolyearUnavailableHint(),
                  },
                ],
                skipped: [
                  { source: "calendar", reason: schoolyearUnavailableHint() },
                ],
              },
              hint: `${schoolyearUnavailableHint()} Probeer een ander schooljaar.`,
              meta: { range: { start: null, end: null } },
            });
          }
          start = resolved.start;
          end = resolved.end;
        } else {
          const s = strArg(args, "start").trim();
          const e = strArg(args, "end").trim();
          start = s ? datePrefix(s) : win.start;
          end = e ? datePrefix(e) : win.end;
          if (!isValidDateStr(start) || !isValidDateStr(end))
            return fail(toolName, "Ongeldige datum (verwacht yyyy-MM-dd).");
          if (end < start)
            return fail(
              toolName,
              "Einddatum ligt voor startdatum. Wissel ze om.",
            );
        }
        const fetch = await fetchCalendarChunks(ctx, start, end);
        const hits: Array<Record<string, unknown>> = [];
        for (const raw of fetch.items) {
          const f = rawCalendarFields(raw);
          if (vakF && !foldSearchText(f.vak).includes(foldSearchText(vakF)))
            continue;
          if (
            lokaalF &&
            !foldSearchText(f.lokaal).includes(foldSearchText(lokaalF))
          )
            continue;
          if (docentF) {
            const q = foldSearchText(docentF);
            if (
              !foldSearchText(f.docentRaw).includes(q) &&
              !foldSearchText(f.docentRedacted).includes(q)
            )
              continue;
          }
          const detection = detectTest({
            Type: typeof raw["Type"] === "number" ? (raw["Type"] as number) : 0,
            InfoType:
              typeof raw["InfoType"] === "number"
                ? (raw["InfoType"] as number)
                : 0,
            Opmerking: asStr(raw["Opmerking"]),
            Aantekening: asStr(raw["Aantekening"]),
            Inhoud: asStr(raw["Inhoud"]),
            Omschrijving: asStr(raw["Omschrijving"]),
          });
          const infoType =
            typeof raw["InfoType"] === "number"
              ? (raw["InfoType"] as number)
              : 0;
          const inhoud = asStr(raw["Inhoud"]) ?? "";
          const isHw =
            infoType === 1 || (inhoud.trim().length > 0 && !detection.isTest);
          if (onlyTests && !detection.isTest) continue;
          if (onlyHomework && !isHw) continue;
          const score = scoreSearchDocument(query, rawCalendarDoc(raw));
          if (score == null) continue;
          const oms = asStr(raw["Omschrijving"]) ?? "";
          const title = oms.trim() || f.vak || "Agenda";
          const snippetSrc =
            inhoud.trim() ||
            asStr(raw["Opmerking"]) ||
            asStr(raw["Aantekening"]) ||
            oms;
          pushSearchHit(
            hits,
            "calendar",
            raw["Id"],
            rawCalendarDate(raw),
            title,
            makeSearchSnippet(snippetSrc, query),
            score,
          );
        }
        const { page, total, truncated, nextOffset } = paginateHits(
          hits,
          offset,
          limit,
        );
        const out: Record<string, unknown> = {
          hits: page,
          count: page.length,
          total,
          truncated,
          next_offset: nextOffset,
          searched: {
            query,
            range: { start, end, schoolyear_id: schoolyearId || null },
            sources: [
              {
                name: "calendar",
                status: total === 0 ? "empty" : "ok",
                covered: true,
                items: fetch.items.length,
                matched: total,
                chunks: fetch.chunks,
              },
            ],
            skipped: [],
          },
          meta: { range: { start, end }, chunks: fetch.chunks },
        };
        if (page.length === 0) {
          out["hint"] = schoolyearId
            ? "Geen agenda-items gevonden in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar."
            : "Geen agenda-items gevonden; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "search_grades": {
        const vakF = strArg(args, "vak").trim();
        const query = strArg(args, "query").trim();
        const allYears = args["all_years"] === true;
        const schoolyearId = intArg(args, "schoolyear_id", 0);
        const minG =
          typeof args["min"] === "number" ? (args["min"] as number) : null;
        const maxG =
          typeof args["max"] === "number" ? (args["max"] as number) : null;
        const sinceRaw = strArg(args, "since").trim();
        const since = sinceRaw ? datePrefix(sinceRaw) : "";
        if (sinceRaw && !since)
          return fail(
            toolName,
            `Ongeldige datum '${sinceRaw}' (verwacht yyyy-MM-dd).`,
          );
        const limit = Math.max(1, Math.min(100, intArg(args, "limit", 20)));
        const offset = Math.max(0, intArg(args, "offset", 0));
        const today = todayAmsterdam();
        const years: Array<{ id: number; start: string; end: string }> = [];
        if (schoolyearId) {
          const resolved = await resolveSchoolyearRange(ctx, schoolyearId);
          if (!resolved) {
            return ok(toolName, {
              hits: [],
              count: 0,
              total: 0,
              truncated: false,
              next_offset: null,
              searched: {
                query,
                range: {
                  schoolyear_id: schoolyearId,
                  all_years: allYears,
                  years: [],
                },
                sources: [
                  {
                    name: "grades",
                    status: "skipped",
                    covered: false,
                    items: 0,
                    matched: 0,
                    reason: schoolyearUnavailableHint(),
                  },
                ],
                skipped: [
                  { source: "grades", reason: schoolyearUnavailableHint() },
                ],
              },
              hint: `${schoolyearUnavailableHint()} Probeer een ander schooljaar.`,
              meta: { hidden_filtered: 0 },
            });
          }
          years.push({
            id: schoolyearId,
            start: resolved.start,
            end: resolved.end,
          });
        } else if (allYears) {
          const list = await fetchSchoolyearsNormalized(ctx);
          for (const y of list) {
            const id = Number(y["id"] ?? 0);
            const s = String(y["start"] ?? "");
            const e = String(y["einde"] ?? "");
            if (id && s && e) years.push({ id, start: s, end: e });
          }
        } else {
          const list = await fetchSchoolyearsNormalized(ctx).catch(() => []);
          const cur =
            list.find((y) => y["is_current"] === true) ?? list[0] ?? null;
          if (cur) {
            const id = Number(cur["id"] ?? 0);
            const s = String(cur["start"] ?? "");
            const e = String(cur["einde"] ?? "");
            if (id && s && e) years.push({ id, start: s, end: e });
          }
        }
        let source = allYears ? "all_years" : "schoolyear";
        let raw: Record<string, unknown>[] = [];
        if (years.length === 0) {
          source = "recent";
          raw = await fetchLatestGrades(ctx, 100, 0);
        } else {
          for (const y of years) {
            const peildatum = today <= y.end ? today : y.end;
            raw.push(...(await fetchGradesForSchoolyear(ctx, y.id, peildatum)));
          }
        }
        const { kept, dropped } = filterGradeItems(ctx, raw);
        const hits: Array<Record<string, unknown>> = [];
        for (const g of kept) {
          const vak = String(g["vak"] ?? "");
          const titel = String(g["titel"] ?? "");
          const cijferStr = String(g["cijfer"] ?? "");
          const datum = datePrefix(g["datum"]);
          if (vakF && !foldSearchText(vak).includes(foldSearchText(vakF)))
            continue;
          if (since && (!datum || datum < since)) continue;
          if (minG != null || maxG != null) {
            const val = parseDutchGrade(cijferStr);
            if (val == null) continue;
            if (minG != null && val < minG) continue;
            if (maxG != null && val > maxG) continue;
          }
          const doc = `${vak} ${titel} ${String(g["docent"] ?? "")}`;
          const score = scoreSearchDocument(query, doc);
          if (score == null) continue;
          const title = vak ? `${vak}: ${cijferStr}` : `Cijfer ${cijferStr}`;
          const snippet = makeSearchSnippet(
            [vak, titel].filter(Boolean).join(" · "),
            query,
          );
          pushSearchHit(hits, "grade", g["id"], datum, title, snippet, score);
        }
        const { page, total, truncated, nextOffset } = paginateHits(
          hits,
          offset,
          limit,
        );
        const out: Record<string, unknown> = {
          hits: page,
          count: page.length,
          total,
          truncated,
          next_offset: nextOffset,
          searched: {
            query,
            range: {
              schoolyear_id: schoolyearId || null,
              all_years: allYears,
              years,
            },
            sources: [
              {
                name: "grades",
                status: total === 0 ? "empty" : "ok",
                covered: true,
                items: total + dropped,
                matched: total,
                hidden_filtered: dropped,
                source,
              },
            ],
            skipped: [],
          },
          meta: { hidden_filtered: dropped, source },
        };
        if (page.length === 0) {
          out["hint"] =
            dropped > 0
              ? "Geen zichtbare cijfers: verborgen cijfers worden niet getoond."
              : schoolyearId || allYears || years.length > 0
                ? "Geen cijfers gevonden in dit schooljaar. Dit schooljaar is mogelijk niet beschikbaar bij jouw school; probeer een ruimer datumbereik / ander schooljaar."
                : "Geen cijfers gevonden; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "search_messages": {
        const query = strArg(args, "query").trim();
        if (!query) return fail(toolName, "query is verplicht.");
        const folder = strArg(args, "folder").trim() || undefined;
        const from = datePrefix(strArg(args, "from"));
        const to = datePrefix(strArg(args, "to"));
        const limit = Math.max(1, Math.min(100, intArg(args, "limit", 20)));
        const offset = Math.max(0, intArg(args, "offset", 0));
        const { items, folder: folderName } = await fetchMessagesForSearch(
          ctx,
          folder,
          100,
          query,
        );
        const hits: Array<Record<string, unknown>> = [];
        for (const m of items) {
          const d = datePrefix(m["datum"]);
          if (from && (!d || d < from)) continue;
          if (to && (!d || d > to)) continue;
          const onderwerp = String(m["onderwerp"] ?? "");
          const afzender = String(m["afzender"] ?? "");
          const score =
            scoreSearchDocument(query, `${onderwerp} ${afzender}`) ?? 0.5;
          pushSearchHit(
            hits,
            "message",
            m["id"],
            d,
            onderwerp.trim() || "(geen onderwerp)",
            makeSearchSnippet(`Van: ${afzender}`, query),
            score,
          );
        }
        const { page, total, truncated, nextOffset } = paginateHits(
          hits,
          offset,
          limit,
        );
        const out: Record<string, unknown> = {
          hits: page,
          count: page.length,
          total,
          truncated,
          next_offset: nextOffset,
          searched: {
            query,
            folder: folderName,
            from: from || null,
            to: to || null,
            sources: [
              {
                name: "messages",
                status: total === 0 ? "empty" : "ok",
                covered: true,
                server_side_search: true,
                param: "trefwoorden",
                top: 100,
                items: items.length,
                matched: total,
                note: "Magister zoekt server-side via trefwoorden; resultaten zijn de 100 meest recente treffers in deze map.",
              },
            ],
            skipped: [],
          },
          meta: { folder: folderName },
        };
        if (page.length === 0) {
          out["hint"] =
            "Geen berichten gevonden; probeer een ruimer datumbereik / ander schooljaar of een andere map.";
        }
        return ok(toolName, out);
      }

      case "search_everything": {
        const query = strArg(args, "query").trim();
        if (!query) return fail(toolName, "query is verplicht.");
        const allSources = [
          "calendar",
          "assignments",
          "grades",
          "messages",
          "notes",
          "studiewijzers",
          "bronnen",
          "leermiddelen",
        ];
        const requested = Array.isArray(args["scopes"])
          ? (args["scopes"] as unknown[])
              .filter((s): s is string => typeof s === "string")
              .filter((s) => allSources.includes(s))
          : allSources;
        const limit = Math.max(1, Math.min(100, intArg(args, "limit", 20)));
        const offset = Math.max(0, intArg(args, "offset", 0));
        const today = todayAmsterdam();
        const win = getContextWindow(today);
        const schoolyearId = intArg(args, "schoolyear_id", 0);
        const startArg = strArg(args, "start").trim();
        const endArg = strArg(args, "end").trim();
        let rangeStart = win.start;
        let rangeEnd = win.end;
        let rangeLabel = "3-weken-venster";
        let rangeSid: number | null = null;
        let schoolyearUnavailable = false;
        if (schoolyearId) {
          const resolved = await resolveSchoolyearRange(ctx, schoolyearId);
          if (!resolved) {
            schoolyearUnavailable = true;
            rangeLabel = "schoolyear_unavailable";
          } else {
            rangeStart = resolved.start;
            rangeEnd = resolved.end;
            rangeSid = schoolyearId;
            rangeLabel = "schoolyear";
          }
        } else if (startArg || endArg) {
          const s = startArg ? datePrefix(startArg) : win.start;
          const e = endArg ? datePrefix(endArg) : win.end;
          if (!isValidDateStr(s) || !isValidDateStr(e) || e < s)
            return fail(
              toolName,
              "Ongeldig datumbereik (verwacht yyyy-MM-dd, eind >= start).",
            );
          rangeStart = s;
          rangeEnd = e;
          rangeLabel = "explicit";
        } else {
          const list = await fetchSchoolyearsNormalized(ctx).catch(() => []);
          const cur = list.find((y) => y["is_current"] === true);
          if (cur) {
            const s = String(cur["start"] ?? "");
            const e = String(cur["einde"] ?? "");
            if (s && e) {
              rangeStart = s;
              rangeEnd = e;
              rangeSid = Number(cur["id"] ?? 0) || null;
              rangeLabel = "current_schoolyear";
            }
          }
        }
        const hits: Array<Record<string, unknown>> = [];
        const sources: Array<Record<string, unknown>> = [];
        const skipped: Array<Record<string, unknown>> = [];
        const addSource = (
          name: string,
          status: string,
          items: number,
          matched: number,
          extra: Record<string, unknown> = {},
        ) => {
          sources.push({
            name,
            status,
            covered: status !== "skipped" && status !== "error",
            items,
            matched,
            ...extra,
          });
        };
        for (const src of requested) {
          if (
            schoolyearUnavailable &&
            ["calendar", "assignments", "grades"].includes(src)
          ) {
            const reason = schoolyearUnavailableHint();
            skipped.push({ source: src, reason });
            addSource(src, "skipped", 0, 0, { reason });
            continue;
          }
          try {
            if (src === "calendar") {
              const fetch = await fetchCalendarChunks(
                ctx,
                rangeStart,
                rangeEnd,
              );
              const before = hits.length;
              for (const raw of fetch.items) {
                const score = scoreSearchDocument(query, rawCalendarDoc(raw));
                if (score == null) continue;
                const f = rawCalendarFields(raw);
                const oms = asStr(raw["Omschrijving"]) ?? "";
                const title = oms.trim() || f.vak || "Agenda";
                const inhoud = asStr(raw["Inhoud"]) ?? "";
                pushSearchHit(
                  hits,
                  "calendar",
                  raw["Id"],
                  rawCalendarDate(raw),
                  title,
                  makeSearchSnippet(inhoud.trim() ? inhoud : oms, query),
                  score,
                );
              }
              const matched = hits.length - before;
              addSource(
                "calendar",
                matched === 0 ? "empty" : "ok",
                fetch.items.length,
                matched,
                { chunks: fetch.chunks },
              );
            } else if (src === "assignments") {
              const items = await fetchAssignmentsRange(
                ctx,
                rangeStart,
                rangeEnd,
              );
              const before = hits.length;
              for (const a of items) {
                const doc = `${String(a["titel"] ?? "")} ${String(a["vak"] ?? "")} ${String(a["omschrijving"] ?? "")}`;
                const score = scoreSearchDocument(query, doc);
                if (score == null) continue;
                const title = String(a["titel"] ?? "Opdracht");
                pushSearchHit(
                  hits,
                  "assignment",
                  a["id"],
                  datePrefix(a["inleveren_voor"]),
                  title,
                  makeSearchSnippet(String(a["omschrijving"] ?? title), query),
                  score,
                );
              }
              const matched = hits.length - before;
              addSource(
                "assignments",
                matched === 0 ? "empty" : "ok",
                items.length,
                matched,
              );
            } else if (src === "grades") {
              let raw: Record<string, unknown>[] = [];
              let fetched = false;
              if (rangeSid) {
                const peildatum = today <= rangeEnd ? today : rangeEnd;
                raw = await fetchGradesForSchoolyear(ctx, rangeSid, peildatum);
                fetched = true;
              }
              if (!fetched) raw = await fetchLatestGrades(ctx, 100, 0);
              const { kept, dropped } = filterGradeItems(ctx, raw);
              const before = hits.length;
              for (const g of kept) {
                const vak = String(g["vak"] ?? "");
                const titel = String(g["titel"] ?? "");
                const datum = datePrefix(g["datum"]);
                if (
                  !["current_schoolyear", "schoolyear"].includes(rangeLabel) &&
                  datum &&
                  (datum < rangeStart || datum > rangeEnd)
                )
                  continue;
                const score = scoreSearchDocument(query, `${vak} ${titel}`);
                if (score == null) continue;
                pushSearchHit(
                  hits,
                  "grade",
                  g["id"],
                  datum,
                  `${vak}: ${String(g["cijfer"] ?? "")}`,
                  makeSearchSnippet(`${vak} ${titel}`, query),
                  score,
                );
              }
              const matched = hits.length - before;
              addSource(
                "grades",
                matched === 0 ? "empty" : "ok",
                matched + dropped,
                matched,
                { hidden_filtered: dropped },
              );
            } else if (src === "messages") {
              const { items, folder } = await fetchMessagesForSearch(
                ctx,
                undefined,
                100,
                query,
              );
              const before = hits.length;
              for (const m of items) {
                const onderwerp = String(m["onderwerp"] ?? "");
                const afzender = String(m["afzender"] ?? "");
                const score =
                  scoreSearchDocument(query, `${onderwerp} ${afzender}`) ?? 0.5;
                pushSearchHit(
                  hits,
                  "message",
                  m["id"],
                  datePrefix(m["datum"]),
                  onderwerp.trim() || "(geen onderwerp)",
                  makeSearchSnippet(`Van: ${afzender}`, query),
                  score,
                );
              }
              const matched = hits.length - before;
              addSource(
                "messages",
                matched === 0 ? "empty" : "ok",
                items.length,
                matched,
                {
                  folder,
                  server_side_search: true,
                  param: "trefwoorden",
                  top: 100,
                },
              );
            } else if (src === "notes") {
              let snapshot: Record<string, unknown> | null = null;
              try {
                snapshot = asRecord(await webReadNotes());
              } catch {
                snapshot = null;
              }
              const content = asStr(snapshot?.["content"]) ?? "";
              if (!content.trim()) {
                const reason =
                  "notities zijn niet beschikbaar in deze omgeving";
                skipped.push({ source: "notes", reason });
                addSource("notes", "skipped", 0, 0, { reason });
              } else {
                const before = hits.length;
                const notesDate = notesSnapshotDate(snapshot ?? {});
                content.split("\n").forEach((lineRaw, idx) => {
                  const line = lineRaw
                    .trim()
                    .replace(/^#+\s*/, "")
                    .replace(/^-\s*/, "")
                    .trim();
                  if (!line) return;
                  const score = scoreSearchDocument(query, line);
                  if (score == null) return;
                  pushSearchHit(
                    hits,
                    "note",
                    `note:${idx}`,
                    notesDate,
                    Array.from(line).slice(0, 60).join(""),
                    makeSearchSnippet(line, query),
                    score,
                  );
                });
                const matched = hits.length - before;
                addSource("notes", matched === 0 ? "empty" : "ok", 1, matched);
              }
            } else if (src === "studiewijzers") {
              const data = await get(
                ctx.be,
                ctx.tokens,
                `leerlingen/${pid}/studiewijzers?peildatum=${today}`,
              );
              const items = itemsOf(data).map((i) => asRecord(i) ?? {});
              const before = hits.length;
              for (const it of items) {
                const title = String(it["Titel"] ?? it["Naam"] ?? "");
                const doc = `${title} ${String(it["Omschrijving"] ?? "")}`;
                const score = scoreSearchDocument(query, doc);
                if (score == null) continue;
                pushSearchHit(
                  hits,
                  "studiewijzer",
                  it["Id"],
                  datePrefix(it["Van"]),
                  title,
                  makeSearchSnippet(doc, query),
                  score,
                );
              }
              const matched = hits.length - before;
              addSource(
                "studiewijzers",
                matched === 0 ? "empty" : "ok",
                items.length,
                matched,
              );
            } else if (src === "bronnen") {
              const data = await get(
                ctx.be,
                ctx.tokens,
                `personen/${pid}/bronnen?soort=0`,
              );
              const items = itemsOf(data).map((i) => asRecord(i) ?? {});
              const before = hits.length;
              for (const it of items) {
                const title = String(it["Naam"] ?? "");
                const doc = `${title} ${String(it["Url"] ?? it["ContentType"] ?? "")}`;
                const score = scoreSearchDocument(query, doc);
                if (score == null) continue;
                pushSearchHit(
                  hits,
                  "bron",
                  it["Id"],
                  datePrefix(it["Datum"]),
                  title,
                  makeSearchSnippet(doc, query),
                  score,
                );
              }
              const matched = hits.length - before;
              addSource(
                "bronnen",
                matched === 0 ? "empty" : "ok",
                items.length,
                matched,
              );
            } else if (src === "leermiddelen") {
              const data = await get(
                ctx.be,
                ctx.tokens,
                `personen/${pid}/lesmateriaal`,
              );
              const items = itemsOf(data).map((i) => asRecord(i) ?? {});
              const before = hits.length;
              for (const it of items) {
                const title = String(it["Titel"] ?? "");
                const vakObj = asRecord(it["Vak"]);
                const vak = String(
                  vakObj?.["Omschrijving"] ?? it["VakNaam"] ?? "",
                );
                const doc = `${title} ${vak}`;
                const score = scoreSearchDocument(query, doc);
                if (score == null) continue;
                pushSearchHit(
                  hits,
                  "leermiddel",
                  it["Id"],
                  "",
                  title,
                  makeSearchSnippet(doc, query),
                  score,
                );
              }
              const matched = hits.length - before;
              addSource(
                "leermiddelen",
                matched === 0 ? "empty" : "ok",
                items.length,
                matched,
              );
            }
          } catch (e) {
            const reason = errText(e);
            skipped.push({ source: src, reason });
            addSource(src, "error", 0, 0, { reason });
          }
        }
        const { page, total, truncated, nextOffset } = paginateHits(
          hits,
          offset,
          limit,
        );
        const out: Record<string, unknown> = {
          hits: page,
          count: page.length,
          total,
          truncated,
          next_offset: nextOffset,
          searched: {
            query,
            range: {
              start: rangeStart,
              end: rangeEnd,
              schoolyear_id: schoolyearId || null,
              label: rangeLabel,
            },
            sources,
            skipped,
          },
          meta: {
            range: { start: rangeStart, end: rangeEnd },
            range_label: rangeLabel,
          },
        };
        if (page.length === 0) {
          out["hint"] = schoolyearUnavailable
            ? `Geen resultaten gevonden. ${schoolyearUnavailableHint()} Probeer een ruimer datumbereik / ander schooljaar.`
            : skipped.length > 0
              ? "Geen resultaten in de doorzochte bronnen. Sommige bronnen zijn overgeslagen (zie searched.skipped); probeer een ruimer datumbereik / ander schooljaar."
              : "Geen resultaten gevonden; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "get_day_overview": {
        const dateRaw = strArg(args, "date").trim();
        const date = dateRaw ? datePrefix(dateRaw) : todayAmsterdam();
        if (!date)
          return fail(
            toolName,
            `Ongeldige datum '${dateRaw}' (verwacht yyyy-MM-dd).`,
          );
        const fetch = await fetchCalendarChunks(ctx, date, date);
        const dayItems = fetch.items.filter(
          (raw) => rawCalendarDate(raw) === date,
        );
        const lessons = dayItems.map(slimCalendarEvent);
        lessons.sort((a, b) =>
          String(a["start"] ?? "").localeCompare(String(b["start"] ?? "")),
        );
        const tests = lessons.filter((l) => l["is_test"] === true);
        const homework: Array<Record<string, unknown>> = [];
        const assignments = await fetchAssignmentsRange(ctx, date, date).catch(
          () => [],
        );
        for (const a of assignments) {
          if (datePrefix(a["inleveren_voor"]) === date) homework.push(a);
        }
        for (const raw of dayItems) {
          const infoType =
            typeof raw["InfoType"] === "number"
              ? (raw["InfoType"] as number)
              : 0;
          const afgerond = raw["Afgerond"] === true;
          const detection = detectTest({
            Type: typeof raw["Type"] === "number" ? (raw["Type"] as number) : 0,
            InfoType: infoType,
            Opmerking: asStr(raw["Opmerking"]),
            Aantekening: asStr(raw["Aantekening"]),
            Inhoud: asStr(raw["Inhoud"]),
            Omschrijving: asStr(raw["Omschrijving"]),
          });
          if (infoType === 1 && !afgerond && !detection.isTest) {
            const f = rawCalendarFields(raw);
            homework.push({
              source: "calendar",
              id: raw["Id"] ?? null,
              vak: f.vak || null,
              omschrijving: raw["Inhoud"] ?? raw["Omschrijving"] ?? null,
              date,
              docent: f.docentRedacted || null,
            });
          }
        }
        let planBlocks: Array<Record<string, unknown>> = [];
        try {
          const items = await getAiSchedule(
            `${date}T00:00:00`,
            `${date}T23:59:59`,
          );
          planBlocks = items
            .filter((it) => {
              const s = it.start.slice(0, 10);
              const e = it.end.slice(0, 10);
              return s <= date && date <= e;
            })
            .map((it) => it as unknown as Record<string, unknown>);
        } catch {
          planBlocks = [];
        }
        const { lessons: planLessons, checked } = await fetchPlanLessons(
          ctx,
          date,
          date,
        );
        const freeSlots = await daySlotsWeb(ctx, date, planLessons, checked);
        const out: Record<string, unknown> = {
          date,
          lessons,
          homework,
          tests,
          plan_blocks: planBlocks,
          free_slots: freeSlots,
          counts: {
            lessons: lessons.length,
            homework: homework.length,
            tests: tests.length,
            plan_blocks: planBlocks.length,
            free_slots: freeSlots.length,
          },
          meta: { date },
        };
        if (
          lessons.length === 0 &&
          homework.length === 0 &&
          planBlocks.length === 0
        ) {
          out["hint"] =
            "Geen items op deze dag; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "get_week_overview": {
        const arg = strArg(args, "week_start").trim();
        const weekStart = arg ? datePrefix(arg) : startOfWeek(todayAmsterdam());
        if (!weekStart)
          return fail(
            toolName,
            `Ongeldige datum '${arg}' (verwacht yyyy-MM-dd).`,
          );
        const weekEnd = addDays(weekStart, 6);
        const fetch = await fetchCalendarChunks(ctx, weekStart, weekEnd);
        const lessonsSlim = fetch.items.map(slimCalendarEvent);
        const assignments = await fetchAssignmentsRange(
          ctx,
          weekStart,
          weekEnd,
        ).catch(() => []);
        let planItems: AiScheduleItem[] = [];
        try {
          planItems = await getAiSchedule(
            `${weekStart}T00:00:00`,
            `${weekEnd}T23:59:59`,
          );
        } catch {
          planItems = [];
        }
        const days: Array<Record<string, unknown>> = [];
        let totalItems = 0;
        for (let i = 0; i < 7; i++) {
          const day = addDays(weekStart, i);
          const lessons = lessonsSlim.filter((l) => l["date"] === day);
          const tests = lessons.filter((l) => l["is_test"] === true);
          const homework = assignments.filter(
            (h) => datePrefix(h["inleveren_voor"]) === day,
          );
          const planBlocks = planItems
            .filter(
              (it) =>
                it.start.slice(0, 10) <= day && day <= it.end.slice(0, 10),
            )
            .map((it) => it as unknown as Record<string, unknown>);
          const { lessons: planLessons, checked } = await fetchPlanLessons(
            ctx,
            day,
            day,
          );
          const freeSlots = await daySlotsWeb(ctx, day, planLessons, checked);
          totalItems +=
            lessons.length + homework.length + tests.length + planBlocks.length;
          days.push({
            date: day,
            lessons,
            homework,
            tests,
            plan_blocks: planBlocks,
            free_slots: freeSlots,
          });
        }
        const out: Record<string, unknown> = {
          week_start: weekStart,
          week_end: weekEnd,
          days,
          meta: { week_start: weekStart, week_end: weekEnd },
        };
        if (totalItems === 0) {
          out["hint"] =
            "Geen items in deze week; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "find_upcoming_tests": {
        const weeks = Math.max(1, Math.min(26, intArg(args, "weeks", 6)));
        const today = todayAmsterdam();
        const end = addDays(today, weeks * 7);
        const fetch = await fetchCalendarChunks(ctx, today, end);
        const items: Array<Record<string, unknown>> = [];
        for (const raw of fetch.items) {
          const status =
            typeof raw["Status"] === "number" ? (raw["Status"] as number) : 0;
          if (status === 4 || status === 5) continue;
          const infoType =
            typeof raw["InfoType"] === "number"
              ? (raw["InfoType"] as number)
              : 0;
          const detection = detectTest({
            Type: typeof raw["Type"] === "number" ? (raw["Type"] as number) : 0,
            InfoType: infoType,
            Opmerking: asStr(raw["Opmerking"]),
            Aantekening: asStr(raw["Aantekening"]),
            Inhoud: asStr(raw["Inhoud"]),
            Omschrijving: asStr(raw["Omschrijving"]),
          });
          if (!detection.isTest) continue;
          const iso = normalizeMagisterEventTime(asStr(raw["Start"]) ?? "");
          const testDate = datePrefix(iso);
          if (!testDate || testDate < today || testDate > end) continue;
          const f = rawCalendarFields(raw);
          items.push({
            id: raw["Id"] ?? null,
            date: datePrefix(iso) || null,
            start: iso || null,
            vak: f.vak || null,
            omschrijving: raw["Omschrijving"] ?? null,
            opmerking: raw["Opmerking"] ?? null,
            aantekening: raw["Aantekening"] ?? null,
            info_type: raw["InfoType"] ?? null,
            confidence: detection.confidence,
            source: detection.source,
            hint: detection.hint,
            docent: f.docentRedacted || null,
          });
        }
        items.sort((a, b) =>
          String(a["start"] ?? "").localeCompare(String(b["start"] ?? "")),
        );
        const out: Record<string, unknown> = {
          items,
          count: items.length,
          meta: { weeks, start: today, end, tests: items.length },
        };
        if (items.length === 0) {
          out["hint"] =
            `Geen toetsen gevonden in de komende ${weeks} weken; probeer een ruimer datumbereik / ander schooljaar.`;
        }
        return ok(toolName, out);
      }

      case "get_unfinished_homework": {
        const today = todayAmsterdam();
        const start = addDays(today, -14);
        const end = addDays(today, 42);
        const assignments = await fetchAssignmentsRange(ctx, start, end).catch(
          () => [],
        );
        const items: Array<Record<string, unknown>> = [];
        for (const a of assignments) {
          const closed = a["afgesloten"] === true;
          const submitted = !!String(a["ingeleverd_op"] ?? "").trim();
          const due = datePrefix(a["inleveren_voor"]);
          const inRange = !due || (due >= start && due <= end);
          if (!closed && !submitted && inRange)
            items.push({ ...a, source: "assignment" });
        }
        try {
          const fetch = await fetchCalendarChunks(ctx, start, end);
          for (const raw of fetch.items) {
            const infoType =
              typeof raw["InfoType"] === "number"
                ? (raw["InfoType"] as number)
                : 0;
            if (infoType !== 1) continue;
            if (raw["Afgerond"] === true) continue;
            const detection = detectTest({
              Type:
                typeof raw["Type"] === "number" ? (raw["Type"] as number) : 0,
              InfoType: infoType,
              Opmerking: asStr(raw["Opmerking"]),
              Aantekening: asStr(raw["Aantekening"]),
              Inhoud: asStr(raw["Inhoud"]),
              Omschrijving: asStr(raw["Omschrijving"]),
            });
            if (detection.isTest) continue;
            const evDate = rawCalendarDate(raw);
            if (evDate && (evDate < start || evDate > end)) continue;
            const f = rawCalendarFields(raw);
            items.push({
              source: "calendar",
              id: raw["Id"] ?? null,
              titel: raw["Omschrijving"] ?? null,
              vak: f.vak || null,
              date: rawCalendarDate(raw) || null,
              start: normalizeMagisterEventTime(asStr(raw["Start"]) ?? ""),
              omschrijving: raw["Inhoud"] ?? null,
              docent: f.docentRedacted || null,
            });
          }
        } catch {
          /* partial result is fine */
        }
        const out: Record<string, unknown> = {
          items,
          count: items.length,
          meta: { range: { start, end } },
        };
        if (items.length === 0) {
          out["hint"] =
            "Geen openstaand huiswerk gevonden; probeer een ruimer datumbereik / ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "list_subjects": {
        const today = todayAmsterdam();
        const years = await fetchSchoolyearsNormalized(ctx).catch(() => []);
        const current =
          years.find((y) => y["is_current"] === true) ?? years[0] ?? null;
        const seen = new Map<string, Record<string, unknown>>();
        if (current) {
          const id = Number(current["id"] ?? 0);
          if (id) {
            const einde = String(current["einde"] ?? "");
            const peildatum = today <= einde && einde ? today : einde || today;
            try {
              const data = (await get(
                ctx.be,
                ctx.tokens,
                `personen/${pid}/aanmeldingen/${id}/cijfers/cijferoverzichtvooraanmelding?actievePerioden=false&alleenBerekendeKolommen=false&alleenPTAKolommen=false&peildatum=${peildatum}`,
              )) as Record<string, unknown>;
              const vakkenRaw =
                data["CijferVakken"] ??
                asRecord(data["CijferOverzicht"])?.["CijferVakken"] ??
                [];
              for (const vRaw of Array.isArray(vakkenRaw) ? vakkenRaw : []) {
                const v = asRecord(vRaw) ?? {};
                const vak = asRecord(v["Vak"]) ?? {};
                const naam = String(vak["Omschrijving"] ?? "").trim();
                const afk = String(vak["Afkorting"] ?? "").trim();
                if (!naam && !afk) continue;
                const key = foldSearchText(naam || afk);
                if (!seen.has(key))
                  seen.set(key, {
                    id: vak["Id"] ?? null,
                    naam: naam || afk,
                    afkorting: afk || null,
                  });
              }
            } catch {
              /* fall through to recent grades */
            }
          }
        }
        if (seen.size === 0) {
          const grades = await fetchLatestGrades(ctx, 100, 0).catch(() => []);
          for (const g of grades) {
            const naam = String(g["vak"] ?? "").trim();
            if (!naam) continue;
            const key = foldSearchText(naam);
            if (!seen.has(key))
              seen.set(key, { id: null, naam, afkorting: null });
          }
        }
        const items = Array.from(seen.values()).sort((a, b) =>
          String(a["naam"] ?? "").localeCompare(String(b["naam"] ?? ""), "nl", {
            sensitivity: "base",
          }),
        );
        const out: Record<string, unknown> = {
          items,
          count: items.length,
          schoolyear_id: current?.["id"] ?? null,
          meta: { schoolyear_id: current?.["id"] ?? null },
        };
        if (items.length === 0) {
          out["hint"] = "Geen vakken gevonden; probeer een ander schooljaar.";
        }
        return ok(toolName, out);
      }

      case "list_teachers": {
        const teachers = await fetchTeachersWeb(ctx);
        const out: Record<string, unknown> = {
          items: teachers,
          count: teachers.length,
          meta: { range: "3-weken-venster" },
        };
        if (teachers.length === 0) {
          out["hint"] = "Geen docenten gevonden; probeer het later opnieuw.";
        }
        return ok(toolName, out);
      }

      case "get_current_time": {
        return ok(toolName, currentTimeJson());
      }

      case "get_server_info": {
        const now = nowAmsterdam();
        const version = PACKAGE_JSON.version as string;
        let person: Record<string, unknown> = {
          id: pid,
          name: null,
          class: null,
        };
        try {
          const profile = await get(ctx.be, ctx.tokens, `personen/${pid}`);
          person = personFromProfile(pid, asRecord(profile));
        } catch {
          /* best-effort */
        }
        const today = todayAmsterdam();
        let currentSchoolyear: unknown = null;
        try {
          const data = await get(
            ctx.be,
            ctx.tokens,
            `leerlingen/${pid}/aanmeldingen?begin=2013-01-01&einde=${today}`,
          );
          currentSchoolyear = pickCurrentSchoolyear(data, today);
        } catch {
          /* best-effort */
        }
        return ok(toolName, {
          app_version: version,
          tz: now.tz,
          now: now.iso,
          utc_offset: now.utcOffset,
          person,
          current_schoolyear: currentSchoolyear,
          scopes_granted: [
            "agenda",
            "huiswerk",
            "cijfers",
            "berichten",
            "plan",
            "todos",
            "notities",
            "xp",
            "info",
          ],
          write_enabled: true,
          tool_count: WEB_TOOL_DEFS.length,
          limits: serverLimits(),
        });
      }

      case "read_notes": {
        return ok(toolName, await webReadNotes());
      }

      case "append_note": {
        if (!(await notesWritable())) {
          return fail(
            toolName,
            "Notities bewerken staat uit (Instellingen > AI). Alleen lezen is mogelijk.",
          );
        }
        const text = strArg(args, "text");
        if (!text.trim())
          return fail(toolName, "Geen tekst opgegeven om te onthouden.");
        try {
          return ok(
            toolName,
            await webAppendNote(strArg(args, "section") || null, text),
          );
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "edit_note": {
        if (!(await notesWritable())) {
          return fail(
            toolName,
            "Notities bewerken staat uit (Instellingen > AI). Alleen lezen is mogelijk.",
          );
        }
        try {
          return ok(
            toolName,
            await webEditNote(
              strArg(args, "old_text"),
              strArg(args, "new_text"),
            ),
          );
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "replace_notes": {
        if (!(await notesWritable())) {
          return fail(
            toolName,
            "Notities bewerken staat uit (Instellingen > AI). Alleen lezen is mogelijk.",
          );
        }
        try {
          return ok(
            toolName,
            await webReplaceNote(
              strArg(args, "content"),
              intArg(args, "expected_revision", -1),
            ),
          );
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "get_today_summary": {
        const today = todayAmsterdam();
        const nextWeek = addDays(today, 7);
        const summary: Record<string, unknown> = {};
        try {
          const events = await get(
            ctx.be,
            ctx.tokens,
            `personen/${pid}/afspraken?tot=${today}&van=${today}`,
          );
          summary["vandaag_lessen"] = itemsOf(events)
            .filter((item) => !isHiddenSync(item))
            .map((item) => {
              const r = asRecord(item) ?? {};
              const docenten = r["Docenten"];
              return {
                ...r,
                Start: normalizeMagisterEventTime(r["Start"]) || r["Start"],
                Einde: normalizeMagisterEventTime(r["Einde"]) || r["Einde"],
                Docenten: Array.isArray(docenten)
                  ? redactDocentenArray(docenten)
                  : [],
              };
            });
        } catch {
          /* omit section */
        }
        try {
          const grades = await get(
            ctx.be,
            ctx.tokens,
            `personen/${pid}/cijfers/laatste?top=5&skip=0`,
          );
          const filtered = filterGradeItems(
            ctx,
            itemsOf(grades).map((item) => asRecord(item) ?? {}),
          ).kept;
          summary["recente_cijfers"] = filtered.map((item) => {
            const r = { ...item };
            if (typeof r["Docent"] === "string")
              r["Docent"] = redactTeacherNameStr(r["Docent"] as string);
            return r;
          });
        } catch {
          /* omit section */
        }
        try {
          const assignments = await get(
            ctx.be,
            ctx.tokens,
            `personen/${pid}/opdrachten?van=${today}&tot=${nextWeek}`,
          );
          summary["aankomende_opdrachten"] = itemsOf(assignments).map(
            (item) => {
              const r = asRecord(item) ?? {};
              const docenten = r["Docenten"];
              return {
                ...r,
                Docenten: Array.isArray(docenten)
                  ? redactDocentenArray(docenten)
                  : [],
              };
            },
          );
        } catch {
          /* omit section */
        }
        try {
          const folders = await get(
            ctx.be,
            ctx.tokens,
            "berichten/mappen/alle",
          );
          const unread = itemsOf(folders).reduce(
            (sum: number, f: unknown) =>
              sum +
              (Number(
                (asRecord(f) ?? {})["aantalOngelezen"] ??
                  (asRecord(f) ?? {})["AantalOngelezen"] ??
                  0,
              ) || 0),
            0,
          );
          summary["ongelezen_berichten"] = unread;
        } catch {
          /* omit section */
        }
        try {
          const absences = await get(
            ctx.be,
            ctx.tokens,
            `personen/${pid}/absenties?tot=${today}&van=${today}`,
          );
          summary["vandaag_absenties"] = itemsOf(absences);
        } catch {
          /* omit section */
        }
        return ok(toolName, summary);
      }

      case "list_files": {
        const scopeRaw = strArg(args, "scope") || "all";
        const scope = ["assignment", "message", "lesson"].includes(scopeRaw)
          ? scopeRaw
          : "all";
        const subjectFilter =
          strArg(args, "subject").trim().toLowerCase() || null;
        const startArg = strArg(args, "start").slice(0, 10);
        const endArg = strArg(args, "end").slice(0, 10);
        let range: CalendarRange;
        try {
          range = resolveCalendarRange(startArg, endArg, todayAmsterdam());
        } catch (e) {
          return fail(toolName, e);
        }
        const matchesSubject = (subject: string | null): boolean => {
          if (!subjectFilter) return true;
          return (subject ?? "").toLowerCase().includes(subjectFilter);
        };
        const harvested: HarvestedFile[] = [];

        if (scope === "all" || scope === "assignment") {
          try {
            const data = await get(
              ctx.be,
              ctx.tokens,
              `personen/${pid}/opdrachten?van=${range.start}&tot=${range.effectiveEnd}`,
            );
            for (const item of itemsOf(data)) {
              const r = asRecord(item) ?? {};
              const aid = r["Id"] as number | undefined;
              if (typeof aid !== "number" || !aid) continue;
              const rawBijlagen = Array.isArray(r["Bijlagen"])
                ? (r["Bijlagen"] as unknown[])
                : [];
              let src: Record<string, unknown> = r;
              if (rawBijlagen.length === 0) {
                try {
                  src = (await get(
                    ctx.be,
                    ctx.tokens,
                    `personen/${pid}/opdrachten/${aid}`,
                  )) as Record<string, unknown>;
                } catch {
                  continue;
                }
              }
              const vak = subjectNameOf(src["Vak"] ?? r["Vak"]);
              if (!matchesSubject(vak)) continue;
              const bijlagen = (asRecord(src)?.["Bijlagen"] as unknown[]) ?? [];
              harvestBijlagen(harvested, "assignment", `${aid}`, bijlagen, {
                subject: vak,
                title: (src["Titel"] as string | undefined) ?? null,
                due: (src["InleverenVoor"] as string | undefined) ?? null,
                date: null,
              });
            }
          } catch {
            // Assignment source best-effort; other sources still list.
          }
        }

        if (scope === "all" || scope === "message") {
          // Messages carry no subject; a subject filter excludes them.
          if (!subjectFilter) {
            try {
              const link = await inboxMessageLink(ctx);
              const msgs = await get(
                ctx.be,
                ctx.tokens,
                `${link}/berichten?top=10`,
              );
              for (const item of itemsOf(msgs).slice(0, 10)) {
                const r = asRecord(item) ?? {};
                const mid =
                  (r["Id"] as number | undefined) ??
                  (r["id"] as number | undefined) ??
                  0;
                if (!mid) continue;
                const rawBijlagen =
                  (r["Bijlagen"] as unknown[]) ??
                  (r["bijlagen"] as unknown[]) ??
                  [];
                let src: Record<string, unknown> = r;
                if (!Array.isArray(rawBijlagen) || rawBijlagen.length === 0) {
                  try {
                    src = (await get(
                      ctx.be,
                      ctx.tokens,
                      `berichten/${mid}`,
                    )) as Record<string, unknown>;
                  } catch {
                    continue;
                  }
                }
                const bijlagen =
                  (src["Bijlagen"] as unknown[]) ??
                  (src["bijlagen"] as unknown[]) ??
                  [];
                if (!Array.isArray(bijlagen) || bijlagen.length === 0) continue;
                harvestBijlagen(harvested, "message", `${mid}`, bijlagen, {
                  subject: null,
                  title:
                    ((src["Onderwerp"] ?? src["onderwerp"]) as
                      string | undefined) ?? null,
                  due: null,
                  date:
                    ((src["DatumVerzonden"] ??
                      src["verzondenOp"] ??
                      src["VerzondenOp"]) as string | undefined) ?? null,
                });
              }
            } catch {
              // Message source best-effort.
            }
          }
        }

        if (scope === "all" || scope === "lesson") {
          try {
            const data = await get(
              ctx.be,
              ctx.tokens,
              `personen/${pid}/afspraken?tot=${range.effectiveEnd}&van=${range.start}`,
            );
            for (const item of itemsOf(data)) {
              if (isHiddenSync(item)) continue;
              const r = asRecord(item) ?? {};
              const bijlagen =
                (r["Bijlagen"] as unknown[]) ??
                (r["bijlagen"] as unknown[]) ??
                [];
              if (!Array.isArray(bijlagen) || bijlagen.length === 0) continue;
              const vakken = r["Vakken"];
              const vak = Array.isArray(vakken)
                ? subjectNameOf(asRecord(vakken[0])?.["Naam"])
                : null;
              if (!matchesSubject(vak)) continue;
              const start = (r["Start"] as string | undefined) ?? "";
              harvestBijlagen(
                harvested,
                "lesson",
                `${(r["Id"] as number | undefined) ?? 0}`,
                bijlagen,
                {
                  subject: vak,
                  title: (r["Omschrijving"] as string | undefined) ?? null,
                  due: null,
                  date: /^\d{4}-\d{2}-\d{2}/.test(start)
                    ? start.slice(0, 10)
                    : null,
                },
              );
            }
          } catch {
            // Lesson source best-effort.
          }
        }

        const total = harvested.length;
        const truncated = total > 100;
        const files = (truncated ? harvested.slice(0, 100) : harvested).map(
          ({ url: _url, ...pub }) => pub,
        );
        return ok(toolName, {
          files,
          count: files.length,
          total,
          truncated,
          scope,
          window_default: range.windowDefault,
        });
      }

      case "read_attachment_text": {
        const fileId = strArg(args, "file_id");
        const urlArg = strArg(args, "url");
        const filenameArg = strArg(args, "filename");
        const offset = Math.max(0, intArg(args, "offset", 0));
        const maxChars = Math.min(
          DEFAULT_PAGE_CHARS,
          Math.max(1, intArg(args, "max_chars", DEFAULT_PAGE_CHARS)),
        );
        const endpoint = ctx.tokens.apiEndpoint.replace(/\/$/, "");
        const cacheKey = fileId ? `id:${fileId}` : `url:${urlArg}`;

        let targetUrl: string;
        let name: string;
        if (fileId) {
          const ref = registryGet(fileId);
          if (!ref)
            return fail(
              toolName,
              "Onbekend file_id. Roep eerst list_files aan.",
            );
          targetUrl = ref.url;
          name = ref.name;
        } else {
          if (!urlArg) return fail(toolName, "Geen file_id of URL opgegeven.");
          const check = validateAttachmentUrl(urlArg, endpoint);
          if (!check.ok) return fail(toolName, check.reason);
          targetUrl = urlArg;
          name = filenameArg || baseNameOf(urlArg);
        }

        const cached = cacheGet(cacheKey, targetUrl);
        if (cached) {
          if (offset > cached.total_chars) {
            return fail(
              toolName,
              `Offset ${offset} voorbij het einde (${cached.total_chars} tekens).`,
            );
          }
          const { page, nextOffset, total } = pageText(
            cached.text,
            offset,
            maxChars,
          );
          return ok(toolName, {
            name: cached.name,
            total_chars: total,
            offset,
            next_offset: nextOffset,
            text: page,
            truncated: cached.truncated,
            cached: true,
          });
        }

        const preReason = unsupportedReason(name, "", false);
        if (preReason) return unreadable(toolName, preReason);

        const resolved = await resolveToBytes(ctx, targetUrl);
        if (!resolved)
          return fail(toolName, "Kon download-link niet resolven.");
        if (resolved.bytes.length > MAX_DOWNLOAD_BYTES) {
          return fail(
            toolName,
            `Bestand te groot (${(resolved.bytes.length / 1048576).toFixed(1)} MB, max 15 MB).`,
          );
        }
        const postReason = unsupportedReason(name, resolved.contentType, false);
        if (postReason) return unreadable(toolName, postReason);

        let raw: string;
        try {
          raw = await extractText(resolved.bytes, name, resolved.contentType);
        } catch (e) {
          return fail(toolName, e instanceof Error ? e.message : String(e));
        }
        if (isEmptyText(raw))
          return unreadable(toolName, "geen tekstlaag (gescand)");
        const [capped, truncated] = capExtracted(raw);
        const total = Array.from(capped).length;
        if (offset > total) {
          return fail(
            toolName,
            `Offset ${offset} voorbij het einde (${total} tekens).`,
          );
        }
        cachePut(cacheKey, {
          url: targetUrl,
          name,
          text: capped,
          total_chars: total,
          size_bytes: resolved.bytes.length,
          truncated,
        });
        const { page, nextOffset } = pageText(capped, offset, maxChars);
        return ok(toolName, {
          name,
          total_chars: total,
          offset,
          next_offset: nextOffset,
          text: page,
          truncated,
        });
      }

      case "calculate_grade_scenario": {
        return calculateScenario(ctx, args);
      }

      case "create_calendar_event": {
        const startRaw = strArg(args, "start");
        const eindeRaw = strArg(args, "einde");
        const omschrijving = strArg(args, "omschrijving");
        if (!startRaw || !eindeRaw || !omschrijving) {
          return fail(toolName, "Start, einde en omschrijving zijn verplicht.");
        }
        let start: string;
        let einde: string;
        try {
          start = toAmsterdamIso(startRaw);
          einde = toAmsterdamIso(eindeRaw);
        } catch (e) {
          return fail(toolName, e);
        }
        const action_id = stageAction("create_calendar_event", {
          ...args,
          start,
          einde,
        });
        return ok(toolName, {
          status: "pending_user_confirmation",
          action_id,
          action_type: "create_calendar_event",
          start,
          einde,
          omschrijving,
          message:
            "De agenda-afspraak is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS aangemaakt. Vertel de gebruiker dat er bevestiging nodig is.",
        });
      }

      case "update_calendar_event": {
        try {
          const patch = normalizeCalendarUpdateArgs(args);
          const id = patch["id"] as number;
          const raw = await fetchCalendarEventRaw(ctx, id);
          guardPersonalEventForWrite(raw, "gewijzigd");
          const updated = applyCalendarPatch(raw, patch);
          const before = calendarSnapshotFromRaw(raw);
          const after = calendarSnapshotFromRaw(updated);
          const action_id = stageAction("update_calendar_event", patch);
          return ok(toolName, {
            status: "pending_user_confirmation",
            action_id,
            action_type: "update_calendar_event",
            id,
            omschrijving: after.omschrijving,
            start: after.start,
            einde: after.einde,
            changes: patch,
            snapshot: snapshotJson(before),
            message: `De wijziging van agenda-afspraak '${after.omschrijving}' is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS gewijzigd. Vertel de gebruiker dat er bevestiging nodig is.`,
          });
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "delete_calendar_event": {
        try {
          const id = calendarArgId(args);
          if (!id) return fail(toolName, "Geef een geldig agenda-item ID op.");
          const raw = await fetchCalendarEventRaw(ctx, id);
          guardPersonalEventForWrite(raw, "verwijderd");
          const snapshot = calendarSnapshotFromRaw(raw);
          const action_id = stageAction("delete_calendar_event", { id });
          return ok(toolName, {
            status: "pending_user_confirmation",
            action_id,
            action_type: "delete_calendar_event",
            id,
            snapshot: snapshotJson(snapshot),
            message: `Het verwijderen van agenda-afspraak '${snapshot.omschrijving}' is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS verwijderd. Vertel de gebruiker dat er bevestiging nodig is.`,
          });
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "delete_calendar_events": {
        try {
          const ids = parseCalendarIds(args);
          const confirm = confirmFlag(args);
          const targets = await collectCalendarDeleteTargets(ctx, ids);
          const events = targets.map((t) => snapshotJson(t.snapshot));
          if (!confirm) {
            return ok(toolName, {
              status: "preview",
              count: events.length,
              events,
              requires_confirmation: true,
              message:
                "Er is nog niets verwijderd. Laat de gebruiker dit bevestigen en roep delete_calendar_events opnieuw aan met confirm=true.",
            });
          }
          const action_id = stageAction("delete_calendar_events", {
            ids,
            confirm: true,
          });
          return ok(toolName, {
            status: "pending_user_confirmation",
            action_id,
            action_type: "delete_calendar_events",
            ids,
            count: events.length,
            events,
            message: `Het verwijderen van ${events.length} agenda-afspraak(en) is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS verwijderd. Vertel de gebruiker dat er bevestiging nodig is.`,
          });
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "undo_last_calendar_change": {
        const list = calendarUndoStore.get(ctx.personId);
        const entry = list?.[list.length - 1];
        if (!entry) return fail(toolName, "Niets om ongedaan te maken.");
        const undo_action = entry.action;
        const count =
          entry.action === "delete" ? (entry.snapshots?.length ?? 0) : null;
        const omschrijving =
          entry.action === "delete"
            ? (entry.snapshots?.[0]?.omschrijving ?? null)
            : typeof entry.before?.["Omschrijving"] === "string"
              ? (entry.before["Omschrijving"] as string)
              : null;
        const action_id = stageAction("undo_last_calendar_change", {});
        return ok(toolName, {
          status: "pending_user_confirmation",
          action_id,
          action_type: "undo_last_calendar_change",
          undo_action,
          count,
          omschrijving,
          message:
            "Het ongedaan maken van de laatste agendawijziging is klaargezet en wacht op bevestiging door de gebruiker. Er is nog NIETS hersteld. Vertel de gebruiker dat er bevestiging nodig is.",
        });
      }

      case "download_file": {
        const url = strArg(args, "url");
        if (!url) return fail(toolName, "Geen URL opgegeven.");
        const endpoint = ctx.tokens.apiEndpoint.replace(/\/$/, "");
        const check = validateAttachmentUrl(url, endpoint);
        if (!check.ok) return fail(toolName, check.reason);
        const resolved = await resolveToBytes(ctx, url);
        if (!resolved)
          return fail(toolName, "Kon download-link niet resolven.");
        if (resolved.bytes.length > MAX_DOWNLOAD_BYTES) {
          return fail(
            toolName,
            `Bestand te groot (${(resolved.bytes.length / 1048576).toFixed(1)} MB, max 15 MB).`,
          );
        }
        // Cap the read: report size/type without pulling multi-MB blobs fully
        // into the model context (desktop downloads fully; browsers shouldn't).
        return ok(toolName, {
          url,
          size_bytes: resolved.bytes.length,
          size_mb: resolved.bytes.length / 1048576,
          mime_type: resolved.contentType,
          capped: false,
          message:
            "Het bestand is gedownload. De AI kan de inhoud niet lezen, maar je kunt het openen via de link.",
        });
      }

      case "get_ai_schedule": {
        const startArg = strArg(args, "start").slice(0, 10);
        const endArg = strArg(args, "end").slice(0, 10);
        const offset = intArg(args, "offset", 0);
        const limit = intArg(args, "limit", CALENDAR_DEFAULT_LIMIT);
        let range: CalendarRange;
        try {
          range = resolveCalendarRange(startArg, endArg, todayAmsterdam());
        } catch (e) {
          return fail(toolName, e);
        }
        const fetched = await getAiSchedule(
          `${range.start}T00:00:00`,
          `${range.effectiveEnd}T23:59:59`,
        );
        const sorted = [...fetched].sort((a, b) =>
          a.start < b.start ? -1 : a.start > b.start ? 1 : 0,
        );
        const { page, truncated, nextOffset } = paginateItems(
          sorted,
          offset,
          limit,
        );
        return ok(toolName, {
          items: page,
          count: page.length,
          meta: {
            requested: { start: range.start, end: range.end },
            effective: { start: range.start, end: range.effectiveEnd },
            clamped: range.clamped,
            returned: page.length,
            total: sorted.length,
            truncated,
            next_offset: nextOffset,
            window_default: range.windowDefault,
          },
        });
      }

      case "create_ai_schedule_item": {
        const itemType = strArg(args, "item_type") || "custom";
        const validTypes = [
          "assignment_work",
          "study_block",
          "homework_review",
          "custom",
          "break",
          "free_time",
          "sleep",
        ];
        let startWall: string;
        let endWall: string;
        try {
          startWall = toAmsterdamWall(strArg(args, "start"));
          endWall = toAmsterdamWall(strArg(args, "end"));
        } catch (e) {
          return fail(toolName, e);
        }
        const { lessons, checked } = await fetchPlanLessons(
          ctx,
          startWall,
          endWall,
        );
        try {
          const created = await aiCreatePlanItem(
            {
              title: strArg(args, "title"),
              description: strArg(args, "description") || undefined,
              item_type: (validTypes.includes(itemType)
                ? itemType
                : "custom") as AiScheduleItem["item_type"],
              start: startWall,
              end: endWall,
              urgency: intArg(args, "urgency", 3),
              related_assignment_id:
                intArg(args, "related_assignment_id", 0) || undefined,
              related_subject: strArg(args, "related_subject") || undefined,
              estimated_minutes:
                intArg(args, "estimated_minutes", 0) || undefined,
            },
            lessons,
            checked,
          );
          return ok(toolName, created);
        } catch (e) {
          if (e instanceof PlanGuardrailError) {
            return {
              tool: toolName,
              success: false,
              data: {
                reason: e.message,
                conflict_with: e.conflictWith,
                suggestions: e.suggestions,
                lessons_checked: e.lessonsChecked,
              },
              error: `${e.message} Kies een van de voorgestelde vrije plekken.`,
            };
          }
          return fail(toolName, e);
        }
      }

      case "update_ai_schedule_item": {
        const id = strArg(args, "id");
        if (!id) return fail(toolName, "ID is verplicht.");
        let current: AiScheduleItem;
        try {
          current = await getAiScheduleItem(id);
        } catch (e) {
          return fail(toolName, e);
        }
        const patched: AiScheduleItem = { ...current };
        const maybeStr = (k: string): void => {
          const v = strArg(args, k);
          if (v) (patched as unknown as Record<string, unknown>)[k] = v;
        };
        maybeStr("title");
        maybeStr("description");
        const newType = strArg(args, "item_type");
        if (
          newType &&
          [
            "assignment_work",
            "study_block",
            "homework_review",
            "custom",
            "break",
            "free_time",
            "sleep",
          ].includes(newType)
        ) {
          patched.item_type = newType as AiScheduleItem["item_type"];
        }
        for (const k of ["start", "end"] as const) {
          const v = strArg(args, k);
          if (v) {
            try {
              patched[k] = toAmsterdamWall(v);
            } catch (e) {
              return fail(toolName, e);
            }
          }
        }
        if (typeof args["urgency"] === "number")
          patched.urgency = intArg(args, "urgency", 3);
        if (typeof args["estimated_minutes"] === "number") {
          patched.estimated_minutes =
            intArg(args, "estimated_minutes", 0) || null;
        }
        if (typeof args["status"] === "string" && args["status"]) {
          patched.status = strArg(args, "status") as AiScheduleItem["status"];
        }
        const { lessons, checked } = await fetchPlanLessons(
          ctx,
          patched.start,
          patched.end,
        );
        try {
          return ok(
            toolName,
            await aiUpdatePlanItem(patched, lessons, checked),
          );
        } catch (e) {
          if (e instanceof PlanGuardrailError) {
            return {
              tool: toolName,
              success: false,
              data: {
                reason: e.message,
                conflict_with: e.conflictWith,
                suggestions: e.suggestions,
                lessons_checked: e.lessonsChecked,
              },
              error: `${e.message} Kies een van de voorgestelde vrije plekken.`,
            };
          }
          return fail(toolName, e);
        }
      }

      case "complete_ai_schedule_item": {
        const id = strArg(args, "id");
        if (!id) return fail(toolName, "ID is verplicht.");
        try {
          await completeAiScheduleItem(id);
          return ok(toolName, { id, status: "completed" });
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "dismiss_ai_schedule_item": {
        const id = strArg(args, "id");
        if (!id) return fail(toolName, "ID is verplicht.");
        try {
          await dismissAiScheduleItem(id);
          return ok(toolName, { id, status: "dismissed" });
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "delete_ai_schedule_item": {
        const id = strArg(args, "id");
        if (!id) return fail(toolName, "ID is verplicht.");
        try {
          await deleteAiScheduleItem(id);
          return ok(toolName, { id, status: "deleted" });
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "move_ai_schedule_item": {
        const id = strArg(args, "id");
        const newStartRaw = strArg(args, "new_start");
        if (!id || !newStartRaw)
          return fail(toolName, "ID en new_start zijn verplicht.");
        let newStart: string;
        try {
          newStart = toAmsterdamWall(newStartRaw);
        } catch (e) {
          return fail(toolName, e);
        }
        const { lessons, checked } = await fetchPlanLessons(
          ctx,
          newStart,
          newStart,
        );
        try {
          return ok(
            toolName,
            await moveAiScheduleItem(id, newStart, lessons, checked),
          );
        } catch (e) {
          if (e instanceof PlanGuardrailError) {
            return {
              tool: toolName,
              success: false,
              data: {
                reason: e.message,
                conflict_with: e.conflictWith,
                suggestions: e.suggestions,
                lessons_checked: e.lessonsChecked,
              },
              error: `${e.message} Kies een van de voorgestelde vrije plekken.`,
            };
          }
          return fail(toolName, e);
        }
      }

      case "get_plan_settings": {
        return ok(toolName, getPlanSettings());
      }

      case "get_free_slots": {
        const date = strArg(args, "date").slice(0, 10);
        const end = strArg(args, "end").slice(0, 10) || null;
        const minMinutes = intArg(args, "min_minutes", 0);
        if (date && end && end < date) {
          return fail(
            toolName,
            "Einddatum ligt voor startdatum. Wissel ze om.",
          );
        }
        if (date && end && diffDays(date, end) > CALENDAR_MAX_SPAN_DAYS) {
          return fail(
            toolName,
            `Bereik te groot (max ${CALENDAR_MAX_SPAN_DAYS} dagen). Vernauw het bereik.`,
          );
        }
        const { lessons, checked } = await fetchPlanLessons(
          ctx,
          date || undefined,
          (end || date || undefined) ?? undefined,
        );
        try {
          const result = await getFreeSlots(
            date,
            end,
            Math.max(0, minMinutes),
            lessons,
            checked,
          );
          const slots = result.slots.map((s) => ({
            ...s,
            start: toAmsterdamIso(s.start),
            end: toAmsterdamIso(s.end),
          }));
          return ok(toolName, { ...result, slots });
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "set_homework_duration": {
        const assignmentId = intArg(args, "assignment_id", 0);
        const minutes = intArg(args, "estimated_minutes", 0);
        if (!assignmentId || !minutes) {
          return fail(
            toolName,
            "assignment_id en estimated_minutes zijn verplicht.",
          );
        }
        try {
          return ok(
            toolName,
            await setHomeworkDuration(
              assignmentId,
              minutes,
              typeof args["urgency"] === "number"
                ? intArg(args, "urgency", 3)
                : undefined,
            ),
          );
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "run_update_ai_schedule": {
        try {
          const items = await updateAiSchedule();
          const total = items.length;
          const page = items.slice(0, 60);
          // Summarise what actually changed so the model reports accurately
          // instead of claiming a generic success (mirrors desktop).
          let nStudy = 0;
          let nWork = 0;
          let nReview = 0;
          const testsCovered: string[] = [];
          for (const it of items) {
            if (it.item_type === "study_block") {
              nStudy += 1;
              if (it.id.startsWith("study-test-")) {
                const entry = `${it.related_subject ?? "onbekend vak"} (${(it.start ?? "?").slice(0, 10)})`;
                if (!testsCovered.includes(entry)) testsCovered.push(entry);
              }
            } else if (it.item_type === "assignment_work") {
              nWork += 1;
            } else if (it.item_type === "homework_review") {
              nReview += 1;
            }
          }
          return ok(toolName, {
            items: page,
            count: page.length,
            total,
            truncated: total > page.length,
            message: "Planning bijgewerkt voor deze week + volgende week.",
            summary: {
              study_blocks: nStudy,
              work_blocks: nWork,
              review_blocks: nReview,
              tests_covered: testsCovered,
            },
          });
        } catch (e) {
          return fail(toolName, e);
        }
      }

      case "undo_last_ai_plan_change": {
        try {
          return ok(toolName, await undoLastAiPlanChange());
        } catch (e) {
          return fail(toolName, e);
        }
      }

      default:
        return fail(toolName, `Onbekende tool: ${toolName}`);
    }
  } catch (e) {
    return fail(toolName, e);
  }
}

async function calculateScenario(
  ctx: WebToolContext,
  args: Record<string, unknown>,
): Promise<WebToolResult> {
  const toolName = "calculate_grade_scenario";
  const decimalPoints = Math.max(0, intArg(args, "decimal_points", 2));
  const peildatumRaw = strArg(args, "peildatum");
  const today = todayAmsterdam();
  const peil = peildatumRaw.length >= 10 ? peildatumRaw.slice(0, 10) : today;
  let resolved: {
    tp: number;
    tw: number;
    count: number;
    subjectName: string;
    allSubjects: Array<[string, number]>;
  };
  try {
    resolved = await resolveScenarioGrades(ctx, args, peil);
  } catch (e) {
    return fail(toolName, e);
  }
  const { tp, tw, count, subjectName, allSubjects } = resolved;

  const targetAverage =
    typeof args["target_average"] === "number"
      ? (args["target_average"] as number)
      : null;
  const nextGrade =
    typeof args["next_grade"] === "number"
      ? (args["next_grade"] as number)
      : null;
  const nextGradeWeight =
    typeof args["next_grade_weight"] === "number"
      ? (args["next_grade_weight"] as number)
      : 1;
  const remainingTests =
    typeof args["remaining_tests"] === "number"
      ? Math.trunc(args["remaining_tests"] as number)
      : null;
  const threshold =
    typeof args["threshold"] === "number"
      ? (args["threshold"] as number)
      : null;
  const simulation: GradePoint[] = Array.isArray(args["simulation_grades"])
    ? (args["simulation_grades"] as unknown[])
        .map((g) => {
          const r = asRecord(g);
          if (!r) return null;
          let value: number | null = null;
          if (typeof r["value"] === "number") value = r["value"] as number;
          else if (typeof r["cijfer"] === "number")
            value = r["cijfer"] as number;
          else if (typeof r["cijfer"] === "string")
            value = parseDutchGrade(r["cijfer"] as string);
          if (value == null) return null;
          const weight =
            typeof r["weight"] === "number"
              ? (r["weight"] as number)
              : typeof r["weging"] === "number"
                ? (r["weging"] as number)
                : 1;
          return { value, weight };
        })
        .filter((g): g is GradePoint => g !== null)
    : [];
  const includeSimulation =
    typeof args["include_simulation"] === "boolean"
      ? (args["include_simulation"] as boolean)
      : true;

  const currentAvg = tw > 0 ? tp / tw : 0;
  const result: Record<string, unknown> = {
    subject: subjectName,
    current_average: currentAvg.toFixed(decimalPoints),
    current_average_numeric: numOrNull(currentAvg),
    total_points: numOrNull(tp),
    total_weight: numOrNull(tw),
    grade_count: count,
    peildatum: peil,
  };

  if (targetAverage != null) {
    const req = requiredGrade(
      tp,
      tw,
      targetAverage,
      nextGradeWeight,
      simulation,
      decimalPoints,
    );
    result["required_grade"] = req;
    const n = Number(req);
    if (Number.isFinite(n)) result["required_grade_numeric"] = n;
    result["target_average"] = numOrNull(targetAverage);
    result["required_grade_grade_weight"] = numOrNull(nextGradeWeight);
  }

  if (nextGrade != null) {
    const withNext = [
      ...simulation,
      { value: nextGrade, weight: nextGradeWeight },
    ];
    const pa = predictedAverage(
      tp,
      tw,
      withNext,
      includeSimulation,
      decimalPoints,
    );
    result["predicted_average"] = pa;
    const n = Number(pa);
    if (Number.isFinite(n)) result["predicted_average_numeric"] = n;
    result["average_for_grade"] = averageForGrade(
      tp,
      tw,
      nextGrade,
      nextGradeWeight,
      decimalPoints,
    );
    result["next_grade"] = numOrNull(nextGrade);
    result["next_grade_weight"] = numOrNull(nextGradeWeight);
    if (remainingTests != null) {
      const rt = Math.max(0, remainingTests);
      const pe = predictedEnd(tp, tw, rt, nextGrade);
      result["predicted_end"] = pe.toFixed(decimalPoints);
      result["predicted_end_remaining_tests"] = remainingTests;
    }
    if (allSubjects.length > 0) {
      const replacement = Number(pa);
      result["new_overall_average"] = newOverallAverage(
        allSubjects,
        subjectName,
        Number.isFinite(replacement) ? replacement : currentAvg,
        decimalPoints,
      );
    }
  }

  if (threshold != null) {
    result["threshold"] = numOrNull(threshold);
    const pass = minGradeForPass(tp, tw, threshold);
    result["min_grade_for_pass"] =
      pass.kind === "needed"
        ? pass.value
        : pass.kind === "already_passing"
          ? "already_passing"
          : "impossible";
  }

  return ok(toolName, result);
}

/**
 * Execute a staged action after explicit user confirmation. The ONLY path
 * that performs real writes — replay endpoints mirror desktop
 * `execute_pending_action` exactly (including its dedicated send/read
 * endpoints, which differ from the regular commands).
 */
export async function confirmWebPendingAction(
  ctx: WebToolContext,
  actionId: string,
): Promise<unknown> {
  prunePendingActions();
  const entry = pendingActions.get(actionId);
  if (!entry)
    throw new Error(
      "Actie verlopen of onbekend — vraag de AI het opnieuw klaar te zetten.",
    );
  pendingActions.delete(actionId);
  const args = entry.args;
  const pid = ctx.personId;

  switch (entry.action.action_type) {
    case "send_message": {
      const subject = strArg(args, "subject");
      const body = strArg(args, "body");
      const recipients = (
        Array.isArray(args["recipients"])
          ? (args["recipients"] as unknown[])
          : []
      ).map((r) => {
        const rr = asRecord(r) ?? {};
        return {
          id: typeof rr["id"] === "number" ? rr["id"] : 0,
          type: typeof rr["type"] === "string" ? rr["type"] : "leerling",
        };
      });
      await ctx.be.magister(ctx.tokens, "POST", "berichten/verzenden", {
        ontvangers: recipients,
        kopieOntvangers: [],
        blindeKopieOntvangers: [],
        heeftPrioriteit: false,
        inhoud: body,
        onderwerp: subject,
        verzendOptie: "standaard",
        bijlagen: [],
      });
      return { status: "verzonden", subject };
    }

    case "mark_messages_read": {
      const message_ids = (
        Array.isArray(args["message_ids"])
          ? (args["message_ids"] as unknown[])
          : []
      ).filter(
        (v): v is number => typeof v === "number" && Number.isInteger(v),
      );
      await ctx.be.magister(ctx.tokens, "PUT", "berichten/gelezen", {
        BerichtIds: message_ids,
      });
      return { status: "gemarkeerd", aantal: message_ids.length };
    }

    case "create_calendar_event": {
      const start = toAmsterdamIso(strArg(args, "start"));
      const einde = toAmsterdamIso(strArg(args, "einde"));
      const duurt_hele_dag = args["duurt_hele_dag"] === true;
      const omschrijving = strArg(args, "omschrijving").trim();
      const lokatie = strArg(args, "lokatie").trim() || null;
      const inhoud = strArg(args, "inhoud").trim() || null;
      // Live-probed 2026-09: content on Type 1 needs InfoType 6, 0 when empty.
      const info_type = inhoud ? 6 : 0;
      const body: Record<string, unknown> = {
        Start: start,
        Einde: einde,
        DuurtHeleDag: duurt_hele_dag,
        Omschrijving: omschrijving,
        Type: 1,
        Status: 2,
        InfoType: info_type,
      };
      if (lokatie) body["Lokatie"] = lokatie;
      if (inhoud) body["Inhoud"] = inhoud;
      await ctx.be.magister(
        ctx.tokens,
        "POST",
        `personen/${pid}/afspraken`,
        body,
      );
      return { status: "aangemaakt", omschrijving };
    }

    case "update_calendar_event":
      return webCalendarUpdateDirect(ctx, args);

    case "delete_calendar_event":
      return webCalendarDeleteDirect(ctx, args);

    case "delete_calendar_events":
      return webCalendarBulkDeleteDirect(ctx, { ...args, confirm: true });

    case "undo_last_calendar_change":
      return webCalendarUndoDirect(ctx);

    case "plan_add_batch":
      return confirmWebPlanAddBatch(
        ctx,
        entry.action.action_id ?? actionId,
        args,
      );

    default:
      throw new Error(`Onbekend actietype: ${entry.action.action_type}`);
  }
}
