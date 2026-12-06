/**
 * Bewaarbeleid voor de offline-opslag (E4): één plek voor de termijnen,
 * limieten en selectors die `offline.ts` en `offline-sync.ts` gebruiken.
 *
 * Puur en zonder IndexedDB, zodat het los te testen is. De opslagmodule
 * (`offline.ts`) re-exporteert de constanten die aanroepers al kenden.
 */

/** Agenda: 4 weken terug, 8 weken vooruit. */
export const CALENDAR_DAYS_BACK = 28;
export const CALENDAR_DAYS_AHEAD = 56;

/** Opdrachten: alles wat nog open staat, plus 28 dagen afgesloten historie. */
export const ASSIGNMENT_DAYS_BACK = 28;
export const ASSIGNMENT_DAYS_AHEAD = 365;
/** Hoeveel opdrachtdetails (en dus bijlagen) één opslagronde bijwerkt. */
export const ASSIGNMENT_DETAIL_LIMIT = 15;

/** Berichten: de nieuwste 50 in de lijst, daarvan 15 volledig bewaard. */
export const MESSAGE_LIST_LIMIT = 50;
export const MESSAGE_DETAIL_LIMIT = 15;

/** Grootste bijlage die offline bewaard wordt (5 MB). */
export const MAX_OFFLINE_FILE_BYTES = 5 * 1024 * 1024;
/** Bovengrens voor alle bewaarde bijlagen samen (50 MB, LRU). */
export const MAX_OFFLINE_FILES_BYTES = 50 * 1024 * 1024;

/** Bijlagen die één opslagronde maximaal downloadt. */
export const ATTACHMENTS_PER_SYNC = 10;

/** Na zoveel echte verbindingsfouten achter elkaar stoppen we de ronde. */
export const MAX_CONSECUTIVE_CONNECTIVITY_FAILURES = 3;
/** Automatische opslagronde draait hooguit zo vaak. */
export const MIN_SYNC_INTERVAL_MS = 30 * 60 * 1000;
/** Eén extra poging voor mislukte stappen, na een korte cool-down (E3b). */
export const SYNC_MAX_ATTEMPTS = 2;
export const SYNC_RETRY_COOLDOWN_MS = 20_000;

/**
 * Circuit-breakerwaarden voor de webversie. `web-circuit.ts` is de bron; hier
 * opnieuw geëxporteerd zodat het beleid op één plek vindbaar is.
 */
export {
  HEALTH_PROBE_TIMEOUT_MS,
  WEB_CIRCUIT_FAILURE_THRESHOLD,
  WEB_CIRCUIT_MAX_OPEN_MS,
  WEB_CIRCUIT_OPEN_MS,
} from "./web-circuit.ts";

/** Echte verbindingsfout (offline, time-out, 502/503/504) versus 401/429. */
export function isConnectivityFailure(error: unknown): boolean {
  if (!error) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return true;
  }

  if (typeof error === "object" && error !== null) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") {
      if (status === 401 || status === 429) return false;
      if (status === 0 || status === 502 || status === 503 || status === 504) {
        return true;
      }
    }
  }

  const parts: string[] = [];
  if (error instanceof Error) parts.push(`${error.name}: ${error.message}`);
  else parts.push(String(error));
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause && cause !== error) {
    if (cause instanceof Error) parts.push(`${cause.name}: ${cause.message}`);
    else parts.push(String(cause));
  }
  return /offline-timeout|\boffline\b|timed?\s*out|timeout|failed to fetch|load failed|networkerror|network error|connection (?:refused|reset|closed|error)|econn(?:refused|reset|aborted)|enotfound|eai_again|dns|no such host|bad gateway|service unavailable|gateway time-?\s*out|\b(?:502|503|504)\b/i.test(
    parts.join(" "),
  );
}

/** Vandaag als YYYY-MM-DD (zelfde notatie als `formatDate` in api.ts). */
export function todayIso(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Verschoven kalenderdag (YYYY-MM-DD), tijdzoneneutraal via UTC. */
export function shiftDay(day: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  const dt = new Date(
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days),
  );
  return dt.toISOString().slice(0, 10);
}

