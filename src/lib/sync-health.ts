/**
 * Background-sync health (E1f), shared by the Settings card and the compact
 * banner in the layout.
 *
 * The native side (`get_sync_health` on Android) merges three cheap sources:
 * the permission/arming snapshot from `MainActivity`, the `:sync` process'
 * `sync_health.json` (last attempt/success, failure streak, last warning) and
 * `tokens.json` metadata. This module is deliberately pure (no Tauri calls) so
 * the staleness/night-sleep/issue rules are unit-testable.
 */

/** The scheduler may legitimately defer a run, but not by more than this. */
export const STALE_SYNC_MS = 45 * 60 * 1000;

export interface SyncHealth {
  /** False on desktop/web: no background scheduler exists there. */
  supported: boolean;
  platform: string;
  canScheduleExactAlarms: boolean | null;
  ignoringBatteryOptimizations: boolean | null;
  postNotificationsGranted: boolean | null;
  dndAccessGranted: boolean | null;
  syncIntervalMinutes: number | null;
  /** Epoch ms of the alarm the chain armed for the next run (null when unknown). */
  nextAlarmAt: number | null;
  nightSleepEnabled: boolean;
  nightSleepStart: number;
  nightSleepEnd: number;
  /** Epoch ms of the last *successful* sync (null: never succeeded). */
  lastSuccessAt: number | null;
  /** Epoch ms of the last attempt (any outcome). */
  lastAttemptAt: number | null;
  /** Stable code written by SyncRetryPolicy.failureCode (never raw provider text). */
  lastError: string | null;
  consecutiveFailures: number;
  lastNotifyAt: number | null;
  /** RFC3339 string from tokens.json (metadata only, no secrets). */
  tokenExpiresAt: string | null;
  tokensJsonMtime: number | null;
}

export const EMPTY_SYNC_HEALTH: SyncHealth = {
  supported: false,
  platform: "unknown",
  canScheduleExactAlarms: null,
  ignoringBatteryOptimizations: null,
  postNotificationsGranted: null,
  dndAccessGranted: null,
  syncIntervalMinutes: null,
  nextAlarmAt: null,
  nightSleepEnabled: false,
  nightSleepStart: 22,
  nightSleepEnd: 7,
  lastSuccessAt: null,
  lastAttemptAt: null,
  lastError: null,
  consecutiveFailures: 0,
  lastNotifyAt: null,
  tokenExpiresAt: null,
  tokensJsonMtime: null,
};

