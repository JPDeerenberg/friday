/**
 * Widget snapshot writer (Phase 8 wiring): turns plain app data into the
 * platform-neutral snapshot blob (see `widget-snapshot.ts`) and persists it.
 *
 * Persistence (two targets, both best-effort):
 * ---------------------------------------------------------------------------
 *  - Tauri native (desktop/Android): the Rust command
 *    `write_widget_snapshot(payload)` (`src-tauri/src/commands/
 *    widget_snapshot.rs`) writes the blob atomically to `snapshot.json` —
 *    on Android at `app_data_dir()/files/snapshot.json`. That path equals
 *    Kotlin `context.filesDir/snapshot.json`, the exact file
 *    `WidgetUpdater.kt` reads (no fallback path there): repo precedent
 *    `commands/notifications.rs` treats `filesDir` as
 *    `app_data_dir()/files/` (`sync_state.json` lives there), and
 *    `SyncWorker.kt` treats `filesDir.parentFile` as Tauri's
 *    `app_data_dir`. No fs plugin needed (it is not a dependency of this
 *    repo; APK 20 MB budget, §12) — a custom command suffices, and custom
 *    commands need no capability entry (same as every other command here).
 *  - Web/PWA + native debug copy: localStorage under
 *    `friday_widget_snapshot_v1`. On native the localStorage copy is still
 *    written (handy for debugging); on web it is the only store — there is
 *    no widget to feed there.
 *
 * No scheduler is added for this (AGENTS.md §6: widget refresh stays the
 * single `WidgetUpdater.refresh()` call in the existing SyncWorker path,
 * repainting from the file this writer lands).
 *
 * Privacy invariant (inherited from `widget-snapshot.ts`): grades reach the
 * blob only when the caller passes `showGradesInWidgets === true` AND the
 * grade id is in `openedGradeIds` (grade-reveal's truly-opened set — never a
 * peek-expanded visible list). `collectWidgetSnapshotInput` defaults the
 * opt-in to false, and there is no user setting for it yet, so snapshots
 * written today contain no grades at all.
 *
 * No store imports: callers pass plain data in (`quests`, `todos`, lessons,
 * opened ids, …), which keeps this module importable without Svelte stores.
 * The only Tauri import is `invoke`/`isTauri` from `@tauri-apps/api/core`
 * (same pattern as `bron-actions.ts`); `isTauri()` is false on web and in
 * plain Node, so the native branch simply never runs there.
 */

import { invoke, isTauri } from "@tauri-apps/api/core";
import { isSomtodayActive } from "./provider.ts";
import {
  buildWidgetSnapshot,
  serializeWidgetSnapshot,
  type WidgetGradeInput,
  type WidgetSnapshotInput,
} from "./widget-snapshot.ts";
import { levelInfo } from "./cards.ts";

/** localStorage home of the serialized snapshot: web store + native debug copy (see header). */
export const WIDGET_SNAPSHOT_STORAGE_KEY = "friday_widget_snapshot_v1";

export interface CollectWidgetSnapshotDeps {
  /** Defaults to `new Date()`. */
  now?: Date | number | string;
  /**
   * Lessons in either app shape: raw `CalendarEvent`s (Dashboard's
   * `heroEvents`) or normalized `NextLesson`-like objects. Entries whose
   * end is already in the past are dropped here (see `isEndedLesson`), so a
   * multi-week event window is safe to pass as-is.
   */
  lessons?: ReadonlyArray<unknown>;
  /** Today's tests, caller-filtered (builder sorts/caps/whitelists). */
  todayTests?: ReadonlyArray<unknown>;
  /** Open assignments, caller-filtered (builder sorts/caps/whitelists). */
  homeworkDue?: ReadonlyArray<unknown>;
  /**
   * `Todo[]` from the todos store. Done and deleted (tombstone) todos are
   * dropped here; `due` day-keys pass through to the builder untouched.
   */
  todos?: ReadonlyArray<unknown>;
  /** Next planned block (`AiScheduleItem`); completed/dismissed dropped by builder. */
  nextPlanBlock?: unknown;
  /** Recent grades (Magister or normalized shapes). Gated — see header. */
  grades?: ReadonlyArray<WidgetGradeInput>;
  /**
   * Ids from grade-reveal state (`gradeRevealState.opened`). Fail-closed:
   * missing/empty means no grades, whatever `showGradesInWidgets` says.
   * Never pass a peek-expanded list.
   */
  openedGradeIds?:
    ReadonlyArray<number | string> | ReadonlySet<number | string> | null;
  /**
   * Explicit widget opt-in for grades. Anything but literal `true` —
   * including omitting it — means "no grades" (there is no such user
   * setting yet).
   */
  showGradesInWidgets?: boolean | null;
  /** Quest state subset (`QuestState` qualifies); supplies xp + derived level. */
  quests?: { xp?: number } | null;
  /** Explicit xp; wins over `quests.xp`. */
  xp?: number | null;
  /** Explicit level; wins over the level derived from xp. */
  level?: number | null;
}

