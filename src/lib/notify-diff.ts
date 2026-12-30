/**
 * Pure diff for the desktop/web notification engine.
 *
 * This is a TypeScript port of `SyncStateManager.detectChanges` and
 * `CalendarChanges.diff` (Kotlin, Android background sync). The thresholds,
 * titles and bodies must stay identical so a desktop/web user sees the same
 * notifications as on Android. Android itself never loads this module.
 *
 * Golden cases live in `notify-diff.test.ts`.
 */

import { addDays, todayAmsterdam } from "./ai-time.ts";

/** Minimal shapes of the Magister payloads the engine compares. */
export interface RawMessage {
  id?: number | null;
  onderwerp?: string | null;
  van?: {
    voornaam?: string | null;
    achternaam?: string | null;
    naam?: string | null;
  } | null;
  afzender?: { naam?: string | null } | null;
  afzenderNaam?: string | null;
  verzondenOp?: string | null;
  datum?: string | null;
}

export interface RawGrade {
  CijferId?: number | null;
  CijferStr?: string | null;
  CijferKolom?: {
    KolomOmschrijving?: string | null;
    KolomNaam?: string | null;
  } | null;
  omschrijving?: string | null;
  Vak?: { Omschrijving?: string | null; Afkorting?: string | null } | null;
  vakNaam?: string | null;
  DatumIngevoerd?: string | null;
  /** Fallback identity persisted in seen-state when CijferId is missing/<=0. */
  Key?: string | null;
}

export interface RawAssignment {
  Id?: number | null;
  Titel?: string | null;
  InleverenVoor?: string | null;
}

export interface RawCalendarEvent {
  Id?: number | null;
  Start?: string | null;
  Einde?: string | null;
  Omschrijving?: string | null;
  Lokatie?: string | null;
  Status?: number | null;
  Lokalen?: Array<{ Naam?: string | null }> | null;
  Docenten?: Array<{ Naam?: string | null }> | null;
}

export type NotifyEventType =
  "message" | "grade" | "deadline" | "calendar" | "test";

export type NotifyPage =
  "messages" | "grades" | "assignments" | "calendar" | "dashboard";

export type CalendarChangeKind =
  "new" | "removed" | "cancelled" | "moved" | "room" | "teacher";

export interface NotifyCalendarChange {
  id: number;
  title: string;
  start: string;
  end: string;
  kinds: CalendarChangeKind[];
  oldStart?: string;
  oldEnd?: string;
  oldRoom?: string;
  newRoom?: string;
  oldTeacher?: string;
  newTeacher?: string;
}

export interface NotifyEvent {
  type: NotifyEventType;
  title: string;
  body: string;
  page: NotifyPage;
  /** Magister id of the first item in the batch, when there is one. */
  id?: string;
  /** Port of `calculateOverallRelevanceScore` (informational). */
  relevance?: number;
  /** Only for calendar events: what changed, for a future popup. */
  changes?: NotifyCalendarChange[];
}

/** Current persisted state schema: v2 adds grade identity fallback keys. */
export const NOTIFY_STATE_VERSION = 2 as const;

/** Persisted seen-state per person, stored in IndexedDB `friday-notify`. */
export interface NotifyBaseline {
  /** Legacy v1 states are migrated by seeding the grade baseline silently. */
  version: 1 | 2;
  messages?: RawMessage[];
  grades?: RawGrade[];
  assignments?: RawAssignment[];
  calendar?: RawCalendarEvent[];
  /** When `calendar` was fetched. Defines the window both syncs covered. */
  calendarSyncedAt?: number;
  /** assignment id -> time we sent a deadline notification (7 day TTL). */
  notifiedDeadlines?: Record<string, number>;
  /**
   * grade id -> first time a successful fetch stopped returning it. Kept for
   * 10 days (mirrors `hidden-grades.ts` HIDDEN_GRADE_DAYS) so a school-hidden
   * grade returning later is not announced as a brand-new grade. Shared with
   * the Rust notifier (`shared/notify-spec/*.json`).
   */
  missingGrades?: Record<string, number>;
  lastSync?: number;
}

