/**
 * Personal todos ("Taken"): pure data logic only — no storage, no DOM, no
 * network, and no imports beyond a type from sync-types.ts. The Svelte store
 * in todos-store.ts persists what lives here; sync-service maps it to sync
 * entries via `todosToSyncEntries` / `applySyncEntriesToTodos`.
 *
 * Invariant — NO XP FOR TODOS: completing a todo only returns a new Todo
 * value. This module never awards XP, records a quest event or touches any
 * ledger. Self-created todos are the user's own list, not a farmable source
 * of points (unlike Magister homework, which the quest system dedupes).
 *
 * Dates: `due` is a local day key `YYYY-MM-DD` (same shape as quests'
 * `dayKey`), not a timestamp. Clock-dependent helpers accept a `Date` or an
 * epoch-ms number so tests can pin "today".
 */

import type { SyncEntry } from "./sync-types.ts";

export const MAX_OPEN_TODOS = 500;
export const MAX_SUBTASKS_PER_TODO = 50;
export const MAX_TITLE_CHARS = 500;
export const MAX_NOTES_CHARS = 5_000;
export const MAX_LINK_REF_CHARS = 2_000;
export const DEFAULT_TODO_LIST_ID = "inbox";
export const TODO_SYNC_CATEGORY = "todos" as const;
/** How long deletion tombstones are kept so a delete can still sync. */
export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type TodoPriority = "low" | "normal" | "high";

export type TodoRepeat =
  | { kind: "daily" }
  | { kind: "weekly" }
  | { kind: "weekdays" }
  | { kind: "custom"; intervalDays: number };

export interface TodoSubtask {
  id: string;
  title: string;
  done: boolean;
}

export type TodoLinkKind = "url" | "assignment" | "calendar" | "message";

export interface TodoLink {
  kind: TodoLinkKind;
  /** URL for kind "url", otherwise the Magister id/ref as a string. */
  ref: string;
  label?: string;
}

export interface Todo {
  id: string;
  title: string;
  notes?: string;
  /** Local day key YYYY-MM-DD; undefined = no deadline. */
  due?: string;
  priority: TodoPriority;
  listId: string;
  done: boolean;
  /** Epoch ms when completed; absent while open. */
  doneAt?: number;
  repeat?: TodoRepeat;
  subtasks: TodoSubtask[];
  link?: TodoLink;
  /** Logical revision, bumped on every mutation (sync merge key). */
  rev: number;
  createdAt: number;
  updatedAt: number;
  /** Tombstone marker: set (epoch ms) when deleted; row is kept for sync. */
  deletedAt?: number;
}

export interface CreateTodoInput {
  title: string;
  notes?: string;
  due?: string;
  priority?: TodoPriority;
  listId?: string;
  repeat?: TodoRepeat;
  subtasks?: Array<
    TodoSubtask | { id?: string; title: string; done?: boolean }
  >;
  link?: TodoLink | string;
  id?: string;
  now?: Date | number;
}

// ------------------------------------------------------------------ dates

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const pad = (n: number) => String(n).padStart(2, "0");

