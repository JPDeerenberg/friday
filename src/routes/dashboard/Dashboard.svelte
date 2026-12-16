<script lang="ts">
  import type { Component } from "svelte";
  import { get } from "svelte/store";
  import { untrack } from "svelte";
  import { fly } from "svelte/transition";
  import {
    personId,
    accountInfo,
    userSettings,
    currentPage,
    resumedAt,
  } from "#lib/stores.ts";
  import {
    getCalendarEvents,
    getGrades,
    getSchoolyears,
    getRecentGrades,
    getMessageFolders,
    getAssignments,
  } from "#lib/api.ts";
  import { cacheGet, cacheRefresh } from "#lib/cache.ts";
  import { createSingleFlight, shouldRefresh } from "#lib/singleflight.ts";
  import { springIn } from "#lib/motion.ts";
  import Button from "#lib/components/Button.svelte";
  import Icon from "#lib/components/Icon.svelte";
  import IconButton from "#lib/components/IconButton.svelte";
  import {
    sanitizeLayout,
    visibleWidgets,
    visibleNeeds,
    type DashboardWidgetId,
  } from "#lib/dashboard-layout.ts";
  import { fetchDashboardData, fetchUnreadCount } from "#lib/dashboard-data.ts";
  import { isDemoMode } from "#lib/demo-mode.ts";
  import { EMPTY_WEEK_STATS, type WeekStats } from "#lib/weekStats.ts";
  import type { Assignment, CalendarEvent, Grade } from "#lib/types.ts";
  import type { DashboardWidgetProps } from "#lib/components/dashboard/types.ts";
  import NextLesson from "#lib/components/dashboard/NextLesson.svelte";
  import GradesBanner from "#lib/components/dashboard/GradesBanner.svelte";
  import Tomorrow from "#lib/components/dashboard/Tomorrow.svelte";
  import WeekStatsWidget from "#lib/components/dashboard/WeekStats.svelte";
  import Level from "#lib/components/dashboard/Level.svelte";
  import QuickGrades from "#lib/components/dashboard/QuickGrades.svelte";
  import Quests from "#lib/components/dashboard/Quests.svelte";
  import Blackjack from "#lib/components/dashboard/Blackjack.svelte";
  import Friends from "#lib/components/dashboard/Friends.svelte";
  import Wrapped from "#lib/components/dashboard/Wrapped.svelte";
  import AbsenceStats from "#lib/components/dashboard/AbsenceStats.svelte";
  import { entriesForSeason, quests, xpLedger } from "#lib/quests-store.ts";
  import { levelInfo } from "#lib/cards.ts";
  import { loadTodos, todos } from "#lib/todos-store.ts";
  import {
    collectWidgetSnapshotInput,
    writeWidgetSnapshot,
  } from "#lib/widget-snapshot-writer.ts";
  import { earnedXp } from "#lib/quests.ts";
  import { gradeRevealState } from "#lib/grade-reveal.ts";
  import { capabilities } from "#lib/provider.ts";

  const widgetMap: Record<
    DashboardWidgetId,
    Component<DashboardWidgetProps>
  > = {
    nextLesson: NextLesson,
    gradesBanner: GradesBanner,
    tomorrow: Tomorrow,
    weekStats: WeekStatsWidget,
    level: Level,
    quickGrades: QuickGrades,
    quests: Quests,
    blackjack: Blackjack,
    friends: Friends,
    wrapped: Wrapped,
    absenceStats: AbsenceStats,
  };

  // Svelte 5 State
  let heroEvents = $state<CalendarEvent[]>([]);
  let allLatestGrades = $state<Grade[]>([]);
  let unreadCount = $state(0);

  // Section-specific loading states
  let loadingEvents = $state(true);
  let loadingTomorrow = $state(true);

  let tomorrowEvents = $state<CalendarEvent[]>([]);
  let tomorrowAssignments = $state<Assignment[]>([]);
  let nextSchoolDayDate = $state<string>("");
  let weekStats = $state<WeekStats>(EMPTY_WEEK_STATS);

  const widgetContext = $derived({
    demo: isDemoMode(),
    gamesEnabled: $userSettings.gamesEnabled !== false,
    allowedWidgets: $capabilities.widgets,
  });
  const layout = $derived(sanitizeLayout($userSettings.dashboardLayout));
  const visible = $derived(visibleWidgets(layout, widgetContext));
  const widgetProps = $derived<DashboardWidgetProps>({
    heroEvents,
    latestGrades: allLatestGrades,
    tomorrowEvents,
    tomorrowAssignments,
    nextSchoolDayDate,
    weekStats,
    loadingEvents,
    loadingTomorrow,
    loadingWeekStats: loadingTomorrow,
  });

  // Single-flight + min-interval gate: one hidden→visible transition must
  // produce exactly one load, and a resume within 45 s of a good load is a
  // no-op. The in-flight promise is shared so concurrent triggers reuse it.
  const dashboardFlight = createSingleFlight<void>();
  let lastDashboardSuccessAt: number | null = null;

  // Derived greeting
  const greeting = $derived(() => {
    const hour = new Date().getHours();
    if (hour < 6) return "Goedenacht";
    if (hour < 12) return "Goedemorgen";
    if (hour < 18) return "Goedemiddag";
    return "Goedenavond";
  });

  // Watch for personId availability and local storage hydration.
  // untrack: state read inside the loader must not become an effect dep.
  $effect(() => {
    const pid = $personId;
    if (pid !== null) {
      untrack(() => loadDashboardData(false));
    }
  });

  // Foreground resume: hidden→visible triggers a force-refresh through the
  // same loader. untrack keeps the loader's internal state reads out of
  // this effect's dependency set so it fires exactly once per resume.
  let resumedSeen = false;
  $effect(() => {
    const r = $resumedAt;
    if (!resumedSeen) {
      resumedSeen = true;
      return;
    }
    untrack(() => loadDashboardData(true));
  });

  async function loadDashboardDataInner(force: boolean) {
    const pid = get(personId);
    if (pid === null) return;

    console.info(
      `[Dashboard] loadDashboardData triggered: ${force ? "resume/manual" : "mount"}`,
    );
    if (force) {
      // Ignore a resume refresh if the last successful load finished < 45 s ago.
      if (!shouldRefresh(lastDashboardSuccessAt, Date.now())) {
        console.info(
          "[Dashboard] loadDashboardData skipped: within min interval",
        );
        return;
      }
      loadingEvents = true;
      loadingTomorrow = true;
    }

    const ws = get(userSettings);
    const caps = get(capabilities);
    const currentLayout = sanitizeLayout(ws.dashboardLayout);
    const needs = visibleNeeds(currentLayout, {
      demo: isDemoMode(),
      gamesEnabled: ws.gamesEnabled !== false,
      allowedWidgets: caps.widgets,
    });
    const needsKey = needs.length > 0 ? needs.join("-") : "none";
    const cacheKey = `dashboard_${pid}_${needsKey}`;
    const now = new Date();
    const client = {
      getCalendarEvents,
      getRecentGrades,
      getSchoolyears,
      getGrades,
      getAssignments,
    };
    const fetcher = async () => {
      const [data, unread] = await Promise.all([
        fetchDashboardData(client, pid, needs, now, {
          revealEnabled: ws.gradeReveal !== false,
        }),
        fetchUnreadCount({ getMessageFolders }),
      ]);
      return { ...data, unreadCount: unread };
    };

    try {
      const data = force
        ? await cacheRefresh(cacheKey, fetcher, 5 * 60 * 1000)
        : await cacheGet(cacheKey, fetcher, 5 * 60 * 1000);

      // `heroEvents` is missing in a copy cached by an older version.
      heroEvents = data.heroEvents ?? [];
      allLatestGrades = data.latestGrades;
      unreadCount = data.unreadCount;
      tomorrowEvents = data.tomorrowEvents;
      tomorrowAssignments = data.tomorrowAssignments;
      nextSchoolDayDate = data.nextSchoolDayDate;
      weekStats = data.weekStats;
      lastDashboardSuccessAt = Date.now();
      // Widget snapshots and local todo state are native/provider-specific
      // features; Somtoday (and any provider without the capability) never
      // touches the Rust snapshot writer or todo fetcher.
      if (caps.features.widgetSnapshots) {
        try {
          // Widget sections are gated by Instellingen → Widgets. Grades stay
          // off unless explicitly enabled (and then only opened grade ids —
          // the builder + collector both fail closed on unrevealed grades).
          void (async () => {
            if (ws.widgetTodos !== false) {
              try {
                await loadTodos();
              } catch {}
            }
            void writeWidgetSnapshot(
              collectWidgetSnapshotInput({
                lessons:
                  ws.widgetLessons === false ? undefined : data.heroEvents,
                homeworkDue:
                  ws.widgetHomework === false
                    ? undefined
                    : data.tomorrowAssignments,
                todos: ws.widgetTodos === false ? undefined : get(todos),
                grades: data.latestGrades,
                openedGradeIds: get(gradeRevealState).opened,
                showGradesInWidgets: ws.widgetGrades === true,
                quests: ws.widgetXp === false ? null : get(quests),
                level:
                  ws.widgetXp === false
                    ? null
                    : levelInfo(
                        earnedXp(
                          get(quests),
                          entriesForSeason(get(xpLedger), get(quests).season),
                        ),
                      ).level,
              }),
            );
          })();
        } catch {
          // Widget-snapshot is best-effort; never break the dashboard load.
        }
      }
    } finally {
      loadingEvents = false;
      loadingTomorrow = false;
    }
  }

  function loadDashboardData(force: boolean): Promise<void> {
    return dashboardFlight.run(() => loadDashboardDataInner(force));
  }

  function handleRefresh() {
    loadDashboardData(true);
  }