/**
 * Visibility context for grade notifications. Fail-closed: when omitted,
 * `gradeReveal` behaves as `true` with an empty opened set, so an unrevealed
 * grade's value (and course/column detail) never ends up in title/body.
 */
export interface DiffNotifyOptions {
  /** Setting `gradeReveal`: true means hide grades until opened. Default true. */
  gradeReveal?: boolean;
  /** CijferIds the user has opened (only relevant while gradeReveal is on). */
  openedGradeIds?: Array<number | string>;
}

/** `null` means that section's fetch failed (no notifications, keep baseline). */
export interface NotifySections {
  messages?: RawMessage[] | null;
  grades?: RawGrade[] | null;
  assignments?: RawAssignment[] | null;
  calendar?: RawCalendarEvent[] | null;
}

export interface NotifyDiffResult {
  events: NotifyEvent[];
  state: NotifyBaseline;
}

const DEADLINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
/** Keep school-hidden grade ids this long (hidden-grades.ts HIDDEN_GRADE_DAYS). */
const HIDDEN_GRADE_TTL_MS = 10 * 24 * 60 * 60 * 1000;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Like `JSONObject.optString(key, fallback)`: empty strings stay empty. */
function optString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asArray<T>(value: unknown): T[] | undefined {
  return Array.isArray(value) ? (value as T[]) : undefined;
}

// ─── Messages ───────────────────────────────────────────────────────────────

function extractSenderName(message: RawMessage): string {
  const van = message.van;
  if (van) {
    const lastName = str(van.achternaam);
    const firstName = str(van.voornaam);
    if (lastName) return firstName ? `${firstName} ${lastName}` : lastName;
    return optString(van.naam, "Onbekend");
  }
  const afzender = message.afzender;
  if (afzender) return optString(afzender.naam, "Onbekend");
  return optString(message.afzenderNaam, "Onbekend");
}

function detectNewMessages(
  previous: RawMessage[] | undefined,
  current: RawMessage[],
): RawMessage[] {
  if (current.length === 0 || previous === undefined) return [];
  const previousIds = new Set(
    previous.map((m) => num(m.id)).filter((id) => id > 0),
  );
  return current.filter((m) => {
    const id = num(m.id);
    return id > 0 && !previousIds.has(id);
  });
}

// ─── Grades ─────────────────────────────────────────────────────────────────

function extractCourseName(grade: RawGrade): string {
  const vak = grade.Vak;
  if (vak) {
    return optString(vak.Omschrijving, str(vak.Afkorting));
  }
  return str(grade.vakNaam);
}

function extractColumnName(grade: RawGrade): string {
  const kolom = grade.CijferKolom;
  if (kolom && typeof kolom === "object" && !Array.isArray(kolom)) {
    const desc = optString(kolom.KolomOmschrijving, "");
    if (desc) return desc;
    return str(kolom.KolomNaam);
  }
  return str(grade.omschrijving);
}

/** Mirrors Android `NotifyCore.gradeKey`: id when present, else k:subject|column|date. */
function gradeKey(grade: RawGrade): string {
  const id = num(grade.CijferId);
  if (id > 0) return String(id);
  const stored = typeof grade.Key === "string" ? grade.Key : "";
  if (stored) return stored;
  const subject = extractCourseName(grade).trim();
  const column = extractColumnName(grade).trim();
  const datum = str(grade.DatumIngevoerd).trim();
  return `k:${subject}|${column}|${datum}`;
}

function detectNewGrades(
  previous: RawGrade[] | undefined,
  current: RawGrade[],
  missing: Record<string, number>,
  seedSilently: boolean,
): RawGrade[] {
  if (current.length === 0 || previous === undefined) return [];
  if (seedSilently) return [];
  const seenKeys = new Set(previous.map((g) => gradeKey(g)));
  // Previously seen but temporarily hidden by school: returning is not new.
  for (const key of Object.keys(missing)) {
    if (key) seenKeys.add(key);
  }
  return current.filter((g) => !seenKeys.has(gradeKey(g)));
}