export function todoDayKey(input: Date | number): string {
  const d = input instanceof Date ? input : new Date(input);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function isValidDayKey(value: unknown): value is string {
  if (typeof value !== "string" || !DAY_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return (
    date.getFullYear() === y &&
    date.getMonth() === m - 1 &&
    date.getDate() === d
  );
}

function parseDayKey(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function addDaysToDayKey(day: string, days: number): string {
  const date = parseDayKey(day);
  date.setDate(date.getDate() + days);
  return todoDayKey(date);
}

function toMs(now: Date | number): number {
  const ms = now instanceof Date ? now.getTime() : now;
  return Number.isFinite(ms) ? ms : Date.now();
}

function clampIntervalDays(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(365, Math.max(1, Math.round(value)));
}

/**
 * Next due day after `fromDay` for a repeat rule: daily +1, weekly +7,
 * weekdays = next Mon-Fri day, custom +intervalDays (clamped 1..365).
 */
export function nextDueDayKey(repeat: TodoRepeat, fromDay: string): string {
  if (!isValidDayKey(fromDay))
    throw new TypeError(`Geen geldige datum (jjjj-mm-dd): ${fromDay}`);
  switch (repeat.kind) {
    case "daily":
      return addDaysToDayKey(fromDay, 1);
    case "weekly":
      return addDaysToDayKey(fromDay, 7);
    case "custom":
      return addDaysToDayKey(
        fromDay,
        clampIntervalDays(repeat.intervalDays) ?? 1,
      );
    case "weekdays": {
      let next = addDaysToDayKey(fromDay, 1);
      while ([0, 6].includes(parseDayKey(next).getDay()))
        next = addDaysToDayKey(next, 1);
      return next;
    }
  }
}

// ------------------------------------------------------------------- ids

let idCounter = 0;

export function newTodoId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  idCounter += 1;
  return `todo-${Date.now().toString(36)}-${idCounter}`;
}

// -------------------------------------------------------------- sanitize

const LINK_KINDS: ReadonlySet<string> = new Set([
  "url",
  "assignment",
  "calendar",
  "message",
]);

export function sanitizeRepeat(raw: unknown): TodoRepeat | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  switch (r.kind) {
    case "daily":
    case "weekly":
    case "weekdays":
      return { kind: r.kind };
    case "custom": {
      const days = clampIntervalDays(r.intervalDays);
      return days === null ? undefined : { kind: "custom", intervalDays: days };
    }
    default:
      return undefined;
  }
}

export function sanitizeLink(raw: unknown): TodoLink | undefined {
  if (typeof raw === "string") {
    const ref = raw.trim().slice(0, MAX_LINK_REF_CHARS);
    return ref ? { kind: "url", ref } : undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.ref !== "string" || !r.ref.trim()) return undefined;
  const kind =
    typeof r.kind === "string" && LINK_KINDS.has(r.kind)
      ? (r.kind as TodoLinkKind)
      : "url";
  const label =
    typeof r.label === "string" && r.label.trim()
      ? r.label.trim().slice(0, 100)
      : undefined;
  return {
    kind,
    ref: r.ref.trim().slice(0, MAX_LINK_REF_CHARS),
    ...(label ? { label } : {}),
  };
}

export function sanitizePriority(raw: unknown): TodoPriority {
  return raw === "low" || raw === "high" ? raw : "normal";
}

export function sanitizeSubtasks(raw: unknown): TodoSubtask[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: TodoSubtask[] = [];
  for (const item of raw) {
    if (out.length >= MAX_SUBTASKS_PER_TODO) break;
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const title =
      typeof r.title === "string"
        ? r.title.trim().slice(0, MAX_TITLE_CHARS)
        : "";
    if (!title) continue;
    const id =
      typeof r.id === "string" && r.id.trim() ? r.id.trim() : newTodoId();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, title, done: r.done === true });
  }
  return out;
}

function finiteMs(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : undefined;
}

/**
 * Validate an untrusted todo (IndexedDB record or sync value) into a clean
 * Todo, or null when it has no usable id/title. An empty title is only
 * accepted for tombstones, which carry no content by design.
 */
