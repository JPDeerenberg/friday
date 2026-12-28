<script lang="ts">
  import { X } from "@lucide/svelte";
  import Button from "#lib/components/Button.svelte";
  import Chip from "#lib/components/Chip.svelte";
  import {
    addDays,
    localDateKey,
    localIsoNoTz,
    parseLocalDate,
  } from "#lib/local-date.ts";
  import {
    wallNow,
    type PlanLesson,
    type ScheduleSettings,
  } from "#lib/web-planner.ts";
  import type { AiScheduleItem } from "#lib/ai-schedule-types.ts";
  import {
    QUICK_ADD_DURATIONS,
    QUICK_ADD_TYPES,
    autoQuickAddTitle,
    quickAddTypeDef,
    type QuickAddKind,
  } from "#lib/plan-quickadd.ts";
  import {
    blockDurationMinutes,
    copyItemToDay,
    describeConflicts,
    detectPlanConflicts,
    findNextFreeMoment,
    labelHm,
    parseWallIso,
    resizeItemToDuration,
    wallDayKey,
    type DraggedTimes,
  } from "#lib/ai-schedule-edit.ts";

  let {
    open = $bindable(false),
    item = null,
    lessons = [],
    items = [],
    settings,
    cutoffTime = "21:00",
    subjects = [],
    onSave,
    onComplete,
    onDelete,
    onCopy,
  }: {
    open: boolean;
    item: AiScheduleItem | null;
    lessons: PlanLesson[];
    items: AiScheduleItem[];
    settings: ScheduleSettings;
    cutoffTime?: string | null;
    subjects: string[];
    onSave: (item: AiScheduleItem) => Promise<void>;
    onComplete: (item: AiScheduleItem) => Promise<void> | void;
    onDelete: (item: AiScheduleItem) => Promise<void> | void;
    onCopy: (copy: AiScheduleItem) => Promise<void>;
  } = $props();

  function kindForItem(i: AiScheduleItem): QuickAddKind {
    if (i.item_type === "assignment_work" || i.item_type === "homework_review")
      return "homework";
    if (i.item_type === "break") return "break";
    if (i.item_type === "study_block")
      return i.title.trim().toLowerCase().startsWith("toets leren")
        ? "test_study"
        : "study";
    if (i.item_type === "custom")
      return i.title.trim().toLowerCase().startsWith("game") ? "game" : "other";
    return "other";
  }

  let title = $state("");
  let description = $state("");
  let location = $state("");
  let kind = $state<QuickAddKind>("study");
  let initialKind = $state<QuickAddKind>("study");
  let selectedSubject = $state<string | null>(null);
  let duration = $state(45);
  let startLocal = $state("");
  let urgency = $state(3);
  let saving = $state(false);
  let error = $state<string | null>(null);
  let initKey = "";
  let copyDay = $state("");
  let copyPending = $state<{
    copy: AiScheduleItem;
    fix: DraggedTimes | null;
    message: string;
  } | null>(null);
  let copyError = $state<string | null>(null);

  const kindChanged = $derived(kind !== initialKind);
  const subjectOptions = $derived.by(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const s of [...subjects, item?.related_subject ?? ""]) {
      const name = s.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(name);
    }
    return out;
  });

  const normalizedStart = $derived.by(() => {
    const v = startLocal.trim().replace(" ", "T");
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return `${v}:00`;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v)) return v.slice(0, 19);
    return v;
  });

  const previewTimes = $derived.by((): DraggedTimes | null => {
    if (!item) return null;
    if (parseWallIso(normalizedStart) == null) return null;
    const day = wallDayKey(normalizedStart);
    if (!day) return null;
    return resizeItemToDuration(
      { ...item, start: normalizedStart },
      day,
      duration,
    );
  });

  const plannable = $derived(
    !!item &&
      item.item_type !== "free_time" &&
      item.item_type !== "sleep" &&
      item.status !== "completed" &&
      item.status !== "dismissed",
  );

  const previewConflicts = $derived(
    item && plannable && previewTimes
      ? detectPlanConflicts(
          { id: item.id, start: previewTimes.start, end: previewTimes.end },
          lessons,
          items,
        )
      : [],
  );

  const conflictFix = $derived.by((): DraggedTimes | null => {
    if (!item || previewConflicts.length === 0 || !previewTimes) return null;
    return findNextFreeMoment({
      item: {
        ...item,
        start: previewTimes.start,
        end: previewTimes.end,
        estimated_minutes: duration,
      },
      earliestStart: previewTimes.start,
      lessons,
      items,
      settings,
      cutoffTime,
      nowMs: wallNow(),
      searchDays: 7,
    });
  });

  const rescheduleTimes = $derived.by((): DraggedTimes | null => {
    if (!item || !plannable) return null;
    const base = previewTimes ?? { start: item.start, end: item.end };
    return findNextFreeMoment({
      item: { ...item, start: base.start, end: base.end },
      earliestStart: base.end,
      lessons,
      items,
      settings,
      cutoffTime,
      nowMs: wallNow(),
      searchDays: 14,
    });
  });

  function rescheduleLabel(times: DraggedTimes): string {
    const day = wallDayKey(times.start);
    if (!day) return `${labelHm(times.start)}–${labelHm(times.end)}`;
    try {
      const d = parseLocalDate(day);
      const dayLabel = d.toLocaleDateString("nl-NL", {
        weekday: "short",
        day: "numeric",
        month: "short",
      });
      return `${dayLabel} ${labelHm(times.start)}–${labelHm(times.end)}`;
    } catch {
      return `${day} ${labelHm(times.start)}–${labelHm(times.end)}`;
    }
  }

  $effect(() => {
    if (!open) {
      initKey = "";
      copyPending = null;
      copyError = null;
      return;
    }
    if (!item) return;
    const key = `${item.id}|${item.updated_at}`;
    if (initKey === key) return;
    initKey = key;
    title = item.title;
    description = item.description ?? "";
    location = item.location ?? "";
    initialKind = kindForItem(item);
    kind = initialKind;
    selectedSubject = item.related_subject ?? null;
    duration = blockDurationMinutes(item);
    startLocal = item.start.slice(0, 16);
    urgency = item.urgency;
    error = null;
    copyPending = null;
    copyError = null;
    copyDay = localDateKey(addDays(new Date(), 1));
  });

  function pickSubject(subject: string) {
    selectedSubject = selectedSubject === subject ? null : subject;
  }

  function cycleDuration(delta: number) {
    duration = Math.max(5, Math.min(1440, duration + delta));
  }

  async function saveWithTimes(startIso: string, endIso: string) {
    if (!item) return;
    if (!title.trim()) {
      error = "Titel is verplicht.";
      return;
    }
    saving = true;
    error = null;
    try {
      const itemType = kindChanged
        ? quickAddTypeDef(kind).itemType
        : item.item_type;
      const updated: AiScheduleItem = {
        ...item,
        title: title.trim() || autoQuickAddTitle(kind, selectedSubject),
        description: description.trim() || null,
        location: location.trim() || null,
        item_type: itemType,
        start: startIso,
        end: endIso,
        urgency,
        related_subject: selectedSubject,
        estimated_minutes: duration,
        duration_source: "user_entered",
        updated_at: localIsoNoTz(new Date()),
      };
      await onSave(updated);
      open = false;
    } catch (e) {
      error = String(e);
    } finally {
      saving = false;
    }
  }

  async function handleSave() {
    if (!item || saving) return;
    if (parseWallIso(normalizedStart) == null) {
      error = "Ongeldige starttijd.";
      return;
    }
    const times = previewTimes;
    if (!times) {
      error = "Ongeldige starttijd.";
      return;
    }
    if (plannable && previewConflicts.length > 0) {
      error = describeConflicts(previewConflicts);
      return;
    }
    await saveWithTimes(times.start, times.end);
  }

  async function applyFix() {
    if (!item || !conflictFix || saving) return;
    await saveWithTimes(conflictFix.start, conflictFix.end);
  }

  async function applyReschedule() {
    if (!item || !rescheduleTimes || saving) return;
    await saveWithTimes(rescheduleTimes.start, rescheduleTimes.end);
  }

  async function handleReopen() {
    if (!item || saving) return;
    saving = true;
    try {
      await onSave({
        ...item,
        status: "planned",
        completed_at: null,
        updated_at: localIsoNoTz(new Date()),
      });
      open = false;
    } catch (e) {
      error = String(e);
    } finally {
      saving = false;
    }
  }

  async function doCopy(copy: AiScheduleItem) {
    saving = true;
    copyError = null;
    try {
      await onCopy(copy);
      open = false;
    } catch (e) {
      copyError = String(e);
    } finally {
      saving = false;
    }
  }

  async function handleCopy() {
    if (!item || saving) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(copyDay)) {
      copyError = "Kies een geldige dag.";
      return;
    }
    copyPending = null;
    copyError = null;
    const copy = copyItemToDay(item, copyDay, localIsoNoTz(new Date()));
    const conflicts = detectPlanConflicts(
      { start: copy.start, end: copy.end },
      lessons,
      items,
    );
    if (conflicts.length > 0) {
      const fix = findNextFreeMoment({
        item: { ...copy, id: "" },
        earliestStart: copy.start,
        lessons,
        items,
        settings,
        cutoffTime,
        nowMs: wallNow(),
        searchDays: 7,
      });
      copyPending = {
        copy,
        fix,
        message: describeConflicts(conflicts),
      };
      return;
    }
    await doCopy(copy);
  }

  async function handleComplete() {
    if (!item || saving) return;
    saving = true;
    try {
      await onComplete(item);
      open = false;
    } catch (e) {
      error = String(e);
    } finally {
      saving = false;
    }
  }

  async function handleDelete() {
    if (!item || saving) return;
    saving = true;
    try {
      await onDelete(item);
      open = false;
    } catch (e) {
      error = String(e);
    } finally {
      saving = false;
    }
  }
