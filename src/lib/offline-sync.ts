/**
 * Automatisch bewaren: haalt op de achtergrond alles op wat je offline nodig
 * hebt (agenda 4 weken terug / 8 weken vooruit, cijfers, berichten, opdrachten,
 * ...). Alles gaat via de gewone api-functies, die elk resultaat zelf bewaren.
 *
 * Rustig en achter elkaar (nooit parallel) om Magister niet te hameren.
 * Elke stap levert zijn eigen "bewaarde kopie gebruikt?"-status; pas na drie
 * opeenvolgende echte verbindingsfouten stoppen we de hele ronde. Eén 429 of
 * een enkele terugval op een bewaarde kopie laat de rest dus gewoon doorgaan.
 *
 * Bewaarbeleid (vensters, limieten, volgorde) staat in `offline-policy.ts`.
 */

import {
  formatDate,
  getAbsences,
  getActivities,
  getAssignmentDetail,
  getAssignmentsMeta,
  getBulkGradeExtraInfo,
  getCareerInfo,
  getCalendarEventsMeta,
  getExternalBronSources,
  getGradesMeta,
  getLeermiddelen,
  getMessageDetail,
  getMessageFolders,
  getMessagesMeta,
  getProfileAddresses,
  getProfileAnswers,
  getProfileAuthorization,
  getProfileInfo,
  getRecentGrades,
  getSchoolyears,
  getStudiewijzers,
  isWebBuild,
  prefetchAttachment,
} from "./api.ts";
import {
  ensurePersistentStorage,
  hasFile,
  hasStored,
  isConnectivityError,
  isOfflineEnabled,
  MAX_OFFLINE_FILES_BYTES,
  offlineKey,
  pruneFilesToLimit,
  pruneItemsBefore,
  pruneOfflineByPolicy,
  reconcileStoredMessages,
  saveLastRun,
  selectAssignmentTargets,
  setLastSyncAt,
  type OfflineResult,
} from "./offline.ts";
import {
  ASSIGNMENT_DAYS_AHEAD,
  ASSIGNMENT_DAYS_BACK,
  ATTACHMENTS_PER_SYNC,
  CALENDAR_DAYS_AHEAD,
  CALENDAR_DAYS_BACK,
  MAX_CONSECUTIVE_CONNECTIVITY_FAILURES,
  MESSAGE_LIST_LIMIT,
  MIN_SYNC_INTERVAL_MS,
  assignmentRetentionStart,
  attachmentPrefetchAction,
  selectMessageDetailTargets,
  shiftDay,
  type AttachmentPrefetchStatus,
} from "./offline-policy.ts";
import { logInfo, logWarn } from "./logger.ts";
import type {
  Assignment,
  Message,
  MessagesFolder,
  Schoolyear,
} from "./types.ts";

export {
  ASSIGNMENT_DAYS_BACK,
  ATTACHMENTS_PER_SYNC,
  CALENDAR_DAYS_AHEAD,
  CALENDAR_DAYS_BACK,
  MIN_SYNC_INTERVAL_MS,
};

let running: Promise<SyncResult> | null = null;
let lastStartedAt = 0;

export interface SyncAttachmentOutcome {
  url: string;
  assignmentId: number;
  status: AttachmentPrefetchStatus;
}

export type SyncAttachmentCounts = Record<AttachmentPrefetchStatus, number>;

export interface SyncResult {
  ran: boolean;
  /** Aantal onderdelen dat is bijgewerkt. */
  done: number;
  /** Onderdelen die mislukten. */
  failed: string[];
  /** Gestopt omdat er geen verbinding bleek te zijn. */
  offline: boolean;
  /** Nieuw bewaarde opdrachtdetails. */
  details?: number;
  /** Bijlagen die te groot waren voor de offline-opslag. */
  skippedLarge?: number;
  /** Uitkomst per bijlage (E4.3): bewaard/overgeslagen/al aanwezig/mislukt. */
  attachments?: SyncAttachmentOutcome[];
  /** Totalen per bijlagestatus, voor de samenvatting in de log. */
  attachmentCounts?: SyncAttachmentCounts;
  /** Duur van de ronde in milliseconden. */
  durationMs?: number;
}

