/**
 * Browser twin of `AiScheduleState` (commands/ai_schedule.rs): AI-planning
 * items in IndexedDB instead of `ai_schedule.json`. Same semantics —
 * validation, overlap guardrail, idempotent create, AiChat→User promotion
 * on manual edit, completed/dismissed pruning on update.
 */

import { openDB, type IDBPDatabase } from "idb";
import type { AiScheduleItem } from "./ai-schedule-types.ts";
import { intervalsOverlapStr, isoToWall } from "./web-planner.ts";

const DB_NAME = "friday-ai-schedule";
const STORE_NAME = "items";

let dbPromise: Promise<IDBPDatabase> | null = null;

/** Close this module's cached IndexedDB connection (full wipe/logout). */
export async function closeFridayDb(): Promise<void> {
  const pending = dbPromise;
  dbPromise = null;
  if (!pending) return;
  try {
    const db = await pending;
    db?.close();
  } catch {
    // Connection already closed/unavailable; nothing to do.
  }
}

function getDb(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      },
    });
  }
  return dbPromise;
}

export async function loadScheduleItems(): Promise<AiScheduleItem[]> {
  try {
    const db = await getDb();
    return ((await db.getAll(STORE_NAME)) as AiScheduleItem[]) ?? [];
  } catch {
    return [];
  }
}

export async function saveScheduleItems(
  items: AiScheduleItem[],
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAME, "readwrite");
  await tx.store.clear();
  // Store uses in-line keys (keyPath "id"): NO explicit key argument —
  // passing one alongside in-line keys throws DataError. Items always
  // carry an id (generated on create).
  for (const item of items) await tx.store.put(item);
  await tx.done;
}

function nowIso(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function validateScheduleItem(item: AiScheduleItem): void {
  if (!item.title.trim()) throw new Error("Titel is verplicht.");
  if (!(item.urgency >= 1 && item.urgency <= 5))
    throw new Error("Urgency moet tussen 1 en 5 zijn.");
  const s = isoToWall(item.start);
  const e = isoToWall(item.end);
  if (s == null || e == null)
    throw new Error("Ongeldige datum (verwacht ISO 8601).");
  if (e <= s) throw new Error("Eind moet na start liggen.");
}

function isPlannable(it: AiScheduleItem): boolean {
  return it.item_type !== "free_time" && it.item_type !== "sleep";
}

function isHistory(it: AiScheduleItem): boolean {
  return it.status === "dismissed" || it.status === "completed";
}

/**
 * Guardrail: no two plannable AI items may occupy the same time.
 * FreeTime/Sleep (regenerated) and history are exempt.
 */
export function findScheduleOverlap(
  existing: AiScheduleItem[],
  start: string,
  end: string,
  ignoreId?: string | null,
): string | null {
  for (const it of existing) {
    if (ignoreId != null && it.id === ignoreId) continue;
    if (!isPlannable(it) || isHistory(it)) continue;
    if (intervalsOverlapStr(start, end, it.start, it.end)) return it.id;
  }
  return null;
}

function randomId(): string {
  const r =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 8)
      : Math.floor(Math.random() * 0xffffffff).toString(16);
  return `ai-${Date.now()}-${r}`;
}

export function inRange(
  item: AiScheduleItem,
  startMs: number,
  endMs: number,
): boolean {
  const s = isoToWall(item.start);
  const e = isoToWall(item.end);
  if (s == null || e == null) return false;
  return e >= startMs && s <= endMs;
}

// ─── Huiswerk-reconcile (parity with commands/ai_schedule.rs) ──────────────

export interface HomeworkReconcileInput {
  /** Ids of open assignments in the live list; null = fetch failed/unknown. */
  liveAssignmentIds: ReadonlySet<number> | null;
  /** Ids of open homework lessons in the live calendar; null = unknown. */
  liveHomeworkEventIds: ReadonlySet<number> | null;
}

function hwCalEventId(item: AiScheduleItem): number | null {
  if (item.related_calendar_event_id != null) {
    return item.related_calendar_event_id;
  }
  const m = /^hw-cal-(\d+)$/.exec(item.id);
  return m ? Number(m[1]) : null;
}

/**
 * Een plan is dood huiswerk als het automatisch is gepland, nog `planned` is
 * en hoort bij een opdracht of huiswerkles die niet meer in de live lijst
 * staat (afgesloten, verwijderd of opgeruimd). Completed/in_progress/
 * dismissed en door de gebruiker gemaakte items blijven altijd staan.
 *
 * `null` betekent "die lijst is niet opgehaald": dan wordt niet gereconciled.
 */
export function isDeadHomeworkItem(
  item: AiScheduleItem,
  live: HomeworkReconcileInput,
): boolean {
  if (item.item_type !== "assignment_work") return false;
  if (item.status !== "planned") return false;
  // Auto counts as automatically planned too (parity with Rust
  // is_dead_homework_item, which accepts AiChat and Auto).
  if (item.source !== "ai_chat" && item.source !== "auto") return false;

  if (item.related_assignment_id != null && live.liveAssignmentIds) {
    if (!live.liveAssignmentIds.has(item.related_assignment_id)) return true;
  }

  if (item.id.startsWith("hw-cal-") && live.liveHomeworkEventIds) {
    const eventId = hwCalEventId(item);
    if (eventId != null) return !live.liveHomeworkEventIds.has(eventId);
  }
  return false;
}

/**
 * Verwijder plannen voor verdwenen/afgesloten huiswerk. Geeft de opgeruimde
 * ids terug zodat de aanroeper `created_at` kan bewaren voor een item dat
 * dezelfde id later terugkrijgt.
 */
export function reconcileHomeworkItems(
  items: AiScheduleItem[],
  live: HomeworkReconcileInput,
): { items: AiScheduleItem[]; removed: string[] } {
  const removed: string[] = [];
  const kept = items.filter((item) => {
    if (!isDeadHomeworkItem(item, live)) return true;
    removed.push(item.id);
    return false;
  });
  return { items: kept, removed };
}

/** created_at per id, vóór het opruimen (voor herinsertie met dezelfde id). */
export function createdAtById(items: AiScheduleItem[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const item of items) {
    if (item.created_at) out.set(item.id, item.created_at);
  }
  return out;
}