/**
 * Baseline stores only grade identities: no grade values belong in persisted
 * seen-state (N-10). Grades with CijferId keep `{CijferId}`; recent grades
 * without one keep their `{Key}` fallback identity (mirrors Android v2).
 */
function sanitizeGradesForState(grades: RawGrade[]): RawGrade[] {
  return grades.map((g) => {
    const id = num(g.CijferId);
    if (id > 0) return { CijferId: id };
    return { Key: gradeKey(g) };
  });
}

function pruneMissingGrades(
  missing: Record<string, number> | undefined,
  nowMs: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, since] of Object.entries(missing ?? {})) {
    if (!Number.isFinite(since)) continue;
    if (nowMs - since > HIDDEN_GRADE_TTL_MS) continue;
    out[key] = since;
  }
  return out;
}

/**
 * Track grades that disappeared from a successful fetch for 10 days. A grade
 * returns from school hiding → drop its missing marker, never notify it again.
 */
function reconcileMissingGrades(
  previousGrades: RawGrade[] | undefined,
  previousMissing: Record<string, number>,
  currentGrades: RawGrade[],
  nowMs: number,
): Record<string, number> {
  const currentKeys = new Set(currentGrades.map((g) => gradeKey(g)));
  const next: Record<string, number> = {};
  for (const [key, since] of Object.entries(previousMissing)) {
    if (currentKeys.has(key)) continue;
    if (nowMs - since > HIDDEN_GRADE_TTL_MS) continue;
    next[key] = since;
  }
  for (const g of previousGrades ?? []) {
    const key = gradeKey(g);
    if (currentKeys.has(key)) continue;
    if (!(key in next)) next[key] = nowMs;
  }
  return next;
}

function normalizeOpenedIds(
  ids: Array<number | string> | undefined,
): Set<number> {
  const out = new Set<number>();
  for (const raw of ids ?? []) {
    const id = typeof raw === "number" ? raw : Number(raw);
    if (Number.isFinite(id) && id > 0) out.add(id);
  }
  return out;
}

// ─── Assignments / deadlines ────────────────────────────────────────────────

export interface DeadlineChange {
  id: number;
  /** Full body text, identical to Android ("Nieuwe opdracht: …"). */
  title: string;
  deadline: string;
}

function detectAssignmentChanges(
  previous: RawAssignment[] | undefined,
  current: RawAssignment[],
  notified: Record<string, number>,
  nowMs: number,
): { changes: DeadlineChange[]; notified: Record<string, number> } {
  if (current.length === 0 || previous === undefined) {
    return { changes: [], notified };
  }
  const previousIds = new Set(
    previous.map((a) => num(a.Id)).filter((id) => id > 0),
  );
  const next = { ...notified };
  const changes: DeadlineChange[] = [];

  for (const assignment of current) {
    const id = num(assignment.Id);
    const deadline = str(assignment.InleverenVoor);
    const titel = optString(assignment.Titel, "Opdracht");

    // 1. A never-seen assignment fires once.
    if (id > 0 && !previousIds.has(id)) {
      changes.push({
        id,
        title: `Nieuwe opdracht: ${titel}`,
        deadline,
      });
      // Remember it so the 24h reminder does not fire for the same item.
      next[String(id)] = nowMs;
      continue;
    }

    // 2. Deadline within the next 24h, not notified before.
    if (id > 0 && deadline) {
      const deadlineMs = parseMagisterDate(deadline);
      if (deadlineMs === null) continue;
      if (deadlineMs > nowMs && deadlineMs <= nowMs + ONE_DAY_MS) {
        const key = String(id);
        if (!(key in next)) {
          changes.push({
            id,
            title: `Deadline nabij: ${titel}`,
            deadline,
          });
          next[key] = nowMs;
        }
      }
    }
  }

  return { changes, notified: next };
}

