/**
 * Widget snapshot builder (Phase 8): the single, platform-neutral JSON blob
 * that home-screen widgets (Android RemoteViews, later iOS WidgetKit) render.
 *
 * Pure logic only — no storage, no DOM, no network, and deliberately NO
 * imports at all (not even `#lib` type-only imports at runtime), so this file
 * can be imported from plain Node tests and mirrored by the thin Kotlin
 * reader without dragging in app state.
 *
 * HARD INVARIANT — hidden grades never leak into a widget:
 *  - The `grades` section is emitted ONLY when `showGradesInWidgets === true`
 *    (explicit opt-in) AND the grade's id is in `openedGradeIds`.
 *  - `openedGradeIds` missing/empty fails CLOSED: no grades, ever.
 *  - This mirrors `grade-reveal.ts`: with grade reveal on, a grade the user
 *    has not opened (`splitGrades`/`isGradeHidden`) is held back from every
 *    surface. A widget is a lock-screen surface, so it gets the strictest
 *    reading: unrevealed == absent, not even subject/date.
 *  - Callers whose grade-reveal setting is OFF must pass the ids they
 *    consider visible as `openedGradeIds`; there is no "reveal is off so
 *    show everything" shortcut in here.
 *
 * DEFENSIVE WHITELIST: every section is rebuilt field-by-field from a fixed
 * whitelist. Extra fields on input objects (tokens, message bodies,
 * `Inhoud`, attachments, …) are never copied through — the input types below
 * do not even declare such fields. Inputs may use the Magister PascalCase
 * shapes (`CalendarEvent`, `Assignment`, `Grade`) or the app's normalized
 * shapes (`Todo`, `AiScheduleItem`, …); both are read, nothing else is.
 *
 * Output is versioned, sorted deterministically, capped at
 * `MAX_WIDGET_ITEMS_PER_SECTION` items per section, every text field is
 * length-capped, and the serialized JSON is guaranteed
 * `< MAX_WIDGET_SNAPSHOT_BYTES` bytes (< 50 KB) — the Android widget reads
 * this file from `filesDir/snapshot.json` on every sync.
 */

export const WIDGET_SNAPSHOT_VERSION = 1;
/** Filename the snapshot is stored under (Android: `filesDir/snapshot.json`). */
export const WIDGET_SNAPSHOT_FILENAME = "snapshot.json";
export const MAX_WIDGET_ITEMS_PER_SECTION = 10;
/** Serialized-size ceiling: strictly under 50 KB, with headroom. */
export const MAX_WIDGET_SNAPSHOT_BYTES = 49_000;

const MAX_SUBJECT_CHARS = 60;
const MAX_TITLE_CHARS = 120;
const MAX_VALUE_CHARS = 32;

// --------------------------------------------------------------------- types

export interface WidgetLessonEntry {
  subject: string;
  start: string | null;
  end: string | null;
  room: string | null;
  teacher: string | null;
  lessonHour: number | null;
}

export interface WidgetTestEntry {
  subject: string;
  title: string | null;
  start: string | null;
}

export interface WidgetHomeworkEntry {
  title: string;
  subject: string | null;
  due: string | null;
}

export interface WidgetTodoEntry {
  title: string;
  /** Day key `YYYY-MM-DD` (Todo) or ISO timestamp; null when undated. */
  due: string | null;
}

export interface WidgetPlanBlockEntry {
  title: string;
  itemType: string | null;
  start: string | null;
  end: string | null;
}

export interface WidgetGradeEntry {
  id: number | string;
  subject: string;
  /** Only ever present for revealed (opened) grades — see invariant above. */
  value: string;
  date: string | null;
}

export interface WidgetSnapshot {
  version: typeof WIDGET_SNAPSHOT_VERSION;
  generatedAt: string;
  level: number | null;
  xp: number | null;
  nextLessons: WidgetLessonEntry[];
  todayTests: WidgetTestEntry[];
  homeworkDue: WidgetHomeworkEntry[];
  todosDue: WidgetTodoEntry[];
  nextPlanBlock: WidgetPlanBlockEntry | null;
  grades: WidgetGradeEntry[];
}

/** Loose grade shape: Magister `Grade` and/or normalized fields. */
export interface WidgetGradeInput {
  id?: number | string | null;
  CijferId?: number | string | null;
  gradeId?: number | string | null;
  value?: string | number | null;
  CijferStr?: string | null;
  grade?: string | number | null;
  subject?: string | null;
  Vak?: { Omschrijving?: string | null; Afkorting?: string | null } | null;
  date?: string | null;
  DatumIngevoerd?: string | null;
}

