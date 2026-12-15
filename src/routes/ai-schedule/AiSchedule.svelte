<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { X } from "@lucide/svelte";
  import { personId, userSettings, resumedAt } from "#lib/stores.ts";
  import { isDemoMode } from "#lib/demo-mode.ts";
  import { get } from "svelte/store";
  import { formatTime } from "#lib/format.ts";
  import { localDateKey, localIsoNoTz } from "#lib/local-date.ts";
  import { displayTeacherName } from "#lib/teachers.ts";
  import * as schedApi from "#lib/ai-schedule.ts";
  import type { AiScheduleItem, PlanDayEntry } from "#lib/ai-schedule-types.ts";
  import type {
    Absence,
    CalendarAttachment,
    CalendarEvent,
  } from "#lib/types.ts";
  import {
    createCalendarEvent,
    deleteCalendarEvent,
    downloadFile,
    getCalendarEvent,
    toggleCalendarEventDone,
  } from "#lib/api.ts";
  import { pickDownloadHref, describeDownload } from "#lib/attachments.ts";
  import { recordQuestEvent } from "#lib/quests-store.ts";
  import { homeworkKey } from "#lib/quests.ts";
  import HtmlRenderer from "#lib/components/HtmlRenderer.svelte";
  import TranslateButton from "#lib/components/TranslateButton.svelte";
  import Button from "#lib/components/Button.svelte";
  import IconButton from "#lib/components/IconButton.svelte";
  import PlanHeader from "#lib/components/ai-schedule/PlanHeader.svelte";
  import PlanSuggestionTray from "#lib/components/ai-schedule/PlanSuggestionTray.svelte";
  import PlanQuickAddSheet from "#lib/components/ai-schedule/PlanQuickAddSheet.svelte";
  import PlanItemSheet from "#lib/components/ai-schedule/PlanItemSheet.svelte";
  import DayTimeline from "#lib/components/ai-schedule/DayTimeline.svelte";
  import { on } from "svelte/events";
  import { slide } from "svelte/transition";
  import {
    applyAutomation,
    normalizeAutomationLevel,
    planAddLinkToItem,
    type PlanAddDeepLink,
    type PlanAutomationSettings,
  } from "#lib/plan-automation.ts";
  import {
    dt,
    isoToWall,
    wallNow,
    type PlanItem,
    type PlanLesson,
    type ScheduleSettings,
  } from "#lib/web-planner.ts";
  import {
    buildPlanSuggestions,
    filterSuggestions,
    parseSuggestionDismissState,
    serializeSuggestionDismissState,
    SUGGESTION_DISMISS_STORAGE_KEY,
    type PlanSuggestion,
  } from "#lib/plan-suggestions.ts";
  import {
    collectCalendarSubjects,
    computeDayFreeGaps,
  } from "#lib/plan-quickadd.ts";
  import {
    describeConflicts,
    detectPlanConflicts,
    findNextFreeMoment,
    labelHm,
    type PlanConflict,
  } from "#lib/ai-schedule-edit.ts";
  import { itemsToIcs } from "#lib/plan-ics.ts";
  import { clearAiPageContext, setAiPageContext } from "#lib/ai-context.ts";

  let appointments = $state<CalendarEvent[]>([]);
  let aiItems = $state<AiScheduleItem[]>([]);
  let selectedDate = $state(new Date());
  let loading = $state(true);
  let updating = $state(false);
  let error = $state<string | null>(null);
  let updateNote = $state<string | null>(null);
  let now = $state(new Date());
  let viewMenuOpen = $state(false);

  // Quick-add sheet, item edit sheet, undo toast and drag conflict state.
  let quickAddOpen = $state(false);
  let quickAddDay = $state(localDateKey(new Date()));
  let quickAddPreferredStart = $state<string | null>(null);
  let quickAddPreferredDuration = $state<number | null>(null);
  let itemSheetOpen = $state(false);
  let editingItem = $state<AiScheduleItem | null>(null);
  let suggestionBusy = $state(false);
  let dismissedSuggestionsDay = $state(localDateKey(new Date()));
  let dismissedSuggestionIds = $state<string[]>([]);
  let undoToast = $state<{
    message: string;
    undo: () => Promise<void>;
  } | null>(null);
  let undoToastTimer: ReturnType<typeof setTimeout> | null = null;
  let dragConflict = $state<{
    item: AiScheduleItem;
    startIso: string;
    endIso: string;
    conflicts: PlanConflict[];
  } | null>(null);

  // ---- lesson detail (agenda parity) ----
  let showDetail = $state(false);
  let selectedAppointment = $state<CalendarEvent | null>(null);
  let loadingDetail = $state(false);
  let editMode = $state(false);
  let editContent = $state("");
  let localOverrides = $state<Record<string, string>>({});
  let deletingAppointment = $state(false);
  let downloadingFile = $state<string | null>(null);
  let isCreating = $state(false);
  let createError = $state("");
  let newApp = $state({
    omschrijving: "",
    lokatie: "",
    inhoud: "",
    start: "",
    einde: "",
  });
  let showTimeCalculator = $state(false);
  let calcMode = $state<"lopen" | "fiets" | "auto">("fiets");
  let calcTravelMinutes = $state(15);
  let calcVisitMinutes = $state(30);
  let calcAppointmentTime = $state("");

  const calcResult = $derived.by(() => {
    if (!/^\d{2}:\d{2}$/.test(calcAppointmentTime)) return null;
    const [h, m] = calcAppointmentTime.split(":").map(Number);
    const base = new Date(selectedDate);
    base.setHours(h, m, 0, 0);
    const depart = new Date(base.getTime() - calcTravelMinutes * 60_000);
    const back = new Date(
      base.getTime() + (calcVisitMinutes + calcTravelMinutes) * 60_000,
    );
    return { depart, back };
  });

  function applyCalculatedTime() {
    if (!calcResult) return;
    const pad = (n: number) => String(n).padStart(2, "0");
    newApp.start = `${pad(calcResult.depart.getHours())}:${pad(calcResult.depart.getMinutes())}`;
    newApp.einde = `${pad(calcResult.back.getHours())}:${pad(calcResult.back.getMinutes())}`;
    const modeLabel =
      calcMode === "lopen" ? "Lopen" : calcMode === "fiets" ? "Fiets" : "Auto";
    const note = `Vervoer: ${modeLabel} (${calcTravelMinutes} min heen, ${calcTravelMinutes} min terug), ${calcVisitMinutes} min ter plaatse.`;
    newApp.inhoud = newApp.inhoud ? `${newApp.inhoud}\n${note}` : note;
    showTimeCalculator = false;
  }

  // Latest plan mutation, excluding sleep/free-time fillers. Used for the
  // compact freshness line and the AI page context.
  const lastPlanUpdate = $derived.by(() => {
    const stamps = aiItems
      .filter((i) => i.item_type !== "free_time" && i.item_type !== "sleep")
      .map((i) => i.updated_at)
      .filter(Boolean)
      .sort();
    return stamps.at(-1) ?? null;
  });

  const planIsStale = $derived.by(() => {
    if (!lastPlanUpdate) return false;
    const t = new Date(lastPlanUpdate).getTime();
    return !isNaN(t) && now.getTime() - t > 24 * 60 * 60 * 1000;
  });

  const lastPlanLabel = $derived.by(() => {
    if (!lastPlanUpdate) return "Plan nog niet bijgewerkt";
    const d = new Date(lastPlanUpdate);
    if (isNaN(d.getTime())) return "Plan bijgewerkt";
    const day = d.toLocaleDateString("nl-NL", {
      day: "numeric",
      month: "short",
    });
    const time = d.toLocaleTimeString("nl-NL", {
      hour: "2-digit",
      minute: "2-digit",
    });
    return `Plan bijgewerkt: ${day} ${time}`;
  });

  $effect(() => {
    setAiPageContext({
      page: "ai-schedule",
      selectedDate: localDateKey(selectedDate),
      selectedLessonId: showDetail ? (selectedAppointment?.Id ?? null) : null,
      selectedSubject:
        (showDetail
          ? selectedAppointment?.Vakken?.[0]?.Naam ||
            selectedAppointment?.Omschrijving
          : null) ?? null,
      planItemCount: aiItems.filter(
        (i) => i.item_type !== "free_time" && i.item_type !== "sleep",
      ).length,
      lastPlanUpdate,
    });
  });

  $effect(() => {
    const t = setInterval(() => {
      now = new Date();
    }, 60000);
    return () => clearInterval(t);
  });

  // Desktop detection (same as Agenda) — drives week-view default + grid.
  let isDesktop = $state(false);
  $effect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const update = () => {
      isDesktop = mq.matches;
    };
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  });

  const showWeekView = $derived.by(() => {
    const mode = $userSettings.weekView ?? "auto";
    if (mode === "on") return true;
    if (mode === "off") return false;
    return isDesktop;
  });

  let loadedStart = $state<Date | null>(null);
  let loadedEnd = $state<Date | null>(null);

  function skipWeekendForward(d: Date): Date {
    const next = new Date(d);
    if (next.getDay() === 6) next.setDate(next.getDate() + 2);
    else if (next.getDay() === 0) next.setDate(next.getDate() + 1);
    return next;
  }

  // Today, or the next school day when weekends are hidden. Keeps the
  // "Vandaag" button consistent with the weekend-skip navigation.
  const todayTarget = $derived.by(() => {
    const t = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return $userSettings.showWeekend ? t : skipWeekendForward(t);
  });

  const isOnToday = $derived(
    selectedDate.toDateString() === todayTarget.toDateString(),
  );

  // If weekends are hidden while the plan sits on Sat/Sun, jump to Monday.
  $effect(() => {
    if (!$userSettings.showWeekend) {
      const day = selectedDate.getDay();
      if (day === 0 || day === 6)
        selectedDate = skipWeekendForward(selectedDate);
    }
  });

  onMount(() => {
    recordQuestEvent("plan_checked");
    try {
      const saved = localStorage.getItem("calendar_overrides");
      if (saved) localOverrides = JSON.parse(saved);
    } catch {
      localOverrides = {};
    }
    try {
      const todayKey = localDateKey(new Date());
      dismissedSuggestionsDay = todayKey;
      dismissedSuggestionIds = parseSuggestionDismissState(
        localStorage.getItem(SUGGESTION_DISMISS_STORAGE_KEY),
        todayKey,
      );
    } catch {
      dismissedSuggestionIds = [];
    }
    if (!$userSettings.showWeekend) {
      const skipped = skipWeekendForward(selectedDate);
      if (skipped.getTime() !== selectedDate.getTime()) selectedDate = skipped;
    }
    loadMerged(true);
    // friday://plan/add link handed over by the layout (deep link): consume
    // once on mount, and again if a link arrives while this page is open.
    void consumePendingPlanAdd();
    const onPendingPlanAdd = () => void consumePendingPlanAdd();
    window.addEventListener(PENDING_PLAN_ADD_EVENT, onPendingPlanAdd);
    // Live refresh after AI plan mutations (Phase 7 item 4): web CustomEvent
    // from the facade, Tauri event from the Rust arms.
    const onChanged = () => refreshAll();
    window.addEventListener(schedApi.AI_SCHEDULE_CHANGED_EVENT, onChanged);
    let unlisten: (() => void) | null = null;
    const isTauri =
      !isDemoMode() &&
      typeof window !== "undefined" &&
      !!(window as any).__TAURI__;
    if (isTauri) {
      import("@tauri-apps/api/event")
        .then(({ listen }) => listen("ai-schedule-changed", () => refreshAll()))
        .then((off) => {
          unlisten = off;
        })
        .catch(() => {});
    }
    return () => {
      window.removeEventListener(schedApi.AI_SCHEDULE_CHANGED_EVENT, onChanged);
      window.removeEventListener(PENDING_PLAN_ADD_EVENT, onPendingPlanAdd);
      unlisten?.();
      clearAiPageContext("ai-schedule");
    };
  });

  let resumedSeen = false;
  $effect(() => {
    const r = $resumedAt;
    if (!resumedSeen) {
      resumedSeen = true;
      return;
    }
    if (get(personId) !== null) untrack(() => loadMerged(true));
  });

  async function loadMerged(force = false) {
    const pid = get(personId);
    if (!pid) {
      loading = false;
      return;
    }
    if (!force && loadedStart && loadedEnd) {
      const bs = new Date(loadedStart);
      bs.setDate(bs.getDate() + 3);
      const be = new Date(loadedEnd);
      be.setDate(be.getDate() - 3);
      if (selectedDate >= bs && selectedDate <= be) return;
    }
    loading = true;
    error = null;
    try {
      const start = new Date(selectedDate);
      start.setDate(start.getDate() - 14);
      const end = new Date(selectedDate);
      end.setDate(end.getDate() + 14);
      loadedStart = start;
      loadedEnd = end;
      const merged = await schedApi.getMergedSchedule(
        localIsoNoTz(start),
        localIsoNoTz(end),
        pid,
      );
      appointments = merged.magister_events;
      aiItems = merged.ai_items;
      // Level "automatisch": top up rule-based blocks once per dataset
      // (guarded by an items-hash key inside maybeRunAutomation).
      void maybeRunAutomation();
    } catch (e) {
      error = String(e);
      console.error("loadMerged failed", e);
    } finally {
      loading = false;
    }
  }

  async function handleUpdate() {
    if (updating) return;
    updating = true;
    error = null;
    updateNote = null;
    try {
      const s = get(userSettings);
      const items = await schedApi.updateAiSchedule({
        bedtime: s.aiSchedule.bedtime,
        wakeTime: s.aiSchedule.wakeTime,
        blockedTimes: s.aiSchedule.blockedTimes,
        afterSchoolBufferMin: s.aiSchedule.afterSchoolBufferMin,
        planInSchoolGaps: s.aiSchedule.planInSchoolGaps,
      });
      loadedStart = null;
      loadedEnd = null;
      await loadMerged(true);
      const planned = items.filter(
        (i) => i.item_type !== "free_time" && i.item_type !== "sleep",
      );
      const homework = planned.filter(
        (i) =>
          i.item_type === "assignment_work" ||
          i.item_type === "homework_review" ||
          i.item_type === "study_block",
      ).length;
      updateNote =
        planned.length === 0
          ? "Planning bijgewerkt — er staat niets open voor deze periode."
          : `Planning bijgewerkt: ${planned.length} blokken, waarvan ${homework} voor huiswerk of toetsen.`;
    } catch (e) {
      error = String(e);
    } finally {
      updating = false;
    }
  }

  async function openLesson(app: CalendarEvent) {
    if (!app.Id) return;
    loadingDetail = true;
    showDetail = true;
    selectedAppointment = app;
    try {
      const pid = get(personId);
      if (pid) {
        const fetched = await getCalendarEvent(pid, app.Id);
        // The detail endpoint does not merge absences; keep the list-level
        // absence so the badge does not vanish when the sheet opens.
        selectedAppointment = {
          ...fetched,
          merged_absence: fetched.merged_absence ?? app.merged_absence,
          Afwezigheid: fetched.Afwezigheid ?? app.Afwezigheid,
        };
      }
    } catch {
      selectedAppointment = app;
    }
    const override = localOverrides[String(selectedAppointment?.Id)];
    if (override && selectedAppointment)
      selectedAppointment = { ...selectedAppointment, Inhoud: override };
    editContent = selectedAppointment?.Inhoud || "";
    editMode = false;
    loadingDetail = false;
  }

  function closeDetail() {
    showDetail = false;
    selectedAppointment = null;
    editMode = false;
  }

  function saveLocalOverride() {
    const sel = selectedAppointment;
    if (!sel) return;
    localOverrides[String(sel.Id)] = editContent;
    localStorage.setItem("calendar_overrides", JSON.stringify(localOverrides));
    sel.Inhoud = editContent;
    editMode = false;
    appointments = appointments.map((a) =>
      a.Id === sel.Id ? { ...a, Inhoud: editContent } : a,
    );
    selectedAppointment = { ...sel, Inhoud: editContent };
  }

  async function toggleDone(app: CalendarEvent) {
    try {
      await toggleCalendarEventDone(app);
      app.Afgerond = !app.Afgerond;
      if (app.Afgerond)
        recordQuestEvent("homework_done", 1, homeworkKey(app.Id));
      appointments = [...appointments];
    } catch (e) {
      error = `Huiswerk bijwerken mislukt: ${e}`;
    }
  }

  async function deleteAppointment() {
    const sel = selectedAppointment;
    if (!sel) return;
    const selfUrl =
      sel.self_url ||
      sel.Links?.find((l) => l.Rel === "Self")?.Href?.replace("/api/", "");
    if (!selfUrl) {
      error = "Kan afspraak niet verwijderen: geen link gevonden.";
      return;
    }
    if (!confirm(`"${sel.Omschrijving || "Afspraak"}" verwijderen?`)) return;
    deletingAppointment = true;
    try {
      await deleteCalendarEvent(selfUrl);
      appointments = appointments.filter((a) => a.Id !== sel.Id);
      closeDetail();
    } catch (e) {
      error = `Verwijderen mislukt: ${e}`;
    } finally {
      deletingAppointment = false;
    }
  }

  async function downloadAttachment(bijlage: CalendarAttachment) {
    if (downloadingFile) return;
    const url = pickDownloadHref(bijlage.Links);
    if (!url) {
      error = "Deze bijlage heeft geen downloadlink.";
      return;
    }
    downloadingFile = bijlage.Naam;
    try {
      const outcome = await downloadFile(
        url,
        bijlage.Naam,
        get(userSettings).downloadDir || "",
      );
      const note = describeDownload(outcome);
      if (note) alert(note);
    } catch (e) {
      error = `Download mislukt: ${e}`;
    } finally {
      downloadingFile = null;
    }
  }

  async function createAppointment() {
    const pid = get(personId);
    if (!pid) return;
    createError = "";
    if (!newApp.omschrijving.trim()) {
      createError = "Vul een omschrijving in.";
      return;
    }
    const start = new Date(selectedDate);
    start.setSeconds(0, 0);
    if (/^\d{2}:\d{2}$/.test(newApp.start)) {
      const [h, m] = newApp.start.split(":").map(Number);
      start.setHours(h, m);
    } else start.setHours(9, 0);
    const end = new Date(selectedDate);
    end.setSeconds(0, 0);
    if (/^\d{2}:\d{2}$/.test(newApp.einde)) {
      const [h, m] = newApp.einde.split(":").map(Number);
      end.setHours(h, m);
    } else end.setHours(start.getHours() + 1, start.getMinutes());
    if (end <= start) {
      createError = "Eindtijd moet na begintijd liggen.";
      return;
    }
    try {
      await createCalendarEvent({
        personId: pid,
        start: start.toISOString(),
        einde: end.toISOString(),
        duurtHeleDag: false,
        omschrijving: newApp.omschrijving.trim(),
        lokatie: newApp.lokatie || undefined,
        inhoud: newApp.inhoud || undefined,
        eventType: 1,
      });
      newApp = {
        omschrijving: "",
        lokatie: "",
        inhoud: "",
        start: "",
        einde: "",
      };
      isCreating = false;
      loadedStart = null;
      loadedEnd = null;
      await loadMerged(true);
    } catch (e) {
      createError = `Fout bij aanmaken: ${e}`;
    }
  }

  function navigateToDay(d: Date) {
    selectedDate = new Date(d);
    loadMerged();
  }
  function stepDays(n: number) {
    const d = new Date(selectedDate);
    d.setDate(d.getDate() + n);
    if (
      !showWeekView &&
      !$userSettings.showWeekend &&
      (d.getDay() === 0 || d.getDay() === 6)
    ) {
      d.setDate(
        d.getDate() +
          (n > 0 ? (d.getDay() === 6 ? 2 : 1) : d.getDay() === 0 ? -2 : -1),
      );
    }
    navigateToDay(d);
  }
  function nextDay() {
    stepDays(showWeekView ? 7 : 1);
  }
  function prevDay() {
    stepDays(showWeekView ? -7 : -1);
  }
  function goToToday() {
    if (isOnToday) return;
    navigateToDay(new Date(todayTarget));
  }

  function lessonsOn(dayStr: string): CalendarEvent[] {
    let list = appointments.filter((a) => {
      if (!a.Start) return false;
      const ad = new Date(a.Start);
      return !isNaN(ad.getTime()) && ad.toDateString() === dayStr;
    });
    if ($userSettings.hideCancelled) {
      list = list.filter((a) => a.Status !== 4 && a.Status !== 5);
    }
    list.sort((a, b) => (a.Start ?? "").localeCompare(b.Start ?? ""));
    if (!$userSettings.combineLessons) return list;

    const out: CalendarEvent[] = [];
    for (const app of list) {
      const last = out.at(-1);
      const same =
        last &&
        last.Vakken?.[0]?.Naam === app.Vakken?.[0]?.Naam &&
        last.Docenten?.[0]?.Naam === app.Docenten?.[0]?.Naam &&
        last.Lokatie === app.Lokatie;
      if (same && last.Einde && app.Start && last.Einde === app.Start) {
        out[out.length - 1] = {
          ...last,
          Einde: app.Einde,
          LesuurTotMet: app.LesuurTotMet || app.LesuurVan,
        };
      } else {
        out.push({ ...app });
      }
    }
    return out;
  }

  function aiOn(isoDay: string, forGrid = false): AiScheduleItem[] {
    let list = aiItems.filter(
      (a) => a.start.slice(0, 10) === isoDay || a.end.slice(0, 10) === isoDay,
    );
    list = list.filter((a) => a.status !== "dismissed");
    if (forGrid) {
      // Week grid stays readable: hide sleep + free-time fillers there
      // (they remain visible in the day view).
      list = list.filter(
        (a) => a.item_type !== "free_time" && a.item_type !== "sleep",
      );
    }
    return list.sort((a, b) => a.start.localeCompare(b.start));
  }

  // ---- week pills (same as Agenda, hidden in week view) ----
  const weekData = $derived.by(() => {
    const d = new Date(selectedDate);
    const day = d.getDay();
    const diff = d.getDate() - day + (day === 0 ? -6 : 1);
    const monday = new Date(d.setDate(diff));
    const length = $userSettings.showWeekend ? 7 : 5;
    return Array.from({ length }, (_, i) => {
      const date = new Date(monday);
      date.setDate(date.getDate() + i);
      const dayStr = date.toDateString();
      const dayLessons = lessonsOn(dayStr);
      const dayAi = aiOn(localDateKey(date));
      return {
        date,
        isToday: dayStr === new Date().toDateString(),
        isSelected: dayStr === selectedDate.toDateString(),
        hasTest: dayLessons.some((a) => [2, 3, 4, 5].includes(a.InfoType)),
        hasHomework: dayLessons.some((a) => a.InfoType === 1 && !a.Afgerond),
        hasPlan: dayAi.some(
          (a) =>
            a.item_type !== "free_time" &&
            a.item_type !== "sleep" &&
            a.status === "planned",
        ),
      };
    });
  });

  const weekLabel = $derived.by(() => {
    if (weekData.length === 0) return "";
    const first = weekData[0].date;
    const last = weekData[weekData.length - 1].date;
    const f = first.toLocaleDateString("nl-NL", {
      day: "numeric",
      month: "long",
    });
    const l = last.toLocaleDateString("nl-NL", {
      day: "numeric",
      month: "long",
    });
    return `${f} – ${l}`;
  });

  /** Gaps between consecutive lessons — same rule as the agenda. */
  function dayBreaks(
    lessons: CalendarEvent[],
  ): { minutes: number; start: string }[] {
    if (!$userSettings.showBreakSeparator) return [];
    const out: { minutes: number; start: string }[] = [];
    for (let i = 1; i < lessons.length; i++) {
      const prev = lessons[i - 1];
      const curr = lessons[i];
      if (!prev.Einde || !curr.Start) continue;
      const diff = Math.round(
        (new Date(curr.Start).getTime() - new Date(prev.Einde).getTime()) /
          60000,
      );
      if (diff > 0 && diff < 240)
        out.push({ minutes: diff, start: prev.Einde });
    }
    return out;
  }

  /** Interleave lessons, AI blocks and breaks chronologically. */
  function mergeItems(
    lessons: CalendarEvent[],
    ai: AiScheduleItem[],
    breaks: { minutes: number; start: string }[],
  ): PlanDayEntry[] {
    const merged: PlanDayEntry[] = [
      ...lessons.map((e) => ({
        kind: "lesson" as const,
        event: e,
        sortKey: e.Start ?? "",
      })),
      ...breaks.map((b) => ({
        kind: "break" as const,
        minutes: b.minutes,
        start: b.start,
      })),
      ...ai.map((i) => ({ kind: "ai" as const, item: i, sortKey: i.start })),
    ];
    const sortKeyOf = (m: PlanDayEntry): string =>
      m.kind === "lesson"
        ? (m.event.Start ?? "")
        : m.kind === "ai"
          ? m.item.start
          : m.start;
    merged.sort((a, b) => sortKeyOf(a).localeCompare(sortKeyOf(b)));
    return merged;
  }

  const dayMerged = $derived.by((): PlanDayEntry[] => {
    const dayStr = selectedDate.toDateString();
    const lessons = lessonsOn(dayStr);
    const isoDay = localDateKey(selectedDate);
    const ai = aiOn(isoDay);
    return mergeItems(lessons, ai, dayBreaks(lessons));
  });

  const hiddenCancelledCount = $derived.by(() => {
    if (!$userSettings.hideCancelled) return 0;
    const dayStr = selectedDate.toDateString();
    return appointments.filter((a) => {
      if (!a.Start) return false;
      const d = new Date(a.Start);
      return (
        !isNaN(d.getTime()) &&
        d.toDateString() === dayStr &&
        (a.Status === 4 || a.Status === 5)
      );
    }).length;
  });

  // ---- week view: merged lessons + AI lanes (same grid math as Agenda) ----
  const PX_PER_HOUR = 72;

  type WeekSlot = {
    id: string;
    kind: "lesson" | "ai";
    event?: CalendarEvent;
    item?: AiScheduleItem;
    startMin: number | null;
    endMin: number | null;
    _column: number;
    _columnCount: number;
  };

  function minutesOf(iso: string | null | undefined): number | null {
    if (!iso) return null;
    const d = new Date(iso);
    if (isNaN(d.getTime())) return null;
    return d.getHours() * 60 + d.getMinutes();
  }

  /** ISO-8601 week number, shown in the week grid's top-left corner. */
  function isoWeekNumber(date: Date): number {
    const d = new Date(
      Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()),
    );
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  }

  function assignLanes(slots: WeekSlot[]): WeekSlot[] {
    const timed = slots.filter((s) => s.startMin !== null);
    const timeless = slots.filter((s) => s.startMin === null);
    const sorted = [...timed].sort((a, b) => {
      const sa = a.startMin!,
        sb = b.startMin!;
      if (sa !== sb) return sa - sb;
      return (a.endMin ?? sa + 50) - (b.endMin ?? sb + 50);
    });
    const clusters: { maxEnd: number; items: WeekSlot[] }[] = [];
    for (const s of sorted) {
      const e = s.endMin ?? s.startMin! + 50;
      let cluster = clusters[clusters.length - 1];
      if (!cluster || s.startMin! >= cluster.maxEnd) {
        cluster = { maxEnd: e, items: [] };
        clusters.push(cluster);
      } else {
        cluster.maxEnd = Math.max(cluster.maxEnd, e);
      }
      cluster.items.push(s);
    }
    const out: WeekSlot[] = [];
    for (const cluster of clusters) {
      const lanes: number[] = [];
      for (const s of cluster.items) {
        const e = s.endMin ?? s.startMin! + 50;
        let lane = lanes.findIndex((end) => end <= s.startMin!);
        if (lane === -1) {
          lane = lanes.length;
          lanes.push(e);
        } else lanes[lane] = e;
        s._column = lane;
      }
      for (const s of cluster.items) s._columnCount = lanes.length;
      out.push(...cluster.items);
    }
    return [
      ...out,
      ...timeless.map((s) => ({ ...s, _column: 0, _columnCount: 1 })),
    ];
  }

  const weekViewDays = $derived.by(() => {
    const d = new Date(selectedDate);
    const day = d.getDay();
    const diff = d.getDate() - day + (day === 0 ? -6 : 1);
    const monday = new Date(d.setDate(diff));
    const length = $userSettings.showWeekend ? 7 : 5;
    return Array.from({ length }, (_, i) => {
      const date = new Date(monday);
      date.setDate(date.getDate() + i);
      const dayStr = date.toDateString();
      const isoDay = localDateKey(date);
      const lessons = lessonsOn(dayStr);
      const ai = aiOn(isoDay, true);
      const breaks = dayBreaks(lessons);
      const raw: WeekSlot[] = [
        ...lessons.map((e) => ({
          id: `les-${e.Id}`,
          kind: "lesson" as const,
          event: e,
          startMin: minutesOf(e.Start),
          endMin: minutesOf(e.Einde),
          _column: 0,
          _columnCount: 1,
        })),
        ...ai.map((item) => ({
          id: `ai-${item.id}`,
          kind: "ai" as const,
          item,
          startMin: minutesOf(item.start),
          endMin: minutesOf(item.end),
          _column: 0,
          _columnCount: 1,
        })),
      ];
      return {
        date,
        isToday: dayStr === new Date().toDateString(),
        isSelected: dayStr === selectedDate.toDateString(),
        slots: assignLanes(raw),
        breaks,
        merged: mergeItems(lessons, ai, breaks),
      };
    });
  });

  const grid = $derived.by(() => {
    let minH = 8,
      maxH = 18;
    for (const day of weekViewDays) {
      for (const s of day.slots) {
        if (s.startMin !== null)
          minH = Math.min(minH, Math.floor(s.startMin / 60));
        if (s.endMin !== null) maxH = Math.max(maxH, Math.ceil(s.endMin / 60));
      }
    }
    minH = Math.max(6, minH);
    maxH = Math.min(23, Math.max(18, maxH));
    const hours: number[] = [];
    for (let h = minH; h < maxH; h++) hours.push(h);
    return { minH, maxH, hours, heightPx: (maxH - minH) * PX_PER_HOUR };
  });

  function slotTopPx(s: WeekSlot): number {
    if (s.startMin === null) return 0;
    return ((s.startMin - grid.minH * 60) / 60) * PX_PER_HOUR;
  }
  function slotHeightPx(s: WeekSlot): number {
    if (s.startMin === null) return 40;
    const dur = (s.endMin ?? s.startMin + 50) - s.startMin;
    // Same floor as the agenda: a 40px block still fits two readable lines.
    return Math.max(40, Math.round((dur / 60) * PX_PER_HOUR) - 3);
  }

  const nowMinutes = $derived.by(() => now.getHours() * 60 + now.getMinutes());
  const weekSlotCount = $derived(
    weekViewDays.reduce((sum, d) => sum + d.slots.length, 0),
  );

  function getInfoLabel(info: number) {
    if (info === 1) return "Huiswerk";
    if (info === 2) return "Toets";
    if (info === 3) return "Tentamen";
    if (info === 4) return "SO";
    if (info === 5) return "Mondeling";
    return "Afspraak";
  }
  function getInfoColor(info: number, afgerond = false) {
    if (info === 1) {
      if (afgerond)
        return "border-surface-600 text-gray-400 bg-surface-700/40 opacity-60";
      return "border-primary-400/60 text-primary-200 bg-primary-500/25";
    }
    if ([2, 3, 4, 5].includes(info))
      return "border-red-400/60 text-red-200 bg-red-500/25";
    return "border-surface-600 text-gray-300 bg-surface-700/50";
  }

  // ---- absence (agenda parity) ----
  // The web transport merges absences into `merged_absence`; some Magister
  // payloads already carry `Afwezigheid` on the event itself.
  function absenceOf(app: CalendarEvent): Absence | null {
    return app.merged_absence ?? app.Afwezigheid ?? null;
  }
  function absenceLabel(a: Absence): string {
    if (a.Verantwoordingtype === 2 || a.Code === "L") return "Te laat";
    if (a.Verantwoordingtype === 3 || a.Code === "S" || a.Code === "Z")
      return "Ziek";
    if (a.Verantwoordingtype === 4 || a.Code === "V") return "Verwijderd";
    if (a.Verantwoordingtype === 7) return "Boeken vergeten";
    if (a.Verantwoordingtype === 8) return "Huiswerk vergeten";
    return "Afwezig";
  }
  function absenceRange(a: Absence): string {
    const from = a.Start ? formatTime(a.Start) : "";
    const to = a.Eind ? formatTime(a.Eind) : "";
    if (from && to) return `${from}–${to}`;
    if (from) return from;
    if (a.Lesuur) return `lesuur ${a.Lesuur}`;
    return "";
  }
  function absenceDetail(a: Absence): string {
    return [absenceRange(a), a.Omschrijving].filter(Boolean).join(" · ");
  }

  function aiTypeLabel(t: string) {
    const m: Record<string, string> = {
      assignment_work: "Huiswerk",
      study_block: "Leren",
      homework_review: "Review",
      custom: "Eigen",
      break: "Pauze",
      free_time: "Vrij",
      sleep: "Slaap",
    };
    return m[t] ?? t;
  }
  function aiCardStyle(item: AiScheduleItem): string {
    if (item.status === "completed")
      return "bg-surface-800/50 border-surface-700/40 opacity-60";
    if (item.item_type === "sleep")
      return "bg-indigo-500/8 border-indigo-500/25 opacity-80";
    if (item.item_type === "free_time")
      return "bg-surface-800/40 border-surface-700/30 opacity-60";
    if (item.item_type === "homework_review")
      return "bg-amber-500/10 border-amber-500/40";
    if (item.urgency >= 4) return "bg-red-500/8 border-red-500/30";
    if (item.item_type === "study_block")
      return "bg-emerald-500/8 border-emerald-500/30";
    return "bg-primary-500/10 border-primary-500/40";
  }

  // ---- plan automation (Phase 4 wiring) ----
  const PENDING_PLAN_ADD_KEY = "friday_pending_plan_add";
  const PENDING_PLAN_ADD_EVENT = "friday:pending-plan-add";

  const automationLevel = $derived(
    normalizeAutomationLevel($userSettings.aiSchedule.planAutomationLevel),
  );
  let proposals = $state<PlanItem[]>([]);
  let proposalsBusy = $state(false);
  let autoBusy = $state(false);
  let automationNote = $state<string | null>(null);
  let lastAutoKey = "";
  let autoRunning = false;
  let consumingPending = false;

  function automationSettings(): PlanAutomationSettings {
    const s = get(userSettings).aiSchedule;
    return {
      schedule: {
        bedtime: s.bedtime,
        wakeTime: s.wakeTime,
        blockedTimes: s.blockedTimes,
        afterSchoolBufferMin: s.afterSchoolBufferMin,
        planInSchoolGaps: s.planInSchoolGaps,
      },
      cutoffTime: s.cutoffTime,
      blocksPerTest: s.blocksPerTest,
      blockMinutes: s.blockMinutes,
      lookaheadDays: s.lookaheadDays,
    };
  }

  function planLessons(): PlanLesson[] {
    return schedApi.toPlanLessons(appointments as unknown as unknown[]);
  }

  function plannerSettings(): ScheduleSettings {
    const s = $userSettings.aiSchedule;
    return {
      bedtime: s.bedtime,
      wakeTime: s.wakeTime,
      blockedTimes: s.blockedTimes,
      afterSchoolBufferMin: s.afterSchoolBufferMin,
      planInSchoolGaps: s.planInSchoolGaps,
    };
  }

  function wallMsOf(d: Date): number {
    return dt(
      d.getFullYear(),
      d.getMonth() + 1,
      d.getDate(),
      d.getHours(),
      d.getMinutes(),
      d.getSeconds(),
    );
  }

  const dayFreeGaps = $derived.by(() =>
    computeDayFreeGaps({
      day: localDateKey(selectedDate),
      lessons: planLessons(),
      existingItems: aiItems,
      settings: plannerSettings(),
      cutoffTime: $userSettings.aiSchedule.cutoffTime ?? "21:00",
      nowMs: wallMsOf(now),
    }),
  );

  const calendarSubjects = $derived(
    collectCalendarSubjects(
      appointments as unknown as Array<{
        Vakken?: Array<{ Naam?: string | null } | null> | null;
      }>,
    ),
  );

  const suggestions = $derived.by((): PlanSuggestion[] => {
    if (loading) return [];
    const todayKey = localDateKey(now);
    const list = buildPlanSuggestions({
      lessons: planLessons(),
      existingItems: aiItems,
      settings: plannerSettings(),
      cutoffTime: $userSettings.aiSchedule.cutoffTime ?? "21:00",
      nowMs: wallMsOf(now),
      nowIso: localIsoNoTz(now),
    });
    const dismissed =
      dismissedSuggestionsDay === todayKey ? dismissedSuggestionIds : [];
    return filterSuggestions(list, dismissed);
  });

  const dragConflictFix = $derived.by(() => {
    if (!dragConflict) return null;
    const dur = Math.max(
      1,
      Math.round(
        ((isoToWall(dragConflict.endIso) ?? 0) -
          (isoToWall(dragConflict.startIso) ?? 0)) /
          60_000,
      ),
    );
    return findNextFreeMoment({
      item: {
        ...dragConflict.item,
        start: dragConflict.startIso,
        end: dragConflict.endIso,
        estimated_minutes: dur,
      },
      earliestStart: dragConflict.startIso,
      lessons: planLessons(),
      items: aiItems,
      settings: plannerSettings(),
      cutoffTime: $userSettings.aiSchedule.cutoffTime ?? "21:00",
      nowMs: wallNow(),
      searchDays: 14,
    });
  });

  function showUndoToast(message: string, undo: () => Promise<void>) {
    if (undoToastTimer) clearTimeout(undoToastTimer);
    undoToast = { message, undo };
    undoToastTimer = setTimeout(() => {
      undoToast = null;
      undoToastTimer = null;
    }, 8000);
  }

  function clearUndoToast() {
    if (undoToastTimer) clearTimeout(undoToastTimer);
    undoToastTimer = null;
    undoToast = null;
  }

  async function runUndo() {
    const action = undoToast;
    clearUndoToast();
    if (!action) return;
    try {
      await action.undo();
    } catch (e) {
      error = `Ongedaan maken mislukt: ${e}`;
    }
  }

  function openQuickAdd(
    day = localDateKey(selectedDate),
    preferredStart: string | null = null,
    preferredDuration: number | null = null,
  ) {
    quickAddDay = day;
    quickAddPreferredStart = preferredStart;
    quickAddPreferredDuration = preferredDuration;
    quickAddOpen = true;
  }

  function openQuickAddFromDay(
    dayKey: string,
    preferredStart?: string,
    preferredDuration?: number,
  ) {
    openQuickAdd(dayKey, preferredStart ?? null, preferredDuration ?? null);
  }

  function openItemSheet(item: AiScheduleItem) {
    editingItem = { ...item };
    itemSheetOpen = true;
  }

  async function createFromQuickAdd(item: AiScheduleItem) {
    const created = await schedApi.createAiScheduleItem(item);
    aiItems = [...aiItems, created];
    showUndoToast(`${created.title} ingepland`, async () => {
      await schedApi.deleteAiScheduleItem(created.id);
      aiItems = aiItems.filter((i) => i.id !== created.id);
    });
  }

  async function acceptSuggestion(suggestion: PlanSuggestion) {
    if (suggestionBusy) return;
    suggestionBusy = true;
    const createdIds: string[] = [];
    try {
      for (const draft of suggestion.items) {
        const created = await schedApi.createAiScheduleItem(draft);
        createdIds.push(created.id);
        aiItems = [...aiItems, created];
      }
      showUndoToast("Suggestie ingepland", async () => {
        for (const id of createdIds) {
          await schedApi.deleteAiScheduleItem(id);
        }
        aiItems = aiItems.filter((i) => !createdIds.includes(i.id));
      });
    } catch (e) {
      for (const id of createdIds) {
        try {
          await schedApi.deleteAiScheduleItem(id);
        } catch {
          /* best-effort rollback */
        }
      }
      if (createdIds.length > 0) {
        aiItems = aiItems.filter((i) => !createdIds.includes(i.id));
      }
      error = `Suggestie inplannen mislukt: ${e}`;
    } finally {
      suggestionBusy = false;
    }
  }

  function dismissSuggestion(suggestion: PlanSuggestion) {
    const todayKey = localDateKey(now);
    const base =
      dismissedSuggestionsDay === todayKey ? dismissedSuggestionIds : [];
    const next = [...new Set([...base, suggestion.id])];
    dismissedSuggestionsDay = todayKey;
    dismissedSuggestionIds = next;
    try {
      localStorage.setItem(
        SUGGESTION_DISMISS_STORAGE_KEY,
        serializeSuggestionDismissState(todayKey, next),
      );
    } catch {
      /* storage unavailable — keep in-memory dismissal */
    }
  }

  async function handleApplyTimes(
    item: AiScheduleItem,
    startIso: string,
    endIso: string,
  ) {
    const prev = aiItems.find((i) => i.id === item.id) ?? item;
    const prevStart = isoToWall(prev.start);
    const prevEnd = isoToWall(prev.end);
    const newStart = isoToWall(startIso);
    const newEnd = isoToWall(endIso);
    const prevDuration =
      prevStart != null && prevEnd != null && prevEnd > prevStart
        ? Math.round((prevEnd - prevStart) / 60_000)
        : null;
    const newDuration =
      newStart != null && newEnd != null && newEnd > newStart
        ? Math.round((newEnd - newStart) / 60_000)
        : null;
    const durationChanged =
      newDuration != null &&
      prevDuration != null &&
      newDuration !== prevDuration;
    const updated: AiScheduleItem = {
      ...prev,
      start: startIso,
      end: endIso,
      estimated_minutes: newDuration ?? prev.estimated_minutes,
      duration_source: durationChanged ? "user_entered" : prev.duration_source,
      updated_at: localIsoNoTz(new Date()),
    };
    aiItems = aiItems.map((i) => (i.id === item.id ? updated : i));
    try {
      const saved = await schedApi.updateAiScheduleItem(updated);
      aiItems = aiItems.map((i) => (i.id === item.id ? saved : i));
      showUndoToast("Blok verplaatst", async () => {
        const restored = await schedApi.updateAiScheduleItem(prev);
        aiItems = aiItems.map((i) => (i.id === restored.id ? restored : i));
      });
    } catch (e) {
      aiItems = aiItems.map((i) => (i.id === item.id ? prev : i));
      error = String(e);
    }
  }

  function handleConflict(payload: {
    item: AiScheduleItem;
    startIso: string;
    endIso: string;
    conflicts: PlanConflict[];
  }) {
    dragConflict = payload;
  }

  async function applyConflictFix() {
    const conflict = dragConflict;
    const fix = dragConflictFix;
    if (!conflict || !fix) return;
    dragConflict = null;
    await handleApplyTimes(conflict.item, fix.start, fix.end);
  }

  async function updatePlanItem(updated: AiScheduleItem) {
    const prev = aiItems.find((i) => i.id === updated.id);
    const saved = await schedApi.updateAiScheduleItem(updated);
    aiItems = aiItems.map((i) => (i.id === saved.id ? saved : i));
    if (prev) {
      showUndoToast("Blok bijgewerkt", async () => {
        const restored = await schedApi.updateAiScheduleItem(prev);
        aiItems = aiItems.map((i) => (i.id === restored.id ? restored : i));
      });
    }
  }

  async function copyPlanItem(copy: AiScheduleItem) {
    const created = await schedApi.createAiScheduleItem(copy);
    aiItems = [...aiItems, created];
    showUndoToast("Gekopieerd naar andere dag", async () => {
      await schedApi.deleteAiScheduleItem(created.id);
      aiItems = aiItems.filter((i) => i.id !== created.id);
    });
  }

  function planItemToAiItem(p: PlanItem): AiScheduleItem {
    return {
      id: p.id,
      title: p.title,
      description: p.description,
      item_type: p.item_type as AiScheduleItem["item_type"],
      start: p.start,
      end: p.end,
      status: p.status as AiScheduleItem["status"],
      urgency: p.urgency,
      related_assignment_id: p.related_assignment_id,
      related_calendar_event_id: p.related_calendar_event_id,
      related_subject: p.related_subject,
      estimated_minutes: p.estimated_minutes,
      duration_source: p.duration_source as AiScheduleItem["duration_source"],
      source: p.source as AiScheduleItem["source"],
      created_at: p.created_at,
      updated_at: p.updated_at,
      completed_at: p.completed_at,
    };
  }

  function itemsKey(items: readonly AiScheduleItem[]): string {
    let hash = 5381;
    const sorted = [...items].sort((a, b) => a.id.localeCompare(b.id));
    for (const i of sorted) {
      const s = `${i.id}@${i.updated_at}#${i.status};`;
      for (let k = 0; k < s.length; k++)
        hash = ((hash << 5) + hash + s.charCodeAt(k)) >>> 0;
    }
    return `${items.length}:${hash.toString(36)}`;
  }

  /** "Slim voorstel": planner proposals the user confirms one by one. */
  async function generateProposals() {
    if (proposalsBusy) return;
    proposalsBusy = true;
    automationNote = null;
    try {
      const result = applyAutomation({
        level: "voorstel",
        lessons: planLessons(),
        existingItems: await schedApi.getAllAiScheduleItems(),
        settings: automationSettings(),
      });
      proposals = result.proposals;
      if (proposals.length === 0)
        automationNote = "Geen nieuwe voorstellen gevonden.";
    } catch (e) {
      error = `Voorstellen mislukt: ${e}`;
    } finally {
      proposalsBusy = false;
    }
  }

  async function addProposal(p: PlanItem) {
    try {
      await schedApi.createAiScheduleItem(planItemToAiItem(p));
      proposals = proposals.filter((x) => x.id !== p.id);
      automationNote = `Toegevoegd: ${p.title}`;
      await loadMerged(true);
    } catch (e) {
      error = `Toevoegen mislukt: ${e}`;
    }
  }

  async function addAllProposals() {
    if (proposalsBusy || proposals.length === 0) return;
    proposalsBusy = true;
    let added = 0;
    const failed: string[] = [];
    try {
      for (const p of [...proposals]) {
        try {
          await schedApi.createAiScheduleItem(planItemToAiItem(p));
          added++;
        } catch {
          failed.push(p.title);
        }
      }
      proposals = proposals.filter((x) => failed.includes(x.title));
      automationNote =
        added > 0 ? `${added} voorstel(len) toegevoegd.` : "Toevoegen mislukt.";
      if (failed.length) error = `Niet toegevoegd: ${failed.join(", ")}`;
      await loadMerged(true);
    } finally {
      proposalsBusy = false;
    }
  }

  /**
   * Level "automatisch": persist rule-based auto blocks once per dataset.
   * The key is a hash of the stored items; after adding blocks the key is
   * advanced to the post-add dataset before reloading, so the reload's own
   * trigger (and any re-render) does not refire. A manual button calls this
   * with force=true; re-running is idempotent (deterministic ids).
   */
  async function maybeRunAutomation(force = false): Promise<number> {
    if (autoRunning || automationLevel !== "automatisch") return 0;
    const lessons = planLessons();
    if (lessons.length === 0) return 0;
    autoRunning = true;
    autoBusy = true;
    try {
      const existing = await schedApi.getAllAiScheduleItems();
      const key = itemsKey(existing);
      if (!force && key === lastAutoKey) return 0;
      const result = applyAutomation({
        level: "automatisch",
        lessons,
        existingItems: existing,
        settings: automationSettings(),
      });
      let added = 0;
      for (const item of result.added) {
        try {
          await schedApi.createAiScheduleItem(item);
          added++;
        } catch (e) {
          console.warn("auto block create failed", item.id, e);
        }
      }
      lastAutoKey = itemsKey([...existing, ...result.added]);
      if (added > 0) {
        automationNote = `${added} automatisch blok(ken) toegevoegd.`;
        await loadMerged(true);
      }
      return added;
    } catch (e) {
      console.warn("maybeRunAutomation failed", e);
      return 0;
    } finally {
      autoRunning = false;
      autoBusy = false;
    }
  }

  async function applyAutomationNow() {
    const added = await maybeRunAutomation(true);
    if (added === 0)
      automationNote =
        "Automatisering toegepast — er waren geen nieuwe blokken nodig.";
  }

  /** Consume a friday://plan/add link handed over by +layout (localStorage). */
  async function consumePendingPlanAdd() {
    if (consumingPending) return;
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(PENDING_PLAN_ADD_KEY);
      if (raw) localStorage.removeItem(PENDING_PLAN_ADD_KEY);
    } catch {
      return;
    }
    if (!raw) return;
    consumingPending = true;
    try {
      const link = JSON.parse(raw) as PlanAddDeepLink;
      if (
        link?.kind !== "plan_add" ||
        !link.title ||
        !link.startIso ||
        !link.endIso
      )
        return;
      const item = planAddLinkToItem(link, schedApi.formatIso(new Date()));
      await schedApi.createAiScheduleItem(item);
      automationNote = `Toegevoegd via link: ${item.title}`;
      await loadMerged(true);
    } catch (e) {
      error = `Toevoegen via link mislukt: ${e}`;
    } finally {
      consumingPending = false;
    }
  }

  /** Download the visible (non-filler) plan window as .ics. */
  function exportIcs() {
    const items = aiItems.filter(
      (i) => i.item_type !== "free_time" && i.item_type !== "sleep",
    );
    const blob = new Blob([itemsToIcs(items)], {
      type: "text/calendar;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "friday-plan.ics";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function proposalWhen(p: PlanItem): string {
    const d = new Date(p.start);
    if (isNaN(d.getTime())) return "";
    const day = d.toLocaleDateString("nl-NL", {
      weekday: "short",
      day: "numeric",
      month: "short",
    });
    return `${day} ${formatTime(p.start)}–${formatTime(p.end)}`;
  }

  async function doComplete(id: string) {
    const prev = aiItems.find((i) => i.id === id);
    if (!prev || prev.status === "completed") return;
    const nowIso = localIsoNoTz(new Date());
    aiItems = aiItems.map((i) =>
      i.id === id
        ? {
            ...i,
            status: "completed" as const,
            completed_at: nowIso,
            updated_at: nowIso,
          }
        : i,
    );
    try {
      await schedApi.completeAiScheduleItem(id);
      showUndoToast("Blok afgerond", async () => {
        const restored = await schedApi.updateAiScheduleItem(prev);
        aiItems = aiItems.map((i) => (i.id === restored.id ? restored : i));
      });
    } catch (e) {
      aiItems = aiItems.map((i) => (i.id === id ? prev : i));
      error = String(e);
    }
  }
  async function doDismiss(id: string) {
    const prev = [...aiItems];
    aiItems = aiItems.map((i) =>
      i.id === id ? { ...i, status: "dismissed" as const } : i,
    );
    aiItems = aiItems.filter((i) => i.status !== "dismissed");
    try {
      await schedApi.dismissAiScheduleItem(id);
    } catch (e) {
      aiItems = prev;
      error = String(e);
    }
  }
  async function doDelete(id: string) {
    const removed = aiItems.find((i) => i.id === id);
    if (!removed) return;
    const prev = [...aiItems];
    aiItems = aiItems.filter((i) => i.id !== id);
    try {
      await schedApi.deleteAiScheduleItem(id);
      showUndoToast("Blok verwijderd", async () => {
        const restored = await schedApi.createAiScheduleItem(removed);
        aiItems = [...aiItems.filter((i) => i.id !== restored.id), restored];
      });
    } catch (e) {
      aiItems = prev;
      error = String(e);
    }
  }

  function lesuurLabel(e: CalendarEvent): string {
    const lv = e.LesuurVan ?? null,
      lt = e.LesuurTotMet ?? null;
    if (lv && lt && lv !== lt) return `${lv}–${lt}`;
    if (lv) return `${lv}`;
    return "—";
  }

  function refreshAll() {
    appointments = [];
    aiItems = [];
    loadedStart = null;
    loadedEnd = null;
    loadMerged(true);
  }

  // ---- swipe (same as Agenda): horizontal swipe flips day / week ----
  let swipeOffset = $state(0);
  let isAnimating = $state(false);
  let noTransition = $state(false);
  let touchStartX = 0;
  let touchStartY = 0;
  let isDragging = $state(false);
  let isHorizontalSwipe = false;

  function handleTouchStart(e: TouchEvent) {
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
    isDragging = false;
    isHorizontalSwipe = false;
  }
  function handleTouchMove(e: TouchEvent) {
    const dx = e.touches[0].clientX - touchStartX;
    const dy = e.touches[0].clientY - touchStartY;
    if (!isDragging && Math.hypot(dx, dy) > 5) {
      isHorizontalSwipe = Math.abs(dx) > Math.abs(dy) * 1.5;
      isDragging = true;
    }
    if (isHorizontalSwipe) {
      e.preventDefault();
      swipeOffset = dx;
    }
  }
  function handleTouchEnd(e: TouchEvent) {
    const dx = e.changedTouches[0].clientX - touchStartX;
    if (isHorizontalSwipe && Math.abs(dx) > 40) {
      swipeOffset = dx > 0 ? window.innerWidth : -window.innerWidth;
      isAnimating = true;
      setTimeout(() => {
        if (dx > 0) prevDay();
        else nextDay();
        noTransition = true;
        swipeOffset =
          dx > 0 ? -window.innerWidth * 0.3 : window.innerWidth * 0.3;
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            noTransition = false;
            swipeOffset = 0;
            isAnimating = false;
          });
        });
      }, 200);
    } else {
      swipeOffset = 0;
    }
    isDragging = false;
  }
  function swipeGesture(node: HTMLDivElement) {
    const removeTouchStart = on(node, "touchstart", handleTouchStart, {
      passive: false,
    });
    const removeTouchMove = on(node, "touchmove", handleTouchMove, {
      passive: false,
    });
    const removeTouchEnd = on(node, "touchend", handleTouchEnd, {
      passive: false,
    });
    return {
      destroy() {
        removeTouchStart();
        removeTouchMove();
        removeTouchEnd();
      },
    };
  }
