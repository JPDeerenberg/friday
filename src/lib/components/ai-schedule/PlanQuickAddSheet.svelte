<script lang="ts">
  import { X } from "@lucide/svelte";
  import Button from "#lib/components/Button.svelte";
  import Chip from "#lib/components/Chip.svelte";
  import { localIsoNoTz, parseLocalDate } from "#lib/local-date.ts";
  import {
    wallNow,
    type PlanLesson,
    type ScheduleSettings,
  } from "#lib/web-planner.ts";
  import type { AiScheduleItem } from "#lib/ai-schedule-types.ts";
  import {
    DEFAULT_QUICK_ADD_DURATION,
    QUICK_ADD_DURATIONS,
    QUICK_ADD_TYPES,
    autoQuickAddTitle,
    buildQuickAddItem,
    computeQuickAddStartChoices,
    quickAddDailyCapHint,
    type QuickAddKind,
  } from "#lib/plan-quickadd.ts";

  let {
    open = $bindable(false),
    day = "",
    preferredStart = null,
    preferredDuration = null,
    lessons = [],
    items = [],
    settings,
    cutoffTime = "21:00",
    subjects = [],
    onCreate,
  }: {
    open: boolean;
    day: string;
    preferredStart?: string | null;
    preferredDuration?: number | null;
    lessons: PlanLesson[];
    items: AiScheduleItem[];
    settings: ScheduleSettings;
    cutoffTime?: string | null;
    subjects: string[];
    onCreate: (item: AiScheduleItem) => Promise<void>;
  } = $props();

  let kind = $state<QuickAddKind>("study");
  let selectedSubject = $state<string | null>(null);
  let duration = $state<number>(DEFAULT_QUICK_ADD_DURATION);
  let selectedStart = $state<string | null>(null);
  let title = $state("");
  let titleEdited = $state(false);
  let location = $state("");
  let saving = $state(false);
  let error = $state<string | null>(null);
  let nowMs = $state(0);
  let initKey = "";

  const dayLabel = $derived.by(() => {
    try {
      return parseLocalDate(day).toLocaleDateString("nl-NL", {
        weekday: "long",
        day: "numeric",
        month: "long",
      });
    } catch {
      return day;
    }
  });

  const startChoices = $derived(
    open
      ? computeQuickAddStartChoices({
          day,
          lessons,
          existingItems: items,
          settings,
          durationMinutes: duration,
          cutoffTime,
          nowMs,
          preferredStart,
        })
      : [],
  );

  const selectedChoice = $derived(
    startChoices.find((c) => c.startIso === selectedStart) ??
      startChoices[0] ??
      null,
  );

  const suggestedTitle = $derived(autoQuickAddTitle(kind, selectedSubject));
  const capHint = $derived(
    open
      ? quickAddDailyCapHint({
          day,
          existingItems: items,
          durationMinutes: duration,
          settings,
          kind,
        })
      : null,
  );

  $effect(() => {
    if (!open) {
      initKey = "";
      return;
    }
    const key = `${day}|${preferredStart ?? ""}|${preferredDuration ?? ""}`;
    if (initKey === key) return;
    initKey = key;
    kind = "study";
    selectedSubject = null;
    duration = preferredDuration ?? DEFAULT_QUICK_ADD_DURATION;
    selectedStart = null;
    titleEdited = false;
    title = autoQuickAddTitle("study", null);
    location = "";
    error = null;
    nowMs = wallNow();
  });

  $effect(() => {
    if (!open) return;
    if (startChoices.length === 0) {
      if (selectedStart !== null) selectedStart = null;
      return;
    }
    if (
      selectedStart &&
      startChoices.some((c) => c.startIso === selectedStart)
    ) {
      return;
    }
    const preferred = preferredStart
      ? startChoices.find(
          (c) =>
            c.startLabel === preferredStart ||
            c.startIso === preferredStart ||
            c.startIso.slice(0, 16) === preferredStart.slice(0, 16),
        )
      : null;
    selectedStart = preferred?.startIso ?? startChoices[0].startIso;
  });

  $effect(() => {
    if (!open) return;
    if (!titleEdited) title = suggestedTitle;
  });

  function pickSubject(subject: string) {
    selectedSubject = selectedSubject === subject ? null : subject;
  }

  function cycleDuration(delta: number) {
    duration = Math.max(5, Math.min(240, duration + delta));
  }

  async function submit() {
    if (saving) return;
    const choice = selectedChoice;
    if (!choice) {
      error = "Geen vrije tijd beschikbaar op deze dag.";
      return;
    }
    if (!title.trim()) {
      error = "Titel is verplicht.";
      return;
    }
    error = null;
    saving = true;
    try {
      const item = buildQuickAddItem({
        kind,
        subject: selectedSubject,
        title: title.trim(),
        location: location.trim() || null,
        startIso: choice.startIso,
        durationMinutes: duration,
        nowIso: localIsoNoTz(new Date()),
      });
      await onCreate(item);
      open = false;
    } catch (e) {
      error = String(e);
    } finally {
      saving = false;
    }
  }