</script>

{#if open && item}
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
      aria-label="Planitem bewerken"
      class="glass border border-surface-700/40 rounded-t-m3-xl md:rounded-m3-xl w-full md:max-w-lg shadow-2xl relative flex flex-col max-h-[92dvh] pb-[env(safe-area-inset-bottom)]"
    >
      <div
        class="flex items-center justify-between px-5 py-4 border-b border-surface-800 shrink-0"
      >
        <div class="min-w-0">
          <h2 class="text-title-large text-gray-100 truncate">Blok bewerken</h2>
          <p class="text-label-small text-gray-500 truncate">
            {previewTimes
              ? `${labelHm(previewTimes.start)}–${labelHm(previewTimes.end)}`
              : item.start}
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

      <div class="flex-1 overflow-y-auto p-5 space-y-4 custom-scrollbar">
        {#if error}
          <div
            class="p-3 rounded-m3-sm bg-red-500/10 border border-red-500/20 text-red-300 text-body-small"
          >
            {error}
          </div>
        {/if}

        <div class="space-y-2">
          <label for="planItemTitle" class="text-label-medium text-gray-500">
            Titel
          </label>
          <input
            id="planItemTitle"
            type="text"
            bind:value={title}
            class="w-full px-3 py-2.5 rounded-m3-xs bg-surface-800 border border-surface-700 text-white focus:outline-none focus:border-primary-500"
          />
        </div>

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

        <div class="space-y-2">
          <p class="text-label-medium text-gray-500">Vak</p>
          {#if subjectOptions.length > 0}
            <div class="flex flex-wrap gap-2">
              {#each subjectOptions as subject (subject)}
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
            <p class="text-label-small text-gray-600">Geen vakken bekend.</p>
          {/if}
          <input
            type="text"
            value={selectedSubject ?? ""}
            oninput={(e) =>
              (selectedSubject = e.currentTarget.value.trim()
                ? e.currentTarget.value
                : null)}
            placeholder="Of typ een vak…"
            aria-label="Vak"
            class="w-full px-3 py-2 rounded-m3-xs bg-surface-800 border border-surface-700 text-white text-body-small focus:outline-none focus:border-primary-500"
          />
        </div>

        <div class="space-y-2">
          <label for="planItemLocation" class="text-label-medium text-gray-500">
            Lokaal / ruimte
          </label>
          <input
            id="planItemLocation"
            type="text"
            bind:value={location}
            placeholder="bv. B2.14 of thuis"
            class="w-full px-3 py-2.5 rounded-m3-xs bg-surface-800 border border-surface-700 text-white focus:outline-none focus:border-primary-500"
          />
        </div>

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

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div class="space-y-2">
            <label for="planItemStart" class="text-label-medium text-gray-500">
              Start
            </label>
            <input
              id="planItemStart"
              type="datetime-local"
              bind:value={startLocal}
              class="w-full px-3 py-2.5 rounded-m3-xs bg-surface-800 border border-surface-700 text-white focus:outline-none focus:border-primary-500"
            />
          </div>
          <div class="space-y-2">
            <label
              for="planItemUrgency"
              class="text-label-medium text-gray-500"
            >
              Urgentie: {urgency}
            </label>
            <input
              id="planItemUrgency"
              type="range"
              min="1"
              max="5"
              step="1"
              bind:value={urgency}
              class="w-full h-2 mt-4 bg-surface-800 rounded-full appearance-none cursor-pointer accent-primary-500"
            />
          </div>
        </div>

        {#if plannable && rescheduleTimes}
          <Button
            variant="tonal"
            size="sm"
            onclick={applyReschedule}
            disabled={saving}
            class="w-full h-10! text-label-medium"
          >
            Verplaats naar {rescheduleLabel(rescheduleTimes)}
          </Button>
        {/if}

        {#if plannable && previewConflicts.length > 0}
          <div
            class="p-3 rounded-m3-sm bg-red-500/10 border border-red-500/30 space-y-2"
            role="alert"
          >
            <p class="text-body-small text-red-300">
              {describeConflicts(previewConflicts)}
            </p>
            {#if conflictFix}
              <Button
                variant="tonal"
                size="sm"
                onclick={applyFix}
                disabled={saving}
                class="h-9! text-label-medium"
              >
                Schuif naar eerstvolgende vrije moment ({labelHm(
                  conflictFix.start,
                )}–{labelHm(conflictFix.end)})
              </Button>
            {:else}
              <p class="text-label-small text-gray-500">
                Geen vrije tijd gevonden — pas de tijd of duur aan.
              </p>
            {/if}
          </div>
        {/if}

        <div class="space-y-2">
          <label for="planItemDesc" class="text-label-medium text-gray-500">
            Huiswerk / notitie
          </label>
          <textarea
            id="planItemDesc"
            bind:value={description}
            rows="2"
            class="w-full px-3 py-2.5 rounded-m3-xs bg-surface-800 border border-surface-700 text-white focus:outline-none focus:border-primary-500"
            placeholder="Optioneel"></textarea>
        </div>

        <!-- Kopieer naar andere dag -->
        <div
          class="rounded-m3-md border border-white/10 bg-surface-900/60 p-3 space-y-2"
        >
          <p class="text-label-medium text-gray-300">Kopieer naar andere dag</p>
          <div class="flex items-center gap-2">
            <input
              type="date"
              bind:value={copyDay}
              aria-label="Doeldag voor kopie"
              class="flex-1 px-3 py-2 rounded-m3-xs bg-surface-800 border border-surface-700 text-white focus:outline-none focus:border-primary-500"
            />
            <Button
              variant="outlined"
              size="sm"
              onclick={handleCopy}
              disabled={saving}
              class="h-9! shrink-0"
            >
              Kopieer
            </Button>
          </div>
          {#if copyPending}
            <div
              class="p-2.5 rounded-m3-sm bg-amber-500/10 border border-amber-500/25 space-y-2"
            >
              <p class="text-label-small text-amber-200">
                {copyPending.message}
              </p>
              {#if copyPending.fix}
                <Button
                  variant="tonal"
                  size="sm"
                  onclick={() =>
                    doCopy({
                      ...copyPending!.copy,
                      start: copyPending!.fix!.start,
                      end: copyPending!.fix!.end,
                    })}
                  disabled={saving}
                  class="h-9! text-label-medium"
                >
                  Schuif naar eerstvolgende vrije moment ({labelHm(
                    copyPending.fix.start,
                  )}–{labelHm(copyPending.fix.end)})
                </Button>
              {:else}
                <p class="text-label-small text-gray-500">
                  Geen vrije tijd op die dag gevonden.
                </p>
              {/if}
            </div>
          {/if}
          {#if copyError}
            <p class="text-label-small text-red-300">{copyError}</p>
          {/if}
        </div>
      </div>

      <div
        class="shrink-0 border-t border-surface-800 px-5 py-4 bg-surface-900 space-y-3"
      >
        <div class="flex gap-2">
          {#if item.status !== "completed"}
            <Button
              variant="tonal"
              size="sm"
              onclick={handleComplete}
              disabled={saving}
              class="flex-1 h-10! text-label-medium"
            >
              ✓ Klaar
            </Button>
          {:else}
            <Button
              variant="tonal"
              size="sm"
              onclick={handleReopen}
              disabled={saving}
              class="flex-1 h-10! text-label-medium"
            >
              Heropenen
            </Button>
          {/if}
          <Button
            variant="tonal"
            size="sm"
            onclick={handleDelete}
            disabled={saving}
            class="flex-1 h-10! text-label-medium !text-red-300"
          >
            Verwijderen
          </Button>
        </div>
        <Button
          variant="filled"
          onclick={handleSave}
          disabled={saving || !title.trim()}
          class="w-full h-12! text-title-small"
        >
          {saving ? "Bezig…" : "Opslaan"}
        </Button>
      </div>
    </div>
  </div>
{/if}