function pruneNotifiedDeadlines(
  map: Record<string, number>,
  nowMs: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, ts] of Object.entries(map)) {
    if (nowMs - ts < DEADLINE_TTL_MS) out[key] = ts;
  }
  return out;
}

function formatTimeUntil(deadline: string, nowMs: number): string {
  const deadlineMs = parseMagisterDate(deadline);
  if (deadlineMs === null) return "binnenkort";
  const diffHours = Math.floor((deadlineMs - nowMs) / (60 * 60 * 1000));
  if (diffHours < 1) return "minder dan 1 uur";
  if (diffHours < 24) return `${diffHours} uur`;
  return `${Math.floor(diffHours / 24)} dag(en)`;
}

// ─── Calendar ───────────────────────────────────────────────────────────────

/** Inclusive range of yyyy-MM-dd dates (Amsterdam calendar days). */
export interface DayWindow {
  from: string;
  to: string;
}

function dayWindow(ms: number, plusDays: number): string {
  return addDays(todayAmsterdam(new Date(ms)), plusDays);
}

function windowOverlap(a: DayWindow, b: DayWindow): DayWindow {
  return {
    from: a.from > b.from ? a.from : b.from,
    to: a.to < b.to ? a.to : b.to,
  };
}

function windowIsEmpty(w: DayWindow): boolean {
  return w.from > w.to;
}

function eventStr(event: RawCalendarEvent, key: "Start" | "Einde"): string {
  return str(event[key]).trim();
}

function isCancelled(event: RawCalendarEvent): boolean {
  const status = num(event.Status);
  return status === 4 || status === 5;
}

function joinedNames(
  arr: Array<{ Naam?: string | null }> | null | undefined,
): string {
  if (!Array.isArray(arr)) return "";
  return arr
    .map((item) => str(item?.Naam))
    .filter(Boolean)
    .sort()
    .join(", ");
}

function room(event: RawCalendarEvent): string {
  const loc = str(event.Lokatie).trim();
  return loc || joinedNames(event.Lokalen);
}

function teachers(event: RawCalendarEvent): string {
  return joinedNames(event.Docenten);
}

function indexCalendarById(
  events: RawCalendarEvent[],
  window: DayWindow,
): Map<number, RawCalendarEvent> {
  const map = new Map<number, RawCalendarEvent>();
  for (const event of events) {
    const id = num(event.Id);
    if (id <= 0) continue;
    const day = eventStr(event, "Start").slice(0, 10);
    if (day < window.from || day > window.to) continue;
    map.set(id, event);
  }
  return map;
}

function calendarEntry(
  event: RawCalendarEvent,
  kinds: CalendarChangeKind[],
  previous: RawCalendarEvent | null,
): NotifyCalendarChange {
  const entry: NotifyCalendarChange = {
    id: num(event.Id),
    title: str(event.Omschrijving),
    start: str(event.Start),
    end: str(event.Einde),
    kinds,
  };
  if (previous) {
    if (kinds.includes("moved")) {
      entry.oldStart = str(previous.Start);
      entry.oldEnd = str(previous.Einde);
    }
    if (kinds.includes("room")) {
      entry.oldRoom = room(previous);
      entry.newRoom = room(event);
    }
    if (kinds.includes("teacher")) {
      entry.oldTeacher = teachers(previous);
      entry.newTeacher = teachers(event);
    }
  }
  return entry;
}

/**
 * Compare two calendar syncs inside the part both fetched. The window slides
 * at midnight (Amsterdam); without the overlap every newly included day would
 * look "new". Exact port of `CalendarChanges.diff`.
 */