export interface WidgetSnapshotInput {
  now: Date | number | string;
  nextLessons?: ReadonlyArray<unknown>;
  todayTests?: ReadonlyArray<unknown>;
  homeworkDue?: ReadonlyArray<unknown>;
  todosDue?: ReadonlyArray<unknown>;
  nextPlanBlock?: unknown;
  grades?: ReadonlyArray<WidgetGradeInput>;
  /** Alias accepted for callers that already name it this way. */
  recentGrades?: ReadonlyArray<WidgetGradeInput>;
  level?: number | null;
  xp?: number | null;
  /** Ids of grades the user has opened (grade-reveal `opened`). Fail-closed. */
  openedGradeIds?:
    ReadonlyArray<number | string> | ReadonlySet<number | string> | null;
  /** Explicit widget opt-in. Anything but literal `true` means "no grades". */
  showGradesInWidgets?: boolean | null;
  /** Alias for `showGradesInWidgets`; an explicit boolean there wins. */
  showGrades?: boolean | null;
}

// ------------------------------------------------------------------ helpers

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  if (!t) return null;
  return t.length > max ? t.slice(0, max) : t;
}

function textOr(v: unknown, max: number, fallback: string): string {
  return cleanText(v, max) ?? fallback;
}

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Normalize an id for comparison/emission: numeric strings become numbers. */
function normalizeId(v: unknown): number | string | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : v.trim();
  }
  return null;
}

function timeMs(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number") return v;
  if (typeof v === "string") return new Date(v).getTime();
  return Number.NaN;
}

function isoOrNull(v: unknown): string | null {
  const ms = timeMs(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** First non-null cleaned text among `keys` of `obj`. */
function pickText(
  obj: Record<string, unknown>,
  keys: string[],
  max: number,
): string | null {
  for (const k of keys) {
    const t = cleanText(obj[k], max);
    if (t) return t;
  }
  return null;
}

/** First nested `arr[0].<field>` text (Vakken/Lokalen/Docenten shapes). */
function firstNestedText(
  obj: Record<string, unknown>,
  key: string,
  field: string,
  max: number,
): string | null {
  const arr = obj[key];
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const first = asRecord(arr[0]);
  return first ? cleanText(first[field], max) : null;
}

function subjectOf(obj: Record<string, unknown>): string | null {
  const vak = asRecord(obj["Vak"]);
  return (
    pickText(obj, ["subject", "Subject", "vak"], MAX_SUBJECT_CHARS) ??
    firstNestedText(obj, "Vakken", "Naam", MAX_SUBJECT_CHARS) ??
    (vak
      ? (cleanText(vak["Omschrijving"], MAX_SUBJECT_CHARS) ??
        cleanText(vak["Afkorting"], MAX_SUBJECT_CHARS))
      : null)
  );
}

function sortAsc<T>(items: T[], msOf: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index, ms: msOf(item) }))
    .sort((a, b) => {
      const am = Number.isFinite(a.ms);
      const bm = Number.isFinite(b.ms);
      if (am && bm && a.ms !== b.ms) return a.ms - b.ms;
      if (am !== bm) return am ? -1 : 1; // undated items go last
      return a.index - b.index; // stable
    })
    .map((d) => d.item)
    .slice(0, MAX_WIDGET_ITEMS_PER_SECTION);
}

function sortDesc<T>(items: T[], msOf: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index, ms: msOf(item) }))
    .sort((a, b) => {
      const am = Number.isFinite(a.ms);
      const bm = Number.isFinite(b.ms);
      if (am && bm && a.ms !== b.ms) return b.ms - a.ms;
      if (am !== bm) return am ? -1 : 1;
      return a.index - b.index;
    })
    .map((d) => d.item)
    .slice(0, MAX_WIDGET_ITEMS_PER_SECTION);
}

// ------------------------------------------------------------- section builders