export function sanitizeTodo(
  raw: unknown,
  now: Date | number = Date.now(),
): Todo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim().slice(0, 200) : "";
  if (!id) return null;
  const deletedAt = finiteMs(r.deletedAt);
  const title =
    typeof r.title === "string" ? r.title.trim().slice(0, MAX_TITLE_CHARS) : "";
  if (!title && deletedAt === undefined) return null;

  const updatedAt = finiteMs(r.updatedAt) ?? finiteMs(r.createdAt) ?? toMs(now);
  const createdAt = finiteMs(r.createdAt) ?? updatedAt;
  const notes =
    typeof r.notes === "string" && r.notes.trim()
      ? r.notes.trim().slice(0, MAX_NOTES_CHARS)
      : undefined;
  const due = isValidDayKey(r.due) ? r.due : undefined;
  const repeat = sanitizeRepeat(r.repeat);
  const link = sanitizeLink(r.link);
  const done = r.done === true;
  const doneAt = done ? finiteMs(r.doneAt) : undefined;
  const listId =
    typeof r.listId === "string" && r.listId.trim()
      ? r.listId.trim().slice(0, 80)
      : DEFAULT_TODO_LIST_ID;

  return {
    id,
    title,
    ...(notes ? { notes } : {}),
    ...(due ? { due } : {}),
    priority: sanitizePriority(r.priority),
    listId,
    done,
    ...(doneAt ? { doneAt } : {}),
    ...(repeat ? { repeat } : {}),
    subtasks: sanitizeSubtasks(r.subtasks),
    ...(link ? { link } : {}),
    rev:
      typeof r.rev === "number" && Number.isFinite(r.rev) && r.rev >= 0
        ? Math.floor(r.rev)
        : 0,
    createdAt,
    updatedAt,
    ...(deletedAt ? { deletedAt } : {}),
  };
}

/** Sanitize a list, dropping invalid rows and deduping by id (newest wins). */
export function sanitizeTodos(
  raw: unknown,
  now: Date | number = Date.now(),
): Todo[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, Todo>();
  for (const item of raw) {
    const todo = sanitizeTodo(item, now);
    if (!todo) continue;
    const existing = byId.get(todo.id);
    if (
      !existing ||
      todo.rev > existing.rev ||
      (todo.rev === existing.rev && todo.updatedAt >= existing.updatedAt)
    ) {
      byId.set(todo.id, todo);
    }
  }
  return [...byId.values()];
}

export function cloneTodo(todo: Todo): Todo {
  return JSON.parse(JSON.stringify(todo)) as Todo;
}

// --------------------------------------------------------------- create

export function createTodo(input: CreateTodoInput): Todo {
  const title =
    typeof input.title === "string"
      ? input.title.trim().slice(0, MAX_TITLE_CHARS)
      : "";
  if (!title) throw new Error("Geef de taak een titel.");
  if (input.due !== undefined && !isValidDayKey(input.due))
    throw new Error("Kies een geldige datum.");
  const ms = toMs(input.now ?? Date.now());
  const notes =
    typeof input.notes === "string" && input.notes.trim()
      ? input.notes.trim().slice(0, MAX_NOTES_CHARS)
      : undefined;
  const repeat = sanitizeRepeat(input.repeat);
  const link = sanitizeLink(input.link);
  const listId =
    typeof input.listId === "string" && input.listId.trim()
      ? input.listId.trim().slice(0, 80)
      : DEFAULT_TODO_LIST_ID;
  return {
    id: input.id?.trim() ? input.id.trim() : newTodoId(),
    title,
    ...(notes ? { notes } : {}),
    ...(input.due ? { due: input.due } : {}),
    priority: sanitizePriority(input.priority),
    listId,
    done: false,
    ...(repeat ? { repeat } : {}),
    subtasks: sanitizeSubtasks(input.subtasks ?? []),
    ...(link ? { link } : {}),
    rev: 1,
    createdAt: ms,
    updatedAt: ms,
  };
}

// ------------------------------------------------------------- mutation

function bumped(todo: Todo, ms: number): Todo {
  return { ...todo, rev: (todo.rev || 0) + 1, updatedAt: ms };
}

/**
 * Roll a repeating todo over to its next occurrence: open again, subtasks
 * reset, due advanced from the later of (old due, today) so a late
 * completion does not instantly become overdue again.
 */
