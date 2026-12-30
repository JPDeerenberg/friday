import { invoke } from "@tauri-apps/api/core";
import { get } from "svelte/store";
import { sanitizeHtml } from "#lib/sanitize.ts";
import { localDateKey } from "./local-date.ts";
import {
  clearWebSession,
  isExpiredLocal,
  loadWebSession,
  mustRefresh,
  sessionTierA,
  webBackend,
  webRequest,
  webRequestBytes,
} from "./web-session.ts";
import {
  activeProvider,
  sessionProvider,
  setActiveProvider,
} from "./provider.ts";
import { getSomtodaySessionSummary } from "./somtoday-api.ts";
import { clearMagisterSsoAttempt } from "./magister-sso.ts";
import { studentIdToPersonId } from "./somtoday-web.ts";
import * as tierB from "./web-tier-b.ts";
import {
  clearRangeProgress,
  hasFile,
  isOfflineEnabled,
  loadDownloadedPath,
  loadRange,
  loadRangeProgress,
  MAX_OFFLINE_FILE_BYTES,
  loadFile,
  loadItem,
  noteServerWrite,
  saveDownloadedPath,
  saveFile,
  saveRangeProgress,
  updateStored,
  withOffline,
  withOfflineMeta,
  withOfflineRangeMeta,
} from "./offline.ts";
import type {
  OfflineOptions,
  OfflineRangeFetch,
  OfflineResult,
} from "./offline.ts";
import {
  mergeAssignmentsById,
  type AttachmentPrefetchStatus,
} from "./offline-policy.ts";
import { forgetHiddenGrade, restoreHiddenGrades } from "./hidden-grades.ts";
import {
  assertServerOnline,
  WebApiError,
  withServerStartingRetry,
  type SessionTokens,
} from "./backend.ts";
import { recordSomtodayOperationError } from "./error-log.ts";
import { isDemoMode } from "./demo-mode.ts";
import { wipeAllLocalData } from "./wipe-all.ts";
import type { DownloadOutcome } from "./attachments.ts";
import { registerTeacherNames } from "./teachers.ts";
import { normalizeSyncHealth, type SyncHealth } from "./sync-health.ts";
import {
  getDefaultNotifyAdapter,
  isAndroidTauri,
  type NotifyShowResult,
} from "./notify-adapters.ts";
import type {
  NotifyEvent,
  NotifyEventType,
  NotifyPage,
} from "./notify-diff.ts";

export type { DownloadOutcome } from "./attachments.ts";
import type {
  Absence,
  Account,
  Assignment,
  AssignmentVersion,
  CalendarEvent,
  Contact,
  Grade,
  GradeExtraInfo,
  Link,
  Message,
  MessageAttachment,
  MessageAttachmentRef,
  MessagesFolder,
  ProfileAddress,
  ProfileAnswer,
  ProfileAuthorization,
  ProfileCareer,
  ProfileInfo,
  Schoolyear,
} from "#lib/types.ts";

// Sanitize HTML fields at the boundary where remote data enters the frontend.
// Every {@html} call site downstream receives already-safe markup.

/** True outside the Tauri runtime (browser/PWA build) or inside demo mode. */
export function isWebBuild(): boolean {
  return (
    isDemoMode() ||
    (typeof window !== "undefined" && !(window as any).__TAURI__)
  );
}

/** Active provider is Somtoday (Magister stays the default everywhere). */
function somtodayActive(): boolean {
  return get(activeProvider) === "somtoday";
}

const SOMTODAY_READONLY_ERROR = "Deze Somtoday-koppeling is alleen-lezen.";
const SOMTODAY_UNSUPPORTED_ERROR =
  "Dit onderdeel is niet beschikbaar voor Somtoday.";

function somtodayUnsupported(): never {
  throw new Error(SOMTODAY_UNSUPPORTED_ERROR);
}

export type SomtodayOp =
  | "account"
  | "schoolyears"
  | "grades"
  | "recent_grades"
  | "calendar"
  | "absences"
  | "message_folders"
  | "messages"
  | "message";

/**
 * One Somtoday read-only op. Desktop invokes the Rust `somtoday_call` command;
 * web calls `POST /somtoday/call` with the browser-held Somtoday session,
 * refreshing once before an expired call and retrying once on a stale-token
 * 401 (same lifecycle as Magister's `webRequest`). Never touches Magister
 * tokens or the Magister proxy.
 */
export async function somtodayCall<T>(
  op: SomtodayOp,
  args: Record<string, unknown> = {},
): Promise<T> {
  if (!somtodayActive()) somtodayUnsupported();
  const web = isWebBuild();
  try {
    if (web) {
      return await withServerStartingRetry(async () => {
        let tokens = await loadWebSession();
        if (!tokens || sessionProvider(tokens) !== "somtoday")
          throw new WebApiError(401, "Niet ingelogd met Somtoday.");
        if (isExpiredLocal(tokens)) tokens = await mustRefresh(tokens);
        try {
          return await webBackend().somtodayCall<T>(tokens, op, args);
        } catch (e) {
          if (e instanceof WebApiError && e.status === 401) {
            const fresh = await mustRefresh(tokens);
            return await webBackend().somtodayCall<T>(fresh, op, args);
          }
          throw e;
        }
      });
    }
    return await invoke<T>("somtoday_call", { op, args });
  } catch (e) {
    recordSomtodayOperationError("somtoday", op, e, {
      source: web ? "web-call" : "desktop-call",
    });
    throw e;
  }
}

/** Stored web session or a Dutch "not logged in" error. */
async function wtokens(): Promise<SessionTokens> {
  const t = await loadWebSession();
  if (!t) throw new Error("Niet ingelogd.");
  return t;
}

/**
 * Na een geslaagde schrijfactie lezen we kort live-first, zodat een volgende
 * paginaverversing niet uit een oude bewaarde kopie komt.
 */
function afterWrite<T>(p: Promise<T>): Promise<T> {
  return p.then((value) => {
    noteServerWrite();
    return value;
  });
}

/** Schrijfacties nooit stil in een wachtrij: bij een open breaker meteen
 *  een Nederlandse melding, zodat de gebruiker weet dat niets is verstuurd.
 *  Somtoday is read-only: every write rejects with a safe Dutch error. */