function buildLessons(
  list: ReadonlyArray<unknown> | undefined,
): WidgetLessonEntry[] {
  const out: { entry: WidgetLessonEntry; ms: number }[] = [];
  for (const raw of list ?? []) {
    const o = asRecord(raw);
    if (!o) continue;
    // Normalized NextLesson shape carries `subject/start/end` directly;
    // CalendarEvent carries Vakken/Omschrijving + Start/Einde. Both work.
    const subject =
      subjectOf(o) ??
      pickText(
        o,
        ["Omschrijving", "omschrijving", "title", "Titel"],
        MAX_SUBJECT_CHARS,
      ) ??
      "Les";
    const startRaw = o["start"] ?? o["Start"];
    const endRaw = o["end"] ?? o["Einde"];
    out.push({
      entry: {
        subject,
        start: isoOrNull(startRaw),
        end: isoOrNull(endRaw),
        room:
          firstNestedText(o, "Lokalen", "Naam", MAX_SUBJECT_CHARS) ??
          pickText(
            o,
            ["room", "Room", "Lokatie", "lokatie"],
            MAX_SUBJECT_CHARS,
          ),
        teacher:
          firstNestedText(o, "Docenten", "Naam", MAX_SUBJECT_CHARS) ??
          pickText(o, ["teacher", "Teacher"], MAX_SUBJECT_CHARS),
        lessonHour:
          finiteNumber(o["lessonHour"]) ?? finiteNumber(o["LesuurVan"]),
      },
      ms: timeMs(startRaw),
    });
  }
  return sortAsc(out, (d) => d.ms).map((d) => d.entry);
}

function buildTests(
  list: ReadonlyArray<unknown> | undefined,
): WidgetTestEntry[] {
  const out: { entry: WidgetTestEntry; ms: number }[] = [];
  for (const raw of list ?? []) {
    const o = asRecord(raw);
    if (!o) continue;
    const subject = subjectOf(o);
    const title = pickText(
      o,
      ["title", "Titel", "Omschrijving", "omschrijving"],
      MAX_TITLE_CHARS,
    );
    if (!subject && !title) continue;
    const startRaw = o["start"] ?? o["Start"] ?? o["date"] ?? o["Datum"];
    out.push({
      entry: {
        subject: subject ?? textOr(title, MAX_SUBJECT_CHARS, "Toets"),
        title,
        start: isoOrNull(startRaw),
      },
      ms: timeMs(startRaw),
    });
  }
  return sortAsc(out, (d) => d.ms).map((d) => d.entry);
}

function buildHomework(
  list: ReadonlyArray<unknown> | undefined,
): WidgetHomeworkEntry[] {
  const out: { entry: WidgetHomeworkEntry; ms: number }[] = [];
  for (const raw of list ?? []) {
    const o = asRecord(raw);
    if (!o) continue;
    const title = pickText(o, ["title", "Titel", "titel"], MAX_TITLE_CHARS);
    if (!title) continue;
    const dueRaw =
      o["due"] ?? o["InleverenVoor"] ?? o["inleverenVoor"] ?? o["deadline"];
    out.push({
      entry: {
        title,
        subject: subjectOf(o) ?? pickText(o, ["Vak", "vak"], MAX_SUBJECT_CHARS),
        due: isoOrNull(dueRaw) ?? cleanText(dueRaw, 32),
      },
      ms: timeMs(dueRaw),
    });
  }
  return sortAsc(out, (d) => d.ms).map((d) => d.entry);
}

function buildTodos(
  list: ReadonlyArray<unknown> | undefined,
): WidgetTodoEntry[] {
  const out: { entry: WidgetTodoEntry; ms: number }[] = [];
  for (const raw of list ?? []) {
    const o = asRecord(raw);
    if (!o) continue;
    if (o["done"] === true) continue; // a completed todo is not "due"
    const title = pickText(o, ["title", "Titel", "titel"], MAX_TITLE_CHARS);
    if (!title) continue;
    const dueRaw = o["due"] ?? o["Due"] ?? o["deadline"];
    out.push({
      entry: { title, due: isoOrNull(dueRaw) ?? cleanText(dueRaw, 32) },
      ms: timeMs(dueRaw),
    });
  }
  return sortAsc(out, (d) => d.ms).map((d) => d.entry);
}

function buildPlanBlock(raw: unknown): WidgetPlanBlockEntry | null {
  const o = asRecord(raw);
  if (!o) return null;
  const status = cleanText(o["status"], 32);
  if (status === "completed" || status === "dismissed") return null;
  const title = pickText(o, ["title", "Titel", "titel"], MAX_TITLE_CHARS);
  if (!title) return null;
  return {
    title,
    itemType: pickText(
      o,
      ["itemType", "item_type", "ItemType"],
      MAX_SUBJECT_CHARS,
    ),
    start: isoOrNull(o["start"] ?? o["Start"]),
    end: isoOrNull(o["end"] ?? o["Einde"]),
  };
}