/** Bewaarvenster voor de agenda (start- en einddag). */
export function calendarRetentionWindow(today: string): {
  start: string;
  end: string;
} {
  return {
    start: shiftDay(today, -CALENDAR_DAYS_BACK),
    end: shiftDay(today, CALENDAR_DAYS_AHEAD),
  };
}

/** Wat de opslagronde ophaalt en wat daarna bewaard blijft (opdrachten). */
export function assignmentFetchWindow(today: string): {
  start: string;
  end: string;
} {
  return {
    start: shiftDay(today, -ASSIGNMENT_DAYS_BACK),
    end: shiftDay(today, ASSIGNMENT_DAYS_AHEAD),
  };
}

/** Oudste datum die na opruimen mag blijven staan. */
export function assignmentRetentionStart(today: string): string {
  return shiftDay(today, -ASSIGNMENT_DAYS_BACK);
}

export interface AssignmentForDetails {
  InleverenVoor?: string | null;
  Afgesloten?: boolean | null;
}

/**
 * Orde voor het bewaren van opdrachtdetails: eerst wat nog moet (dichtstbij
 * zijnde deadline bovenaan), daarna recent te laat. Zo krijgen aankomend
 * huiswerk en zijn bijlagen voorrang boven oude, al afgesloten rommel.
 */
export function orderAssignmentsForDetails<T extends AssignmentForDetails>(
  items: T[],
  today: string,
): T[] {
  const due = (a: T) =>
    typeof a.InleverenVoor === "string" ? a.InleverenVoor.slice(0, 10) : "";
  const open = items.filter((a) => !a.Afgesloten);
  const upcoming = open
    .filter((a) => due(a) >= today)
    .sort((a, b) => due(a).localeCompare(due(b)));
  const overdue = open
    .filter((a) => due(a) < today)
    .sort((a, b) => due(b).localeCompare(due(a)));
  return [...upcoming, ...overdue];
}

/**
 * De opdrachten waarvoor deze ronde een detail (en bijlagen) ophaalt: eerst
 * aankomend huiswerk, dan recent te laat, tot de detail-limiet.
 */
export function selectAssignmentTargets<T extends AssignmentForDetails>(
  items: T[],
  today: string,
  limit = ASSIGNMENT_DETAIL_LIMIT,
): T[] {
  return orderAssignmentsForDetails(items, today).slice(0, Math.max(0, limit));
}

export interface MessageForDetails {
  links?: { self?: { href?: string } | null } | null;
}

/** De nieuwste berichten waarvan we de volledige inhoud bewaren. */
export function selectMessageDetailTargets<T extends MessageForDetails>(
  items: T[],
  limit = MESSAGE_DETAIL_LIMIT,
): T[] {
  return items.slice(0, Math.max(0, limit));
}

/**
 * Voeg een hervatte pagina-lezing samen met de al bewaarde pagina's (op id).
 * Nodig zodat een ronde die bij pagina k hervat de eerdere pagina's niet als
 * "verdwenen" opruimt; verse items winnen.
 */
export function mergeAssignmentsById<T extends { Id: number }>(
  stored: T[],
  fresh: T[],
): T[] {
  const byId = new Map<number, T>();
  for (const item of stored) byId.set(item.Id, item);
  for (const item of fresh) byId.set(item.Id, item);
  return [...byId.values()];
}

export type AttachmentPrefetchStatus =
  "saved" | "skipped-large" | "already" | "failed";

export type AttachmentPrefetchAction =
  "already" | "skipped-large" | "download" | "defer";

/**
 * Wat er met één bijlage moet gebeuren, zonder I/O:
 * - al bewaard → `already` (kost geen downloadbudget);
 * - groter dan de limiet → `skipped-large` (aparte teller in de samenvatting);
 * - budget op → `defer` (volgende ronde);
 * - anders → `download`.
 */
export function attachmentPrefetchAction(
  size: number | null | undefined,
  alreadyStored: boolean,
  budgetLeft: number,
): AttachmentPrefetchAction {
  if (alreadyStored) return "already";
  if (typeof size === "number" && size > MAX_OFFLINE_FILE_BYTES) {
    return "skipped-large";
  }
  if (budgetLeft <= 0) return "defer";
  return "download";
}