function day(offset: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return formatDate(d);
}

const noNetwork = () =>
  typeof navigator !== "undefined" && navigator.onLine === false;

/**
 * Bewaar alles voor offline gebruik. `force` negeert het minimale interval
 * (knop in de instellingen); automatisch draait het hooguit elke 30 minuten.
 */
export function runOfflineSync(
  pid: number,
  opts: { force?: boolean } = {},
): Promise<SyncResult> {
  if (!isOfflineEnabled() || !pid) {
    return Promise.resolve({ ran: false, done: 0, failed: [], offline: false });
  }
  if (running) return running;
  if (!opts.force && Date.now() - lastStartedAt < MIN_SYNC_INTERVAL_MS) {
    return Promise.resolve({ ran: false, done: 0, failed: [], offline: false });
  }
  lastStartedAt = Date.now();
  running = doSync(pid).finally(() => {
    running = null;
  });
  return running;
}

async function doSync(pid: number): Promise<SyncResult> {
  const startedAt = Date.now();
  const result: SyncResult = { ran: true, done: 0, failed: [], offline: false };
  let consecutiveConnectivityFailures = 0;
  let detailsStored = 0;
  let skippedLarge = 0;
  const attachments: SyncAttachmentOutcome[] = [];
  const attachmentCounts: SyncAttachmentCounts = {
    saved: 0,
    "skipped-large": 0,
    already: 0,
    failed: 0,
  };

  // Bewaarbeleid ook bij de start toepassen: oude agenda/opdrachten en de
  // bijlagen-LRU opruimen, ook als een latere stap mislukt.
  await pruneOfflineByPolicy(pid, day(0));

  /**
   * Eén stap. Geeft false terug als we moeten stoppen (opslag uitgezet, of
   * drie echte verbindingsfouten achter elkaar). Een bewaarde kopie door een
   * 429/401 telt als mislukte stap, maar stopt de ronde niet.
   */
  async function step(
    name: string,
    fn: () => Promise<OfflineResult<unknown>>,
  ): Promise<boolean> {
    if (!isOfflineEnabled()) return false;
    if (result.offline) return false;

    if (noNetwork()) {
      logWarn("OfflineSync", `${name}: geen verbinding`);
      result.failed.push(name);
      consecutiveConnectivityFailures++;
      if (
        consecutiveConnectivityFailures >= MAX_CONSECUTIVE_CONNECTIVITY_FAILURES
      ) {
        result.offline = true;
        return false;
      }
      return true;
    }

    let outcome: OfflineResult<unknown>;
    try {
      outcome = await fn();
    } catch (e) {
      logWarn("OfflineSync", `${name} failed`, e);
      result.failed.push(name);
      if (isConnectivityError(e)) {
        consecutiveConnectivityFailures++;
        if (
          consecutiveConnectivityFailures >=
          MAX_CONSECUTIVE_CONNECTIVITY_FAILURES
        ) {
          result.offline = true;
          return false;
        }
      } else {
        consecutiveConnectivityFailures = 0;
      }
      return true;
    }

    if (outcome.stale) {
      // De api gaf een bewaarde kopie terug: dit onderdeel is niet bijgewerkt,
      // maar de rest van de ronde gaat door tenzij dit een echte netwerkfout is.
      logWarn("OfflineSync", `${name}: bewaarde kopie gebruikt`, outcome.error);
      result.failed.push(name);
      if (isConnectivityError(outcome.error)) {
        consecutiveConnectivityFailures++;
        if (
          consecutiveConnectivityFailures >=
          MAX_CONSECUTIVE_CONNECTIVITY_FAILURES
        ) {
          result.offline = true;
          return false;
        }
      } else {
        consecutiveConnectivityFailures = 0;
      }
      return true;
    }

    consecutiveConnectivityFailures = 0;
    result.done++;
    return true;
  }

  // 1. Agenda eerst: dat is wat je het vaakst nodig hebt.
  // Alleen als ALLE vensters live slaagden mogen oude agenda-items weg; een
  // half geslaagde ronde laat de bestaande kopieën met rust.
  let calendarComplete = true;
  for (let from = -CALENDAR_DAYS_BACK; from < CALENDAR_DAYS_AHEAD; from += 28) {
    const to = Math.min(from + 27, CALENDAR_DAYS_AHEAD);
    const failedBefore = result.failed.length;
    const ok = await step(`agenda ${from}..${to}`, () =>
      getCalendarEventsMeta(pid, day(from), day(to), false, false, true),
    );
    if (!ok || result.failed.length > failedBefore) calendarComplete = false;
    if (!ok) return finish(result, pid, startedAt);
  }

  // 2. Cijfers: huidig jaar volledig, eerdere jaren voor de voortgangsgrafiek.
  let years: Schoolyear[] = [];
  if (
    !(await step("schooljaren", async () => {
      const outcome = await getSchoolyears.live(pid, "2013-01-01", day(0));
      years = outcome.data ?? [];
      return outcome;
    }))
  )
    return finish(result, pid, startedAt);
  if (!(await step("schooljaren (kort)", () => getSchoolyears.live(pid))))
    return finish(result, pid, startedAt);

  const now = new Date();
  const current =
    years.find(
      (y) =>
        y.begin &&
        y.einde &&
        new Date(y.begin) <= now &&
        new Date(y.einde) >= now,
    ) ?? years[years.length - 1];

  for (const y of [current, ...years.filter((x) => x !== current)]) {
    if (!y?.id || !y.einde) continue;
    const yearId = y.id;
    const peil = y.einde.split("T")[0];
    const ok = await step(`cijfers ${yearId}`, async () => {
      const gradesResult = await getGradesMeta(pid, yearId, peil, true);
      if (gradesResult.stale) return gradesResult;
      // Weging/omschrijving alleen voor het huidige jaar, net als de cijferpagina.
      if (y === current) {
        const cols = [
          ...new Set(
            gradesResult.data
              .filter((g) => g.CijferKolom?.KolomSoort === 1)
              .map((g) => g.CijferKolom.Id),
          ),
        ];
        if (cols.length) {
          const extra = await getBulkGradeExtraInfo.live(pid, yearId, cols);
          if (extra.stale) return extra;
        }
      }
      return gradesResult;
    });
    if (!ok) return finish(result, pid, startedAt);
  }
  if (!(await step("laatste cijfers", () => getRecentGrades.live(pid, 5))))
    return finish(result, pid, startedAt);
  // 3. Opdrachten. Alleen bij een volledig geslaagde lijst mogen oude
  // opdrachten opgeruimd worden. Het venster komt overeen met de bewaartermijn;
  // oudere geschiedenis wordt alleen live op de opdrachtenpagina geladen.
  let assignments: Assignment[] = [];
  let assignmentFetchComplete = false;
  const assignmentFailsBefore = result.failed.length;
  const assignmentsOk = await step("opdrachten", async () => {
    const outcome = await getAssignmentsMeta(
      pid,
      day(-ASSIGNMENT_DAYS_BACK),
      day(ASSIGNMENT_DAYS_AHEAD),
      { liveFirst: true },
    );
    assignments = outcome.data ?? [];
    assignmentFetchComplete = outcome.complete !== false;
    return outcome;
  });
  if (!assignmentsOk) return finish(result, pid, startedAt);
  if (!assignmentFetchComplete) {
    // Gedeeltelijke web-paginering: pagina's 1..k-1 zijn bewaard, de rest
    // volgt bij de volgende ronde. Nooit opruimen op een halve lijst.
    logWarn(
      "OfflineSync",
      `opdrachten: gedeeltelijke lijst (${assignments.length} items), opruimen overgeslagen`,
    );
    result.failed.push("opdrachten (gedeeltelijk)");
  }
  const assignmentsComplete =
    assignmentsOk &&
    assignmentFetchComplete &&
    result.failed.length === assignmentFailsBefore;

  // Details en bijlagen: aankomend huiswerk eerst (dichtstbijzijnde deadline),
  // daarna recent te laat. Al bewaarde details slaan we over.
  const targets = selectAssignmentTargets(assignments, day(0));
  let attachmentBudget = ATTACHMENTS_PER_SYNC;
  for (const a of targets) {
    const link = a.Links?.find((l) => l.Rel === "Self")?.Href;
    if (!link) continue;
    if (await hasStored(offlineKey("assignment", link))) continue;

    const found: { detail: Assignment | null } = { detail: null };
    let detailLive = false;
    const ok = await step(`opdracht ${a.Id}`, async () => {
      const outcome = await getAssignmentDetail.live(link);
      found.detail = outcome.data ?? null;
      detailLive = !outcome.stale;
      return outcome;
    });
    if (!ok) return finish(result, pid, startedAt);
    const detail = found.detail;
    if (!detail) continue;
    if (detailLive) {
      detailsStored++;
      result.details = detailsStored;
    }

    // Kleine bijlagen ook bewaren (alleen web; op desktop/Android staat een
    // gedownload bestand al op het apparaat).
    if (!isWebBuild()) continue;
    for (const b of detail.Bijlagen ?? []) {
      const url = b.Links?.find((l) => l.Rel === "Self")?.Href;
      if (!url) continue;
      const already = await hasFile(url);
      const action = attachmentPrefetchAction(
        b.Grootte,
        already,
        attachmentBudget,
      );
      if (action === "defer") break;
      if (action === "skipped-large") {
        skippedLarge++;
        attachmentCounts["skipped-large"]++;
        attachments.push({
          url,
          assignmentId: a.Id,
          status: "skipped-large",
        });
        continue;
      }
      if (action === "already") {
        attachmentCounts.already++;
        attachments.push({ url, assignmentId: a.Id, status: "already" });
        continue;
      }
      // Eén mislukte download mag de rest van de ronde niet stoppen.
      const status = await prefetchAttachment(
        url,
        b.Grootte,
        `assignment:${a.Id}`,
      );
      attachmentCounts[status]++;
      attachments.push({ url, assignmentId: a.Id, status });
      if (status === "saved") attachmentBudget--;
      else if (status === "skipped-large") skippedLarge++;
    }
  }

  // 4. Berichten: mappen, eerste map, en de nieuwste berichten volledig.
  let folders: MessagesFolder[] = [];
  const foldersOk = await step("berichtmappen", async () => {
    const outcome = await getMessageFolders.live();
    folders = outcome.data ?? [];
    return outcome;
  });
  if (!foldersOk) return finish(result, pid, startedAt);
  const first = folders[0];
  const href = first?.links?.berichten?.href;
  if (href) {
    let list: Message[] = [];
    const failsBefore = result.failed.length;
    const listOk = await step("berichten", async () => {
      const outcome = await getMessagesMeta(
        href,
        MESSAGE_LIST_LIMIT,
        0,
        undefined,
        true,
      );
      list = outcome.data ?? [];
      return outcome;
    });
    if (!listOk) return finish(result, pid, startedAt);
    // Alleen bij een complete lijst de bewaarde details van verdwenen
    // berichten opruimen (de laatste 50; oudere losse details blijven staan
    // tot ze door het venster of de quota opgeruimd worden).
    if (result.failed.length === failsBefore) {
      const links = list
        .map((m) => m.links?.self?.href)
        .filter((l): l is string => typeof l === "string" && !!l);
      if (links.length) await reconcileStoredMessages(links);
    }
    for (const m of selectMessageDetailTargets(list)) {
      const link = m.links?.self?.href;
      if (!link) continue;
      if (await hasStored(offlineKey("message", link))) continue;
      const ok = await step(`bericht ${m.id}`, () =>
        getMessageDetail.live(link),
      );
      if (!ok) return finish(result, pid, startedAt);
    }
  }

  // 5. Rest: profiel, absenties, studiewijzers, activiteiten, ...
  const rest: Array<[string, () => Promise<OfflineResult<unknown>>]> = [
    ["profiel", () => getProfileInfo.live(pid)],
    ["adressen", () => getProfileAddresses.live(pid)],
    ["opleiding", () => getCareerInfo.live(pid)],
    ["toestemmingen", () => getProfileAnswers.live(pid)],
    ["ouderinzage", () => getProfileAuthorization.live(pid)],
    [
      "absenties",
      async () => {
        const list = await getSchoolyears.live(pid);
        const newest = [...(list.data ?? [])].sort(
          (a, b) => new Date(b.begin).getTime() - new Date(a.begin).getTime(),
        )[0];
        if (!newest) return list;
        return getAbsences.live(
          pid,
          newest.begin.split("T")[0],
          newest.einde.split("T")[0],
        );
      },
    ],
    ["studiewijzers", () => getStudiewijzers.live(pid)],
    ["activiteiten", () => getActivities.live(pid)],
    ["leermiddelen", () => getLeermiddelen.live(pid)],
    ["bronnen", () => getExternalBronSources.live(pid)],
  ];
  for (const [name, fn] of rest) {
    if (!(await step(name, fn))) return finish(result, pid, startedAt);
  }

  // 6. Opruimen, alleen als het onderdeel volledig live is opgehaald en de
  // ronde niet offline is. Anders laten we oude kopieën bewust staan:
  // dataverlies is erger dan een paar verouderde items.
  if (!result.offline) {
    if (calendarComplete) {
      await pruneItemsBefore(
        "calendar",
        pid,
        shiftDay(day(0), -CALENDAR_DAYS_BACK),
      );
    }
    if (assignmentsComplete) {
      await pruneItemsBefore(
        "assignments",
        pid,
        assignmentRetentionStart(day(0)),
      );
    }
    await pruneFilesToLimit(MAX_OFFLINE_FILES_BYTES);
  }

  result.details = detailsStored;
  result.skippedLarge = skippedLarge;
  result.attachments = attachments;
  result.attachmentCounts = attachmentCounts;
  return finish(result, pid, startedAt);
}

