/**
 * iOS local notifications for things known in advance (deadlines and tests).
 *
 * iOS cannot poll Magister while the app is closed, so only agenda/assignment
 * items already fetched while the app is open become scheduled local
 * notifications. The schedule is refreshed on every open/resume and when the
 * master switch changes; stale pending notifications are removed. Permission
 * and scheduler failures are logged and ignored so startup never breaks.
 */

import { isIOSApp } from "./backend.ts";
import { addDays } from "./ai-time.ts";
import { localDateKey } from "./local-date.ts";
import { detectTest } from "./test-detection.ts";

export type IosNotificationPermission =
  "granted" | "denied" | "default" | "unsupported";

export interface IosAssignmentLike {
  Id: number;
  Titel: string;
  Vak?: string | null;
  InleverenVoor: string;
  IngeleverdOp?: string | null;
  Afgesloten?: boolean;
}

export interface IosCalendarEventLike {
  Id: number;
  Start: string;
  Omschrijving?: string | null;
  Inhoud?: string | null;
  Opmerking?: string | null;
  Aantekening?: string | null;
  InfoType?: number;
  Type?: number;
  Status?: number;
  Vakken?: Array<{ Naam?: string | null }> | null;
}

export interface IosPlannedNotification {
  id: number;
  key: string;
  title: string;
  body: string;
  /** Epoch ms at which the notification fires. */
  at: number;
}

export interface IosRefreshResult {
  status: "ok" | "skipped" | "error";
  reason?: "not-ios" | "disabled" | "permission" | "fetch" | "unsupported";
  scheduled: number;
  cancelled: number;
}

/** iOS caps pending local notifications at 64; keep the soonest ones. */
export const IOS_MAX_SCHEDULED_NOTIFICATIONS = 64;
const REMINDER_HOUR = 18;
const FALLBACK_LEAD_MS = 60 * 60 * 1000;
const SCHEDULE_DAYS = 30;

/** Parse a Magister date string; local wall-clock strings stay local. */
export function parseIosDate(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  const hasZone = /(?:z|[+-]\d{2}:?\d{2})$/i.test(raw);
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(raw);
  if (m && !hasZone) {
    const hasTime = m[4] !== undefined;
    const t = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      hasTime ? Number(m[4]) : 23,
      hasTime ? Number(m[5]) : 59,
      m[6] !== undefined ? Number(m[6]) : hasTime ? 0 : 59,
      0,
    ).getTime();
    return Number.isFinite(t) ? t : null;
  }
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

/** Evening before at 18:00, or one hour before if that moment already passed. */
export function reminderTime(targetMs: number, nowMs: number): number | null {
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return null;
  const target = new Date(targetMs);
  const eveningBefore = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate() - 1,
    REMINDER_HOUR,
    0,
    0,
    0,
  ).getTime();
  if (eveningBefore > nowMs && eveningBefore < targetMs) return eveningBefore;
  const hourBefore = targetMs - FALLBACK_LEAD_MS;
  if (hourBefore > nowMs && hourBefore < targetMs) return hourBefore;
  return null;
}

export function iosNotificationId(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const id = hash & 0x7fffffff;
  return id === 0 ? 1 : id;
}

export function staleIosNotificationIds(
  existingIds: readonly number[],
  planned: readonly Pick<IosPlannedNotification, "id">[],
): number[] {
  const wanted = new Set(planned.map((item) => item.id));
  return existingIds.filter((id) => !wanted.has(id));
}