export function diffCalendarChanges(
  previous: RawCalendarEvent[],
  current: RawCalendarEvent[],
  previousSyncMs: number,
  nowMs: number,
): NotifyCalendarChange[] {
  if (previousSyncMs <= 0) return [];
  const prevWindow: DayWindow = {
    from: dayWindow(previousSyncMs, 0),
    to: dayWindow(previousSyncMs, 1),
  };
  const curWindow: DayWindow = {
    from: dayWindow(nowMs, 0),
    to: dayWindow(nowMs, 1),
  };
  const window = windowOverlap(prevWindow, curWindow);
  if (windowIsEmpty(window)) return [];

  const prevById = indexCalendarById(previous, window);
  const curById = indexCalendarById(current, window);
  // Magister Start values are UTC instants (Z), so comparing their UTC prefix
  // against the current UTC instant is intentional.
  // utc-safe: UTC instant comparison
  const nowUtcIso = new Date(nowMs).toISOString().slice(0, 19);
  const out: NotifyCalendarChange[] = [];

  for (const [id, cur] of curById) {
    const prev = prevById.get(id) ?? null;
    if (!prev) {
      out.push(calendarEntry(cur, ["new"], null));
      continue;
    }
    const kinds: CalendarChangeKind[] = [];
    const curCancelled = isCancelled(cur);
    if (curCancelled && !isCancelled(prev)) {
      kinds.push("cancelled");
    } else if (!curCancelled) {
      if (
        eventStr(cur, "Start") !== eventStr(prev, "Start") ||
        eventStr(cur, "Einde") !== eventStr(prev, "Einde")
      ) {
        kinds.push("moved");
      }
      if (room(cur) !== room(prev)) kinds.push("room");
      if (teachers(cur) !== teachers(prev)) kinds.push("teacher");
    }
    if (kinds.length > 0) out.push(calendarEntry(cur, kinds, prev));
  }

  // Disappeared from Magister. Only upcoming, not-already-cancelled lessons
  // count: past lessons dropping out of view is not a change.
  for (const [id, prev] of prevById) {
    if (curById.has(id) || isCancelled(prev)) continue;
    if (eventStr(prev, "Start").slice(0, 19) <= nowUtcIso) continue;
    out.push(calendarEntry(prev, ["removed"], null));
  }

  return out;
}

function describeCalendarChange(change: NotifyCalendarChange): string {
  const title = change.title || "Afspraak";
  if (change.kinds.includes("cancelled")) return `${title} vervalt`;
  if (change.kinds.includes("removed")) return `${title} is verwijderd`;
  if (change.kinds.includes("new")) return `Nieuw: ${title}`;
  if (change.kinds.includes("moved")) return `${title} is verplaatst`;
  if (change.kinds.includes("room")) return `${title}: ander lokaal`;
  if (change.kinds.includes("teacher")) return `${title}: andere docent`;
  return title;
}

export function calendarNotificationText(changes: NotifyCalendarChange[]): {
  title: string;
  body: string;
} {
  if (changes.length === 0) return { title: "Agenda gewijzigd", body: "" };
  const first = describeCalendarChange(changes[0]);
  if (changes.length === 1) {
    return { title: "Agenda gewijzigd", body: first };
  }
  return {
    title: `${changes.length} agendawijzigingen`,
    body: `${first} en ${changes.length - 1} andere(n)`,
  };
}

// ─── Scores and night sleep ─────────────────────────────────────────────────

/** Exact port of `calculateOverallRelevanceScore` (capped at 100). */
export function calculateRelevanceScore(
  messages: number,
  grades: number,
  deadlines: number,
  calendarChanges: number,
): number {
  let score = 0;
  score += Math.min(messages * 10, 40);
  score += Math.min(grades * 15, 60);
  score += Math.min(deadlines * 20, 80);
  score += Math.min(calendarChanges * 5, 20);
  return Math.min(score, 100);
}

/**
 * True when `hourOfDay` falls inside the night-sleep window. Wraps across
 * midnight (22 → 7) exactly like `SyncPrefsCodec.isNightSleepActive`.
 */