</script>

{#if open}
  <div
    class="fixed inset-0 z-50 flex items-end md:items-center justify-center p-0 md:p-4"
  >
    <button
      type="button"
      class="absolute inset-0 bg-black/70 backdrop-blur-sm cursor-default"
      onclick={() => (open = false)}
      aria-label="Sluiten"
    ></button>
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Snel inplannen"
      class="glass border border-surface-700/40 rounded-t-m3-xl md:rounded-m3-xl w-full md:max-w-lg shadow-2xl relative flex flex-col max-h-[92dvh] pb-[env(safe-area-inset-bottom)]"
    >
      <div
        class="flex items-center justify-between px-5 py-4 border-b border-surface-800 shrink-0"
      >
        <div class="min-w-0">
          <h2 class="text-title-large text-gray-100">Snel inplannen</h2>
          <p class="text-label-small text-gray-500 capitalize truncate">
            {dayLabel}
          </p>
        </div>
        <button
          type="button"
          onclick={() => (open = false)}
          aria-label="Sluiten"
          class="w-8 h-8 rounded-full bg-surface-800 hover:bg-surface-700 text-gray-400 flex items-center justify-center shrink-0"
        >
          <X size={16} />
        </button>
      </div>

      <div class="flex-1 overflow-y-auto p-5 space-y-5 custom-scrollbar">
        {#if error}
          <div
            class="p-3 rounded-m3-sm bg-red-500/10 border border-red-500/20 text-red-300 text-body-small"
          >
            {error}
          </div>
        {/if}

        <!-- 1. Type chips -->
        <div class="space-y-2">
          <p class="text-label-medium text-gray-500">Type</p>
          <div class="flex flex-wrap gap-2">
            {#each QUICK_ADD_TYPES as type (type.id)}
              <Chip
                variant="filter"
                selected={kind === type.id}
                onclick={() => (kind = type.id)}
              >
                {type.label}
              </Chip>
            {/each}
          </div>
        </div>

        <!-- 2. Subject chips -->
        <div class="space-y-2">
          <p class="text-label-medium text-gray-500">Vak</p>
          {#if subjects.length > 0}
            <div class="flex flex-wrap gap-2">
              {#each subjects as subject (subject)}
                <Chip
                  variant="filter"
                  selected={selectedSubject === subject}
                  onclick={() => pickSubject(subject)}
                >
                  {subject}
                </Chip>
              {/each}
            </div>
          {:else}
            <p class="text-label-small text-gray-600">
              Nog geen vakken in de agenda.
            </p>
          {/if}
        </div>

        <!-- 3. Duration chips + stepper -->
        <div class="space-y-2">
          <p class="text-label-medium text-gray-500">Duur</p>
          <div class="flex flex-wrap items-center gap-2">
            {#each QUICK_ADD_DURATIONS as minutes (minutes)}
              <Chip
                variant="filter"
                selected={duration === minutes}
                onclick={() => (duration = minutes)}
              >
                {minutes} min
              </Chip>
            {/each}
          </div>
          <div class="flex items-center gap-2 pt-0.5">
            <button
              type="button"
              onclick={() => cycleDuration(-5)}
              aria-label="5 minuten korter"
              class="w-9 h-9 rounded-full bg-surface-800 border border-white/10 text-gray-200 hover:bg-surface-700 flex items-center justify-center text-title-medium"
            >
              −
            </button>
            <span
              class="text-title-small text-white tabular-nums min-w-[76px] text-center"
            >
              {duration} min
            </span>
            <button
              type="button"
              onclick={() => cycleDuration(5)}
              aria-label="5 minuten langer"
              class="w-9 h-9 rounded-full bg-surface-800 border border-white/10 text-gray-200 hover:bg-surface-700 flex items-center justify-center text-title-medium"
            >
              +
            </button>
          </div>
        </div>

        <!-- 4. Start-time chips from computeFreeSlots -->
        <div class="space-y-2">
          <p class="text-label-medium text-gray-500">Starttijd</p>
          {#if startChoices.length > 0}
            <div class="flex flex-wrap gap-2">
              {#each startChoices as choice (choice.startIso)}
                <Chip
                  variant="filter"
                  selected={selectedChoice?.startIso === choice.startIso}
                  onclick={() => (selectedStart = choice.startIso)}
                  aria-label="Start {choice.startLabel}, eind {choice.endLabel}"
                >
                  {choice.startLabel}
                </Chip>
              {/each}
            </div>
            {#if selectedChoice}
              <p class="text-label-small text-gray-500">
                {selectedChoice.startLabel}–{selectedChoice.endLabel}
              </p>
            {/if}
          {:else}
            <div
              class="p-3 rounded-m3-sm bg-amber-500/10 border border-amber-500/20 text-amber-200 text-body-small"
            >
              Geen vrije tijd op deze dag. Kies een kortere duur of een andere
              dag.
            </div>
          {/if}
        </div>

        <!-- Editable auto-filled title -->
        <div class="space-y-2">
          <label for="quickAddTitle" class="text-label-medium text-gray-500">
            Titel
          </label>
          <input
            id="quickAddTitle"
            type="text"
            bind:value={title}
            oninput={() => (titleEdited = true)}
            class="w-full px-3 py-2.5 rounded-m3-xs bg-surface-800 border border-surface-700 text-white focus:outline-none focus:border-primary-500"
            placeholder="Bijv. Leren: Wiskunde"
          />
        </div>

        <div class="space-y-2">
          <label for="quickAddLocation" class="text-label-medium text-gray-500">
            Lokaal / ruimte (optioneel)
          </label>
          <input
            id="quickAddLocation"
            type="text"
            bind:value={location}
            class="w-full px-3 py-2.5 rounded-m3-xs bg-surface-800 border border-surface-700 text-white focus:outline-none focus:border-primary-500"
            placeholder="bv. B2.14 of thuis"
          />
        </div>

        {#if capHint}
          <p class="text-label-small text-amber-300/90">{capHint}</p>
        {/if}
      </div>

      <div
        class="shrink-0 border-t border-surface-800 px-5 py-4 bg-surface-900 flex gap-3"
      >
        <Button
          variant="tonal"
          onclick={() => (open = false)}
          class="flex-1 h-12!"
        >
          Annuleren
        </Button>
        <Button
          variant="filled"
          onclick={submit}
          disabled={saving || !selectedChoice || !title.trim()}
          class="flex-[1.5] h-12! text-title-small"
        >
          {saving ? "Bezig…" : "Inplannen"}
        </Button>
      </div>
    </div>
  </div>
{/if}
