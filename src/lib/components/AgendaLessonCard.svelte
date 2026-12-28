<script lang="ts">
  import { fly } from "svelte/transition";
  import { userSettings } from "#lib/stores.ts";
  import { formatTime } from "#lib/format.ts";
  import { displayTeacherName } from "#lib/teachers.ts";
  import type { AgendaLesson } from "#lib/agenda-week-list.ts";

  let {
    app,
    index = 0,
    writesEnabled = true,
    onOpen,
    onToggleDone,
  }: {
    app: AgendaLesson;
    index?: number;
    writesEnabled?: boolean;
    onOpen: (app: AgendaLesson) => void;
    onToggleDone?: (app: AgendaLesson) => void;
  } = $props();

  const lessonNumber = $derived(
    app.Lesuur ??
      (app.LesuurVan && app.LesuurTotMet && app.LesuurVan !== app.LesuurTotMet
        ? `${app.LesuurVan}–${app.LesuurTotMet}`
        : (app.LesuurVan ?? "—")),
  );

  function getInfoColor(info: number) {
    if (info === 1)
      return "border-primary-400/60 text-primary-200 bg-primary-500/25";
    if ([2, 3, 4, 5].includes(info))
      return "border-red-400/60 text-red-200 bg-red-500/25";
    return "border-surface-600 text-gray-300 bg-surface-700/50";
  }
  function getInfoLabel(info: number) {
    if (info === 1) return "Huiswerk";
    if (info === 2) return "Toets";
    if (info === 3) return "Tentamen";
    if (info === 4) return "SO";
    if (info === 5) return "Mondeling";
    return "Afspraak";
  }
</script>

<div
  role="button"
  tabindex="0"
  onclick={() => onOpen(app)}
  onkeydown={(e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onOpen(app);
    }
  }}
  in:fly={{
    y: 12,
    duration: 200,
    delay: index * 20,
    easing: (t) => 1 - Math.pow(1 - t, 3),
  }}
  class="w-full text-left rounded-m3-md {$userSettings.compactView
    ? 'p-2 flex gap-2'
    : 'p-3 md:p-4 flex gap-3 md:gap-4'} transition-all active:scale-[0.98] hover:scale-[1.005] relative overflow-hidden cursor-pointer border {app.InfoType ===
    1 && !app.Afgerond
    ? 'bg-primary-500/14 border-primary-500/40 shadow-sm shadow-primary-500/20'
    : app.Status === 4 || app.Status === 5
      ? 'bg-red-500/8 border-red-500/30'
      : 'bg-surface-800/60 border-surface-700/40 hover:bg-surface-700/60 hover:border-surface-600/50'}"