function buildGrades(input: WidgetSnapshotInput): WidgetGradeEntry[] {
  // Fail closed unless BOTH conditions hold. An explicit boolean
  // `showGradesInWidgets` wins over the `showGrades` alias.
  const optedIn =
    typeof input.showGradesInWidgets === "boolean"
      ? input.showGradesInWidgets === true
      : input.showGrades === true;
  if (!optedIn) return [];
  if (!input.openedGradeIds) return [];
  const opened = new Set<string>();
  try {
    for (const id of input.openedGradeIds) {
      const n = normalizeId(id);
      if (n !== null) opened.add(String(n));
    }
  } catch {
    return [];
  }
  if (opened.size === 0) return [];

  const source = input.grades ?? input.recentGrades ?? [];
  const out: { entry: WidgetGradeEntry; ms: number }[] = [];
  for (const raw of source) {
    const o = asRecord(raw);
    if (!o) continue;
    const id =
      normalizeId(o["CijferId"]) ??
      normalizeId(o["id"]) ??
      normalizeId(o["gradeId"]);
    if (id === null || !opened.has(String(id))) continue; // unrevealed: absent
    const valueRaw = o["CijferStr"] ?? o["value"] ?? o["grade"] ?? o["Grade"];
    const value =
      typeof valueRaw === "number" && Number.isFinite(valueRaw)
        ? String(valueRaw)
        : cleanText(valueRaw, MAX_VALUE_CHARS);
    if (!value) continue;
    const dateRaw = o["DatumIngevoerd"] ?? o["date"] ?? o["Date"];
    out.push({
      entry: {
        id,
        subject: subjectOf(o) ?? "Cijfer",
        value,
        date: isoOrNull(dateRaw) ?? cleanText(dateRaw, 32),
      },
      ms: timeMs(dateRaw),
    });
  }
  // Newest first, matching grade-reveal's hidden-pack ordering.
  return sortDesc(out, (d) => d.ms).map((d) => d.entry);
}

function nonNegativeIntOrNull(v: unknown): number | null {
  const n = finiteNumber(v);
  return n !== null && n >= 0 ? Math.floor(n) : null;
}

// ------------------------------------------------------------------ size cap

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/**
 * Guarantee the serialized snapshot fits the budget. Text fields are already
 * capped, so this is a safety net: drop trailing items section by section
 * (grades first — they are the most privacy-sensitive — lessons last).
 */
function enforceSizeCap(snapshot: WidgetSnapshot): WidgetSnapshot {
  let json = JSON.stringify(snapshot);
  if (byteLength(json) <= MAX_WIDGET_SNAPSHOT_BYTES) return snapshot;
  const dropOrder: Array<keyof WidgetSnapshot> = [
    "grades",
    "todosDue",
    "homeworkDue",
    "todayTests",
    "nextLessons",
  ];
  let changed = true;
  while (byteLength(json) > MAX_WIDGET_SNAPSHOT_BYTES && changed) {
    changed = false;
    for (const key of dropOrder) {
      const arr = snapshot[key] as unknown[];
      if (Array.isArray(arr) && arr.length > 0) {
        arr.pop();
        changed = true;
        json = JSON.stringify(snapshot);
        if (byteLength(json) <= MAX_WIDGET_SNAPSHOT_BYTES) return snapshot;
      }
    }
  }
  if (byteLength(json) > MAX_WIDGET_SNAPSHOT_BYTES && snapshot.nextPlanBlock) {
    snapshot.nextPlanBlock = null;
  }
  return snapshot;
}

// -------------------------------------------------------------------- builder

export function buildWidgetSnapshot(
  input: WidgetSnapshotInput,
): WidgetSnapshot {
  const nowMs = timeMs(input.now);
  const snapshot: WidgetSnapshot = {
    version: WIDGET_SNAPSHOT_VERSION,
    generatedAt: Number.isFinite(nowMs)
      ? new Date(nowMs).toISOString()
      : new Date(0).toISOString(),
    level: nonNegativeIntOrNull(input.level),
    xp: nonNegativeIntOrNull(input.xp),
    nextLessons: buildLessons(input.nextLessons),
    todayTests: buildTests(input.todayTests),
    homeworkDue: buildHomework(input.homeworkDue),
    todosDue: buildTodos(input.todosDue),
    nextPlanBlock: buildPlanBlock(input.nextPlanBlock),
    grades: buildGrades(input),
  };
  return enforceSizeCap(snapshot);
}

/** Serialize for storage as `snapshot.json` (see `WIDGET_SNAPSHOT_FILENAME`). */
export function serializeWidgetSnapshot(snapshot: WidgetSnapshot): string {
  return JSON.stringify(snapshot);
}