export function isNightSleepActive(
  enabled: boolean,
  startHour: number,
  endHour: number,
  hourOfDay: number,
): boolean {
  if (!enabled) return false;
  const start = Math.min(23, Math.max(0, Math.trunc(startHour)));
  const end = Math.min(23, Math.max(0, Math.trunc(endHour)));
  if (start <= end) return hourOfDay >= start && hourOfDay < end;
  return hourOfDay >= start || hourOfDay < end;
}

/** Current hour (0-23) in Europe/Amsterdam. */
export function amsterdamHour(nowMs: number): number {
  return Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Amsterdam",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date(nowMs)),
  );
}

// ─── Date parsing ───────────────────────────────────────────────────────────

/**
 * Parse Magister dates like `2026-12-07T23:59:00.0000000` or
 * `2026-12-07T23:59:00Z`. Port of `parseMagisterDate`:
 * fractions are dropped and a missing zone is treated as local wall time
 * (Android's fallback does the same).
 */
export function parseMagisterDate(value: string): number | null {
  if (!value) return null;
  let s = value.trim().replace(/\.\d+/, "");
  s = s.replace(/Z$/, "+00:00");
  s = s.replace(/([+-]\d{2}):(\d{2})$/, "$1$2");
  const withZone = /[+-]\d{4}$/.test(s);
  if (withZone) {
    const ms = Date.parse(s);
    return Number.isNaN(ms) ? null : ms;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(s);
  if (!match) return null;
  const [, y, mo, d, h, mi, sec] = match;
  const ms = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(sec),
  ).getTime();
  return Number.isNaN(ms) ? null : ms;
}

// ─── Main diff ──────────────────────────────────────────────────────────────

function previousSection<T>(
  previous: NotifyBaseline | null,
  key: "messages" | "grades" | "assignments" | "calendar",
): T[] | undefined {
  if (!previous) return undefined;
  return asArray<T>(previous[key]);
}

/**
 * Compare the previous seen-state with the freshly fetched sections.
 *
 * Contract:
 * - First run (no previous record, or no baseline for that section) records
 *   the section without notifying, so there is never a flood.
 * - A failed section (`null`/`undefined`) keeps its previous baseline.
 * - A successful empty list replaces the baseline with `[]`.
 */