// ------------------------------------------------------------------ helpers

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function timeMs(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number") return v;
  if (typeof v === "string") return new Date(v).getTime();
  return Number.NaN;
}

/**
 * True when a lesson entry provably already ended before `nowMs`. Reads the
 * normalized top-level `end`/`start` (NextLesson) and the Magister
 * `Einde`/`Start` (CalendarEvent, possibly nested under `event`). Entries
 * with no parseable end are kept — the builder already tolerates undated
 * items, and dropping on a guess would hide current lessons.
 */
function isEndedLesson(raw: unknown, nowMs: number): boolean {
  const o = asRecord(raw);
  if (!o) return false;
  const nested = asRecord(o["event"]);
  const endMs = timeMs(
    o["end"] ?? o["Einde"] ?? nested?.["end"] ?? nested?.["Einde"],
  );
  return Number.isFinite(endMs) && endMs < nowMs;
}

/** Open, non-deleted todo; the builder additionally whitelists/sorts/caps. */
function isOpenTodo(raw: unknown): boolean {
  const o = asRecord(raw);
  if (!o) return false;
  return o["done"] !== true && o["deletedAt"] == null;
}

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// ------------------------------------------------------------ input assembly

/**
 * Assemble a `WidgetSnapshotInput` from plain data — the only place that
 * knows about quests/todos/lessons shapes. Pure: no stores, no storage, no
 * clock beyond the injectable `now`.
 *
 * Level/xp: `xp` falls back to `quests.xp`; `level` falls back to
 * `levelInfo(xp).level` (the same derivation LevelCard uses). An explicit
 * non-finite xp yields nulls rather than a bogus level 1.
 */
export function collectWidgetSnapshotInput(
  deps: CollectWidgetSnapshotDeps = {},
): WidgetSnapshotInput {
  const now = deps.now ?? new Date();
  const nowMs = timeMs(now);

  const xp = deps.xp ?? finiteNumber(deps.quests?.xp) ?? null;
  const level =
    deps.level ??
    (xp !== null && xp >= 0 && finiteNumber(xp) !== null
      ? levelInfo(xp).level
      : null);

  return {
    now,
    level,
    xp,
    nextLessons: (deps.lessons ?? []).filter(
      (lesson) => !isEndedLesson(lesson, nowMs),
    ),
    todayTests: deps.todayTests,
    homeworkDue: deps.homeworkDue,
    todosDue: (deps.todos ?? []).filter(isOpenTodo),
    nextPlanBlock: deps.nextPlanBlock,
    grades: deps.grades,
    openedGradeIds: deps.openedGradeIds ?? undefined,
    // Fail closed by construction: only a literal `true` from the caller
    // opens the grades section (and even then only for opened ids).
    showGradesInWidgets: deps.showGradesInWidgets === true,
  };
}

// ------------------------------------------------------------------ writing

/**
 * Build + serialize + persist a snapshot. Returns `true` when the blob was
 * stored somewhere, `false` when every available store was
 * unavailable/blocked/full — it never throws and never rejects, so call
 * sites can fire-and-forget: `void writeWidgetSnapshot(input)` (a
 * try/catch there is still fine).
 *
 * Stores (see header): localStorage is always attempted (web store, native
 * debug copy); on Tauri native the blob additionally goes through the Rust
 * `write_widget_snapshot` command, which lands it in `snapshot.json` where
 * the Android widget reads it. A native failure falls back to the
 * localStorage result instead of throwing.
 */
export async function writeWidgetSnapshot(
  input: WidgetSnapshotInput,
): Promise<boolean> {
  // Somtoday v1 has no home-screen widget snapshots (capability: widgetSnapshots).
  if (isSomtodayActive()) return false;
  try {
    const json = serializeWidgetSnapshot(buildWidgetSnapshot(input));
    const storedLocally = persistSnapshotJson(json);
    if (!isTauriNative()) return storedLocally;
    try {
      await invoke("write_widget_snapshot", { payload: json });
      return true;
    } catch {
      // Native write failed (e.g. stale binary without the command);
      // the localStorage copy above is the fallback.
      return storedLocally;
    }
  } catch {
    return false;
  }
}

/** Tauri runtime check that can never throw (false on web / plain Node). */
function isTauriNative(): boolean {
  try {
    return isTauri();
  } catch {
    return false;
  }
}

function persistSnapshotJson(json: string): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    localStorage.setItem(WIDGET_SNAPSHOT_STORAGE_KEY, json);
    return true;
  } catch {
    // Blocked (private mode/webview policy) or quota — snapshot is best-effort only.
    return false;
  }
}
