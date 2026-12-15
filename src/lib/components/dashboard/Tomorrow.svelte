<script lang="ts">
  import { fade, fly } from "svelte/transition";
  import { springIn } from "#lib/motion.ts";
  import Button from "#lib/components/Button.svelte";
  import TranslateButton from "#lib/components/TranslateButton.svelte";
  import { toggleCalendarEventDone } from "#lib/api.ts";
  import { formatTime } from "#lib/format.ts";
  import { displayTeacherName } from "#lib/teachers.ts";
  import { recordQuestEvent } from "#lib/quests-store.ts";
  import { homeworkKey } from "#lib/quests.ts";
  import { userSettings } from "#lib/stores.ts";
  import { addDays, localDateKey } from "#lib/local-date.ts";
  import type { Assignment, CalendarEvent } from "#lib/types.ts";
  import type { DashboardWidgetProps } from "./types.ts";

  let {
    tomorrowEvents = [],
    tomorrowAssignments = [],
    nextSchoolDayDate = "",
    loadingTomorrow = false,
    delay = 0,
  }: DashboardWidgetProps = $props();

  let expandedLesson = $state<number | null>(null);

  // Short day name (e.g. "maandag") for the badge
  const nextSchoolDayShortLabel = $derived(() => {
    if (!nextSchoolDayDate) return "";
    const date = new Date(nextSchoolDayDate + "T00:00:00");
    return date.toLocaleDateString("nl-NL", { weekday: "long" });
  });

  // Whether we're skipping free days (tomorrow is not the next school day)
  const isSkippingDays = $derived(() => {
    const tomorrowDate = localDateKey(addDays(new Date(), 1));
    return tomorrowDate !== nextSchoolDayDate;
  });

  // Returns all tomorrow lessons up to the first break.
  // If no break is found, returns all lessons.
  // The break threshold (in minutes) is configurable in settings.
  const lessonsBeforeBreak = $derived(() => {
    if (tomorrowEvents.length === 0) return [];
    const threshold = $userSettings.breakThresholdMinutes ?? 20;
    for (let i = 0; i < tomorrowEvents.length - 1; i++) {
      const endCurrent = new Date(
        tomorrowEvents[i].Einde ?? tomorrowEvents[i].Start,
      );
      const startNext = new Date(tomorrowEvents[i + 1].Start);
      const gapMinutes = (startNext.getTime() - endCurrent.getTime()) / 60000;
      if (gapMinutes > threshold) return tomorrowEvents.slice(0, i + 1);
    }
    return tomorrowEvents;
  });

  // Check if a calendar event has open homework (in Inhoud or a matching open assignment)
  function lessonHasHomework(event: CalendarEvent): boolean {
    if (event.Afgerond) return false;
    if (event.Inhoud && event.Inhoud.trim().length > 0) return true;
    const subjectName = event.Vakken?.[0]?.Naam?.toLowerCase() ?? "";
    if (!subjectName) return false;
    return tomorrowAssignments.some((a) => {
      const assignmentSubject = (a.Vak ?? a.Titel ?? "").toLowerCase();
      return (
        assignmentSubject.includes(subjectName) ||
        subjectName.includes(assignmentSubject)
      );
    });
  }

  // Lessons AFTER the break that have homework — shown as its own section
  // so "before break" and "after break" are two clearly separate, non-
  // overlapping lists (previously this recomputed across the WHOLE day,
  // silently duplicating every before-break lesson that was already shown
  // above it).
  const lessonsAfterBreakWithHomework = $derived(() => {
    const beforeCount = lessonsBeforeBreak().length;
    const result: {
      type: "packed" | "extra";
      subject: string;
      lessonHour: string | number;
      index: number;
      event: any;
      hw: {
        inhoud: string | null;
        aantekening: string | null;
        opmerking: string | null;
        assignments: any[];
        isCompleted: boolean;
      };
    }[] = [];

    for (let i = beforeCount; i < tomorrowEvents.length; i++) {
      const event = tomorrowEvents[i];
      const hw = getLessonHomework(event);
      if (!hw.inhoud && hw.assignments.length === 0) continue; // skip if no homework at all

      result.push({
        type: event.Afgerond ? "packed" : "extra",
        subject: event.Vakken?.[0]?.Naam ?? "Onbekend",
        lessonHour: event.LesuurVan ?? "—",
        index: i,
        event,
        hw,
      });
    }

    return result;
  });

  // Get extended homework info for a lesson: Inhoud + matching assignments
  function getLessonHomework(event: CalendarEvent): {
    inhoud: string | null;
    aantekening: string | null;
    opmerking: string | null;
    assignments: any[];
    isCompleted: boolean;
  } {
    const inhoud = event.Inhoud?.trim() || null;
    const aantekening = event.Aantekening?.trim() || null;
    const opmerking = event.Opmerking?.trim() || null;
    const subjectName = event.Vakken?.[0]?.Naam?.toLowerCase() ?? "";
    const assignments = subjectName
      ? tomorrowAssignments.filter((a) => {
          const assignmentSubject = (a.Vak ?? a.Titel ?? "").toLowerCase();
          return (
            assignmentSubject.includes(subjectName) ||
            subjectName.includes(assignmentSubject)
          );
        })
      : [];
    return {
      inhoud,
      aantekening,
      opmerking,
      assignments,
      isCompleted: !!event.Afgerond,
    };
  }

  function toggleLesson(index: number) {
    expandedLesson = expandedLesson === index ? null : index;
  }

  async function markLessonDone(event: CalendarEvent, index: number) {
    try {
      await toggleCalendarEventDone(event);
      // Toggle the local Afgerond flag so UI updates immediately
      event.Afgerond = !event.Afgerond;
      // If marked as done, collapse the lesson
      if (event.Afgerond) {
        expandedLesson = null;
        recordQuestEvent("homework_done", 1, homeworkKey(event.Id));
      }
    } catch (e) {
      console.error("Failed to toggle lesson done:", e);
    }
  }

  function stripHtml(html: string): string {
    const doc = new DOMParser().parseFromString(html, "text/html");
    return doc.body.textContent || "";
  }