</script>

<div
  use:swipeGesture
  class="flex flex-col h-full bg-surface-950"
  role="application"
>
  <PlanHeader
    {selectedDate}
    {showWeekView}
    {weekData}
    {weekLabel}
    {planIsStale}
    {lastPlanLabel}
    {updating}
    {automationLevel}
    {proposalsBusy}
    {autoBusy}
    {automationNote}
    bind:viewMenuOpen
    {isOnToday}
    onNavigateDate={navigateToDay}
    onPrev={prevDay}
    onNext={nextDay}
    onToday={goToToday}
    onUpdate={handleUpdate}
    onAdd={() => openQuickAdd()}
    onRefresh={refreshAll}
    onNewAppointment={() => (isCreating = true)}
    onGenerateProposals={generateProposals}
    onApplyAutomation={applyAutomationNow}
    onExportIcs={exportIcs}
  />

  <main
    class="flex-1 overflow-y-auto p-2 md:p-3 space-y-2 md:space-y-3 custom-scrollbar"
    style="transform: translateX({swipeOffset}px); transition: {isDragging ||
    noTransition
      ? 'none'
      : 'transform 0.2s cubic-bezier(0.25, 0.46, 0.45, 0.94)'}; will-change: transform; touch-action: pan-y;"
  >
    {#if error}
      <div
        class="bg-red-500/10 border border-red-500/20 rounded-m3-md p-3 text-body-small text-red-300"
      >
        {error}
      </div>
    {/if}
    {#if updateNote}
      <div
        class="bg-emerald-500/10 border border-emerald-500/20 rounded-m3-md p-3 text-body-small text-emerald-300 flex items-start justify-between gap-3"
        transition:slide
      >
        <span>{updateNote}</span>
        <button
          class="text-emerald-400/70 hover:text-emerald-300 shrink-0"
          onclick={() => (updateNote = null)}
          aria-label="Melding sluiten"
        >
          <X size={16} />
        </button>
      </div>
    {/if}
    {#if proposals.length > 0}
      <div
        class="bg-primary-500/10 border border-primary-500/30 rounded-m3-md p-3 space-y-2"
        transition:slide
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-title-small text-white">Slimme voorstellen</span>
          <span class="flex items-center gap-1.5">
            <Button
              variant="tonal"
              onclick={addAllProposals}
              disabled={proposalsBusy}
              class="h-8! text-label-medium"
            >
              Alles toevoegen
            </Button>
            <button
              class="text-primary-300/70 hover:text-primary-200 shrink-0"
              onclick={() => (proposals = [])}
              aria-label="Voorstellen sluiten"
            >
              <X size={16} />
            </button>
          </span>
        </div>
        {#each proposals as p (p.id)}
          <div
            class="flex items-center justify-between gap-2 bg-surface-800/60 border border-white/5 rounded-m3-xs px-3 py-2"
          >
            <div class="min-w-0">
              <p class="text-body-small text-white truncate">{p.title}</p>
              <p class="text-label-small text-gray-400">
                {proposalWhen(p)}{p.related_subject
                  ? ` · ${p.related_subject}`
                  : ""}
              </p>
            </div>
            <Button
              variant="text"
              onclick={() => addProposal(p)}
              disabled={proposalsBusy}
              class="h-8! text-label-medium text-primary-300 shrink-0"
            >
              Toevoegen
            </Button>
          </div>
        {/each}
      </div>
    {/if}
    {#if dragConflict}
      <div
        class="bg-red-500/10 border border-red-500/30 rounded-m3-md p-3 space-y-2"
        role="alert"
        data-plan-conflict
      >
        <p class="text-body-small text-red-200">
          {describeConflicts(dragConflict.conflicts)}
        </p>
        <div class="flex flex-wrap items-center gap-2">
          {#if dragConflictFix}
            <Button
              variant="tonal"
              size="sm"
              onclick={applyConflictFix}
              class="h-9! text-label-medium"
            >
              Schuif naar eerstvolgende vrije moment ({labelHm(
                dragConflictFix.start,
              )}–{labelHm(dragConflictFix.end)})
            </Button>
          {:else}
            <span class="text-label-small text-gray-400">
              Geen vrije tijd gevonden binnen 14 dagen.
            </span>
          {/if}
          <Button
            variant="text"
            size="sm"
            onclick={() => (dragConflict = null)}
            class="h-9! text-label-medium"
          >
            Annuleren
          </Button>
        </div>
      </div>
    {/if}
    <PlanSuggestionTray
      {suggestions}
      busy={suggestionBusy}
      onAccept={acceptSuggestion}
      onDismiss={dismissSuggestion}
    />
    {#if hiddenCancelledCount > 0 && !loading && !showWeekView}
      <div
        class="bg-red-500/10 border border-red-500/20 rounded-m3-md p-2.5 md:p-3 flex items-center justify-between mb-2"
        transition:slide
      >
        <div class="flex items-center gap-2.5">
          <div
            class="w-7 h-7 rounded-m3-sm bg-red-500/20 text-red-400 flex items-center justify-center shrink-0"
          >
            <svg
              class="w-3.5 h-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </div>
          <div>
            <p class="text-label-medium text-red-400">
              {hiddenCancelledCount} les{hiddenCancelledCount !== 1
                ? "sen"
                : ""} uitgevallen
            </p>
            <p class="text-label-small text-gray-500">
              Zijn momenteel verborgen
            </p>
          </div>
        </div>
        <Button
          variant="tonal"
          onclick={() => ($userSettings.hideCancelled = false)}
          class="px-4 h-8! bg-surface-800! text-gray-300! hover:text-white! hover:bg-surface-700!"
        >
          Tonen
        </Button>
      </div>
    {/if}
    {#if loading}
      <div class="flex flex-col items-center justify-center py-16 gap-3">
        <div
          class="w-10 h-10 border-3 border-primary-500 border-t-transparent rounded-full animate-spin"
        ></div>
        <p class="text-label-medium text-gray-600 animate-pulse">
          Planning ophalen...
        </p>
      </div>
    {:else if showWeekView}
      {#if weekSlotCount === 0}
        <div
          class="flex-1 flex flex-col items-center justify-center py-16 text-center space-y-4"
        >
          <div
            class="w-20 h-20 rounded-full bg-surface-800/80 border border-surface-700/50 flex items-center justify-center"
          >
            <svg
              class="w-8 h-8 text-gray-600"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
            >
              <path d="M8 2v4" /><path d="M16 2v4" /><rect
                width="18"
                height="18"
                x="3"
                y="4"
                rx="2"
              /><path d="M3 10h18" />
            </svg>
          </div>
          <div>
            <h3 class="text-headline-small text-white mb-1">
              Nog geen planning deze week
            </h3>
            <p
              class="text-body-medium text-gray-500 max-w-[260px] leading-relaxed"
            >
              Druk op de update-knop hierboven om huiswerk, toetsen en
              studieblokken te laten inplannen.
            </p>
          </div>
        </div>
      {:else if isDesktop}
        <div
          class="md:rounded-m3-lg md:border border-surface-800/40 overflow-hidden"
        >
          <div class="overflow-x-auto custom-scrollbar">
            <div class="min-w-full flex">
              <div class="w-16 shrink-0 flex flex-col">
                <div
                  class="shrink-0 h-[52px] border-b border-surface-800/40 bg-surface-900/40 flex items-end justify-center pb-1.5"
                >
                  <span class="text-label-small text-gray-600 tabular-nums">
                    wk {isoWeekNumber(weekViewDays[0].date)}
                  </span>
                </div>
                <div class="relative" style="height: {grid.heightPx}px;">
                  {#each grid.hours as h}
                    <div
                      class="absolute right-2 -translate-y-1/2 text-label-medium text-gray-500 tabular-nums"
                      style="top: {(h - grid.minH) * PX_PER_HOUR}px;"
                    >
                      {String(h).padStart(2, "0")}:00
                    </div>
                  {/each}
                </div>
              </div>
              {#each weekViewDays as day}
                <div
                  class="flex-1 min-w-[140px] border-l border-surface-800/30 relative"
                >
                  <button
                    type="button"
                    onclick={() => openQuickAdd(localDateKey(day.date))}
                    aria-label="Item toevoegen op {localDateKey(day.date)}"
                    title="Item toevoegen"
                    class="absolute top-1 right-1 z-10 w-6 h-6 rounded-full bg-primary-500/15 border border-primary-500/25 text-primary-300 hover:bg-primary-500/25 flex items-center justify-center text-label-medium leading-none"
                  >
                    +
                  </button>
                  <button
                    onclick={() => navigateToDay(new Date(day.date))}
                    class="w-full flex flex-col items-center justify-center gap-0.5 h-[52px] border-b border-surface-800/40 transition-colors {day.isSelected
                      ? 'bg-primary-container text-on-primary-container'
                      : day.isToday
                        ? 'bg-primary-500/10'
                        : 'bg-surface-900/40 hover:bg-surface-800/40'}"
                  >
                    <span
                      class="text-label-medium {day.isSelected
                        ? 'text-on-primary-container'
                        : 'text-gray-500'}"
                    >
                      {day.date.toLocaleDateString("nl-NL", {
                        weekday: "short",
                      })}
                    </span>
                    <span
                      class="text-title-medium {day.isSelected
                        ? 'text-on-primary-container'
                        : 'text-white'} leading-none"
                    >
                      {day.date.getDate()}
                    </span>
                    <span class="flex gap-0.5 h-1">
                      {#if day.slots.some((s) => s.kind === "lesson" && s.event && [2, 3, 4, 5].includes(s.event.InfoType))}
                        <span class="w-1 h-1 rounded-full bg-red-500"></span>
                      {:else if day.slots.some((s) => s.kind === "ai")}
                        <span class="w-1 h-1 rounded-full bg-emerald-400"
                        ></span>
                      {/if}
                    </span>
                  </button>
                  <div class="relative" style="height: {grid.heightPx}px;">
                    {#each grid.hours as h}
                      <div
                        class="absolute left-0 right-0 border-t border-surface-800/30 pointer-events-none"
                        style="top: {(h - grid.minH) * PX_PER_HOUR}px;"
                      ></div>
                    {/each}
                    {#if day.isToday}
                      <div
                        class="absolute inset-0 bg-primary-500/5 pointer-events-none"
                      ></div>
                    {/if}
                    {#if day.isToday && nowMinutes >= grid.minH * 60 && nowMinutes <= grid.maxH * 60}
                      <div
                        class="absolute left-0 right-0 z-10 pointer-events-none"
                        style="top: {((nowMinutes - grid.minH * 60) / 60) *
                          PX_PER_HOUR}px;"
                      >
                        <div class="h-0.5 bg-red-500 rounded-full relative">
                          <div
                            class="absolute -left-1 -top-[4px] w-2 h-2 rounded-full bg-red-500"
                          ></div>
                        </div>
                      </div>
                    {/if}
                    {#each day.breaks as br}
                      <div
                        class="absolute left-1 right-1 pointer-events-none"
                        style="top: {(((minutesOf(br.start) ?? 0) -
                          grid.minH * 60) /
                          60) *
                          PX_PER_HOUR}px;"
                        title="{br.minutes} min pauze"
                      >
                        <div
                          class="border-t border-dashed border-surface-500/40"
                        ></div>
                      </div>
                    {/each}
                    {#each day.slots as s}
                      {#if s.kind === "lesson" && s.event}
                        {@const app = s.event}
                        {@const absence = absenceOf(app)}
                        <button
                          type="button"
                          onclick={() => openLesson(app)}
                          class="absolute rounded-m3-sm border px-2 py-1.5 text-left overflow-hidden transition-colors hover:border-primary-500/60 {app.InfoType ===
                            1 && !app.Afgerond
                            ? 'bg-primary-500/16 border-primary-500/40'
                            : app.Status === 4 || app.Status === 5
                              ? 'bg-red-500/10 border-red-500/30'
                              : 'bg-surface-800/80 border-surface-700/50'}"
                          style="top: {slotTopPx(s)}px; height: {slotHeightPx(
                            s,
                          )}px; left: calc({s._column} / {s._columnCount} * 100% + 4px); width: calc(100% / {s._columnCount} - 8px);"
                          title="{app.Vakken?.[0]?.Naam ||
                            app.Omschrijving ||
                            'Vrij'} · {formatTime(app.Start)} – {formatTime(
                            app.Einde,
                          )}"
                        >
                          <p
                            class="text-title-small leading-tight truncate {app.Status ===
                              4 || app.Status === 5
                              ? 'text-red-400 line-through'
                              : 'text-white'}"
                          >
                            {app.Vakken?.[0]?.Naam ||
                              app.Omschrijving ||
                              "Vrij"}
                          </p>
                          <p
                            class="text-label-medium tabular-nums truncate {absence
                              ? 'text-amber-300'
                              : 'text-gray-400'}"
                          >
                            {#if absence}{absenceLabel(absence)} ·
                            {/if}{formatTime(app.Start)}
                          </p>
                        </button>
                      {:else if s.kind === "ai" && s.item}
                        {@const item = s.item}
                        <button
                          onclick={() => navigateToDay(new Date(day.date))}
                          class="absolute rounded-m3-sm border px-2 py-1.5 text-left overflow-hidden transition-all hover:brightness-125 cursor-pointer {item.status ===
                          'completed'
                            ? 'bg-surface-800/50 border-surface-700/40 opacity-60'
                            : 'bg-emerald-500/12 border-emerald-500/40'}"
                          style="top: {slotTopPx(s)}px; height: {slotHeightPx(
                            s,
                          )}px; left: calc({s._column} / {s._columnCount} * 100% + 4px); width: calc(100% / {s._columnCount} - 8px);"
                          title="{item.title} · {formatTime(
                            item.start,
                          )} – {formatTime(item.end)}"
                        >
                          <p
                            class="text-title-small leading-tight truncate text-emerald-100"
                          >
                            {item.title}
                          </p>
                          <p
                            class="text-label-medium text-emerald-300/80 tabular-nums"
                          >
                            U{item.urgency} · {formatTime(item.start)}
                          </p>
                        </button>
                      {/if}
                    {/each}
                  </div>
                </div>
              {/each}
            </div>
          </div>
        </div>
      {:else}
        <!-- Mobile week list: day sections with merged rows -->
        <div class="space-y-3">
          {#each weekViewDays as day}
            <div
              class="rounded-m3-md overflow-hidden border {day.isToday
                ? 'border-primary-500/40 bg-primary-500/5'
                : 'border-surface-800/40 bg-surface-900/30'}"
            >
              <div class="flex items-stretch">
                <button
                  onclick={() => navigateToDay(new Date(day.date))}
                  class="flex-1 flex items-center justify-between px-3 py-2 {day.isToday
                    ? 'bg-primary-500/10'
                    : 'bg-surface-900/50'}"
                >
                  <span class="flex items-center gap-2">
                    <span
                      class="text-label-medium {day.isToday
                        ? 'text-primary-300'
                        : 'text-gray-500'}"
                    >
                      {day.date.toLocaleDateString("nl-NL", {
                        weekday: "long",
                      })}
                    </span>
                    <span
                      class="text-title-small {day.isToday
                        ? 'text-white'
                        : 'text-gray-300'}"
                    >
                      {day.date.getDate()}
                    </span>
                  </span>
                  {#if day.isToday}
                    <span
                      class="text-label-small text-primary-400 px-2 py-0.5 rounded-m3-full bg-primary-500/15"
                    >
                      Vandaag
                    </span>
                  {/if}
                </button>
                <button
                  type="button"
                  onclick={() => openQuickAdd(localDateKey(day.date))}
                  aria-label="Item toevoegen op {localDateKey(day.date)}"
                  title="Item toevoegen"
                  class="w-11 shrink-0 flex items-center justify-center text-title-medium text-primary-300 hover:bg-primary-500/15 border-l border-surface-800/40"
                >
                  +
                </button>
              </div>
              <div class="divide-y divide-surface-800/40">
                {#each day.merged as s}
                  {#if s.kind === "lesson" && s.event}
                    {@const app = s.event}
                    {@const absence = absenceOf(app)}
                    <button
                      type="button"
                      onclick={() => openLesson(app)}
                      class="w-full flex items-center gap-2 px-3 py-2.5 text-left hover:bg-surface-800/50 transition-colors"
                    >
                      <span
                        class="text-label-small tabular-nums {app.Status ===
                          4 || app.Status === 5
                          ? 'text-red-400'
                          : 'text-primary-300'} w-10 shrink-0"
                      >
                        {formatTime(app.Start)}
                      </span>
                      <span
                        class="flex-1 min-w-0 text-title-small truncate {app.Status ===
                          4 || app.Status === 5
                          ? 'text-red-400 line-through'
                          : 'text-white'}"
                      >
                        {app.Vakken?.[0]?.Naam || app.Omschrijving || "Vrij"}
                      </span>
                      {#if absence}
                        <span
                          class="text-label-small text-amber-300 shrink-0 px-1.5 py-0.5 rounded-m3-full bg-amber-500/15 border border-amber-500/30"
                          title={absenceDetail(absence)}
                        >
                          {absenceLabel(absence)}
                        </span>
                      {/if}
                      {#if app.Lokatie}<span
                          class="text-label-small text-gray-500 shrink-0"
                        >
                          {app.Lokatie}
                        </span>{/if}
                      {#if app.InfoType === 1 && !app.Afgerond}
                        <span
                          class="w-1.5 h-1.5 rounded-full bg-primary-400 shrink-0"
                          title="Huiswerk"
                        ></span>
                      {/if}
                    </button>
                  {:else if s.kind === "break"}
                    <div class="w-full flex items-center gap-2 px-3 py-1">
                      <span class="w-10 shrink-0"></span>
                      <div class="h-px flex-1 bg-surface-600/50"></div>
                      <span
                        class="text-label-small text-gray-500 tabular-nums shrink-0"
                      >
                        {s.minutes} min pauze
                      </span>
                    </div>
                  {:else if s.kind === "ai" && s.item}
                    {@const item = s.item}
                    <div
                      class="w-full flex items-center gap-2 px-3 py-2 text-left bg-emerald-500/5"
                    >
                      <span
                        class="text-label-small tabular-nums text-emerald-300 w-10 shrink-0"
                      >
                        {formatTime(item.start)}
                      </span>
                      <span
                        class="flex-1 min-w-0 text-title-small truncate text-emerald-100"
                      >
                        {item.title}
                      </span>
                      {#if item.status !== "completed"}
                        <button
                          onclick={() => doComplete(item.id)}
                          aria-label="Markeer als klaar"
                          class="w-7 h-7 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 flex items-center justify-center shrink-0"
                        >
                          <svg
                            class="w-3.5 h-3.5"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="4"
                          >
                            <path d="M20 6L9 17L4 12" />
                          </svg>
                        </button>
                      {/if}
                    </div>
                  {/if}
                {:else}
                  <p class="px-3 py-2.5 text-label-small text-gray-600">
                    Geen lessen of planning
                  </p>
                {/each}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    {:else}
      <DayTimeline
        date={selectedDate}
        {now}
        dateKey={localDateKey(selectedDate)}
        merged={dayMerged}
        gaps={dayFreeGaps}
        planLessons={planLessons()}
        allItems={aiItems}
        compactView={$userSettings.compactView}
        onAdd={openQuickAddFromDay}
        onOpenLesson={openLesson}
        onOpenItem={openItemSheet}
        onComplete={doComplete}
        onDismiss={doDismiss}
        onDelete={doDelete}
        onApplyTimes={handleApplyTimes}
        onConflict={handleConflict}
      />
    {/if}
  </main>

  <PlanQuickAddSheet
    bind:open={quickAddOpen}
    day={quickAddDay}
    preferredStart={quickAddPreferredStart}
    preferredDuration={quickAddPreferredDuration}
    lessons={planLessons()}
    items={aiItems}
    settings={plannerSettings()}
    cutoffTime={$userSettings.aiSchedule.cutoffTime ?? "21:00"}
    subjects={calendarSubjects}
    onCreate={createFromQuickAdd}
  />

  <PlanItemSheet
    bind:open={itemSheetOpen}
    item={editingItem}
    lessons={planLessons()}
    items={aiItems}
    settings={plannerSettings()}
    cutoffTime={$userSettings.aiSchedule.cutoffTime ?? "21:00"}
    subjects={calendarSubjects}
    onSave={updatePlanItem}
    onComplete={async (item) => {
      await doComplete(item.id);
    }}
    onDelete={async (item) => {
      await doDelete(item.id);
    }}
    onCopy={copyPlanItem}
  />

  {#if undoToast}
    <div
      class="fixed bottom-20 md:bottom-6 left-1/2 -translate-x-1/2 z-50 glass border border-surface-700/60 rounded-m3-lg shadow-2xl px-4 py-2.5 flex items-center gap-3 max-w-[calc(100vw-2rem)]"
      role="status"
      data-undo-toast
    >
      <span class="text-body-small text-gray-100 truncate">
        {undoToast.message}
      </span>
      <button
        type="button"
        onclick={runUndo}
        class="text-label-medium text-primary-300 hover:text-primary-200 shrink-0"
      >
        Ongedaan maken
      </button>
      <button
        type="button"
        onclick={clearUndoToast}
        aria-label="Melding sluiten"
        class="text-gray-500 hover:text-gray-200 shrink-0 flex items-center justify-center"
      >
        <X size={14} />
      </button>
    </div>
  {/if}

  {#if showDetail && selectedAppointment}
    {@const sel = selectedAppointment}
    {@const absence = absenceOf(sel)}
    <div
      class="fixed inset-0 z-50 flex items-end md:items-center justify-center"
    >
      <button
        type="button"
        aria-label="Sluiten"
        class="absolute inset-0 bg-black/80 backdrop-blur-sm"
        onclick={closeDetail}
      ></button>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Lesdetails"
        class="relative w-full md:max-w-lg max-h-[88dvh] overflow-y-auto custom-scrollbar bg-surface-900 border border-white/10 rounded-t-m3-xl md:rounded-m3-xl p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:p-6 md:pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-4 md:space-y-5 shadow-2xl"
      >
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <p class="text-label-small text-primary-400">
              {sel.LesuurVan
                ? `Lesuur ${lesuurLabel(sel)}`
                : getInfoLabel(sel.InfoType)}
            </p>
            <h2 class="text-title-large text-white truncate">
              {sel.Vakken?.[0]?.Naam || sel.Omschrijving || "Afspraak"}
            </h2>
            <p class="text-body-small text-gray-400">
              {formatTime(sel.Start)} – {formatTime(sel.Einde)}
              {sel.Lokatie ? ` · ${sel.Lokatie}` : ""}
            </p>
          </div>
          <IconButton onclick={closeDetail} aria-label="Sluiten">
            <svg
              class="w-5 h-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </IconButton>
        </div>

        {#if sel.Docenten?.length}
          <div class="flex flex-wrap gap-1.5">
            {#each sel.Docenten as docent}
              <span
                class="text-label-small px-2 py-1 rounded-m3-sm bg-surface-800 border border-white/5 text-gray-300"
              >
                {displayTeacherName(docent.Naam)}
              </span>
            {/each}
          </div>
        {/if}

        {#if sel.Status === 4 || sel.Status === 5}
          <p
            class="text-body-small text-red-400 bg-red-500/10 border border-red-500/30 rounded-m3-sm p-2.5"
          >
            Deze les is uitgevallen.
          </p>
        {/if}

        {#if absence}
          <div
            class="rounded-m3-sm border border-amber-500/30 bg-amber-500/10 p-2.5 space-y-0.5"
          >
            <p class="text-label-medium text-amber-300">
              Afwezig · {absenceLabel(absence)}{!absence.Geoorloofd
                ? " · ongeoorloofd"
                : ""}
            </p>
            {#if absenceDetail(absence)}
              <p class="text-label-small text-amber-200/70">
                {absenceDetail(absence)}
              </p>
            {/if}
          </div>
        {/if}

        {#if sel.InfoType === 1}
          <Button
            variant="filled"
            onclick={() => toggleDone(sel)}
            class="w-full {sel.Afgerond
              ? 'bg-emerald-500/10! text-emerald-400! border-2 border-emerald-500/50!'
              : ''}"
          >
            {sel.Afgerond ? "Huiswerk voltooid" : "Markeren als klaar"}
          </Button>
        {/if}

        <div class="space-y-2">
          <div class="flex items-center justify-between">
            <h3 class="text-label-medium text-gray-100">Huiswerk & inhoud</h3>
            {#if sel.Type === 1}
              <button
                type="button"
                class="text-label-small text-primary-400 hover:text-primary-300"
                onclick={() => (editMode = !editMode)}
              >
                {editMode ? "Annuleren" : "Bewerken"}
              </button>
            {/if}
          </div>
          {#if loadingDetail}
            <p class="text-body-small text-gray-500">Laden…</p>
          {:else if editMode}
            <textarea
              bind:value={editContent}
              class="w-full h-36 bg-surface-950 border border-primary-500/30 rounded-m3-xs p-3 text-body-medium text-gray-200 focus:outline-none focus:border-primary-500"
              placeholder="Huiswerk bewerken..."></textarea>
            <Button variant="filled" onclick={saveLocalOverride} class="w-full">
              Opslaan (lokaal)
            </Button>
          {:else if sel.Inhoud}
            <div
              class="p-3 md:p-4 rounded-m3-md bg-surface-950 border border-white/5 prose prose-sm prose-invert max-w-none"
            >
              <HtmlRenderer html={sel.Inhoud} />
              <TranslateButton source={sel.Inhoud} />
            </div>
          {:else}
            <p class="text-body-medium text-gray-600">
              Geen inhoud beschikbaar.
            </p>
          {/if}
        </div>

        {#if sel.Aantekening}
          <div>
            <h3 class="text-label-medium text-gray-100 mb-1">Aantekening</h3>
            <p class="text-body-small text-gray-400">{sel.Aantekening}</p>
          </div>
        {/if}
        {#if sel.Opmerking}
          <div>
            <h3 class="text-label-medium text-gray-100 mb-1">Opmerking</h3>
            <p class="text-body-small text-gray-400">{sel.Opmerking}</p>
          </div>
        {/if}

        {#if sel.Bijlagen?.length}
          <div class="space-y-2">
            <h3 class="text-label-medium text-gray-100">
              Bijlagen ({sel.Bijlagen.length})
            </h3>
            {#each sel.Bijlagen as bijlage}
              <button
                type="button"
                onclick={() => downloadAttachment(bijlage)}
                disabled={downloadingFile === bijlage.Naam}
                class="w-full flex items-center justify-between gap-2 p-2.5 rounded-m3-md bg-surface-950 border border-white/5 hover:border-white/15 text-left disabled:opacity-50"
              >
                <span class="text-body-small text-gray-200 truncate">
                  {bijlage.Naam}
                </span>
                <span class="text-label-small text-gray-500 shrink-0">
                  {downloadingFile === bijlage.Naam
                    ? "Bezig…"
                    : bijlage.Grootte
                      ? `${Math.round(bijlage.Grootte / 1024)} KB`
                      : "Download"}
                </span>
              </button>
            {/each}
          </div>
        {/if}

        {#if sel.Type === 1}
          <Button
            variant="tonal"
            onclick={deleteAppointment}
            disabled={deletingAppointment}
            class="w-full text-red-400!"
          >
            {deletingAppointment ? "Verwijderen…" : "Afspraak verwijderen"}
          </Button>
        {/if}
      </div>
    </div>
  {/if}

  {#if isCreating}
    <div
      class="fixed inset-0 z-50 flex items-end md:items-center justify-center"
    >
      <button
        type="button"
        aria-label="Sluiten"
        class="absolute inset-0 bg-black/80 backdrop-blur-sm"
        onclick={() => (isCreating = false)}
      ></button>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Nieuwe afspraak"
        class="relative w-full md:max-w-md max-h-[88dvh] overflow-y-auto bg-surface-900 border border-white/10 rounded-t-m3-xl md:rounded-m3-xl p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:p-6 md:pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-3 md:space-y-4 shadow-2xl"
      >
        <div class="flex items-center justify-between">
          <h2 class="text-title-large text-white">Nieuwe afspraak</h2>
          <IconButton onclick={() => (isCreating = false)} aria-label="Sluiten">
            <svg
              class="w-5 h-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </IconButton>
        </div>
        <p class="text-body-small text-gray-400">
          {selectedDate.toLocaleDateString("nl-NL", {
            weekday: "long",
            day: "numeric",
            month: "long",
          })}
        </p>
        <input
          bind:value={newApp.omschrijving}
          class="w-full bg-surface-950 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white focus:outline-none focus:border-primary-500"
          placeholder="Omschrijving"
        />
        <div class="grid grid-cols-2 gap-2">
          <input
            bind:value={newApp.start}
            type="time"
            class="w-full bg-surface-950 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white focus:outline-none focus:border-primary-500"
          />
          <input
            bind:value={newApp.einde}
            type="time"
            class="w-full bg-surface-950 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white focus:outline-none focus:border-primary-500"
          />
        </div>
        <button
          type="button"
          onclick={() => (showTimeCalculator = !showTimeCalculator)}
          class="text-label-medium text-primary-400 hover:text-primary-300 text-left"
        >
          {showTimeCalculator ? "Verberg tijdcalculator" : "Tijdcalculator"}
        </button>
        {#if showTimeCalculator}
          <div
            class="space-y-3 rounded-m3-md border border-white/10 bg-surface-950/70 p-3"
          >
            <div class="grid grid-cols-3 gap-2">
              {#each ["lopen", "fiets", "auto"] as mode (mode)}
                <button
                  type="button"
                  onclick={() =>
                    (calcMode = mode as "lopen" | "fiets" | "auto")}
                  class="py-1.5 rounded-m3-xs text-label-medium border transition-colors {calcMode ===
                  mode
                    ? 'bg-primary-500/15 border-primary-500/40 text-primary-400'
                    : 'bg-surface-900 border-white/5 text-gray-500'}"
                >
                  {mode === "lopen"
                    ? "Lopen"
                    : mode === "fiets"
                      ? "Fiets"
                      : "Auto"}
                </button>
              {/each}
            </div>
            <div class="grid grid-cols-2 gap-3">
              <label class="space-y-1 text-label-small text-gray-500">
                <span>Reistijd (min)</span>
                <input
                  type="number"
                  min="0"
                  bind:value={calcTravelMinutes}
                  class="w-full bg-surface-900 border border-white/5 rounded-m3-xs px-3 py-2 text-body-medium text-white focus:outline-none"
                />
              </label>
              <label class="space-y-1 text-label-small text-gray-500">
                <span>Duur ter plaatse (min)</span>
                <input
                  type="number"
                  min="0"
                  bind:value={calcVisitMinutes}
                  class="w-full bg-surface-900 border border-white/5 rounded-m3-xs px-3 py-2 text-body-medium text-white focus:outline-none"
                />
              </label>
            </div>
            <label class="space-y-1 block text-label-small text-gray-500">
              <span>Tijd van de afspraak</span>
              <input
                type="time"
                bind:value={calcAppointmentTime}
                class="w-full bg-surface-900 border border-white/5 rounded-m3-xs px-3 py-2 text-body-medium text-white focus:outline-none"
              />
            </label>
            {#if calcResult}
              <p class="text-label-small text-gray-400">
                Weg om <span class="text-primary-400 tabular-nums">
                  {formatTime(calcResult.depart.toISOString())}
                </span>, terug om
                <span class="text-primary-400 tabular-nums">
                  {formatTime(calcResult.back.toISOString())}
                </span>
              </p>
            {/if}
            <Button
              variant="tonal"
              type="button"
              disabled={!calcResult}
              onclick={applyCalculatedTime}
              class="w-full h-9!"
            >
              Toepassen
            </Button>
          </div>
        {/if}
        <input
          bind:value={newApp.lokatie}
          class="w-full bg-surface-950 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white focus:outline-none focus:border-primary-500"
          placeholder="Locatie (optioneel)"
        />
        <textarea
          bind:value={newApp.inhoud}
          class="w-full h-24 bg-surface-950 border border-white/10 rounded-m3-xs px-3 py-2.5 text-body-medium text-white focus:outline-none focus:border-primary-500"
          placeholder="Inhoud (optioneel)"></textarea>
        {#if createError}
          <p class="text-body-small text-red-400">{createError}</p>
        {/if}
        <Button variant="filled" onclick={createAppointment} class="w-full">
          Afspraak aanmaken
        </Button>
      </div>
    </div>
  {/if}
</div>

<style>
  .custom-scrollbar::-webkit-scrollbar {
    width: 3px;
  }
  .custom-scrollbar::-webkit-scrollbar-track {
    background: transparent;
  }
  .custom-scrollbar::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.1);
    border-radius: 10px;
  }
</style>