export function rolloverTodo(
  todo: Todo,
  now: Date | number = Date.now(),
): Todo {
  if (!todo.repeat || todo.deletedAt !== undefined) return todo;
  const ms = toMs(now);
  const today = todoDayKey(ms);
  const base = todo.due && todo.due > today ? todo.due : today;
  const next: Todo = {
    ...bumped(todo, ms),
    done: false,
    due: nextDueDayKey(todo.repeat, base),
    subtasks: todo.subtasks.map((s) => ({ ...s, done: false })),
  };
  delete next.doneAt;
  return next;
}

/**
 * Complete an open todo. Repeating todos roll over to the next occurrence
 * (still open); plain todos become done with `doneAt` set. Pure data
 * transform — this awards no XP and emits no event of any kind.
 */
export function completeTodo(
  todo: Todo,
  now: Date | number = Date.now(),
): Todo {
  if (todo.done || todo.deletedAt !== undefined) return todo;
  if (todo.repeat) return rolloverTodo(todo, now);
  const ms = toMs(now);
  return { ...bumped(todo, ms), done: true, doneAt: ms };
}

export function reopenTodo(todo: Todo, now: Date | number = Date.now()): Todo {
  if (!todo.done || todo.deletedAt !== undefined) return todo;
  const next: Todo = { ...bumped(todo, toMs(now)), done: false };
  delete next.doneAt;
  return next;
}

export function setTodoDone(
  todo: Todo,
  done: boolean,
  now: Date | number = Date.now(),
): Todo {
  return done ? completeTodo(todo, now) : reopenTodo(todo, now);
}

export function toggleTodo(todo: Todo, now: Date | number = Date.now()): Todo {
  return todo.done ? reopenTodo(todo, now) : completeTodo(todo, now);
}

/** Tombstone a todo: kept in storage (hidden from lists) so deletes sync. */
export function deleteTodo(todo: Todo, now: Date | number = Date.now()): Todo {
  if (todo.deletedAt !== undefined) return todo;
  const ms = toMs(now);
  return { ...bumped(todo, ms), deletedAt: ms };
}

export const makeTombstone = deleteTodo;

/** Undo a delete: clear the tombstone again (revision still bumps). */
export function restoreTodo(todo: Todo, now: Date | number = Date.now()): Todo {
  if (todo.deletedAt === undefined) return todo;
  const next = bumped(todo, toMs(now));
  delete next.deletedAt;
  return next;
}

/**
 * Apply an edit patch. Only content fields are patchable here; done state,
 * tombstone and revision go through their own helpers. A field present in
 * the patch with an empty/undefined value clears that field.
 */
export function updateTodo(
  todo: Todo,
  patch: Partial<
    Pick<
      Todo,
      | "title"
      | "notes"
      | "due"
      | "priority"
      | "listId"
      | "repeat"
      | "link"
      | "subtasks"
    >
  >,
  now: Date | number = Date.now(),
): Todo {
  if (todo.deletedAt !== undefined) return todo;
  const next: Todo = { ...todo };
  if ("title" in patch) {
    const title =
      typeof patch.title === "string"
        ? patch.title.trim().slice(0, MAX_TITLE_CHARS)
        : "";
    if (!title) throw new Error("Geef de taak een titel.");
    next.title = title;
  }
  if ("notes" in patch) {
    const notes =
      typeof patch.notes === "string" && patch.notes.trim()
        ? patch.notes.trim().slice(0, MAX_NOTES_CHARS)
        : undefined;
    if (notes) next.notes = notes;
    else delete next.notes;
  }
  if ("due" in patch) {
    if (patch.due === undefined) delete next.due;
    else if (isValidDayKey(patch.due)) next.due = patch.due;
    else throw new Error("Kies een geldige datum.");
  }
  if ("priority" in patch) next.priority = sanitizePriority(patch.priority);
  if ("listId" in patch) {
    next.listId =
      typeof patch.listId === "string" && patch.listId.trim()
        ? patch.listId.trim().slice(0, 80)
        : DEFAULT_TODO_LIST_ID;
  }
  if ("repeat" in patch) {
    const repeat = sanitizeRepeat(patch.repeat);
    if (repeat) next.repeat = repeat;
    else delete next.repeat;
  }
  if ("link" in patch) {
    const link = sanitizeLink(patch.link);
    if (link) next.link = link;
    else delete next.link;
  }
  if ("subtasks" in patch) next.subtasks = sanitizeSubtasks(patch.subtasks);
  return bumped(next, toMs(now));
}