async function finish(
  result: SyncResult,
  _pid: number,
  startedAt: number,
): Promise<SyncResult> {
  // Een ronde telt als geslaagd zodra er iets is bijgewerkt en we niet
  // halverwege zonder verbinding kwamen te zitten.
  if (result.done > 0 && !result.offline) {
    setLastSyncAt(Date.now());
    // Vraag één keer permanente opslag aan nu er echt iets bewaard is.
    void ensurePersistentStorage();
  }
  result.durationMs = Math.max(0, Date.now() - startedAt);
  const failed = result.failed.length ? result.failed.join(", ") : "geen";
  const counts = result.attachmentCounts;
  logInfo(
    "OfflineSync",
    `samenvatting: ${result.done} bijgewerkt, mislukt: ${failed}; offline: ${
      result.offline ? "ja" : "nee"
    }; ${result.durationMs} ms; details: ${result.details ?? 0}; te groot overgeslagen: ${
      result.skippedLarge ?? 0
    }; bijlagen: ${counts?.saved ?? 0} bewaard, ${counts?.already ?? 0} al aanwezig, ${
      counts?.failed ?? 0
    } mislukt`,
  );
  await saveLastRun({
    at: Date.now(),
    done: result.done,
    failed: [...result.failed],
    offline: result.offline,
  });
  return result;
}