export function diffNotify(
  previous: NotifyBaseline | null,
  current: NotifySections,
  nowMs: number,
  options: DiffNotifyOptions = {},
): NotifyDiffResult {
  const events: NotifyEvent[] = [];
  const previousDeadlines = previous?.notifiedDeadlines ?? {};
  // Fail-closed: missing options behave like gradeReveal on with nothing opened.
  const gradeReveal = options.gradeReveal !== false;
  const openedGradeIds = normalizeOpenedIds(options.openedGradeIds);

  const prevMessages = previousSection<RawMessage>(previous, "messages");
  const prevGrades = previousSection<RawGrade>(previous, "grades");
  const prevAssignments = previousSection<RawAssignment>(
    previous,
    "assignments",
  );
  const prevCalendar = previousSection<RawCalendarEvent>(previous, "calendar");

  const previousVersion =
    previous && typeof previous.version === "number" ? previous.version : 1;
  // v1->v2 migration seeds only the grade baseline once so already-existing
  // recent grades without CijferId never flood notifications.
  const seedGradesSilently =
    previous !== null && previousVersion < NOTIFY_STATE_VERSION;
  const state: NotifyBaseline = {
    version: NOTIFY_STATE_VERSION,
    messages: prevMessages,
    grades: prevGrades,
    assignments: prevAssignments,
    calendar: prevCalendar,
    calendarSyncedAt: previous?.calendarSyncedAt,
    notifiedDeadlines: pruneNotifiedDeadlines(previousDeadlines, nowMs),
    lastSync: nowMs,
  };
  if (
    previous?.missingGrades &&
    Object.keys(previous.missingGrades).length > 0
  ) {
    state.missingGrades = { ...previous.missingGrades };
  }
  let messageCount = 0;
  let gradeCount = 0;
  let deadlineCount = 0;
  let calendarCount = 0;

  if (Array.isArray(current.messages)) {
    state.messages = current.messages;
    const fresh = detectNewMessages(prevMessages, current.messages);
    messageCount = fresh.length;
    if (fresh.length > 0) {
      const first = fresh[0];
      events.push({
        type: "message",
        page: "messages",
        id: String(num(first.id)),
        title:
          fresh.length === 1
            ? "Nieuw bericht"
            : `${fresh.length} nieuwe berichten`,
        body:
          fresh.length === 1
            ? `${extractSenderName(first)}: ${str(first.onderwerp)}`
            : `Van: ${extractSenderName(first)} en ${fresh.length - 1} andere(n)`,
      });
    }
  }

  if (Array.isArray(current.grades)) {
    state.grades = sanitizeGradesForState(current.grades);
    const validPrevMissing = pruneMissingGrades(previous?.missingGrades, nowMs);
    const nextMissing = reconcileMissingGrades(
      prevGrades,
      validPrevMissing,
      current.grades,
      nowMs,
    );
    if (Object.keys(nextMissing).length > 0) state.missingGrades = nextMissing;
    else delete state.missingGrades;
    const fresh = detectNewGrades(
      prevGrades,
      current.grades,
      validPrevMissing,
      seedGradesSilently,
    );
    gradeCount = fresh.length;
    if (fresh.length > 0) {
      const first = fresh[0];
      const firstId = num(first.CijferId);
      // Fail closed: while grade reveal hides grades, only show value/course
      // for an opened grade. Unrevealed notifications carry no detail at all.
      const revealed = !gradeReveal || openedGradeIds.has(firstId);
      const title =
        fresh.length === 1 ? "Nieuw cijfer" : `${fresh.length} nieuwe cijfers`;
      const body = revealed
        ? fresh.length === 1
          ? `${extractCourseName(first)}: ${str(first.CijferStr)}`
          : `Laatste: ${extractCourseName(first)} (${str(first.CijferStr)})`
        : fresh.length === 1
          ? "Open Friday om je cijfer te bekijken"
          : "Open Friday om je nieuwe cijfers te bekijken";
      events.push({
        type: "grade",
        page: "grades",
        id: gradeKey(first),
        title,
        body,
      });
    }
  }

  if (Array.isArray(current.assignments)) {
    state.assignments = current.assignments;
    const detected = detectAssignmentChanges(
      prevAssignments,
      current.assignments,
      state.notifiedDeadlines ?? {},
      nowMs,
    );
    state.notifiedDeadlines = detected.notified;
    deadlineCount = detected.changes.length;
    if (detected.changes.length > 0) {
      const first = detected.changes[0];
      events.push({
        type: "deadline",
        page: "assignments",
        id: String(first.id),
        title: `Deadline over ${formatTimeUntil(first.deadline, nowMs)}`,
        body: first.title,
      });
    }
  }

  if (Array.isArray(current.calendar)) {
    state.calendar = current.calendar;
    const changes = prevCalendar
      ? diffCalendarChanges(
          prevCalendar,
          current.calendar,
          previous?.calendarSyncedAt ?? 0,
          nowMs,
        )
      : [];
    calendarCount = changes.length;
    if (changes.length > 0) {
      const text = calendarNotificationText(changes);
      events.push({
        type: "calendar",
        page: "calendar",
        id: String(changes[0].id),
        title: text.title,
        body: text.body,
        changes,
      });
    }
    state.calendarSyncedAt = nowMs;
  }

  const relevance = calculateRelevanceScore(
    messageCount,
    gradeCount,
    deadlineCount,
    calendarCount,
  );
  for (const event of events) event.relevance = relevance;

  return { events, state };
}

/** A fresh, empty baseline (used by tests and diagnostics). */
export function emptyBaseline(nowMs: number): NotifyBaseline {
  return {
    version: NOTIFY_STATE_VERSION,
    notifiedDeadlines: {},
    lastSync: nowMs,
  };
}
