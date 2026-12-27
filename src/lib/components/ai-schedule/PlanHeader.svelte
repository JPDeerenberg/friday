<script lang="ts">
  import { userSettings } from "#lib/stores.ts";
  import { localDateKey, parseLocalDate } from "#lib/local-date.ts";
  import Button from "#lib/components/Button.svelte";
  import IconButton from "#lib/components/IconButton.svelte";
  import DropdownMenu from "#lib/components/DropdownMenu.svelte";
  import type { PlanAutomationLevel } from "#lib/plan-automation.ts";

  let {
    selectedDate,
    showWeekView,
    weekData,
    weekLabel,
    planIsStale,
    lastPlanLabel,
    updating,
    automationLevel,
    proposalsBusy,
    autoBusy,
    automationNote,
    viewMenuOpen = $bindable(false),
    isOnToday,
    onNavigateDate,
    onPrev,
    onNext,
    onToday,
    onUpdate,
    onAdd,
    onRefresh,
    onNewAppointment,
    onGenerateProposals,
    onApplyAutomation,
    onExportIcs,
  }: {
    selectedDate: Date;
    showWeekView: boolean;
    weekData: Array<{
      date: Date;
      isToday: boolean;
      isSelected: boolean;
      hasTest: boolean;
      hasHomework: boolean;
      hasPlan: boolean;
    }>;
    weekLabel: string;
    planIsStale: boolean;
    lastPlanLabel: string;
    updating: boolean;
    automationLevel: PlanAutomationLevel;
    proposalsBusy: boolean;
    autoBusy: boolean;
    automationNote: string | null;
    viewMenuOpen?: boolean;
    isOnToday: boolean;
    onNavigateDate: (date: Date) => void;
    onPrev: () => void;
    onNext: () => void;
    onToday: () => void;
    onUpdate: () => void | Promise<void>;
    onAdd: () => void;
    onRefresh: () => void;
    onNewAppointment: () => void;
    onGenerateProposals: () => void | Promise<void>;
    onApplyAutomation: () => void | Promise<void>;
    onExportIcs: () => void;
  } = $props();

  function changeDateInput(value: string) {
    if (!value) return;
    try {
      onNavigateDate(parseLocalDate(value));
    } catch {
      /* invalid date input value */
    }
  }
</script>

<header
  class="sticky top-0 z-20 bg-surface-950/90 backdrop-blur-xl border-b border-surface-800/30 px-3 py-2 md:px-4 md:py-2.5"