</script>

<div
  class="flex flex-col bg-surface-950 min-h-screen selection:bg-primary-500/30"
>
  <!-- Sticky Header -->
  <header
    class="sticky top-0 z-40 bg-surface-950/80 backdrop-blur-2xl border-b border-white/5 px-6 py-6 md:py-8 transition-all duration-500 overflow-hidden"
  >
    <!-- Animated background pulse for header -->
    <div
      class="absolute inset-x-0 -top-24 h-48 bg-primary-500/5 blur-[100px] rounded-full animate-header-pulse"
    ></div>

    <div
      class="flex flex-col md:flex-row md:items-center justify-between gap-6 max-w-7xl mx-auto w-full relative z-10"
    >
      <div class="flex items-center gap-6" in:fly={{ x: -20, duration: 800 }}>
        <div class="relative group">
          <div
            class="w-16 h-16 rounded-m3-md bg-gradient-to-br from-primary-400 to-primary-600 flex items-center justify-center text-on-fill text-3xl font-black shadow-2xl shadow-primary-500/30 group-hover:rotate-6 group-hover:scale-105 transition-all duration-500 cursor-help"
          >
            {$accountInfo?.Persoon?.Roepnaam?.[0] ?? "U"}
          </div>
          <div
            class="absolute -bottom-1 -right-1 w-6 h-6 rounded-full bg-emerald-500 border-4 border-surface-950 shadow-lg animate-pulse"
          ></div>
        </div>
        <div>
          <h1
            class="text-display-small text-white leading-none flex flex-wrap items-baseline gap-x-3"
          >
            <span class="opacity-60 text-headline-small">{greeting()}</span>
            <span
              class="text-transparent bg-clip-text bg-gradient-to-r from-primary-400 via-primary-200 to-primary-500 animate-gradient-x"
            >
              {$accountInfo?.Persoon?.Roepnaam ?? "Gebruiker"}
            </span>
          </h1>
          <p
            class="text-gray-400 text-label-medium mt-2 flex items-center gap-2"
          >
            <span
              class="w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_#10b981]"
            ></span>
            {new Date().toLocaleDateString("nl-NL", {
              weekday: "long",
              day: "numeric",
              month: "long",
            })}
          </p>
        </div>
      </div>

      <div class="flex items-center gap-3 md:gap-5">
        <Button
          variant="tonal"
          onclick={() => currentPage.set("messages")}
          aria-label={`${unreadCount} ongelezen berichten`}
          class="px-5 relative overflow-hidden"
        >
          <span class="relative">
            <svg
              class="w-5 h-5 text-primary-400"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
            >
              <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" /><rect
                width="20"
                height="14"
                x="2"
                y="5"
                rx="2"
              />
            </svg>
            {#if unreadCount > 0}
              <span class="absolute -top-1.5 -right-1.5 flex h-3 w-3">
                <span
                  class="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75"
                ></span>
                <span
                  class="relative inline-flex rounded-full h-3 w-3 bg-red-500"
                ></span>
              </span>
            {/if}
          </span>
          <span class="text-label-large text-primary-400 relative z-10">
            {unreadCount} berichten
          </span>
        </Button>
        <IconButton
          onclick={handleRefresh}
          class="bg-surface-800/40! border border-white/5! hover:bg-surface-700/60! shadow-2xl"
          aria-label="Vernieuwen"
        >
          <svg
            class="w-5 h-5 group-hover:rotate-180 transition-transform duration-1000 ease-in-out"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
          >
            <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path
              d="M21 3v5h-5"
            />
          </svg>
        </IconButton>
      </div>
    </div>
  </header>

  <main class="max-w-7xl mx-auto px-4 md:px-8 w-full py-8 pb-28">
    {#if visible.length === 0}
      <div
        class="glass rounded-m3-md border-white/5 p-8 md:p-12 text-center flex flex-col items-center gap-4"
        in:springIn={{ y: 16 }}
      >
        <div
          class="w-14 h-14 rounded-full bg-primary-500/15 text-primary-300 flex items-center justify-center"
        >
          <Icon name="layout-dashboard" size={26} />
        </div>
        <p class="text-title-medium text-white">
          Je dashboard is leeg — pas het aan in Instellingen
        </p>
        <Button
          variant="filled"
          onclick={() => currentPage.set("settings")}
          class="px-6"
        >
          <Icon name="sliders-horizontal" size={16} />
          Dashboard aanpassen
        </Button>
      </div>
    {:else}
      <div class="grid grid-cols-1 gap-5 md:grid-cols-2">
        {#each visible as id, i (id)}
          {@const Widget = widgetMap[id]}
          {#if Widget}
            <Widget {...widgetProps} delay={i * 60} />
          {/if}
        {/each}
      </div>
    {/if}
  </main>
</div>

<style>
  /* Custom Animations & UI Extensions */

  @keyframes gradient-x {
    0%,
    100% {
      background-position: 0% 50%;
    }
    50% {
      background-position: 100% 50%;
    }
  }
  .animate-gradient-x {
    background-size: 200% 100%;
    animation: gradient-x 12s ease infinite;
  }

  @keyframes header-pulse {
    0%,
    100% {
      transform: scale(1);
      opacity: 0.05;
    }
    50% {
      transform: scale(1.1);
      opacity: 0.1;
    }
  }
  .animate-header-pulse {
    animation: header-pulse 10s ease-in-out infinite;
  }

  .glass {
    background: color-mix(in oklch, var(--color-surface-900), transparent 40%);
    backdrop-filter: blur(40px) saturate(180%);
    -webkit-backdrop-filter: blur(40px) saturate(180%);
    border: 1px solid color-mix(in oklch, white, transparent 94%);
    box-shadow:
      0 30px 60px -12px rgba(0, 0, 0, 0.6),
      inset 0 1px 1px rgba(255, 255, 255, 0.05);
  }

  :global(body) {
    background-color: var(--color-surface-950);
    overflow-x: hidden;
  }
</style>