function guardWrite(): void {
  if (somtodayActive()) throw new Error(SOMTODAY_READONLY_ERROR);
  assertServerOnline();
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function stripApiPrefix(href: string): string {
  if (href.startsWith("/api/")) return href.slice("/api/".length);
  throw new Error("Unexpected event href shape: " + href);
}

function sanitizeMessage(msg: Message): Message {
  if (msg && typeof msg.inhoud === "string") {
    msg.inhoud = sanitizeHtml(msg.inhoud);
  }
  return msg;
}

function sanitizeAssignment(a: Assignment): Assignment {
  if (a && typeof a.Omschrijving === "string") {
    a.Omschrijving = sanitizeHtml(a.Omschrijving);
  }
  return a;
}

function sanitizeAssignmentVersion(v: AssignmentVersion): AssignmentVersion {
  if (!v) return v;
  const out = { ...v };
  for (const key of [
    "LeerlingOpmerking",
    "DocentOpmerking",
    "Omschrijving",
  ] as const) {
    if (typeof out[key] === "string")
      out[key] = sanitizeHtml(out[key] as string);
  }
  return out;
}

function sanitizeActivity(a: any): any {
  if (a && typeof a.Details === "string") {
    a.Details = sanitizeHtml(a.Details);
  }
  return a;
}

function sanitizeStudiewijzerDetail(detail: any): any {
  if (!detail) return detail;
  if (typeof detail.Omschrijving === "string") {
    detail.Omschrijving = sanitizeHtml(detail.Omschrijving);
  }
  const items = detail.Onderdelen?.Items;
  if (Array.isArray(items)) {
    for (const onderdeel of items) {
      if (onderdeel && typeof onderdeel.Omschrijving === "string") {
        onderdeel.Omschrijving = sanitizeHtml(onderdeel.Omschrijving);
      }
    }
  }
  return detail;
}

function sanitizeCalendarEvent(event: CalendarEvent): CalendarEvent {
  if (event && typeof event.Inhoud === "string") {
    event.Inhoud = sanitizeHtml(event.Inhoud);
  }
  return event;
}

function sanitizeAbsence(absence: Absence): Absence {
  if (absence && typeof absence.Omschrijving === "string") {
    absence.Omschrijving = sanitizeHtml(absence.Omschrijving);
  }
  return absence;
}

// === Auth ===
export async function getLoginUrl(
  tenant?: string,
  username?: string,
): Promise<string> {
  return invoke("get_login_url", { tenant, username });
}

export async function startLoginFlow(
  tenant?: string,
  username?: string,
): Promise<void> {
  return invoke("start_login_flow", { tenant, username });
}

export async function handleAuthCallback(
  redirectUrl: string,
): Promise<Account> {
  return invoke("handle_auth_callback", { redirectUrl });
}

export async function isAuthenticated(): Promise<boolean> {
  if (isWebBuild()) return (await loadWebSession()) !== null;
  return invoke("is_authenticated");
}

let somtodayPersonIdCache: number | null = null;

/** Reset the per-session Somtoday id cache (login/logout/wipe). */
export function __clearSomtodayPersonIdCache(): void {
  somtodayPersonIdCache = null;
}

async function getAccountLive(): Promise<Account> {
  if (somtodayActive()) return somtodayCall<Account>("account", {});
  if (isWebBuild())
    return (await webRequest("GET", "account?noCache=0")) as unknown as Account;
  return invoke("get_account");
}

async function getPersonIdLive(): Promise<number> {
  if (somtodayActive()) {
    if (!isWebBuild() && somtodayPersonIdCache != null)
      return somtodayPersonIdCache;
    let id: number | null = null;
    if (isWebBuild()) {
      const tokens = await loadWebSession();
      if (!tokens) throw new Error("Niet ingelogd.");
      id =
        studentIdToPersonId(tokens.studentId) ??
        (typeof tokens.personId === "number" &&
        Number.isSafeInteger(tokens.personId) &&
        tokens.personId >= 0
          ? tokens.personId
          : null);
    } else {
      try {
        const summary = await getSomtodaySessionSummary();
        id = studentIdToPersonId(summary.studentId);
      } catch {
        id = null;
      }
    }
    if (id == null) {
      // Fallback: the mapped account carries the same student id.
      try {
        const account = await getAccountLive();
        const pid = account?.Persoon?.Id;
        if (typeof pid === "number" && Number.isSafeInteger(pid) && pid >= 0)
          id = pid;
      } catch {
        // keep the Dutch missing-student error below
      }
    }
    if (id == null) throw new Error("Geen leerling gevonden bij dit account.");
    if (!isWebBuild()) somtodayPersonIdCache = id;
    return id;
  }
  if (isWebBuild()) {
    const pid = (await wtokens()).personId;
    if (pid == null) throw new Error("Geen leerling gevonden bij dit account.");
    return pid;
  }
  return invoke("get_person_id");
}

async function getProfilePictureLive(personId: number): Promise<string | null> {
  if (somtodayActive()) return null;
  if (isWebBuild()) {
    try {
      const pic = await webRequestBytes(`leerlingen/${personId}/foto`);
      return pic ? bytesToBase64(pic) : null;
    } catch {
      return null;
    }
  }
  return invoke("get_profile_picture", { personId });
}

/**
 * Logout + full local wipe: best-effort remote/keyring cleanup, then remove
 * every Friday IndexedDB, storage key, cache and in-memory store (Stage 6).
 * Somtoday has no evidenced server revoke endpoint, so only its local session
 * and desktop keyring entry are cleared; Magister logout remains best-effort.
 */
export async function logout(): Promise<void> {
  try {
    await wipeAllLocalData({
      beforeWipe: async () => {
        if (isWebBuild()) {
          const tokens = await loadWebSession();
          if (tokens && sessionProvider(tokens) === "magister") {
            try {
              await webBackend().logout(tokens);
            } catch {
              // Logout must succeed locally even when offline.
            }
          }
          // Somtoday web has no server-side session/revoke route; clearing
          // the browser session + local wipe is the complete logout.
          await clearWebSession();
        } else {
          try {
            await invoke("logout");
          } catch {
            // Best-effort: even a failed keyring logout must not block wipe.
          }
          try {
            await invoke("logout_somtoday");
          } catch {
            // Somtoday feature may be off; ignore.
          }
        }
      },
    });
  } finally {
    __clearSomtodayPersonIdCache();
    try {
      clearMagisterSsoAttempt();
    } catch {
      // Best-effort: a blocked sessionStorage must not fail logout.
    }
    setActiveProvider("magister");
  }
}

export type RestoreSessionStatus = "restored" | "logged_out" | "unavailable";

export async function restoreSession(): Promise<RestoreSessionStatus> {
  const result: any = await invoke("restore_session");
  // Backwardscompat: older backend returned boolean; normalize to 3-way string.
  if (typeof result === "boolean") {
    return result ? "restored" : "logged_out";
  }
  if (typeof result === "string") {
    const s = result.toLowerCase().trim();
    if (s === "restored" || s === "logged_out" || s === "unavailable")
      return s as RestoreSessionStatus;
    // Handle quoted JSON string edge case
    try {
      const parsed = JSON.parse(result);
      if (typeof parsed === "string")
        return parsed.toLowerCase() as RestoreSessionStatus;
    } catch {}
    return s as RestoreSessionStatus;
  }
  // Tauri enum could serialize as { Restored: null } / { LoggedOut: ... } depending on serde mode
  if (result && typeof result === "object") {
    const key = Object.keys(result)[0];
    if (key) {
      const s = key.toLowerCase();
      if (s === "restored" || s === "logged_out" || s === "unavailable")
        return s as RestoreSessionStatus;
    }
    // Already lowercased object with status field?
    if (result.status)
      return String(result.status).toLowerCase() as RestoreSessionStatus;
  }
  console.warn("Unexpected restore_session result shape", result);
  return "unavailable";
}

async function getProfileInfoLive(personId: number): Promise<ProfileInfo> {
  if (somtodayActive())
    return {
      Id: personId,
      EmailAdres: null,
      EmailAdresPrive: null,
      Mobiel: null,
      EloBerichtenDoorsturen: false,
    };
  if (isWebBuild()) {
    return (await webRequest(
      "GET",
      `personen/${personId}/profiel`,
    )) as unknown as ProfileInfo;
  }
  return invoke("get_profile_info", { personId });
}

/** Raw `/adressen` item: the API uses lowercase keys; older payloads PascalCase. */
interface WebProfileAddress {
  Id?: number;
  id?: number;
  Straat?: string;
  straat?: string;
  Huisnummer?: string;
  huisnummer?: string;
  Toevoeging?: string | null;
  toevoeging?: string | null;
  Postcode?: string;
  postcode?: string;
  Woonplaats?: string;
  woonplaats?: string;
  Plaats?: string;
  plaats?: string;
  Land?: string | null;
  land?: string | null;
  Type?: string | number;
  type?: string | number;
  IsGeheim?: boolean;
  isGeheim?: boolean;
}

async function getProfileAddressesLive(
  personId: number,
): Promise<ProfileAddress[]> {
  if (somtodayActive()) return [];
  if (isWebBuild()) {
    const data = (await webRequest(
      "GET",
      `personen/${personId}/adressen`,
    )) as unknown as {
      Items?: WebProfileAddress[];
      items?: WebProfileAddress[];
    };
    return (data.Items ?? data.items ?? []).map((raw) => ({
      Id: raw.Id ?? raw.id ?? 0,
      Straat: raw.Straat ?? raw.straat ?? "",
      Huisnummer: raw.Huisnummer ?? raw.huisnummer ?? "",
      Toevoeging: raw.Toevoeging ?? raw.toevoeging ?? null,
      Postcode: raw.Postcode ?? raw.postcode ?? "",
      Woonplaats:
        raw.Woonplaats ?? raw.woonplaats ?? raw.Plaats ?? raw.plaats ?? "",
      Land: raw.Land ?? raw.land ?? null,
      Type: String(raw.Type ?? raw.type ?? ""),
      IsGeheim: raw.IsGeheim ?? raw.isGeheim ?? false,
    }));
  }
  return invoke("get_profile_addresses", { personId });
}

async function getCareerInfoLive(personId: number): Promise<ProfileCareer> {
  if (somtodayActive())
    return {
      Id: personId,
      StamNr: null,
      Studie: null,
      Klas: null,
      ExamenNr: null,
      Profielen: null,
    };
  if (isWebBuild()) {
    return (await webRequest(
      "GET",
      `personen/${personId}/opleidinggegevensprofiel`,
    )) as unknown as ProfileCareer;
  }
  return invoke("get_career_info", { personId });
}

async function getProfileAuthorizationLive(
  personId: number,
): Promise<ProfileAuthorization> {
  if (somtodayActive())
    return {
      OudersMogenGegevensZien: false,
      MagInzageOudersInstellen: false,
      MeerderJarigeLeeftijd: 18,
    };
  if (isWebBuild()) {
    const data = (await webRequest(
      "GET",
      `leerlingen/${personId}/autorisatie`,
    )) as unknown as {
      OudersMogenGegevensZien?: boolean;
      oudersMogenGegevensZien?: boolean;
      MagInzageOudersInstellen?: boolean;
      magInzageOudersInstellen?: boolean;
      MeerderJarigeLeeftijd?: number;
      meerderJarigeLeeftijd?: number;
    };
    return {
      OudersMogenGegevensZien:
        data.OudersMogenGegevensZien ?? data.oudersMogenGegevensZien ?? false,
      MagInzageOudersInstellen:
        data.MagInzageOudersInstellen ?? data.magInzageOudersInstellen ?? false,
      MeerderJarigeLeeftijd:
        data.MeerderJarigeLeeftijd ?? data.meerderJarigeLeeftijd ?? 18,
    };
  }
  return invoke("get_profile_authorization", { personId });
}

async function getProfileAnswersLive(
  personId: number,
): Promise<ProfileAnswer[]> {
  if (somtodayActive()) return [];
  if (isWebBuild()) {
    const data = (await webRequest(
      "GET",
      `toestemmingen/personen/${personId}/antwoorden`,
    )) as unknown as {
      Items?: ProfileAnswer[];
      items?: ProfileAnswer[];
    };
    return data.Items ?? data.items ?? [];
  }
  return invoke("get_profile_answers", { personId });
}

// === Calendar ===
async function getCalendarEventsLive(
  personId: number,
  start: string,
  end: string,
): Promise<CalendarEvent[]> {
  if (somtodayActive()) {
    const events = await somtodayCall<CalendarEvent[]>("calendar", {
      start,
      end,
    });
    return (Array.isArray(events) ? events : []).map(sanitizeCalendarEvent);
  }
  if (isWebBuild())
    return tierB.webGetCalendarEvents(
      sessionTierA(),
      await wtokens(),
      personId,
      start,
      end,
    );
  const events = await invoke("get_calendar_events", { personId, start, end });
  return (events as CalendarEvent[]).map(sanitizeCalendarEvent);
}

async function getAbsencesLive(
  personId: number,
  van: string,
  tot: string,
): Promise<Absence[]> {
  if (somtodayActive()) {
    const absences = await somtodayCall<Absence[]>("absences", { van, tot });
    return (Array.isArray(absences) ? absences : []).map(sanitizeAbsence);
  }
  if (isWebBuild())
    return tierB.webGetAbsences(
      sessionTierA(),
      await wtokens(),
      personId,
      van,
      tot,
    );
  return invoke("get_absences", { personId, van, tot });
}

async function getCalendarEventLive(
  personId: number,
  eventId: number,
): Promise<CalendarEvent> {
  if (somtodayActive()) somtodayUnsupported();
  if (isWebBuild())
    return tierB.webGetCalendarEvent(
      sessionTierA(),
      await wtokens(),
      personId,
      eventId,
    );
  const event = (await invoke("get_calendar_event", {
    personId,
    eventId,
  })) as CalendarEvent;
  return sanitizeCalendarEvent(event);
}

async function downloadFileLive(
  url: string,
  filename: string,
  downloadDir?: string,
): Promise<DownloadOutcome & { path: string }> {
  if (somtodayActive()) somtodayUnsupported();
  if (isWebBuild()) {
    // Browser: save via object URL + anchor click instead of a disk path.
    void downloadDir;
    try {
      const blob = await tierB.webDownloadFile(
        sessionTierA(),
        await wtokens(),
        url,
      );
      saveBlobAs(blob, filename);
      return {
        path: filename,
        location: filename,
        opened: false,
        inBrowser: true,
      };
    } catch (e) {
      // Redirect pages (publisher SSO) aren't files: open in a tab instead.
      const msg = e instanceof Error ? e.message : String(e);
      const marker = "OPEN_IN_BROWSER:";
      if (msg.startsWith(marker)) {
        window.open(msg.slice(marker.length), "_blank", "noopener,noreferrer");
        return {
          path: filename,
          location: filename,
          opened: false,
          inBrowser: true,
        };
      }
      throw e;
    }
  }
  return invoke("download_file", {
    url,
    filename,
    downloadDir: downloadDir || "",
  });
}

export async function createCalendarEvent(params: {
  personId: number;
  start: string;
  einde: string;
  duurtHeleDag: boolean;
  omschrijving: string;
  lokatie?: string;
  inhoud?: string;
  eventType?: number;
}): Promise<void> {
  guardWrite();
  if (isWebBuild()) {
    return afterWrite(
      tierB.webCreateCalendarEvent(
        sessionTierA(),
        await wtokens(),
        params.personId,
        {
          start: params.start,
          einde: params.einde,
          duurtHeleDag: params.duurtHeleDag,
          omschrijving: params.omschrijving,
          lokatie: params.lokatie,
          inhoud: params.inhoud,
          eventType: params.eventType,
        },
      ),
    );
  }
  return afterWrite(
    invoke("create_calendar_event", {
      personId: params.personId,
      start: params.start,
      einde: params.einde,
      duurtHeleDag: params.duurtHeleDag,
      omschrijving: params.omschrijving,
      lokatie: params.lokatie,
      inhoud: params.inhoud,
      eventType: params.eventType,
    }),
  );
}

export async function updateCalendarEvent(
  selfUrl: string,
  eventJson: string,
): Promise<void> {
  guardWrite();
  if (isWebBuild())
    return afterWrite(
      tierB.webUpdateCalendarEvent(
        sessionTierA(),
        await wtokens(),
        selfUrl,
        eventJson,
      ),
    );
  return afterWrite(invoke("update_calendar_event", { selfUrl, eventJson }));
}

export async function deleteCalendarEvent(selfUrl: string): Promise<void> {
  guardWrite();
  if (isWebBuild())
    return afterWrite(
      tierB.webDeleteCalendarEvent(sessionTierA(), await wtokens(), selfUrl),
    );
  return afterWrite(invoke("delete_calendar_event", { selfUrl }));
}

export async function toggleCalendarEventDone(
  event: CalendarEvent,
): Promise<void> {
  guardWrite();
  const updatedEvent = { ...event, Afgerond: !event.Afgerond };
  // Ensure we have a selfUrl
  let url = event.self_url;
  if (!url) {
    const href = event.Links?.find((l: Link) => l.Rel === "Self")?.Href;
    if (href) url = stripApiPrefix(href);
  }
  if (!url) throw new Error("No selfUrl found for event");
  return updateCalendarEvent(url, JSON.stringify(updatedEvent));
}

// === Grades ===
async function getSchoolyearsLive(
  personId: number,
  start?: string,
  end?: string,
): Promise<Schoolyear[]> {
  if (somtodayActive()) {
    const args: Record<string, unknown> = {};
    if (start !== undefined) args.start = start;
    if (end !== undefined) args.end = end;
    return somtodayCall<Schoolyear[]>("schoolyears", args);
  }
  if (isWebBuild())
    return tierB.webGetSchoolyears(
      sessionTierA(),
      await wtokens(),
      personId,
      start,
      end,
    );
  return invoke("get_schoolyears", { personId, start, end });
}

async function getGradesLive(
  personId: number,
  schoolyearId: number,
  einde: string,
): Promise<Grade[]> {
  if (somtodayActive())
    return somtodayCall<Grade[]>("grades", {
      schoolyearId,
      peildatum: einde,
    });
  if (isWebBuild())
    return tierB.webGetGrades(
      sessionTierA(),
      await wtokens(),
      personId,
      schoolyearId,
      einde,
    );
  return invoke("get_grades", { personId, schoolyearId, einde });
}

async function getGradeExtraInfoLive(
  personId: number,
  schoolyearId: number,
  kolomId: number,
): Promise<GradeExtraInfo> {
  if (somtodayActive())
    return {
      Weging: null,
      WerkInformatieOmschrijving: null,
      KolomOmschrijving: null,
      WerkinformatieDatumIngevoerd: null,
    };
  if (isWebBuild())
    return tierB.webGetGradeExtraInfo(
      sessionTierA(),
      await wtokens(),
      personId,
      schoolyearId,
      kolomId,
    );
  return await invoke("get_grade_extra_info", {
    personId,
    schoolyearId,
    kolomId,
  });
}

async function getBulkGradeExtraInfoLive(
  personId: number,
  schoolyearId: number,
  kolomIds: number[],
): Promise<Record<number, GradeExtraInfo>> {
  if (somtodayActive()) return {};
  if (isWebBuild()) {
    const be = sessionTierA();
    const tokens = await wtokens();
    return tierB.webGetBulkGradeExtraInfo(
      be,
      tokens,
      (id) =>
        tierB.webGetGradeExtraInfo(be, tokens, personId, schoolyearId, id),
      kolomIds,
    );
  }
  return await invoke("get_bulk_grade_extra_info", {
    personId,
    schoolyearId,
    kolomIds,
  });
}

async function getRecentGradesLive(
  personId: number,
  top?: number,
): Promise<Grade[]> {
  if (somtodayActive()) return somtodayCall<Grade[]>("recent_grades", { top });
  if (isWebBuild())
    return tierB.webGetRecentGrades(
      sessionTierA(),
      await wtokens(),
      personId,
      top,
    );
  return await invoke("get_recent_grades", { personId, top });
}

// === Messages ===
async function getMessageFoldersLive(): Promise<MessagesFolder[]> {
  if (somtodayActive())
    return somtodayCall<MessagesFolder[]>("message_folders", {});
  if (isWebBuild())
    return tierB.webGetMessageFolders(sessionTierA(), await wtokens());
  return invoke("get_message_folders");
}

async function getMessagesLive(
  berichtenLink: string,
  top?: number,
  skip?: number,
  query?: string,
): Promise<Message[]> {
  if (somtodayActive()) {
    const messages = await somtodayCall<Message[]>("messages", {
      link: berichtenLink,
      top,
      skip,
      query,
    });
    return (Array.isArray(messages) ? messages : []).map(sanitizeMessage);
  }
  if (isWebBuild())
    return tierB.webGetMessages(
      sessionTierA(),
      await wtokens(),
      berichtenLink,
      top,
      skip,
      query,
    );
  const messages = await invoke("get_messages", {
    berichtenLink,
    top,
    skip,
    query,
  });
  return (messages as Message[]).map(sanitizeMessage);
}

async function getMessageDetailLive(selfLink: string): Promise<Message> {
  if (somtodayActive()) {
    return sanitizeMessage(
      await somtodayCall<Message>("message", { selfLink }),
    );
  }
  if (isWebBuild())
    return tierB.webGetMessageDetail(sessionTierA(), await wtokens(), selfLink);
  const msg = (await invoke("get_message_detail", { selfLink })) as Message;
  return sanitizeMessage(msg);
}

/** Attachments of one message (`links.bijlagen`). Online-only: files need the network anyway. */
export async function getMessageAttachments(
  bijlagenLink: string,
): Promise<MessageAttachment[]> {
  if (somtodayActive()) return [];
  if (isWebBuild())
    return tierB.webGetMessageAttachments(
      sessionTierA(),
      await wtokens(),
      bijlagenLink,
    );
  return invoke("get_message_attachments", { bijlagenLink });
}

/**
 * Upload a file for a message. Uses Magister's multipart `POST /bestanden`
 * (the message composer route), unlike `uploadAssignmentAttachment`'s
 * 3-step blob upload, and returns the reference `sendMessage` expects.
 */
export async function uploadMessageAttachment(
  file: File,
): Promise<MessageAttachmentRef> {
  guardWrite();
  if (isWebBuild())
    return afterWrite(
      tierB.webUploadMessageAttachment(sessionTierA(), await wtokens(), file),
    );
  const bytes = new Uint8Array(await file.arrayBuffer());
  const headers: Record<string, string> = {
    "x-file-name": encodeURIComponent(file.name),
  };
  if (file.type) headers["x-content-type"] = file.type;
  const uploaded = (await invoke("upload_message_attachment_bytes", bytes, {
    headers,
  })) as { id: number; naam: string; type?: string };
  noteServerWrite();
  return {
    id: uploaded.id,
    naam: uploaded.naam || file.name,
    type: "upload",
  };
}

export async function sendMessage(params: {
  recipients: number[];
  copyRecipients: number[];
  blindCopyRecipients: number[];
  subject: string;
  htmlContent: string;
  hasPriority: boolean;
  isConcept: boolean;
  sendOption?: string;
  relatedMessageId?: number;
  attachments: MessageAttachmentRef[];
}): Promise<void> {
  guardWrite();
  if (isWebBuild())
    return afterWrite(
      tierB.webSendMessage(sessionTierA(), await wtokens(), params),
    );
  return afterWrite(invoke("send_message", params));
}

export async function markMessagesAsRead(
  messageIds: number[],
  read: boolean,
): Promise<void> {
  // Plan §2/§5: Somtoday messages are never marked as read (silent no-op).
  if (somtodayActive()) return;
  guardWrite();
  if (isWebBuild())
    return afterWrite(
      tierB.webMarkMessagesAsRead(
        sessionTierA(),
        await wtokens(),
        messageIds,
        read,
      ),
    );
  return afterWrite(invoke("mark_messages_as_read", { messageIds, read }));
}

export async function moveMessagesToFolder(
  messageIds: number[],
  folderId: number,
): Promise<void> {
  guardWrite();
  if (isWebBuild())
    return afterWrite(
      tierB.webMoveMessagesToFolder(
        sessionTierA(),
        await wtokens(),
        messageIds,
        folderId,
      ),
    );
  return afterWrite(
    invoke("move_messages_to_folder", { messageIds, folderId }),
  );
}

export async function deleteMessages(
  messageIds: number[],
  areConcepts: boolean,
): Promise<void> {
  guardWrite();
  if (isWebBuild())
    return afterWrite(
      tierB.webDeleteMessages(
        sessionTierA(),
        await wtokens(),
        messageIds,
        areConcepts,
      ),
    );
  return afterWrite(invoke("delete_messages", { messageIds, areConcepts }));
}

export async function searchContacts(
  query: string,
  maxResults?: number,
): Promise<Contact[]> {
  if (somtodayActive()) return [];
  if (isWebBuild())
    return tierB.webSearchContacts(
      sessionTierA(),
      await wtokens(),
      query,
      maxResults,
    );
  return invoke("search_contacts", { query, maxResults });
}

// === Assignments ===
async function getAssignmentsLive(
  personId: number,
  start: string,
  end: string,
): Promise<Assignment[] | OfflineRangeFetch<Assignment>> {
  if (somtodayActive()) return [];
  if (isWebBuild()) {
    const startDay = formatDate(start);
    const endDay = formatDate(end);
    // Hervat waar de vorige ronde stopte (E4.4). Een volledige ronde wist de
    // voortgang; een gedeeltelijke bewaart alleen de pagina's die binnenkwamen.
    const progress = await loadRangeProgress(
      "assignments",
      personId,
      startDay,
      endDay,
    );
    const result = await tierB.webFetchAssignmentItems(
      sessionTierA(),
      await wtokens(),
      personId,
      start,
      end,
      { skip: progress && !progress.complete ? progress.nextSkip : 0 },
    );
    // Een hervatte ronde begon bij pagina k: de eerder bewaarde pagina's
    // horen bij het resultaat, anders zou een "complete" save ze opruimen.
    const resumed = !!progress && progress.nextSkip > 0;
    const mergeStored = async (fresh: Assignment[]): Promise<Assignment[]> => {
      const stored = await loadRange<Assignment>(
        "assignments",
        personId,
        startDay,
        endDay,
      );
      return mergeAssignmentsById(
        stored?.items ?? [],
        fresh.map(sanitizeAssignment),
      );
    };
    if (result.complete) {
      await clearRangeProgress("assignments", personId, startDay, endDay);
      if (!resumed) return result.items.map(sanitizeAssignment);
      return mergeStored(result.items);
    }
    await saveRangeProgress("assignments", personId, startDay, endDay, {
      nextSkip: result.nextSkip,
      complete: false,
      updatedAt: Date.now(),
    });
    // Toon de al bewaarde pagina's plus wat nu binnenkwam, zodat een lezer
    // tijdens de gedeeltelijke ronde niet opeens een half lege lijst ziet.
    return { items: await mergeStored(result.items), complete: false };
  }
  const assignments = await invoke("get_assignments", {
    personId,
    start,
    end,
  });
  return (assignments as Assignment[]).map(sanitizeAssignment);
}

async function getAssignmentDetailLive(selfUrl: string): Promise<Assignment> {
  if (somtodayActive()) somtodayUnsupported();
  if (isWebBuild())
    return tierB.webGetAssignmentDetail(
      sessionTierA(),
      await wtokens(),
      selfUrl,
    );
  const assignment = (await invoke("get_assignment_detail", {
    selfUrl,
  })) as Assignment;
  return sanitizeAssignment(assignment);
}

async function getAssignmentVersionLive(
  selfUrl: string,
): Promise<AssignmentVersion> {
  if (somtodayActive()) somtodayUnsupported();
  if (isWebBuild())
    return tierB.webGetAssignmentVersion(
      sessionTierA(),
      await wtokens(),
      selfUrl,
    );
  const version = (await invoke("get_assignment_version", {
    selfUrl,
  })) as AssignmentVersion;
  return sanitizeAssignmentVersion(version);
}

/**
 * The version exactly as Magister sends it, fresh (never from the offline
 * cache, never sanitized). A hand-in posts this record back with the comment and
 * files filled in, so it must not be altered or stale.
 */
export async function fetchAssignmentVersionRaw(
  selfUrl: string,
): Promise<AssignmentVersion> {
  if (somtodayActive()) somtodayUnsupported();
  if (isWebBuild())
    return tierB.webGetAssignmentVersionRaw(
      sessionTierA(),
      await wtokens(),
      selfUrl,
    );
  return (await invoke("get_assignment_version", {
    selfUrl,
  })) as AssignmentVersion;
}

export async function handInAssignment(
  selfUrl: string,
  opdrachtId: number,
  versionJson: string,
): Promise<void> {
  // Nooit stil in een outbox: een hand-in moet echt verstuurd zijn.
  guardWrite();
  if (isWebBuild())
    return afterWrite(
      tierB.webHandInAssignment(
        sessionTierA(),
        await wtokens(),
        selfUrl,
        opdrachtId,
        versionJson,
      ),
    );
  return afterWrite(
    invoke("hand_in_assignment", { selfUrl, opdrachtId, versionJson }),
  );
}

/**
 * Uploads a file for an assignment (or message) and returns [id, storageId].
 *
 * Pass a `File` from an `<input type="file">` — it works everywhere, including
 * Android, where the native file dialog only returns `content://` URIs that
 * the Rust side cannot open. A path string is still accepted on desktop.
 */
export async function uploadAssignmentAttachment(
  file: File | string,
): Promise<[number, string]> {
  guardWrite();
  if (typeof file !== "string") {
    if (isWebBuild())
      return afterWrite(
        tierB.webUploadAssignmentAttachment(
          sessionTierA(),
          await wtokens(),
          file,
        ),
      );
    const bytes = new Uint8Array(await file.arrayBuffer());
    const headers: Record<string, string> = {
      "x-file-name": encodeURIComponent(file.name),
    };
    if (file.type) headers["x-content-type"] = file.type;
    return afterWrite(
      invoke("upload_assignment_attachment_bytes", bytes, { headers }),
    );
  }
  if (isWebBuild()) {
    throw new Error(
      "Bestanden uploaden via pad werkt in de webversie niet — kies een bestand.",
    );
  }
  return afterWrite(invoke("upload_assignment_attachment", { filePath: file }));
}

/** Sign up for one element of an activity (`subscriptionsUrl` = its `Subscriptions` link). */
export async function subscribeActivityElement(
  personId: number,
  activityId: number,
  elementId: number,
  subscriptionsUrl: string,
): Promise<void> {
  guardWrite();
  if (isWebBuild())
    return afterWrite(
      tierB.webSubscribeActivityElement(
        sessionTierA(),
        await wtokens(),
        personId,
        activityId,
        elementId,
        subscriptionsUrl,
      ),
    );
  return afterWrite(
    invoke("subscribe_activity_element", {
      personId,
      activityId,
      elementId,
      subscriptionsUrl,
    }),
  );
}

export async function unsubscribeActivityElement(
  subscriptionsUrl: string,
): Promise<void> {
  guardWrite();
  if (isWebBuild())
    return afterWrite(
      tierB.webUnsubscribeActivityElement(
        sessionTierA(),
        await wtokens(),
        subscriptionsUrl,
      ),
    );
  return afterWrite(
    invoke("unsubscribe_activity_element", { subscriptionsUrl }),
  );
}

// === Leermiddelen ===
async function getLeermiddelenLive(personId: number): Promise<any[]> {
  if (somtodayActive()) return [];
  if (isWebBuild())
    return tierB.webGetLeermiddelen(sessionTierA(), await wtokens(), personId);
  return invoke("get_leermiddelen", { personId });
}

export async function getLeermiddelLaunchUrl(href: string): Promise<string> {
  if (somtodayActive()) somtodayUnsupported();
  if (isWebBuild())
    return tierB.webGetLeermiddelLaunchUrl(
      sessionTierA(),
      await wtokens(),
      href,
    );
  return invoke("get_leermiddel_launch_url", { href });
}

// === Activities ===
async function getActivitiesLive(personId: number): Promise<any[]> {
  if (somtodayActive()) return [];
  if (isWebBuild())
    return tierB.webGetActivities(sessionTierA(), await wtokens(), personId);
  const activities = await invoke("get_activities", { personId });
  return (activities as any[]).map(sanitizeActivity);
}

async function getActivityElementsLive(
  personId: number,
  activityId: number,
): Promise<any[]> {
  if (somtodayActive()) return [];
  if (isWebBuild())
    return tierB.webGetActivityElements(
      sessionTierA(),
      await wtokens(),
      personId,
      activityId,
    );
  const elements = await invoke("get_activity_elements", {
    personId,
    activityId,
  });
  return (elements as any[]).map(sanitizeActivity);
}

// === Bronnen ===
async function getBronnenLive(path: string): Promise<any[]> {
  if (somtodayActive()) return [];
  if (isWebBuild())
    return tierB.webGetBronnen(sessionTierA(), await wtokens(), path);
  return invoke("get_bronnen", { path });
}

async function getExternalBronSourcesLive(personId: number): Promise<any[]> {
  if (somtodayActive()) return [];
  if (isWebBuild())
    return tierB.webGetExternalBronSources(
      sessionTierA(),
      await wtokens(),
      personId,
    );
  return invoke("get_external_bron_sources", { personId });
}

// === Studiewijzers ===
async function getStudiewijzersLive(personId: number): Promise<any[]> {
  if (somtodayActive()) return [];
  if (isWebBuild())
    return tierB.webGetStudiewijzers(sessionTierA(), await wtokens(), personId);
  return invoke("get_studiewijzers", { personId });
}

async function getStudiewijzerDetailLive(
  personId: number,
  id: number,
  isProject: boolean,
): Promise<any> {
  if (somtodayActive()) somtodayUnsupported();
  if (isWebBuild())
    return tierB.webGetStudiewijzerDetail(
      sessionTierA(),
      await wtokens(),
      personId,
      id,
      isProject,
    );
  const detail = await invoke("get_studiewijzer_detail", {
    personId,
    id,
    isProject,
  });
  return sanitizeStudiewijzerDetail(detail);
}

async function getStudiewijzerOnderdeelDetailLive(
  personId: number,
  swId: number,
  onderdeelId: number,
  isProject: boolean,
): Promise<any> {
  if (somtodayActive()) somtodayUnsupported();
  if (isWebBuild())
    return tierB.webGetStudiewijzerOnderdeelDetail(
      sessionTierA(),
      await wtokens(),
      personId,
      swId,
      onderdeelId,
      isProject,
    );
  const detail = await invoke("get_studiewijzer_onderdeel_detail", {
    personId,
    swId,
    onderdeelId,
    isProject,
  });
  return sanitizeStudiewijzerDetail(detail);
}

/**
 * Live-only reads for the notification engine.
 *
 * These deliberately bypass `withOffline`: a saved copy is not a fresh
 * Magister answer, so it must never produce a "new grade" (or make a deleted
 * lesson look removed). A failed live read keeps the notification baseline.
 */
export function getPersonIdLiveOnly(): Promise<number> {
  return getPersonIdLive();
}

export function getRecentGradesLiveOnly(
  personId: number,
  top = 50,
): Promise<Grade[]> {
  return getRecentGradesLive(personId, top);
}

export function getMessageFoldersLiveOnly(): Promise<MessagesFolder[]> {
  return getMessageFoldersLive();
}

export function getMessagesLiveOnly(
  berichtenLink: string,
  top = 50,
  skip = 0,
): Promise<Message[]> {
  return getMessagesLive(berichtenLink, top, skip);
}

export function getCalendarEventsLiveOnly(
  personId: number,
  start: string,
  end: string,
): Promise<CalendarEvent[]> {
  return getCalendarEventsLive(personId, start, end);
}

export async function getAssignmentsLiveOnly(
  personId: number,
  start: string,
  end: string,
): Promise<Assignment[]> {
  const result = await getAssignmentsLive(personId, start, end);
  return Array.isArray(result) ? result : result.items;
}

export async function triggerTestNotification(): Promise<NotifyShowResult> {
  if (isDemoMode() || somtodayActive()) {
    return {
      shown: false,
      reason: "unsupported",
      error: somtodayActive()
        ? "Meldingen zijn niet beschikbaar voor Somtoday."
        : "Meldingen zijn uitgeschakeld in de demo.",
    };
  }
  if (isAndroidTauri()) {
    await invoke("trigger_test_notification");
    return { shown: true };
  }
  return showNotification(
    NotificationType.Test,
    "Test",
    "Meldingen werken in deze app.",
  );
}

// Notification types (plain object keeps Node strip-types test imports working)
export const NotificationType = {
  Test: "Test",
  Message: "Message",
  CalendarChange: "CalendarChange",
  NewGrade: "NewGrade",
  AssignmentDeadline: "AssignmentDeadline",
} as const;
export type NotificationType =
  (typeof NotificationType)[keyof typeof NotificationType];

function notificationEventFor(
  type: NotificationType,
  title: string,
  message: string,
  extra?: string,
): NotifyEvent {
  let id: string | undefined;
  if (extra) {
    try {
      const parsed = JSON.parse(extra) as Record<string, unknown>;
      const candidate =
        parsed.gradeId ?? parsed.eventId ?? parsed.assignmentId ?? parsed.id;
      if (typeof candidate === "string" || typeof candidate === "number") {
        id = String(candidate);
      }
    } catch {
      // Legacy callers pass plain strings; they are not ids we can navigate to.
    }
  }
  const mapping: Record<
    NotificationType,
    { type: NotifyEventType; page: NotifyPage }
  > = {
    [NotificationType.Test]: { type: "test", page: "dashboard" },
    [NotificationType.Message]: { type: "message", page: "messages" },
    [NotificationType.CalendarChange]: {
      type: "calendar",
      page: "calendar",
    },
    [NotificationType.NewGrade]: { type: "grade", page: "grades" },
    [NotificationType.AssignmentDeadline]: {
      type: "deadline",
      page: "assignments",
    },
  };
  const target = mapping[type] ?? mapping[NotificationType.Test];
  return {
    type: target.type,
    page: target.page,
    title,
    body: message,
    id,
  };
}

/**
 * Show one notification through the platform adapter.
 *
 * Android keeps using the Kotlin notification channels (`show_notification`);
 * desktop uses `tauri-plugin-notification`; web uses the Notification API and
 * only works while this tab/PWA is open.
 */
export async function showNotification(
  type: NotificationType,
  title: string,
  message: string,
  extra?: string,
): Promise<NotifyShowResult> {
  if (isDemoMode() || somtodayActive()) {
    return {
      shown: false,
      reason: "unsupported",
      error: somtodayActive()
        ? "Meldingen zijn niet beschikbaar voor Somtoday."
        : "Meldingen zijn uitgeschakeld in de demo.",
    };
  }
  if (isAndroidTauri()) {
    await invoke("show_notification", {
      notificationType: type,
      title,
      message,
      extra: extra ?? null,
    });
    return { shown: true };
  }
  return getDefaultNotifyAdapter().show(
    notificationEventFor(type, title, message, extra),
  );
}

// Type-specific notification helpers
export async function notifyNewMessage(
  title: string,
  message: string,
  sender?: string,
): Promise<NotifyShowResult> {
  const extra = sender ? JSON.stringify({ sender }) : undefined;
  return showNotification(NotificationType.Message, title, message, extra);
}

export async function notifyCalendarChange(
  title: string,
  message: string,
  eventId?: string,
): Promise<NotifyShowResult> {
  const extra = eventId ? JSON.stringify({ eventId }) : undefined;
  return showNotification(
    NotificationType.CalendarChange,
    title,
    message,
    extra,
  );
}

export async function notifyNewGrade(
  title: string,
  message: string,
  gradeId?: string,
): Promise<NotifyShowResult> {
  const extra = gradeId ? JSON.stringify({ gradeId }) : undefined;
  return showNotification(NotificationType.NewGrade, title, message, extra);
}

export async function notifyDeadline(
  title: string,
  message: string,
  assignmentId?: string,
): Promise<NotifyShowResult> {
  const extra = assignmentId ? JSON.stringify({ assignmentId }) : undefined;
  return showNotification(
    NotificationType.AssignmentDeadline,
    title,
    message,
    extra,
  );
}

export async function triggerSync(): Promise<void> {
  if (isWebBuild() || somtodayActive()) return; // Web data refreshes via cache + resume; no background sync to trigger.
  return invoke("trigger_sync");
}

export async function getDebugInfo(): Promise<string> {
  if (somtodayActive())
    return "Somtoday — er is geen Magister-sessie voor debug-info.";
  if (isWebBuild()) return "Webversie — geen native debug-info beschikbaar.";
  return invoke("get_debug_info");
}

export async function getSyncStateDebug(): Promise<string> {
  if (somtodayActive()) return "Somtoday — synchronisatie is niet beschikbaar.";
  if (isWebBuild())
    return "Webversie — synchronisatie loopt via de browsercache.";
  return invoke("get_sync_state_debug");
}

export async function clearSyncState(): Promise<string> {
  if (somtodayActive()) {
    const { cacheClearAll } = await import("./cache");
    await cacheClearAll();
    return "Browsercache gewist.";
  }
  if (isWebBuild()) {
    const { cacheClearAll } = await import("./cache");
    await cacheClearAll();
    return "Browsercache gewist.";
  }
  return invoke("clear_sync_state");
}

export async function getSyncInterval(): Promise<number> {
  if (isWebBuild() || somtodayActive()) return 900; // Web has no background scheduler; 15 min floor kept for parity.
  return invoke("get_sync_interval");
}

export async function setSyncInterval(seconds: number): Promise<string> {
  if (somtodayActive()) {
    void seconds;
    return "Synchronisatie is niet beschikbaar voor Somtoday.";
  }
  if (isWebBuild()) {
    void seconds;
    return "Achtergrondsynchronisatie is niet beschikbaar in de webversie.";
  }
  return invoke("set_sync_interval", { seconds });
}

// === AI Relevance Scoring ===

export async function getNightSleepConfig(): Promise<any> {
  if (isWebBuild() || somtodayActive())
    return { enabled: false, startHour: 23, endHour: 7 };
  return invoke("get_night_sleep_config");
}

export async function setNightSleepConfig(
  enabled: boolean,
  startHour: number,
  endHour: number,
): Promise<string> {
  if (somtodayActive()) {
    void enabled;
    void startHour;
    void endHour;
    return "Niet beschikbaar voor Somtoday.";
  }
  if (isWebBuild()) {
    void enabled;
    void startHour;
    void endHour;
    return "Niet beschikbaar in de webversie.";
  }
  return invoke("set_night_sleep_config", { enabled, startHour, endHour });
}

export async function getDisableAllNotifications(): Promise<boolean> {
  if (isWebBuild() || somtodayActive()) return false;
  return invoke("get_disable_all_notifications");
}

export async function getDndAccessStatus(): Promise<boolean> {
  if (isWebBuild() || somtodayActive()) return false;
  return invoke("get_dnd_access_status");
}

/**
 * Background-sync health for the "Meldingen komen te laat?" card (E1f).
 * Android merges permissions, the armed alarm, the `:sync` health file and
 * `tokens.json` metadata; desktop/web report `supported: false`.
 */
export async function getSyncHealth(): Promise<SyncHealth> {
  if (isWebBuild()) {
    return normalizeSyncHealth({ platform: "web", supported: false });
  }
  if (somtodayActive()) {
    return normalizeSyncHealth({ platform: "unknown", supported: false });
  }
  try {
    return normalizeSyncHealth(await invoke<unknown>("get_sync_health"));
  } catch (e) {
    console.warn("get_sync_health failed", e);
    return normalizeSyncHealth({
      platform: "unknown",
      supported: false,
    });
  }
}

/** Open the system "exacte alarms" screen (Android; no-op elsewhere). */
export async function openExactAlarmSettings(): Promise<void> {
  if (isWebBuild() || somtodayActive()) return;
  return invoke("open_exact_alarm_settings");
}

/** Open the system battery-optimisation screen (Android; no-op elsewhere). */
export async function openBatteryOptimizationSettings(): Promise<void> {
  if (isWebBuild() || somtodayActive()) return;
  return invoke("open_battery_optimization_settings");
}

/** Open Android's Notification policy access (DND) screen. */
export async function openNotificationPolicySettings(): Promise<void> {
  if (isWebBuild() || somtodayActive()) return;
  return invoke("open_notification_policy_settings");
}

/** Ask notification permission (or open the app's notification settings). */
export async function requestNotificationPermission(): Promise<void> {
  if (isWebBuild() || somtodayActive()) return;
  return invoke("request_notification_permission");
}

/** Android DND settings/status for the Settings UI. */
export interface DndStatus {
  enabled: boolean;
  active: boolean;
  nextOnAt: number;
  nextChangeAt: number;
  leadMinutes: number;
  includeOtherEvents: boolean;
}

export async function getDndStatus(): Promise<DndStatus> {
  const fallback: DndStatus = {
    enabled: false,
    active: false,
    nextOnAt: 0,
    nextChangeAt: 0,
    leadMinutes: 2,
    includeOtherEvents: false,
  };
  if (isWebBuild() || somtodayActive()) return fallback;
  try {
    const raw = await invoke<Partial<DndStatus>>("get_dnd_status");
    return {
      enabled: raw?.enabled === true,
      active: raw?.active === true,
      nextOnAt: typeof raw?.nextOnAt === "number" ? raw.nextOnAt : 0,
      nextChangeAt:
        typeof raw?.nextChangeAt === "number" ? raw.nextChangeAt : 0,
      leadMinutes: typeof raw?.leadMinutes === "number" ? raw.leadMinutes : 2,
      includeOtherEvents: raw?.includeOtherEvents === true,
    };
  } catch (e) {
    console.warn("get_dnd_status failed", e);
    return fallback;
  }
}

export async function setGradeReveal(enabled: boolean): Promise<void> {
  if (isWebBuild() || somtodayActive()) return;
  return invoke("set_grade_reveal", { enabled });
}

export async function setDndConfig(
  leadMinutes: number,
  includeOther: boolean,
): Promise<void> {
  if (isWebBuild() || somtodayActive()) return;
  return invoke("set_dnd_config", { leadMinutes, includeOther });
}

export async function scheduleBackgroundCheckInTwoMinutes(): Promise<void> {
  if (isWebBuild() || somtodayActive()) return;
  return invoke("schedule_background_check_in_two_minutes");
}

export async function triggerDndTest(): Promise<void> {
  if (isWebBuild() || somtodayActive()) return;
  return invoke("trigger_dnd_test");
}

export async function setDisableAllNotifications(
  enabled: boolean,
): Promise<string> {
  if (somtodayActive()) {
    void enabled;
    return "Niet beschikbaar voor Somtoday.";
  }
  if (isWebBuild()) {
    void enabled;
    return "Niet beschikbaar in de webversie.";
  }
  return invoke("set_disable_all_notifications", { enabled });
}

export async function syncNotificationPreferences(
  notifyMessages: boolean,
  notifyGrades: boolean,
  notifyDeadlines: boolean,
  notifyCalendar: boolean,
  notifyAutoDnd: boolean,
): Promise<void> {
  if (isWebBuild() || somtodayActive()) return;
  return invoke("sync_notification_preferences", {
    notifyMessages,
    notifyGrades,
    notifyDeadlines,
    notifyCalendar,
    notifyAutoDnd,
  });
}

// === Built-in MCP server (native only) ===
export interface McpServerStatus {
  running: boolean;
  address: string;
  lan: boolean;
  urls: string[];
}

export interface McpServerConfig {
  token: string;
  allowWrite: boolean;
  personId: number;
  openedGradeIds: number[];
  lanAccess?: boolean;
}

export async function setMcpServer(
  params: McpServerConfig & { enabled: boolean },
): Promise<string> {
  if (somtodayActive())
    throw new Error("MCP is niet beschikbaar voor Somtoday.");
  return invoke("set_mcp_server", {
    enabled: params.enabled,
    token: params.token,
    allowWrite: params.allowWrite,
    personId: params.personId,
    openedGradeIds: params.openedGradeIds,
    lanAccess: params.lanAccess,
  });
}

export async function updateMcpConfig(params: McpServerConfig): Promise<void> {
  if (somtodayActive())
    throw new Error("MCP is niet beschikbaar voor Somtoday.");
  return invoke("update_mcp_config", {
    token: params.token,
    allowWrite: params.allowWrite,
    personId: params.personId,
    openedGradeIds: params.openedGradeIds,
    lanAccess: params.lanAccess,
  });
}

export async function getMcpServerStatus(): Promise<McpServerStatus> {
  if (somtodayActive())
    throw new Error("MCP is niet beschikbaar voor Somtoday.");
  return invoke("get_mcp_server_status");
}

// === Export ===
export interface ExportResult {
  success: boolean;
  files: string[];
  error: string | null;
  /** Where the export was saved when the app knows (Android), e.g. "Download/Friday". */
  location?: string | null;
}

/**
 * `downloadDir` is the folder from Settings > Downloadmap. Only Android uses it
 * (as a folder-picker URI); desktop asks for a folder every time.
 */
export async function exportAllData(
  downloadDir?: string,
): Promise<ExportResult> {
  if (somtodayActive())
    throw new Error("Exporteren is niet beschikbaar voor Somtoday.");
  if (isWebBuild()) {
    // Browsers can't write a folder of files: same 9 categories as one JSON
    // download instead (see webExportAllData, mirrors export.rs).
    const tokens = await wtokens();
    const pid = tokens.personId;
    if (pid == null) throw new Error("Geen leerling gevonden bij dit account.");
    const result = await tierB.webExportAllData(sessionTierA(), tokens, pid);
    const blob = new Blob([result.json], { type: "application/json" });
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = result.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
    return {
      success: true,
      files: [result.filename],
      error:
        result.warnings.length > 0
          ? `Waarschuwingen bij: ${result.warnings.join("; ")}`
          : null,
    };
  }
  return invoke("export_all_data", { downloadDir: downloadDir || "" });
}

// === Diagnostics ===
export interface LogExportResult {
  success: boolean;
  file_name: string;
  error: string | null;
}

export async function exportDebugLog(
  downloadDir?: string,
): Promise<LogExportResult> {
  if (somtodayActive())
    throw new Error("Logboek exporteren is niet beschikbaar voor Somtoday.");
  return invoke("export_debug_log", { downloadDir: downloadDir || "" });
}

export interface LogClearResult {
  success: boolean;
  cleared: number;
  error: string | null;
}

export async function clearDebugLogs(): Promise<LogClearResult> {
  if (somtodayActive())
    return {
      success: false,
      cleared: 0,
      error: "Niet beschikbaar voor Somtoday.",
    };
  return invoke("clear_debug_logs");
}

// === Helpers ===
export function formatDate(date: Date | string): string {
  if (!date) return "";
  if (typeof date === "string") {
    // If it's already a YYYY-MM-DD string, return as is
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
    // If it's a longer ISO string, take the first 10 characters
    if (date.length >= 10 && /^\d{4}-\d{2}-\d{2}/.test(date))
      return date.substring(0, 10);
    // Otherwise try to parse it
    const parsed = new Date(date);
    if (!isNaN(parsed.getTime())) {
      return localDateKey(parsed);
    }
    return date;
  }
  return localDateKey(date);
}

export function getWeekRange(date: Date): { start: string; end: string } {
  const d = new Date(date);
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  const monday = new Date(d.setDate(diff));
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  return {
    start: formatDate(monday),
    end: formatDate(sunday),
  };
}

export function infoTypeName(type: number): string {
  const names: Record<number, string> = {
    0: "Geen",
    1: "Huiswerk",
    2: "Proefwerk",
    3: "Tentamen",
    4: "SO",
    5: "MO",
    6: "Informatie",
    7: "Notitie",
  };
  return names[type] ?? "Geen";
}

export function infoTypeShort(type: number): string {
  const shorts: Record<number, string> = {
    0: "",
    1: "HW",
    2: "PW",
    3: "TT",
    4: "SO",
    5: "MO",
    6: "Inf",
    7: "Not",
  };
  return shorts[type] ?? "";
}

export function calendarTypeName(type: number): string {
  const names: Record<number, string> = {
    0: "Geen",
    1: "Persoonlijk",
    2: "Algemeen",
    3: "Schoolbreed",
    4: "Stage",
    5: "Intake",
    6: "Vrij",
    7: "KWT",
    8: "Standby",
    9: "Geblokkeerd",
    10: "Anders",
    13: "Les",
    16: "Rooster",
  };
  return names[type] ?? "Onbekend";
}

/**
 * Teacher name for display: the student's own rename if there is one, otherwise
 * the name without Magister's code ("J. Jansen (JAN)" -> "J. Jansen").
 * `displayTeacherName` keeps the raw name when there is no rename.
 */
export { formatTeacherName, displayTeacherName } from "./teachers.ts";

// ═══════════════════════════════════════════════════════════════════
// Offline-opslag: elke leesactie hieronder bewaart zijn resultaat en valt
// terug op die kopie als Magister of het internet er niet is. Zie offline.ts.
// Sleutels laten bewust datum-argumenten weg die elke dag veranderen
// ("vandaag", "volgende week"), anders zou een kopie van gisteren nooit passen.
// ═══════════════════════════════════════════════════════════════════

function offlineRead<A extends unknown[], R>(
  fn: (...a: A) => Promise<R>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  key: (...a: any[]) => string,
  opts?: OfflineOptions<R>,
): ((...a: A) => Promise<R>) & {
  /** Zelfde lezing, maar met de status van de gebruikte (bewaarde) kopie. */
  meta: (...a: A) => Promise<OfflineResult<R>>;
  /** Force refresh (offline-sync): wacht op live in plaats van de kopie. */
  live: (...a: A) => Promise<OfflineResult<R>>;
} {
  const call = (...a: A): Promise<R> =>
    withOffline(key(...a), () => fn(...a), opts);
  return Object.assign(call, {
    meta: (...a: A): Promise<OfflineResult<R>> =>
      withOfflineMeta(key(...a), () => fn(...a), opts),
    live: (...a: A): Promise<OfflineResult<R>> =>
      withOfflineMeta(key(...a), () => fn(...a), { ...opts, liveFirst: true }),
  });
}

export const getAccount = offlineRead(getAccountLive, () => "account");
export const getPersonId = offlineRead(getPersonIdLive, () => "personId");
export const getProfilePicture = offlineRead(
  getProfilePictureLive,
  (pid: number) => `photo:${pid}`,
  { isEmpty: (v) => v == null },
);
export const getProfileInfo = offlineRead(
  getProfileInfoLive,
  (pid: number) => `profile:${pid}`,
);
export const getProfileAddresses = offlineRead(
  getProfileAddressesLive,
  // v2: cache key changed with the lowercase address shape.
  (pid: number) => `addresses_v2:${pid}`,
);
export const getCareerInfo = offlineRead(
  getCareerInfoLive,
  (pid: number) => `career:${pid}`,
);
export const getProfileAuthorization = offlineRead(
  getProfileAuthorizationLive,
  (pid: number) => `authorization:${pid}`,
);
export const getProfileAnswers = offlineRead(
  getProfileAnswersLive,
  (pid: number) => `answers:${pid}`,
);
export const getAbsences = offlineRead(
  getAbsencesLive,
  (pid: number, van: string, tot: string) => `absences:${pid}:${van}:${tot}`,
);
export const getSchoolyears = offlineRead(
  getSchoolyearsLive,
  (pid: number, start?: string) => `schoolyears:${pid}:${start ?? ""}`,
);
/**
 * Cijfers: live van Magister, aangevuld met cijfers die de school tijdelijk
 * verborgen heeft (zie hidden-grades.ts), en daarna offline bewaard.
 */
export function getGradesMeta(
  personId: number,
  schoolyearId: number,
  einde: string,
  liveFirst = false,
): Promise<OfflineResult<Grade[]>> {
  return withOfflineMeta(
    `grades:${personId}:${schoolyearId}`,
    async () => {
      const live = await getGradesLive(personId, schoolyearId, einde);
      if (somtodayActive()) return live;
      return restoreHiddenGrades(personId, schoolyearId, live);
    },
    { liveFirst },
  ).then((result) => {
    registerTeacherNames(result.data.map((g) => g.Docent));
    return result;
  });
}

export function getGrades(
  personId: number,
  schoolyearId: number,
  einde: string,
): Promise<Grade[]> {
  return getGradesMeta(personId, schoolyearId, einde).then((r) => r.data);
}

/** Een verborgen cijfer definitief laten vallen (ook uit de offline kopie). */
export async function removeHiddenGrade(
  personId: number,
  schoolyearId: number,
  cijferId: number,
): Promise<void> {
  if (somtodayActive()) return;
  await forgetHiddenGrade(personId, schoolyearId, cijferId);
  await updateStored<Grade[]>(`grades:${personId}:${schoolyearId}`, (list) =>
    list.filter((g) => g.CijferId !== cijferId),
  );
}
export const getGradeExtraInfo = offlineRead(
  getGradeExtraInfoLive,
  (pid: number, yearId: number, kolomId: number) =>
    `gradeinfo:${pid}:${yearId}:${kolomId}`,
);
export const getBulkGradeExtraInfo = offlineRead(
  getBulkGradeExtraInfoLive,
  (pid: number, yearId: number) => `gradeinfo-bulk:${pid}:${yearId}`,
  { merge: (old, fresh) => ({ ...old, ...fresh }) },
);
export const getRecentGrades = offlineRead(
  getRecentGradesLive,
  (pid: number) => `recent-grades:${pid}`,
);
export const getMessageFolders = offlineRead(
  getMessageFoldersLive,
  () => "message-folders",
);
export const getMessageDetail = offlineRead(
  getMessageDetailLive,
  (selfLink: string) => `message:${selfLink}`,
);
export const getAssignmentDetail = offlineRead(
  getAssignmentDetailLive,
  (selfUrl: string) => `assignment:${selfUrl}`,
);
export const getAssignmentVersion = offlineRead(
  getAssignmentVersionLive,
  (selfUrl: string) => `assignment-version:${selfUrl}`,
);
export const getLeermiddelen = offlineRead(
  getLeermiddelenLive,
  (pid: number) => `leermiddelen:${pid}`,
);
export const getActivities = offlineRead(
  getActivitiesLive,
  (pid: number) => `activities:${pid}`,
);
export const getActivityElements = offlineRead(
  getActivityElementsLive,
  (pid: number, activityId: number) => `activity:${pid}:${activityId}`,
);
export const getBronnen = offlineRead(
  getBronnenLive,
  (path: string) => `bronnen:${path}`,
);
export const getExternalBronSources = offlineRead(
  getExternalBronSourcesLive,
  (pid: number) => `bron-sources:${pid}`,
);
export const getStudiewijzers = offlineRead(
  getStudiewijzersLive,
  (pid: number) => `studiewijzers:${pid}`,
);
export const getStudiewijzerDetail = offlineRead(
  getStudiewijzerDetailLive,
  (pid: number, id: number, isProject: boolean) =>
    `studiewijzer:${pid}:${id}:${isProject}`,
);
export const getStudiewijzerOnderdeelDetail = offlineRead(
  getStudiewijzerOnderdeelDetailLive,
  (pid: number, swId: number, onderdeelId: number, isProject: boolean) =>
    `studiewijzer-onderdeel:${pid}:${swId}:${onderdeelId}:${isProject}`,
);

/** Berichten: zoekopdrachten worden nooit bewaard, lijsten wel. */
export function getMessagesMeta(
  berichtenLink: string,
  top?: number,
  skip?: number,
  query?: string,
  liveFirst = false,
): Promise<OfflineResult<Message[]>> {
  return withOfflineMeta(
    `messages:${berichtenLink}:${top ?? ""}:${skip ?? 0}`,
    () => getMessagesLive(berichtenLink, top, skip, query),
    { skipStore: !!query, liveFirst },
  );
}

export function getMessages(
  berichtenLink: string,
  top?: number,
  skip?: number,
  query?: string,
): Promise<Message[]> {
  return getMessagesMeta(berichtenLink, top, skip, query).then((r) => r.data);
}

/** Agenda: bewaard per afspraak, zodat elke bekeken week de opslag vult. */
export function getCalendarEventsMeta(
  personId: number,
  start: string,
  end: string,
  includeSync = false,
  skipCache = false,
  liveFirst = false,
): Promise<OfflineResult<CalendarEvent[]>> {
  const load: Promise<OfflineResult<CalendarEvent[]>> = skipCache
    ? getCalendarEventsLive(personId, start, end).then((data) => ({
        data,
        stale: false,
        savedAt: null,
        error: null,
      }))
    : withOfflineRangeMeta<CalendarEvent>({
        kind: "calendar",
        pid: personId,
        start: formatDate(start),
        end: formatDate(end),
        fetcher: () => getCalendarEventsLive(personId, start, end),
        idOf: (e) => e.Id,
        dateOf: (e) => e.Start,
        liveFirst,
      });
  return load.then((result) => {
    const events = result.data;
    // Note the teachers so they can be renamed in Settings.
    registerTeacherNames(
      events
        .filter((e) => includeSync || e.Omschrijving !== "Friday Sync")
        .flatMap((e) => (e.Docenten ?? []).map((d) => d.Naam)),
    );
    return {
      ...result,
      data: includeSync
        ? events
        : events.filter((e) => e.Omschrijving !== "Friday Sync"),
    };
  });
}

export function getCalendarEvents(
  personId: number,
  start: string,
  end: string,
  includeSync = false,
  skipCache = false,
): Promise<CalendarEvent[]> {
  return getCalendarEventsMeta(
    personId,
    start,
    end,
    includeSync,
    skipCache,
  ).then((r) => r.data);
}

/** Eén afspraak: eigen kopie, anders de versie uit de agendalijst. */
export async function getCalendarEvent(
  personId: number,
  eventId: number,
): Promise<CalendarEvent> {
  if (somtodayActive()) somtodayUnsupported();
  try {
    return await withOffline(`calendar-event:${personId}:${eventId}`, () =>
      getCalendarEventLive(personId, eventId),
    );
  } catch (e) {
    const listed = await loadItem<CalendarEvent>("calendar", personId, eventId);
    if (listed) return listed.item;
    throw e;
  }
}

export interface AssignmentReadOptions {
  /**
   * Bewaar dit resultaat niet in de offline-opslag. De opdrachtenpagina leest
   * hiermee oude geschiedenis (vanaf 2013) live, zonder het bewaarde venster
   * opnieuw te vullen; bij een storing valt hij wel terug op wat er al staat.
   */
  persist?: boolean;
  /** Force refresh (offline-sync): wacht op live in plaats van de kopie. */
  liveFirst?: boolean;
}

/** Opdrachten: bewaard per opdracht, gefilterd op inleverdatum. */
export function getAssignmentsMeta(
  personId: number,
  start: string,
  end: string,
  opts: AssignmentReadOptions = {},
): Promise<OfflineResult<Assignment[]>> {
  return withOfflineRangeMeta<Assignment>({
    kind: "assignments",
    pid: personId,
    start: formatDate(start),
    end: formatDate(end),
    fetcher: () => getAssignmentsLive(personId, start, end),
    idOf: (a) => a.Id,
    dateOf: (a) => a.InleverenVoor,
    persist: opts.persist,
    liveFirst: opts.liveFirst,
  }).then((result) => {
    registerTeacherNames(
      result.data.flatMap((a) => (a.Docenten ?? []).map((d) => d.Naam)),
    );
    return result;
  });
}

export function getAssignments(
  personId: number,
  start: string,
  end: string,
  opts: AssignmentReadOptions = {},
): Promise<Assignment[]> {
  return getAssignmentsMeta(personId, start, end, opts).then((r) => r.data);
}

/**
 * Bijlage downloaden. Web: kleine bestanden (< 5 MB) worden ook in de
 * offline-opslag bewaard en zijn daarna zonder internet nog te downloaden.
 * Desktop/Android: het bestand staat al op het apparaat; we onthouden het pad
 * zodat het offline opnieuw aangeboden kan worden.
 */
export async function downloadFile(
  url: string,
  filename: string,
  downloadDir?: string,
): Promise<DownloadOutcome> {
  if (somtodayActive()) somtodayUnsupported();
  if (isWebBuild()) {
    const inBrowser = { location: filename, opened: false, inBrowser: true };
    try {
      const blob = await tierB.webDownloadFile(
        sessionTierA(),
        await wtokens(),
        url,
      );
      void saveFile(url, blob, filename);
      saveBlobAs(blob, filename);
      return inBrowser;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const marker = "OPEN_IN_BROWSER:";
      if (msg.startsWith(marker)) {
        window.open(msg.slice(marker.length), "_blank", "noopener,noreferrer");
        return inBrowser;
      }
      const saved = await loadFile(url);
      if (saved) {
        saveBlobAs(saved.blob, filename);
        return inBrowser;
      }
      throw e;
    }
  }
  try {
    const result = await downloadFileLive(url, filename, downloadDir);
    // Remember where it went so it can be pointed out again when offline.
    void saveDownloadedPath(url, result.location);
    return { location: result.location, opened: result.opened };
  } catch (e) {
    const earlier = await loadDownloadedPath(url);
    if (earlier) return { location: earlier, opened: false, earlier: true };
    throw e;
  }
}

function saveBlobAs(blob: Blob, filename: string) {
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
}

/**
 * Web: haal een kleine bijlage alvast binnen voor offline gebruik. Geeft per
 * bestand een status terug (E4.3): `already` kost geen downloadbudget,
 * `skipped-large` wordt apart geteld in de samenvatting, `failed` stopt de
 * rest van de ronde niet.
 */
export async function prefetchAttachment(
  url: string,
  size?: number,
  owner = "",
): Promise<AttachmentPrefetchStatus> {
  if (!isWebBuild() || !isOfflineEnabled() || somtodayActive()) return "failed";
  if (typeof size === "number" && size > MAX_OFFLINE_FILE_BYTES) {
    return "skipped-large";
  }
  if (await hasFile(url)) return "already";
  try {
    const blob = await tierB.webDownloadFile(
      sessionTierA(),
      await wtokens(),
      url,
    );
    if (blob.size > MAX_OFFLINE_FILE_BYTES) return "skipped-large";
    const saved = await saveFile(
      url,
      blob,
      url.split("/").pop() ?? "bijlage",
      owner,
    );
    return saved ? "saved" : "failed";
  } catch {
    return "failed";
  }
}