>
  {#if app.InfoType === 1 && !app.Afgerond}
    <div
      class="absolute top-0 right-0 w-24 h-24 bg-primary-500/14 blur-2xl -mr-12 -mt-12 pointer-events-none"
    ></div>
  {/if}

  <div
    class="flex flex-col items-center justify-center min-w-[36px] md:min-w-[42px] gap-0.5 relative z-10"
  >
    <span
      class="text-label-small {app.Status === 4 || app.Status === 5
        ? 'text-red-400'
        : 'text-primary-400'}"
    >
      {app.IsCombined ? "Uren" : "Les"}
    </span>
    <span
      class="{$userSettings.compactView
        ? 'text-title-medium'
        : 'text-title-large'} {app.Status === 4 || app.Status === 5
        ? 'text-red-400'
        : 'text-white'} leading-none"
    >
      {lessonNumber}
    </span>
    <div
      class="h-px w-4 {app.Status === 4 || app.Status === 5
        ? 'bg-red-500/30'
        : 'bg-surface-600'} my-0.5"
    ></div>
    <span
      class="text-label-small {app.Status === 4 || app.Status === 5
        ? 'text-red-400/70'
        : 'text-primary-300/80'}"
    >
      {formatTime(app.Start)}
    </span>
  </div>

  <div
    class="w-px {app.Status === 4 || app.Status === 5
      ? 'bg-red-500/20'
      : 'bg-surface-600/50'} my-1"
  ></div>

  <div class="flex-1 min-w-0 flex flex-col justify-center relative z-10">
    <div class="flex items-center justify-between gap-1.5 mb-0.5">
      <span
        class="text-title-medium {app.Status === 4 || app.Status === 5
          ? 'text-red-400 line-through'
          : app.InfoType === 1 && !app.Afgerond
            ? 'text-primary-100'
            : 'text-white'} truncate"
      >
        {app.Vakken?.[0]?.Naam || app.Omschrijving || "Vrij"}
      </span>
      {#if app.Docenten?.[0] && !$userSettings.compactView}
        <span
          class="text-label-small text-gray-500 shrink-0 bg-surface-900/60 px-1.5 py-0.5 rounded-m3-sm border border-white/5"
        >
          {displayTeacherName(app.Docenten[0].Naam)}
        </span>
      {/if}
    </div>

    <div
      class="flex items-center gap-2.5 text-label-small {app.Status === 4 ||
      app.Status === 5
        ? 'text-red-400/60'
        : 'text-gray-400'}"
    >
      <div class="flex items-center gap-1">
        <svg
          class="w-2.5 h-2.5 md:w-3 md:h-3 currentcolor"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
        >
          <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" /><circle
            cx="12"
            cy="10"
            r="3"
          />
        </svg>
        <span class="truncate">{app.Lokatie || "—"}</span>
      </div>
      <div class="flex items-center gap-1">
        <svg
          class="w-2.5 h-2.5 md:w-3 md:h-3 currentcolor"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
        >
          <circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" />
        </svg>
        <span>Tot {formatTime(app.Einde)}</span>
      </div>
    </div>

    {#if app.Status === 4 || app.Status === 5}
      <div class="mt-1.5 flex">
        <span
          class="px-2 py-0.5 rounded-m3-sm text-label-small border border-red-500/40 text-red-400 bg-red-500/10"
        >
          Uitgevallen
        </span>
      </div>
    {:else if app.InfoType && app.InfoType !== 0}
      <div class="mt-1.5 flex">
        <span
          class="px-2 py-0.5 rounded-m3-sm text-label-small border {getInfoColor(
            app.InfoType,
          )}"
        >
          {getInfoLabel(app.InfoType)}
        </span>
      </div>
    {/if}

    {#if app.Aantekening && !$userSettings.compactView}
      <div
        class="mt-1.5 text-body-small text-gray-500 bg-surface-900/50 p-1.5 rounded-m3-sm border border-white/5 line-clamp-1"
      >
        <span
          class="text-label-small font-semibold text-accent-400 uppercase tracking-wide"
        >
          Aantekening:
        </span>{app.Aantekening}
      </div>
    {/if}
    {#if app.Opmerking && !$userSettings.compactView}
      <div
        class="mt-1.5 text-body-small text-gray-500 bg-surface-900/50 p-1.5 rounded-m3-sm border border-white/5 line-clamp-1"
      >
        <span
          class="text-label-small font-semibold text-accent-400 uppercase tracking-wide"
        >
          Opmerking:
        </span>{app.Opmerking}
      </div>
    {/if}
  </div>

  <div
    class="flex flex-col items-center justify-center gap-1.5 shrink-0 relative z-10"
  >
    {#if app.InfoType === 1}
      {#if writesEnabled}
        <button
          onclick={(e) => {
            e.stopPropagation();
            onToggleDone?.(app);
          }}
          aria-label={app.Afgerond
            ? "Markeer als niet afgerond"
            : "Markeer als afgerond"}
          class="w-7 h-7 md:w-8 md:h-8 rounded-full border-2 transition-all flex items-center justify-center {app.Afgerond
            ? 'bg-emerald-500 border-emerald-400 text-on-fill shadow-sm shadow-emerald-500/30'
            : 'bg-primary-500/15 border-primary-400/60 text-primary-300 hover:bg-primary-500/25 hover:border-primary-400 active:scale-110 shadow-sm shadow-primary-500/20'}"
        >
          <svg
            class="w-3.5 h-3.5 md:w-4 md:h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="4"
          >
            <path d="M20 6L9 17L4 12" />
          </svg>
        </button>
      {:else}
        <div
          class="w-7 h-7 md:w-8 md:h-8 rounded-full border-2 flex items-center justify-center {app.Afgerond
            ? 'bg-emerald-500 border-emerald-400 text-on-fill'
            : 'bg-primary-500/15 border-primary-400/60 text-primary-300'}"
          aria-hidden="true"
        >
          <svg
            class="w-3.5 h-3.5 md:w-4 md:h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="4"
          >
            <path d="M20 6L9 17L4 12" />
          </svg>
        </div>
      {/if}
    {:else if app.Status === 4 || app.Status === 5}
      <div
        class="w-6 h-6 md:w-7 md:h-7 rounded-full bg-red-500/20 border border-red-400/40 flex items-center justify-center text-red-400"
      >
        <svg
          class="w-3 h-3 md:w-3.5 md:h-3.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="4"
        >
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </div>
    {:else if app.Inhoud || app.HeeftBijlagen}
      <div
        class="w-6 h-6 md:w-7 md:h-7 rounded-full bg-surface-800 border border-surface-600/50 flex items-center justify-center text-gray-500"
      >
        <svg
          class="w-3 h-3 md:w-3.5 md:h-3.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="3"
        >
          {#if app.HeeftBijlagen}
            <path
              d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.51a2 2 0 0 1-2.83-2.83l8.49-8.48"
            />
          {:else}
            <path
              d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"
            /><polyline points="14 2 14 8 20 8" />
          {/if}
        </svg>
      </div>
    {/if}
  </div>
</div>