function boolOrNull(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Defensive normaliser for the `get_sync_health` payload. */
export function normalizeSyncHealth(raw: unknown): SyncHealth {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<
    string,
    unknown
  >;
  const nextAlarm = numOrNull(src.nextAlarmAt);
  return {
    supported: src.supported === true,
    platform: typeof src.platform === "string" ? src.platform : "unknown",
    canScheduleExactAlarms: boolOrNull(src.canScheduleExactAlarms),
    ignoringBatteryOptimizations: boolOrNull(src.ignoringBatteryOptimizations),
    postNotificationsGranted: boolOrNull(src.postNotificationsGranted),
    dndAccessGranted: boolOrNull(src.dndAccessGranted),
    syncIntervalMinutes: numOrNull(src.syncIntervalMinutes),
    // Kotlin reports 0 when nothing is armed; treat that as unknown.
    nextAlarmAt: nextAlarm && nextAlarm > 0 ? nextAlarm : null,
    nightSleepEnabled: src.nightSleepEnabled === true,
    nightSleepStart: numOrNull(src.nightSleepStart) ?? 22,
    nightSleepEnd: numOrNull(src.nightSleepEnd) ?? 7,
    lastSuccessAt: numOrNull(src.lastSuccessAt),
    lastAttemptAt: numOrNull(src.lastAttemptAt),
    lastError: strOrNull(src.lastError),
    consecutiveFailures: numOrNull(src.consecutiveFailures) ?? 0,
    lastNotifyAt: numOrNull(src.lastNotifyAt),
    tokenExpiresAt: strOrNull(src.tokenExpiresAt),
    tokensJsonMtime: numOrNull(src.tokensJsonMtime),
  };
}

/** Mirrors SyncPrefsCodec.isNightSleepActive (start included, end excluded). */
export function isNightSleepActive(
  enabled: boolean,
  startHour: number,
  endHour: number,
  hourOfDay: number,
): boolean {
  if (!enabled) return false;
  const start = Math.min(23, Math.max(0, Math.trunc(startHour)));
  const end = Math.min(23, Math.max(0, Math.trunc(endHour)));
  return start <= end
    ? hourOfDay >= start && hourOfDay < end
    : hourOfDay >= start || hourOfDay < end;
}

export function isNightSleepActiveAt(health: SyncHealth, now: Date): boolean {
  return isNightSleepActive(
    health.nightSleepEnabled,
    health.nightSleepStart,
    health.nightSleepEnd,
    now.getHours(),
  );
}

/** Age of the last successful sync in ms, or null when it never succeeded. */
export function syncAgeMs(health: SyncHealth, now: number): number | null {
  if (health.lastSuccessAt == null) return null;
  return Math.max(0, now - health.lastSuccessAt);
}

/**
 * True when the last successful background sync is at least 45 min old
 * (outside night sleep). "Never synced" also counts as stale; a platform
 * without a background scheduler never does.
 */
export function isSyncStale(health: SyncHealth, now: number): boolean {
  if (!health.supported) return false;
  const at = new Date(now);
  if (isNightSleepActiveAt(health, at)) return false;
  const age = syncAgeMs(health, now);
  if (age == null) return true;
  return age >= STALE_SYNC_MS;
}

export function formatSyncAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} uur`;
  return `${Math.floor(hours / 24)} dagen`;
}

/** Dutch explanation for the stable failure codes in `sync_health.json`. */
export function lastErrorMessage(code: string | null): string | null {
  switch (code) {
    case "store_unavailable":
      return "De beveiligde opslag van je sessie was tijdelijk onleesbaar.";
    case "auth_rejected":
      return "Je sessie is verlopen. Log opnieuw in.";
    case "no_tokens":
      return "Er is geen sessie gevonden. Log opnieuw in.";
    case "no_person":
      return "Geen leerlinggegevens gevonden. Log opnieuw in.";
    case "auth_error":
      return "Inloggen bij Magister lukte niet (netwerk of server).";
    case "sections_failed":
      return "Magister gaf geen gegevens terug, mogelijk tijdelijk te veel verzoeken.";
    case "error":
      return "De laatste achtergrondsynchronisatie is mislukt.";
    default:
      return null;
  }
}

export type SyncHealthIssueKind =
  "stale" | "error" | "permission" | "alarm" | "battery";

export interface SyncHealthIssue {
  kind: SyncHealthIssueKind;
  text: string;
}

/**
 * Actionable problems, in priority order. Used by the Settings card; the
 * layout banner only uses the compact {@link syncHealthBanner} text.
 */
export function syncHealthIssues(
  health: SyncHealth,
  now: number,
): SyncHealthIssue[] {
  if (!health.supported) return [];
  const issues: SyncHealthIssue[] = [];

  if (health.postNotificationsGranted === false) {
    issues.push({
      kind: "permission",
      text: "Meldingen zijn geblokkeerd. Sta meldingen voor Friday toe in de Android-instellingen.",
    });
  }
  if (health.canScheduleExactAlarms === false) {
    issues.push({
      kind: "alarm",
      text: "Exacte alarms staan uit. Zonder die toegang mag Android de sync uitstellen tot uren later.",
    });
  }
  if (health.ignoringBatteryOptimizations === false) {
    issues.push({
      kind: "battery",
      text: "Batterij-optimalisatie staat aan. Android kan de achtergrondsync dan uitstellen of stoppen.",
    });
  }
  const age = syncAgeMs(health, now);
  if (isSyncStale(health, now)) {
    issues.push({
      kind: "stale",
      text:
        age == null
          ? "Er is nog geen succesvolle achtergrondsynchronisatie geweest."
          : `De laatste geslaagde achtergrondsync was ${formatSyncAge(age)} geleden.`,
    });
  }

  if (health.lastError) {
    const message = lastErrorMessage(health.lastError);
    if (message) {
      issues.push({
        kind: "error",
        text:
          health.consecutiveFailures > 1
            ? `${message} (${health.consecutiveFailures} mislukte pogingen op rij)`
            : message,
      });
    }
  }

  return issues;
}

/**
 * One-line text for the amber banner, or null when everything looks healthy
 * (or it is night sleep / a platform without background sync).
 */
export function syncHealthBanner(
  health: SyncHealth,
  now: number,
): string | null {
  if (!isSyncStale(health, now)) return null;
  const age = syncAgeMs(health, now);
  if (age == null) {
    return "Achtergrondsynchronisatie is nog niet gelukt. Tik voor hulp.";
  }
  return `Meldingen komen mogelijk te laat: al ${formatSyncAge(age)} geen geslaagde sync. Tik voor hulp.`;
}