>
  <div
    class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 md:flex-nowrap"
  >
    <div
      class="flex items-center gap-1.5 min-w-0 flex-1 max-sm:flex-[1_1_100%]"
    >
      <label
        class="flex flex-col relative cursor-pointer group min-w-0 shrink max-sm:flex-1"
      >
        <input
          type="date"
          class="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          value={localDateKey(selectedDate)}
          onchange={(e) => changeDateInput(e.currentTarget.value)}
        />
        {#if showWeekView}
          <p
            class="text-label-small text-primary-400 group-hover:text-primary-300 transition-colors leading-none truncate"
          >
            Weekoverzicht
          </p>
          <h2
            class="text-title-medium md:text-headline-small text-white leading-tight group-hover:text-gray-200 transition-colors truncate"
          >
            {weekLabel}
          </h2>
        {:else}
          <p
            class="text-label-small text-primary-400 group-hover:text-primary-300 transition-colors leading-none truncate"
          >
            {selectedDate.toLocaleDateString("nl-NL", { month: "long" })}
          </p>
          <h2
            class="text-title-medium md:text-headline-small text-white leading-tight group-hover:text-gray-200 transition-colors truncate"
          >
            {selectedDate.toLocaleDateString("nl-NL", {
              weekday: "long",
              day: "numeric",
            })}
          </h2>
        {/if}
      </label>
      <!-- Mobile: single overflow menu -->
      <div class="md:hidden shrink-0">
        <DropdownMenu bind:open={viewMenuOpen} align="right">
          {#snippet trigger(toggle, open)}
            <IconButton
              onclick={toggle}
              aria-label="Weergaveopties"
              title="Weergaveopties"
              aria-haspopup="menu"
              aria-expanded={open}
              class="{open
                ? 'text-primary-400 bg-white/10'
                : 'text-gray-400'} hover:text-primary-300 shrink-0"
            >
              <svg
                class="w-4 h-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <line x1="3" y1="6" x2="21" y2="6" /><line
                  x1="3"
                  y1="12"
                  x2="21"
                  y2="12"
                /><line x1="3" y1="18" x2="21" y2="18" /><circle
                  cx="7"
                  cy="6"
                  r="1.2"
                  fill="currentColor"
                  stroke="none"
                /><circle
                  cx="15"
                  cy="12"
                  r="1.2"
                  fill="currentColor"
                  stroke="none"
                /><circle
                  cx="9"
                  cy="18"
                  r="1.2"
                  fill="currentColor"
                  stroke="none"
                />
              </svg>
            </IconButton>
          {/snippet}
          <button
            class="w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-white/5 transition-colors"
            onclick={() => {
              viewMenuOpen = false;
              void onUpdate();
            }}
            role="menuitem"
          >
            <svg
              class="w-4 h-4 text-primary-400 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path
                d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"
              /><path d="M21 3v5h-5" />
            </svg>
            <span class="text-label-medium text-gray-200">
              Bijwerken (huiswerk &amp; toetsen)
            </span>
          </button>
          <button
            class="w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-white/5 transition-colors"
            onclick={() => {
              viewMenuOpen = false;
              onAdd();
            }}
            role="menuitem"
          >
            <svg
              class="w-4 h-4 text-primary-400 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
            >
              <path d="M12 5v14M5 12h14" />
            </svg>
            <span class="text-label-medium text-gray-200">Item toevoegen</span>
          </button>
          <div class="h-px bg-white/5 my-1"></div>
          <button
            class="w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-white/5 transition-colors"
            onclick={() => {
              viewMenuOpen = false;
              onRefresh();
            }}
            role="menuitem"
          >
            <svg
              class="w-4 h-4 text-gray-400 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path
                d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"
              /><path d="M21 3v5h-5" />
            </svg>
            <span class="text-label-medium text-gray-200">
              Alleen agenda verversen
            </span>
          </button>
          <div class="h-px bg-white/5 my-1"></div>
          <button
            class="w-full flex items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-white/5 transition-colors"
            onclick={() =>
              ($userSettings.hideCancelled = !$userSettings.hideCancelled)}
            role="menuitemcheckbox"
            aria-checked={$userSettings.hideCancelled ? "true" : "false"}
          >
            <span class="flex items-center gap-3">
              {#if $userSettings.hideCancelled}
                <svg
                  class="w-4 h-4 text-gray-400 shrink-0"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.5"
                >
                  <path
                    d="M9.88 9.88a3 3 0 1 0 4.24 4.24M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68M6.61 6.61A13.52 13.52 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61M2 2l20 20"
                  />
                </svg>
              {:else}
                <svg
                  class="w-4 h-4 text-primary-400 shrink-0"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.5"
                >
                  <path
                    d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"
                  /><circle cx="12" cy="12" r="3" />
                </svg>
              {/if}
              <span
                class="text-label-medium {$userSettings.hideCancelled
                  ? 'text-gray-400'
                  : 'text-gray-200'}"
              >
                Uitgevallen verbergen
              </span>
            </span>
            <span
              class="w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 {$userSettings.hideCancelled
                ? 'bg-primary-500 border-primary-500 text-on-fill'
                : 'border-surface-600'}"
            >
              {#if $userSettings.hideCancelled}<svg
                  class="w-2.5 h-2.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="3"
                >
                  <path d="M5 12l5 5l10 -10" />
                </svg>{/if}
            </span>
          </button>
          <button
            class="w-full flex items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-white/5 transition-colors"
            onclick={() =>
              ($userSettings.weekView = showWeekView ? "off" : "on")}
            role="menuitemcheckbox"
            aria-checked={showWeekView ? "true" : "false"}
          >
            <span class="flex items-center gap-3">
              <svg
                class="w-4 h-4 {showWeekView
                  ? 'text-primary-400'
                  : 'text-gray-400'} shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <rect x="3" y="4" width="18" height="16" rx="1" /><line
                  x1="3"
                  y1="10"
                  x2="21"
                  y2="10"
                /><line x1="9" y1="10" x2="9" y2="20" /><line
                  x1="15"
                  y1="10"
                  x2="15"
                  y2="20"
                />
              </svg>
              <span
                class="text-label-medium {showWeekView
                  ? 'text-gray-200'
                  : 'text-gray-400'}"
              >
                Weekweergave
              </span>
            </span>
            <span
              class="w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 {showWeekView
                ? 'bg-primary-500 border-primary-500 text-on-fill'
                : 'border-surface-600'}"
            >
              {#if showWeekView}<svg
                  class="w-2.5 h-2.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="3"
                >
                  <path d="M5 12l5 5l10 -10" />
                </svg>{/if}
            </span>
          </button>
          <button
            class="w-full flex items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-white/5 transition-colors"
            onclick={() =>
              ($userSettings.compactView = !$userSettings.compactView)}
            role="menuitemcheckbox"
            aria-checked={$userSettings.compactView ? "true" : "false"}
          >
            <span class="flex items-center gap-3">
              <svg
                class="w-4 h-4 {$userSettings.compactView
                  ? 'text-primary-400'
                  : 'text-gray-400'} shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.5"
                stroke-linecap="round"
              >
                <line x1="4" y1="7" x2="20" y2="7" /><line
                  x1="4"
                  y1="17"
                  x2="20"
                  y2="17"
                />
              </svg>
              <span
                class="text-label-medium {$userSettings.compactView
                  ? 'text-gray-200'
                  : 'text-gray-400'}"
              >
                Compacte weergave
              </span>
            </span>
            <span
              class="w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 {$userSettings.compactView
                ? 'bg-primary-500 border-primary-500 text-on-fill'
                : 'border-surface-600'}"
            >
              {#if $userSettings.compactView}<svg
                  class="w-2.5 h-2.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="3"
                >
                  <path d="M5 12l5 5l10 -10" />
                </svg>{/if}
            </span>
          </button>
        </DropdownMenu>
      </div>
      <!-- Desktop view buttons -->
      <div class="hidden md:flex items-center gap-1.5">
        <IconButton
          onclick={() => void onUpdate()}
          class="hover:rotate-180 duration-500 shrink-0"
          title="Bijwerken — huiswerk, toetsen en vrije tijd opnieuw plannen"
          aria-label="Bijwerken"
        >
          <svg
            class="w-3.5 h-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="3"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path
              d="M21 3v5h-5"
            />
          </svg>
        </IconButton>
        <IconButton
          onclick={() =>
            ($userSettings.hideCancelled = !$userSettings.hideCancelled)}
          class="{$userSettings.hideCancelled
            ? 'text-gray-600'
            : 'text-primary-400'} hover:text-primary-300 shrink-0"
          title={$userSettings.hideCancelled
            ? "Uitgevallen lessen tonen"
            : "Uitgevallen lessen verbergen"}
        >
          {#if $userSettings.hideCancelled}
            <svg
              class="w-3.5 h-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
            >
              <path
                d="M9.88 9.88a3 3 0 1 0 4.24 4.24M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68M6.61 6.61A13.52 13.52 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61M2 2l20 20"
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
              <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" /><circle
                cx="12"
                cy="12"
                r="3"
              />
            </svg>
          {/if}
        </IconButton>
        <IconButton
          onclick={() => ($userSettings.weekView = showWeekView ? "off" : "on")}
          class="{showWeekView
            ? 'text-primary-400'
            : 'text-gray-500'} hover:text-primary-300 shrink-0"
          title={showWeekView ? "Naar dagweergave" : "Naar weekweergave"}
          aria-label={showWeekView ? "Naar dagweergave" : "Naar weekweergave"}
        >
          {#if showWeekView}
            <svg
              class="w-3.5 h-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <rect x="3" y="4" width="18" height="16" rx="1" /><line
                x1="3"
                y1="10"
                x2="21"
                y2="10"
              /><line x1="9" y1="10" x2="9" y2="20" /><line
                x1="15"
                y1="10"
                x2="15"
                y2="20"
              />
            </svg>
          {:else}
            <svg
              class="w-3.5 h-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <rect x="4" y="4" width="16" height="16" rx="2" /><line
                x1="4"
                y1="9"
                x2="20"
                y2="9"
              /><circle
                cx="12"
                cy="15"
                r="1.6"
                fill="currentColor"
                stroke="none"
              />
            </svg>
          {/if}
        </IconButton>
        <IconButton
          onclick={() =>
            ($userSettings.compactView = !$userSettings.compactView)}
          class="{$userSettings.compactView
            ? 'text-primary-400'
            : 'text-gray-500'} hover:text-primary-300 shrink-0"
          title={$userSettings.compactView
            ? "Normale weergave"
            : "Compacte weergave"}
          aria-label={$userSettings.compactView
            ? "Normale weergave"
            : "Compacte weergave"}
        >
          {#if $userSettings.compactView}
            <svg
              class="w-3.5 h-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
            >
              <line x1="4" y1="5" x2="20" y2="5" /><line
                x1="4"
                y1="10"
                x2="20"
                y2="10"
              /><line x1="4" y1="15" x2="20" y2="15" /><line
                x1="4"
                y1="20"
                x2="20"
                y2="20"
              />
            </svg>
          {:else}
            <svg
              class="w-3.5 h-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
            >
              <line x1="4" y1="7" x2="20" y2="7" /><line
                x1="4"
                y1="17"
                x2="20"
                y2="17"
              />
            </svg>
          {/if}
        </IconButton>
        <div class="h-4 w-px bg-surface-700 mx-0.5"></div>
        <IconButton
          onclick={() => void onUpdate()}
          class="text-primary-400 hover:text-primary-300 shrink-0 {updating
            ? 'animate-spin'
            : ''}"
          title="Bijwerken — plan deze + volgende week opnieuw"
          aria-label="Bijwerken"
        >
          <svg
            class="w-3.5 h-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="3"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path
              d="M21 3v5h-5"
            />
          </svg>
        </IconButton>
        <IconButton
          onclick={onAdd}
          aria-label="Eigen item toevoegen"
          title="Eigen item toevoegen"
          class="bg-primary-500/15! border! border-primary-500/25! text-primary-400 hover:bg-primary-500/25!"
        >
          <svg
            class="w-3.5 h-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
          >
            <path d="M12 5v14M5 12h14" />
          </svg>
        </IconButton>
        <IconButton
          onclick={onNewAppointment}
          aria-label="Nieuwe agenda-afspraak"
          title="Nieuwe agenda-afspraak"
        >
          <svg
            class="w-3.5 h-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
          >
            <rect x="3" y="5" width="18" height="16" rx="2" /><path
              d="M16 3v4M8 3v4M3 11h18M12 15v4M10 17h4"
            />
          </svg>
        </IconButton>
      </div>
    </div>

    <div
      class="flex flex-wrap items-center justify-end gap-1.5 shrink-0 max-sm:ml-auto"
    >
      <div class="flex md:hidden items-center gap-1.5">
        <IconButton
          onclick={() => void onUpdate()}
          title="Bijwerken"
          aria-label="Bijwerken"
          class="bg-primary-500/15! border! border-primary-500/25! text-primary-400 hover:bg-primary-500/25! {updating
            ? 'animate-spin'
            : ''}"
        >
          <svg
            class="w-3.5 h-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="3"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path
              d="M21 3v5h-5"
            />
          </svg>
        </IconButton>
        <IconButton
          onclick={onAdd}
          aria-label="Eigen item toevoegen"
          title="Eigen item toevoegen"
          class="bg-primary-500/15! border! border-primary-500/25! text-primary-400 hover:bg-primary-500/25!"
        >
          <svg
            class="w-3.5 h-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
          >
            <path d="M12 5v14M5 12h14" />
          </svg>
        </IconButton>
      </div>
      <IconButton
        onclick={onPrev}
        title={showWeekView ? "Vorige week" : "Vorige dag"}
        aria-label="Vorige"
      >
        <svg
          class="w-4 h-4"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="3"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="m15 18-6-6 6-6" />
        </svg>
      </IconButton>
      <Button
        variant="tonal"
        onclick={onToday}
        disabled={isOnToday}
        title="Naar vandaag"
        aria-label="Naar vandaag"
        class="px-4 h-8!"
      >
        Vandaag
      </Button>
      <IconButton
        onclick={onNext}
        title={showWeekView ? "Volgende week" : "Volgende dag"}
        aria-label="Volgende"
      >
        <svg
          class="w-4 h-4"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="3"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="m9 18 6-6-6-6" />
        </svg>
      </IconButton>
    </div>
  </div>

  <!-- Day chooser -->
  <div
    data-daybar
    class="{showWeekView
      ? 'hidden'
      : ''} mt-2 flex justify-between gap-1 overflow-x-auto no-scrollbar"
    style="touch-action: pan-y;"
  >
    {#each weekData as { date, isToday, isSelected, hasTest, hasHomework, hasPlan }}
      <button
        onclick={() => onNavigateDate(new Date(date))}
        class="flex-1 flex flex-col items-center py-1.5 px-0.5 rounded-m3-sm transition-all border min-w-[38px] relative {isSelected
          ? 'bg-primary-500 border-primary-400 text-on-fill shadow-md shadow-primary-500/25'
          : 'bg-surface-800/60 border-white/5 text-gray-400 hover:bg-surface-700 hover:text-gray-200'}"
      >
        <span class="text-label-small opacity-60">
          {date.toLocaleDateString("nl-NL", { weekday: "short" }).slice(0, 2)}
        </span>
        <span class="text-title-small leading-none">{date.getDate()}</span>
        <div class="flex gap-0.5 mt-0.5 h-1">
          {#if hasTest}
            <div class="w-1 h-1 rounded-full bg-red-500"></div>
          {:else if hasHomework}
            <div class="w-1 h-1 rounded-full bg-primary-400"></div>
          {/if}
          {#if hasPlan}
            <div class="w-1 h-1 rounded-full bg-emerald-400"></div>
          {:else if isToday && !isSelected && !hasTest && !hasHomework}
            <div
              class="w-1 h-1 rounded-full bg-primary-500 animate-pulse"
            ></div>
          {/if}
        </div>
      </button>
    {/each}
  </div>

  <!-- Plan freshness -->
  <div
    class="mt-1.5 flex items-center gap-1.5 text-label-small {planIsStale
      ? 'text-amber-400/80'
      : 'text-gray-600'}"
    title={planIsStale
      ? "De planning is meer dan 24 uur geleden bijgewerkt."
      : lastPlanLabel}
  >
    <svg
      class="w-3 h-3 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
    </svg>
    <span class="truncate">{lastPlanLabel}</span>
  </div>

  <!-- Plan automation + export -->
  <div class="mt-2 flex flex-wrap items-center gap-1.5">
    {#if automationLevel !== "handmatig"}
      <Button
        variant="tonal"
        onclick={onGenerateProposals}
        disabled={proposalsBusy}
        class="h-8! text-label-medium"
      >
        {proposalsBusy ? "Bezig…" : "✦ Slim voorstel"}
      </Button>
    {/if}
    {#if automationLevel === "automatisch"}
      <Button
        variant="tonal"
        onclick={onApplyAutomation}
        disabled={autoBusy}
        class="h-8! text-label-medium"
      >
        {autoBusy ? "Bezig…" : "Pas automatisering toe"}
      </Button>
    {/if}
    <Button
      variant="text"
      onclick={onExportIcs}
      class="h-8! text-label-medium text-gray-300"
    >
      Exporteer .ics
    </Button>
    {#if automationNote}
      <span class="text-label-small text-primary-300 truncate">
        {automationNote}
      </span>
    {/if}
  </div>
</header>

<style>
  .no-scrollbar::-webkit-scrollbar {
    display: none;
  }
  .no-scrollbar {
    -ms-overflow-style: none;
    scrollbar-width: none;
  }
</style>