// -------------------------------------------------------------- subtasks

export function addSubtask(
  todo: Todo,
  input: { title: string; id?: string },
  now: Date | number = Date.now(),
): Todo {
  if (todo.deletedAt !== undefined) return todo;
  const title =
    typeof input.title === "string"
      ? input.title.trim().slice(0, MAX_TITLE_CHARS)
      : "";
  if (!title || todo.subtasks.length >= MAX_SUBTASKS_PER_TODO) return todo;
  const subtask: TodoSubtask = {
    id: input.id?.trim() ? input.id.trim() : newTodoId(),
    title,
    done: false,
  };
  if (todo.subtasks.some((s) => s.id === subtask.id)) return todo;
  return bumped({ ...todo, subtasks: [...todo.subtasks, subtask] }, toMs(now));
}

export function setSubtaskDone(
  todo: Todo,
  subtaskId: string,
  done: boolean,
  now: Date | number = Date.now(),
): Todo {
  if (!todo.subtasks.some((s) => s.id === subtaskId && s.done !== done))
    return todo;
  return bumped(
    {
      ...todo,
      subtasks: todo.subtasks.map((s) =>
        s.id === subtaskId ? { ...s, done } : s,
      ),
    },
    toMs(now),
  );
}

export function toggleSubtask(
  todo: Todo,
  subtaskId: string,
  now: Date | number = Date.now(),
): Todo {
  const sub = todo.subtasks.find((s) => s.id === subtaskId);
  if (!sub) return todo;
  return setSubtaskDone(todo, subtaskId, !sub.done, now);
}

export function removeSubtask(
  todo: Todo,
  subtaskId: string,
  now: Date | number = Date.now(),
): Todo {
  if (!todo.subtasks.some((s) => s.id === subtaskId)) return todo;
  return bumped(
    { ...todo, subtasks: todo.subtasks.filter((s) => s.id !== subtaskId) },
    toMs(now),
  );
}

export function subtaskProgress(todo: Todo): { done: number; total: number } {
  return {
    done: todo.subtasks.filter((s) => s.done).length,
    total: todo.subtasks.length,
  };
}

// ------------------------------------------------------------- selectors

export function isTodoDeleted(todo: Todo): boolean {
  return todo.deletedAt !== undefined;
}

export function visibleTodos(todos: readonly Todo[]): Todo[] {
  return todos.filter((t) => !isTodoDeleted(t));
}

export function withoutTombstones(todos: readonly Todo[]): Todo[] {
  return visibleTodos(todos);
}

export function isTodoOpen(todo: Todo): boolean {
  return !todo.done && !isTodoDeleted(todo);
}

export function selectOpenTodos(todos: readonly Todo[]): Todo[] {
  return todos.filter(isTodoOpen);
}

export function selectDoneTodos(todos: readonly Todo[]): Todo[] {
  return todos.filter((t) => t.done && !isTodoDeleted(t));
}

function todayKey(now: Date | number): string {
  return todoDayKey(toMs(now));
}

export function isTodoOverdue(
  todo: Todo,
  now: Date | number = Date.now(),
): boolean {
  return isTodoOpen(todo) && !!todo.due && todo.due < todayKey(now);
}

export function isTodoDueToday(
  todo: Todo,
  now: Date | number = Date.now(),
): boolean {
  return isTodoOpen(todo) && todo.due === todayKey(now);
}

/** Open todos whose due day is strictly before today. */
export function selectOverdueTodos(
  todos: readonly Todo[],
  now: Date | number = Date.now(),
): Todo[] {
  return todos.filter((t) => isTodoOverdue(t, now));
}