function formatTarget(ms: number): string {
  return new Date(ms).toLocaleString("nl-NL", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function planIosNotifications(
  assignments: readonly IosAssignmentLike[],
  events: readonly IosCalendarEventLike[],
  nowMs: number = Date.now(),
): IosPlannedNotification[] {
  const byKey = new Map<string, IosPlannedNotification>();
  const add = (key: string, title: string, body: string, targetMs: number) => {
    const at = reminderTime(targetMs, nowMs);
    if (at == null || byKey.has(key)) return;
    byKey.set(key, { id: iosNotificationId(key), key, title, body, at });
  };

  for (const assignment of assignments) {
    if (assignment.IngeleverdOp || assignment.Afgesloten === true) continue;
    const target = parseIosDate(assignment.InleverenVoor);
    if (target == null) continue;
    const subject = assignment.Vak?.trim();
    const title = `Deadline: ${assignment.Titel?.trim() || "opdracht"}`;
    const body = `${subject ? `${subject} · ` : ""}inleveren voor ${formatTarget(target)}`;
    add(`deadline:${assignment.Id}`, title, body, target);
  }

  for (const event of events) {
    if (event.Status === 4 || event.Status === 5) continue;
    const target = parseIosDate(event.Start);
    if (target == null) continue;
    const detection = detectTest({
      Type: event.Type ?? null,
      InfoType: event.InfoType ?? null,
      Opmerking: event.Opmerking ?? null,
      Aantekening: event.Aantekening ?? null,
      Inhoud: event.Inhoud ?? null,
      Omschrijving: event.Omschrijving ?? null,
    });
    if (!detection.isTest) continue;
    const subject = (event.Vakken ?? [])
      .map((vak) => vak?.Naam?.trim())
      .filter(Boolean)
      .join(", ");
    const label = subject || event.Omschrijving?.trim() || "toets";
    add(
      `test:${event.Id}`,
      `Toets: ${label}`,
      `Komt eraan: ${formatTarget(target)}`,
      target,
    );
  }

  const sorted = [...byKey.values()].sort(
    (a, b) => a.at - b.at || a.key.localeCompare(b.key),
  );
  const usedIds = new Set<number>();
  const result: IosPlannedNotification[] = [];
  for (const item of sorted) {
    let id = item.id;
    while (usedIds.has(id)) id = id >= 0x7fffffff ? 1 : id + 1;
    usedIds.add(id);
    result.push({ ...item, id });
    if (result.length >= IOS_MAX_SCHEDULED_NOTIFICATIONS) break;
  }
  return result;
}

interface IosNotificationPlugin {
  isPermissionGranted(): Promise<boolean | null>;
  requestPermission(): Promise<string>;
  pending(): Promise<Array<{ id: number }>>;
  cancel(ids: number[]): Promise<void>;
  cancelAll(): Promise<void>;
}

async function loadPlugin(): Promise<IosNotificationPlugin | null> {
  try {
    const mod = await import("@tauri-apps/plugin-notification");
    return {
      isPermissionGranted: () => mod.isPermissionGranted(),
      requestPermission: () => mod.requestPermission(),
      pending: () => mod.pending(),
      cancel: (ids) => mod.cancel(ids),
      cancelAll: () => mod.cancelAll(),
    };
  } catch (e) {
    console.warn("[iOS Notify] notification plugin unavailable", e);
    return null;
  }
}

async function isGranted(plugin: IosNotificationPlugin): Promise<boolean> {
  return (await plugin.isPermissionGranted()) === true;
}

async function requestPermissionWith(
  plugin: IosNotificationPlugin,
): Promise<IosNotificationPermission> {
  if (await isGranted(plugin)) return "granted";
  const result = await plugin.requestPermission();
  if (result === "granted") return "granted";
  if (result === "denied") return "denied";
  return "default";
}

export async function getIosNotificationPermission(): Promise<IosNotificationPermission> {
  if (!isIOSApp()) return "unsupported";
  const plugin = await loadPlugin();
  if (!plugin) return "unsupported";
  try {
    return (await isGranted(plugin)) ? "granted" : "default";
  } catch (e) {
    console.warn("[iOS Notify] permission check failed", e);
    return "unsupported";
  }
}

export async function requestIosNotificationPermission(): Promise<IosNotificationPermission> {
  if (!isIOSApp()) return "unsupported";
  const plugin = await loadPlugin();
  if (!plugin) return "unsupported";
  try {
    return await requestPermissionWith(plugin);
  } catch (e) {
    console.warn("[iOS Notify] permission request failed", e);
    return "unsupported";
  }
}

async function cancelPending(plugin: IosNotificationPlugin): Promise<number> {
  try {
    const pending = await plugin.pending();
    if (pending.length > 0) await plugin.cancel(pending.map((n) => n.id));
    return pending.length;
  } catch (e) {
    console.warn("[iOS Notify] could not read pending notifications", e);
    try {
      await plugin.cancelAll();
    } catch {
      // Nothing else we can do; next refresh retries.
    }
    return 0;
  }
}

async function sendScheduled(item: IosPlannedNotification): Promise<void> {
  // Direct invoke keeps the promise so a REJECTED schedule is caught/logged
  // (plugin sends its JS Notification wrapper fire-and-forget). The payload
  // matches `Schedule.at` with the ISO date string the Rust side parses.
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("plugin:notification|notify", {
    options: {
      id: item.id,
      title: item.title,
      body: item.body,
      schedule: {
        at: {
          date: new Date(item.at).toISOString(),
          repeating: false,
          allowWhileIdle: false,
        },
      },
    },
  });
}

async function doRefresh(
  personId: number,
  enabled: boolean,
  opts: { requestPermission?: boolean; now?: () => number },
): Promise<IosRefreshResult> {
  if (!isIOSApp()) {
    return { status: "skipped", reason: "not-ios", scheduled: 0, cancelled: 0 };
  }
  const plugin = await loadPlugin();
  if (!plugin) {
    return {
      status: "error",
      reason: "unsupported",
      scheduled: 0,
      cancelled: 0,
    };
  }
  if (!enabled) {
    const cancelled = await cancelPending(plugin);
    return { status: "ok", reason: "disabled", scheduled: 0, cancelled };
  }

  let granted = false;
  try {
    granted = await isGranted(plugin);
    if (!granted && opts.requestPermission) {
      granted = (await requestPermissionWith(plugin)) === "granted";
    }
  } catch (e) {
    console.warn("[iOS Notify] permission check failed", e);
    return {
      status: "error",
      reason: "unsupported",
      scheduled: 0,
      cancelled: 0,
    };
  }
  if (!granted) {
    const cancelled = await cancelPending(plugin);
    return {
      status: "skipped",
      reason: "permission",
      scheduled: 0,
      cancelled,
    };
  }

  const nowMs = opts.now?.() ?? Date.now();
  const start = localDateKey(new Date(nowMs));
  const end = addDays(start, SCHEDULE_DAYS);
  let assignments: IosAssignmentLike[];
  let events: IosCalendarEventLike[];
  try {
    const api = await import("./api.ts");
    const [assignmentData, eventData] = await Promise.all([
      api.getAssignments(personId, start, end),
      api.getCalendarEvents(personId, start, end),
    ]);
    assignments = assignmentData as unknown as IosAssignmentLike[];
    events = eventData as unknown as IosCalendarEventLike[];
  } catch (e) {
    console.warn("[iOS Notify] could not load agenda/assignments", e);
    return { status: "error", reason: "fetch", scheduled: 0, cancelled: 0 };
  }

  const planned = planIosNotifications(assignments, events, nowMs);
  let existingIds: number[] = [];
  try {
    existingIds = (await plugin.pending()).map((n) => n.id);
  } catch (e) {
    console.warn("[iOS Notify] could not read pending notifications", e);
  }
  const stale = staleIosNotificationIds(existingIds, planned);
  if (stale.length > 0) {
    try {
      await plugin.cancel(stale);
    } catch (e) {
      console.warn("[iOS Notify] could not remove stale notifications", e);
    }
  }
  let scheduled = 0;
  for (const item of planned) {
    try {
      await sendScheduled(item);
      scheduled++;
    } catch (e) {
      console.warn(`[iOS Notify] could not schedule ${item.key}`, e);
    }
  }
  return { status: "ok", scheduled, cancelled: stale.length };
}

let refreshQueue: Promise<unknown> = Promise.resolve();

/** Serialized so overlapping open/resume calls cannot race pending updates. */
export function refreshIosScheduledNotifications(
  personId: number,
  opts: {
    enabled?: boolean;
    requestPermission?: boolean;
    now?: () => number;
  } = {},
): Promise<IosRefreshResult> {
  const run = refreshQueue.then(() =>
    doRefresh(personId, opts.enabled !== false, opts),
  );
  refreshQueue = run.catch(() => {});
  return run;
}

export async function clearIosScheduledNotifications(): Promise<void> {
  if (!isIOSApp()) return;
  const plugin = await loadPlugin();
  if (!plugin) return;
  try {
    await plugin.cancelAll();
  } catch (e) {
    console.warn("[iOS Notify] could not clear scheduled notifications", e);
  }
}