</script>

<section class="min-w-0 md:col-span-2" in:springIn={{ y: 16, delay }}>
  <div
    class="glass rounded-m3-md p-6 md:p-10 relative overflow-hidden border-white/5 shadow-2xl group"
  >
    <!-- Ambient glow -->
    <div
      class="absolute inset-0 bg-gradient-to-r from-emerald-500/8 via-transparent to-primary-500/8 opacity-60 group-hover:opacity-100 transition-opacity duration-700 pointer-events-none"
    ></div>

    <div class="flex items-center justify-start mb-6 md:mb-8 relative z-10">
      <h2 class="text-headline-small text-white flex items-center gap-3">
        <div
          class="w-2 h-7 bg-emerald-500 rounded-full shadow-[0_0_20px_rgba(16,185,129,0.7)] animate-pulse shrink-0"
        ></div>
        Morgenklaar
        {#if !loadingTomorrow && nextSchoolDayDate}
          <span
            class="text-label-medium text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-3 py-1.5 rounded-full ml-1"
          >
            {nextSchoolDayShortLabel()}
          </span>
        {/if}
      </h2>
    </div>

    {#if loadingTomorrow}
      <div class="relative z-10 space-y-3">
        {#each Array(3) as _}
          <div
            class="rounded-m3-md bg-surface-800/50 animate-pulse border border-white/5 h-20"
          ></div>
        {/each}
      </div>
    {:else if tomorrowEvents.length === 0}
      <div
        class="relative z-10 flex flex-col items-center justify-center py-12 text-center"
        in:fade
      >
        <svg
          class="w-12 h-12 text-emerald-500/40 mb-4"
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
        <p class="text-white text-headline-small">Voorlopig geen lessen</p>
        <p class="text-body-medium text-gray-400 mt-2 max-w-xs leading-relaxed">
          Er staan de komende dagen geen lessen gepland. Tijd om uit te rusten!
        </p>
      </div>
    {:else}
      <div class="relative z-10 space-y-5">
        {#if isSkippingDays()}
          <div
            class="flex items-center gap-2 text-emerald-400/70 border border-emerald-500/10 bg-emerald-500/5 rounded-m3-full px-5 py-3"
            in:fly={{ y: 8, duration: 400 }}
          >
            <svg
              class="w-4 h-4 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
            >
              <circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path
                d="M12 8h.01"
              />
            </svg>
            <span class="text-label-medium">
              Morgen is een vrije dag. Pak voor {nextSchoolDayShortLabel()}:
            </span>
          </div>
        {/if}

        <!-- Vertical lesson list -->
        <div class="flex items-center gap-2 mb-1">
          <span class="text-label-medium text-gray-400">Voor de pauze</span>
          <div class="h-px flex-1 bg-white/5"></div>
        </div>
        <div class="space-y-2">
          {#each lessonsBeforeBreak() as event, i (event.Id || i)}
            {@const hw = getLessonHomework(event)}
            {@const hasHw = !!(hw.inhoud || hw.assignments.length > 0)}
            {@const isOpen = expandedLesson === i}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <div
              in:fly={{ y: 10, delay: i * 60, duration: 400 }}
              class="rounded-m3-md border transition-all overflow-hidden {hasHw
                ? 'bg-amber-500/8 border-amber-500/20 hover:border-amber-500/40 cursor-pointer'
                : 'bg-surface-800/40 border-white/5'} {isOpen
                ? 'border-amber-500/50'
                : ''}"
              role={hasHw ? "button" : undefined}
              tabindex={hasHw ? 0 : undefined}
              onclick={() => hasHw && toggleLesson(i)}
              onkeydown={(e) => {
                if (hasHw && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  toggleLesson(i);
                }
              }}
            >
              <!-- Lesson header row -->
              <div class="flex items-center gap-4 px-5 py-4">
                <!-- Time badge -->
                <div class="shrink-0 flex flex-col items-center min-w-[52px]">
                  <span
                    class="text-title-large leading-none {hasHw
                      ? 'text-amber-400'
                      : 'text-gray-400'}"
                  >
                    {event.LesuurVan ?? "—"}
                  </span>
                  <span class="text-label-small text-gray-300 mt-1">
                    {formatTime(event.Start)}
                  </span>
                </div>

                <!-- Subject & room -->
                <div class="flex-1 min-w-0">
                  <p class="text-title-small text-white truncate">
                    {event.Vakken?.[0]?.Naam ??
                      event.Omschrijving ??
                      "Afspraak"}
                  </p>
                  <div class="flex items-center gap-2 mt-1">
                    <span
                      class="flex items-center gap-1 text-label-small {hasHw
                        ? 'text-amber-300'
                        : 'text-gray-400'}"
                    >
                      <svg
                        class="w-2.5 h-2.5"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.5"
                      >
                        <path
                          d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"
                        /><circle cx="12" cy="10" r="3" />
                      </svg>
                      {event.Lokalen?.[0]?.Naam ?? "??"}
                    </span>
                    {#if event.Docenten?.[0]?.Naam}
                      <span class="text-label-small text-gray-300">
                        · {displayTeacherName(event.Docenten[0].Naam)}
                      </span>
                    {/if}
                  </div>
                </div>

                <!-- Indicators -->
                <div class="shrink-0 flex items-center gap-2">
                  {#if hasHw}
                    <div
                      class="flex items-center gap-1.5 px-2.5 py-1 rounded-m3-sm bg-amber-500/15 border border-amber-500/25"
                    >
                      <span
                        class="w-1.5 h-1.5 rounded-full bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.8)] animate-pulse"
                      ></span>
                      <span class="text-label-small text-amber-300">
                        {hw.assignments.length > 0
                          ? `${hw.assignments.length} taak`
                          : "HW"}
                      </span>
                    </div>
                    <svg
                      class="w-4 h-4 text-gray-500 transition-transform duration-300 {isOpen
                        ? 'rotate-180'
                        : ''}"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.5"
                    >
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  {/if}
                </div>
              </div>

              <!-- Expanded homework section -->
              {#if isOpen && hasHw}
                <div
                  class="mx-5 mb-4 pt-3 border-t {hasHw
                    ? 'border-amber-500/15'
                    : 'border-white/10'} space-y-3"
                  in:fly={{ y: -5, duration: 200 }}
                >
                  <!-- Always show homework content, even when completed -->
                  {#if hw.inhoud}
                    <div
                      class="text-body-small text-gray-300 leading-relaxed whitespace-pre-wrap {hw.isCompleted
                        ? 'line-through opacity-50'
                        : ''}"
                    >
                      {stripHtml(hw.inhoud)}
                    </div>
                    <TranslateButton source={hw.inhoud} />
                  {/if}
                  {#if hw.aantekening}
                    <div
                      class="flex items-start gap-2 text-body-small leading-relaxed"
                    >
                      <span
                        class="shrink-0 mt-0.5 text-label-small font-semibold text-accent-400 uppercase tracking-wide"
                      >
                        Aantekening
                      </span>
                      <span class="text-gray-300 whitespace-pre-wrap">
                        {hw.aantekening}
                      </span>
                    </div>
                  {/if}
                  {#if hw.opmerking}
                    <div
                      class="flex items-start gap-2 text-body-small leading-relaxed"
                    >
                      <span
                        class="shrink-0 mt-0.5 text-label-small font-semibold text-accent-400 uppercase tracking-wide"
                      >
                        Opmerking
                      </span>
                      <span class="text-gray-300 whitespace-pre-wrap">
                        {hw.opmerking}
                      </span>
                    </div>
                  {/if}
                  {#each hw.assignments as a, j}
                    <div
                      class="bg-white/5 rounded-m3-sm px-4 py-3 border border-white/5 {hw.isCompleted
                        ? 'opacity-50'
                        : ''}"
                    >
                      <div class="flex items-start justify-between gap-3">
                        <div class="min-w-0">
                          <p class="text-label-medium text-white">
                            {a.Titel || "Opdracht"}
                          </p>
                          {#if a.Omschrijving}
                            <p
                              class="text-body-small text-gray-400 mt-1.5 leading-relaxed line-clamp-3"
                            >
                              {stripHtml(a.Omschrijving)}
                            </p>
                          {/if}
                        </div>
                        {#if a.InleverenVoor}
                          <span
                            class="shrink-0 text-label-small text-amber-400 whitespace-nowrap"
                          >
                            {new Date(a.InleverenVoor).toLocaleDateString(
                              "nl-NL",
                              { day: "numeric", month: "short" },
                            )}
                          </span>
                        {/if}
                      </div>
                      <div class="flex items-center gap-2 mt-2">
                        {#if a.IngeleverdOp}
                          <span
                            class="text-label-small text-emerald-500 bg-emerald-500/10 px-2 py-0.5 rounded-m3-sm"
                          >
                            Ingediend
                          </span>
                        {:else if a.Beoordeling}
                          <span
                            class="text-label-small text-primary-400 bg-primary-500/10 px-2 py-0.5 rounded-m3-sm"
                          >
                            Beoordeeld
                          </span>
                        {:else}
                          <span
                            class="text-label-small text-amber-400 bg-amber-500/10 px-2 py-0.5 rounded-m3-sm"
                          >
                            Open
                          </span>
                        {/if}
                      </div>
                    </div>
                  {/each}

                  {#if hw.isCompleted}
                    <div
                      class="flex items-center gap-2 text-emerald-500/70 pt-1"
                    >
                      <svg
                        class="w-4 h-4"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.5"
                      >
                        <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline
                          points="22 4 12 14.01 9 11.01"
                        />
                      </svg>
                      <span class="text-label-medium">Huiswerk afgerond</span>
                    </div>
                  {:else}
                    <Button
                      variant="filled"
                      onclick={() => markLessonDone(event, i)}
                      class="w-full bg-emerald-500/15! text-emerald-400! border border-emerald-500/30! hover:bg-emerald-500/25! hover:text-emerald-300!"
                    >
                      <svg
                        class="w-3.5 h-3.5"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="3"
                      >
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                      Huiswerk afgerond
                    </Button>
                  {/if}
                </div>
              {/if}
            </div>
          {/each}
        </div>

        <!-- Overige vakken met huiswerk (na de pauze) -->
        {#if lessonsAfterBreakWithHomework().length > 0}
          <div class="space-y-2" in:fly={{ y: 8, delay: 300, duration: 400 }}>
            <div class="flex items-center gap-2 mb-1 mt-3">
              <span class="text-label-medium text-gray-400">
                Overige vakken met huiswerk
              </span>
              <div class="h-px flex-1 bg-white/5"></div>
            </div>
            {#each lessonsAfterBreakWithHomework() as item, bi (item.event.Id || bi)}
              {@const isExpanded = expandedLesson === 1000 + bi}
              <div
                class="rounded-m3-md border overflow-hidden transition-all {item.type ===
                'packed'
                  ? 'bg-emerald-500/5 border-emerald-500/15'
                  : 'bg-amber-500/5 border-amber-500/15'} {isExpanded
                  ? item.type === 'packed'
                    ? 'border-emerald-500/30'
                    : 'border-amber-500/30'
                  : ''}"
              >
                <!-- Header (clickable) -->
                <button
                  onclick={() => toggleLesson(1000 + bi)}
                  class="w-full flex items-center gap-3 px-4 py-3 text-left"
                >
                  <div
                    class="shrink-0 w-7 h-7 rounded-m3-sm {item.type ===
                    'packed'
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : 'bg-amber-500/15 text-amber-400'} flex items-center justify-center"
                  >
                    {#if item.type === "packed"}
                      <svg
                        class="w-3.5 h-3.5"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.5"
                      >
                        <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline
                          points="22 4 12 14.01 9 11.01"
                        />
                      </svg>
                    {:else}
                      <svg
                        class="w-3.5 h-3.5"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.5"
                      >
                        <path d="M12 2v20M2 12h20" />
                      </svg>
                    {/if}
                  </div>
                  <div class="flex-1 min-w-0">
                    <p
                      class="text-label-medium text-white truncate flex items-center gap-2"
                    >
                      {item.subject}
                      <span class="text-label-small text-gray-500 normal-case">
                        les {item.lessonHour}
                      </span>
                    </p>
                    <p
                      class="text-label-small {item.type === 'packed'
                        ? 'text-emerald-500/70'
                        : 'text-amber-500/70'} mt-0.5"
                    >
                      {item.type === "packed"
                        ? "✓ Ingepakt"
                        : item.hw.assignments.length > 0
                          ? `${item.hw.assignments.length} openstaande ta(a)k(en)`
                          : "Huiswerk"}
                    </p>
                  </div>
                  <svg
                    class="w-3.5 h-3.5 text-gray-500 transition-transform duration-300 shrink-0 {isExpanded
                      ? 'rotate-180'
                      : ''}"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.5"
                  >
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>

                <!-- Expanded homework content -->
                {#if isExpanded}
                  <div
                    class="px-4 pb-4 space-y-2"
                    in:fly={{ y: -5, duration: 150 }}
                  >
                    <div
                      class="pt-2 border-t {item.type === 'packed'
                        ? 'border-emerald-500/10'
                        : 'border-amber-500/10'} space-y-2.5"
                    >
                      {#if item.hw.inhoud}
                        <div
                          class="text-body-small text-gray-300 leading-relaxed whitespace-pre-wrap {item
                            .hw.isCompleted
                            ? 'line-through opacity-50'
                            : ''}"
                        >
                          {stripHtml(item.hw.inhoud)}
                        </div>
                        <TranslateButton source={item.hw.inhoud} />
                      {/if}
                      {#each item.hw.assignments as a}
                        <div
                          class="bg-black/20 rounded-m3-sm px-3 py-2 {item.hw
                            .isCompleted
                            ? 'opacity-50'
                            : ''}"
                        >
                          <div class="flex items-start justify-between gap-2">
                            <p class="text-label-medium text-white">
                              {a.Titel || "Opdracht"}
                            </p>
                            {#if a.InleverenVoor}
                              <span
                                class="shrink-0 text-label-small text-amber-400"
                              >
                                {new Date(a.InleverenVoor).toLocaleDateString(
                                  "nl-NL",
                                  {
                                    day: "numeric",
                                    month: "short",
                                  },
                                )}
                              </span>
                            {/if}
                          </div>
                          {#if a.Omschrijving}
                            <p
                              class="text-body-small text-gray-400 mt-1 line-clamp-2"
                            >
                              {stripHtml(a.Omschrijving)}
                            </p>
                          {/if}
                        </div>
                      {/each}

                      {#if item.hw.isCompleted}
                        <div
                          class="flex items-center gap-1.5 text-emerald-500/70 pt-1"
                        >
                          <svg
                            class="w-3 h-3"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2.5"
                          >
                            <path
                              d="M22 11.08V12a10 10 0 1 1-5.93-9.14"
                            /><polyline points="22 4 12 14.01 9 11.01" />
                          </svg>
                          <span class="text-label-medium">
                            Huiswerk afgerond
                          </span>
                        </div>
                      {:else}
                        <Button
                          variant="filled"
                          onclick={() => markLessonDone(item.event, item.index)}
                          class="w-full bg-emerald-500/15! text-emerald-400! border border-emerald-500/30! hover:bg-emerald-500/25! {item.type ===
                          'packed'
                            ? 'bg-emerald-500/15!'
                            : 'bg-emerald-500/10! border border-emerald-500/20! hover:bg-emerald-500/20!'}"
                        >
                          <svg
                            class="w-3 h-3"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="3"
                          >
                            <path d="M20 6 9 17l-5-5" />
                          </svg>
                          Afvinken als ingepakt
                        </Button>
                      {/if}
                    </div>
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        {:else if !lessonsBeforeBreak().some(lessonHasHomework)}
          <div
            class="flex items-center gap-2 text-emerald-400/70 pt-1"
            in:fly={{ y: 8, delay: 300, duration: 400 }}
          >
            <svg
              class="w-4 h-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
            >
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline
                points="22 4 12 14.01 9 11.01"
              />
            </svg>
            <span class="text-label-medium">
              Geen openstaand huiswerk voor {nextSchoolDayShortLabel()}
            </span>
          </div>
        {/if}
      </div>
    {/if}
  </div>
</section>

<style>
  .glass {
    background: color-mix(in oklch, var(--color-surface-900), transparent 40%);
    backdrop-filter: blur(40px) saturate(180%);
    -webkit-backdrop-filter: blur(40px) saturate(180%);
    border: 1px solid color-mix(in oklch, white, transparent 94%);
    box-shadow:
      0 30px 60px -12px rgba(0, 0, 0, 0.6),
      inset 0 1px 1px rgba(255, 255, 255, 0.05);
  }
</style>