/** Open todos due exactly today (overdue ones are NOT included). */
export function selectDueTodayTodos(
  todos: readonly Todo[],
  now: Date | number = Date.now(),
): Todo[] {
  return todos.filter((t) => isTodoDueToday(t, now));
}

/** Open todos due today or earlier (due today plus overdue) — "Vandaag". */
export function selectTodayTodos(
  todos: readonly Todo[],
  now: Date | number = Date.now(),
): Todo[] {
  const today = todayKey(now);
  return todos.filter((t) => isTodoOpen(t) && !!t.due && t.due <= today);
}

export function selectTodosForList(
  todos: readonly Todo[],
  listId: string,
): Todo[] {
  return todos.filter((t) => !isTodoDeleted(t) && t.listId === listId);
}

export function todoListIds(todos: readonly Todo[]): string[] {
  const ids = new Set<string>();
  for (const t of todos) if (!isTodoDeleted(t)) ids.add(t.listId);
  return [...ids].sort((a, b) => a.localeCompare(b, "nl"));
}

export function countOpenTodos(todos: readonly Todo[]): number {
  return todos.filter(isTodoOpen).length;
}

export function countOverdueTodos(
  todos: readonly Todo[],
  now: Date | number = Date.now(),
): number {
  return todos.filter((t) => isTodoOverdue(t, now)).length;
}

// ------------------------------------------------------------------ caps

export function canAddTodo(todos: readonly Todo[]): boolean {
  return countOpenTodos(todos) < MAX_OPEN_TODOS;
}

/** Dutch user-facing cap message, or null while there is still room. */
export function openTodoCapMessage(todos: readonly Todo[]): string | null {
  return canAddTodo(todos)
    ? null
    : `Je hebt de limiet van ${MAX_OPEN_TODOS} open taken bereikt. Rond iets af of verwijder een taak.`;
}

// ---------------------------------------------------------------- sorting

const PRIORITY_RANK: Record<TodoPriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

export function priorityRank(priority: TodoPriority): number {
  return PRIORITY_RANK[priority] ?? 1;
}

const NO_DUE = "9999-12-31";

function compareTitleThenId(a: Todo, b: Todo): number {
  return a.title.localeCompare(b.title, "nl") || a.id.localeCompare(b.id);
}

/**
 * Display order: open before done; open by due day ascending (no due date
 * last, so overdue naturally floats up), then priority high→low, then
 * oldest first; done by most recently completed first.
 */
export function compareTodos(a: Todo, b: Todo): number {
  if (a.done !== b.done) return a.done ? 1 : -1;
  if (a.done && b.done) {
    const byDoneAt = (b.doneAt ?? 0) - (a.doneAt ?? 0);
    if (byDoneAt !== 0) return byDoneAt;
  }
  const byDue = (a.due ?? NO_DUE).localeCompare(b.due ?? NO_DUE);
  if (byDue !== 0) return byDue;
  const byPriority = priorityRank(a.priority) - priorityRank(b.priority);
  if (byPriority !== 0) return byPriority;
  const byCreated = (a.createdAt || 0) - (b.createdAt || 0);
  if (byCreated !== 0) return byCreated;
  return compareTitleThenId(a, b);
}

/** Visible (non-tombstone) todos in display order; input is not mutated. */
export function sortTodos(todos: readonly Todo[]): Todo[] {
  return visibleTodos(todos).sort(compareTodos);
}

// -------------------------------------------------------------- tombstones

/** Drop tombstones older than the retention window (sync has caught up). */
export function pruneTombstones(
  todos: readonly Todo[],
  now: Date | number = Date.now(),
  retentionMs: number = TOMBSTONE_RETENTION_MS,
): Todo[] {
  const cutoff = toMs(now) - retentionMs;
  return todos.filter(
    (t) => t.deletedAt === undefined || t.deletedAt >= cutoff,
  );
}

// ------------------------------------------------------------------- sync

export function todoSyncKey(id: string): string {
  return `todo:${id}`;
}

export function isTodoSyncEntry(entry: {
  key: string;
  category: string;
}): boolean {
  return entry.category === TODO_SYNC_CATEGORY && entry.key.startsWith("todo:");
}

export function todoToSyncEntry(todo: Todo, device: string): SyncEntry {
  const base: SyncEntry = {
    key: todoSyncKey(todo.id),
    category: TODO_SYNC_CATEGORY,
    rev: todo.rev > 0 ? todo.rev : 1,
    updatedAt: todo.updatedAt > 0 ? todo.updatedAt : 0,
    device,
  };
  return isTodoDeleted(todo)
    ? { ...base, deleted: true }
    : { ...base, value: cloneTodo(todo) };
}

export function todosToSyncEntries(
  todos: readonly Todo[],
  device: string,
): SyncEntry[] {
  return todos.map((t) => todoToSyncEntry(t, device));
}

/**
 * Turn one sync entry back into a Todo. The entry key is the identity: the
 * id always comes from `todo:<id>`, and rev/updatedAt come from the entry.
 * Deleted entries become content-less tombstone placeholders (kept so an
 * older upsert for the same id cannot resurrect the todo).
 */
export function syncEntryToTodo(entry: SyncEntry): Todo | null {
  if (!isTodoSyncEntry(entry)) return null;
  const id = entry.key.slice("todo:".length).trim();
  if (!id) return null;
  if (entry.deleted) {
    return {
      id,
      title: "",
      priority: "normal",
      listId: DEFAULT_TODO_LIST_ID,
      done: false,
      subtasks: [],
      rev: entry.rev,
      createdAt: entry.updatedAt,
      updatedAt: entry.updatedAt,
      deletedAt: entry.updatedAt,
    };
  }
  const todo = sanitizeTodo(entry.value);
  if (!todo) return null;
  return {
    ...todo,
    id,
    rev: entry.rev,
    updatedAt: entry.updatedAt > 0 ? entry.updatedAt : todo.updatedAt,
  };
}

/**
 * Fold remote `todos` sync entries into a local list (last-writer-wins on
 * rev, then updatedAt — the same rule sync-merge applies per entry; callers
 * that need the device tie-break should pre-merge with `mergeEntries`).
 * Returns a new array including tombstones; non-todos entries are ignored.
 */
export function applySyncEntriesToTodos(
  local: readonly Todo[],
  entries: readonly SyncEntry[],
): Todo[] {
  const byId = new Map<string, Todo>(local.map((t) => [t.id, t]));
  for (const entry of entries) {
    const incoming = syncEntryToTodo(entry);
    if (!incoming) continue;
    const existing = byId.get(incoming.id);
    if (!existing) {
      byId.set(incoming.id, incoming);
      continue;
    }
    const incomingWins =
      incoming.rev !== existing.rev
        ? incoming.rev > existing.rev
        : incoming.updatedAt >= existing.updatedAt;
    if (!incomingWins) continue;
    if (isTodoDeleted(incoming)) {
      // Keep the local content on the tombstone so an accidental restore
      // still shows what was deleted; only rev/timestamps/deletion move.
      byId.set(incoming.id, {
        ...existing,
        rev: incoming.rev,
        updatedAt: incoming.updatedAt,
        deletedAt: incoming.deletedAt ?? incoming.updatedAt,
      });
    } else {
      byId.set(incoming.id, incoming);
    }
  }
  return [...byId.values()];
}

export function todosFromSyncEntries(entries: readonly SyncEntry[]): Todo[] {
  return applySyncEntriesToTodos([], entries);
}

/**
 * The todos-category slice of a sync entry list (value and tombstone
 * entries, order preserved) — what sync-service feeds into
 * `applySyncEntriesToTodos`. Category AND `todo:<id>` key must match.
 */
export function partitionTodoSyncEntries(
  entries: readonly SyncEntry[],
): SyncEntry[] {
  return entries.filter(isTodoSyncEntry);
}
