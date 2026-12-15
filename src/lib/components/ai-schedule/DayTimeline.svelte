<script lang="ts">
  import { Moon } from "@lucide/svelte";
  import { fly } from "svelte/transition";
  import { formatTime } from "#lib/format.ts";
  import { displayTeacherName } from "#lib/teachers.ts";
  import { userSettings } from "#lib/stores.ts";
  import { localDateKey, localIsoNoTz } from "#lib/local-date.ts";
  import type { AiScheduleItem, PlanDayEntry } from "#lib/ai-schedule-types.ts";
  import type { Absence, CalendarEvent } from "#lib/types.ts";
  import type { PlanLesson } from "#lib/web-planner.ts";
  import {
    blockDurationMinutes,
    computeDraggedTimes,
    describeConflicts,
    detectPlanConflicts,
    labelHm,
    snapMinutes,
    type PlanConflict,
  } from "#lib/ai-schedule-edit.ts";
  import {
    preferredDurationForGap,
    type DayFreeGap,
  } from "#lib/plan-quickadd.ts";

  let {
    date,
    now,
    dateKey,
    merged = [],
    gaps = [],
    planLessons = [],
    allItems = [],
    compactView = false,
    onAdd,
    onOpenLesson,
    onOpenItem,
    onComplete,
    onDismiss,
    onDelete,
    onApplyTimes,
    onConflict,
  }: {
    date: Date;
    now: Date;
    dateKey: string;
    merged: PlanDayEntry[];
    gaps: DayFreeGap[];
    planLessons: PlanLesson[];
    allItems: AiScheduleItem[];
    compactView?: boolean;
    onAdd: (
      dayKey: string,
      preferredStart?: string,
      preferredDuration?: number,
    ) => void;
    onOpenLesson: (event: CalendarEvent) => void;
    onOpenItem: (item: AiScheduleItem) => void;
    onComplete: (id: string) => void;
    onDismiss: (id: string) => void;
    onDelete: (id: string) => void;
    onApplyTimes: (
      item: AiScheduleItem,
      startIso: string,
      endIso: string,
    ) => Promise<void>;
    onConflict: (payload: {
      item: AiScheduleItem;
      startIso: string;
      endIso: string;
      conflicts: PlanConflict[];
    }) => void;
  } = $props();

  type TimelineRow =
    | { kind: "lesson"; key: string; sortKey: string; event: CalendarEvent }
    | { kind: "ai"; key: string; sortKey: string; item: AiScheduleItem }
    | {
        kind: "break";
        key: string;
        sortKey: string;
        minutes: number;
        start: string;
      }
    | { kind: "gap"; key: string; sortKey: string; gap: DayFreeGap }
    | { kind: "now"; key: string; sortKey: string };

  const timelineRows = $derived.by((): TimelineRow[] => {
    const rows: TimelineRow[] = [];
    for (const entry of merged) {
      if (entry.kind === "lesson") {
        const sortKey = entry.event.Start ?? "";
        rows.push({
          kind: "lesson",
          key: `lesson-${entry.event.Id ?? sortKey}`,
          sortKey,
          event: entry.event,
        });
      } else if (entry.kind === "ai") {
        rows.push({
          kind: "ai",
          key: `ai-${entry.item.id}`,
          sortKey: entry.item.start,
          item: entry.item,
        });
      } else {
        rows.push({
          kind: "break",
          key: `break-${entry.start}-${entry.minutes}`,
          sortKey: entry.start,
          minutes: entry.minutes,
          start: entry.start,
        });
      }
    }
    for (const gap of gaps) {
      rows.push({
        kind: "gap",
        key: `gap-${gap.startIso}`,
        sortKey: gap.startIso,
        gap,
      });
    }
    rows.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
    const isToday = dateKey === localDateKey(now);
    if (!isToday) return rows;
    const nowIso = localIsoNoTz(now);
    const withNow: TimelineRow[] = [];
    let inserted = false;
    for (const row of rows) {
      if (!inserted && row.sortKey > nowIso) {
        withNow.push({ kind: "now", key: "now", sortKey: nowIso });
        inserted = true;
      }
      withNow.push(row);
    }
    if (!inserted) withNow.push({ kind: "now", key: "now", sortKey: nowIso });
    return withNow;
  });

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
  function absenceDetail(a: Absence): string {
    const from = a.Start ? formatTime(a.Start) : "";
    const to = a.Eind ? formatTime(a.Eind) : "";
    const range =
      from && to
        ? `${from}–${to}`
        : from || a.Lesuur
          ? `lesuur ${a.Lesuur}`
          : "";
    return [range, a.Omschrijving].filter(Boolean).join(" · ");
  }
  function lesuurLabel(e: CalendarEvent): string {
    const lv = e.LesuurVan ?? null,
      lt = e.LesuurTotMet ?? null;
    if (lv && lt && lv !== lt) return `${lv}–${lt}`;
    if (lv) return `${lv}`;
    return "—";
  }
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

  interface DragState {
    itemId: string;
    item: AiScheduleItem;
    mode: "move" | "resize";
    pointerId: number;
    startY: number;
    moved: boolean;
    deltaMin: number;
    startIso: string;
    endIso: string;
  }
  let drag = $state<DragState | null>(null);

  const dragConflicts = $derived.by((): PlanConflict[] => {
    if (!drag || !drag.moved) return [];
    return detectPlanConflicts(
      { id: drag.itemId, start: drag.startIso, end: drag.endIso },
      planLessons,
      allItems,
    );
  });

  function startDrag(
    e: PointerEvent,
    item: AiScheduleItem,
    mode: "move" | "resize",
  ) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (
      mode === "move" &&
      target?.closest(
        "button, a, input, textarea, select, [data-resize-handle]",
      )
    ) {
      return;
    }
    if (mode === "resize" && target?.closest("[data-resize-handle]") == null) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement | null;
    try {
      el?.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    drag = {
      itemId: item.id,
      item,
      mode,
      pointerId: e.pointerId,
      startY: e.clientY,
      moved: false,
      deltaMin: 0,
      startIso: item.start,
      endIso: item.end,
    };
  }

  function onDragMove(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.abs(dy) < 4) return;
    e.preventDefault();
    const delta = snapMinutes(dy, 5);
    const times = computeDraggedTimes(drag.item, dateKey, delta, drag.mode);
    drag = {
      ...drag,
      moved: true,
      deltaMin: delta,
      startIso: times.start,
      endIso: times.end,
    };
  }

  function onDragEnd(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const state = drag;
    drag = null;
    try {
      (e.currentTarget as HTMLElement | null)?.releasePointerCapture?.(
        e.pointerId,
      );
    } catch {
      /* ignore */
    }
    if (!state.moved) {
      if (state.mode === "move") onOpenItem(state.item);
      return;
    }
    if (
      state.startIso === state.item.start &&
      state.endIso === state.item.end
    ) {
      return;
    }
    const conflicts = detectPlanConflicts(
      { id: state.itemId, start: state.startIso, end: state.endIso },
      planLessons,
      allItems,
    );
    if (conflicts.length > 0) {
      onConflict({
        item: state.item,
        startIso: state.startIso,
        endIso: state.endIso,
        conflicts,
      });
      return;
    }
    void onApplyTimes(state.item, state.startIso, state.endIso);
  }

  function cancelDrag() {
    drag = null;
  }

  function onCardKeydown(e: KeyboardEvent, item: AiScheduleItem) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onOpenItem(item);
    }
  }
</script>

<div class="space-y-2 md:space-y-3">
  <div class="flex items-center justify-between gap-2 px-1">
    <div class="min-w-0">
      <p class="text-label-small text-primary-400 capitalize">
        {date.toLocaleDateString("nl-NL", { weekday: "long" })}
      </p>
      <h3 class="text-title-small text-gray-300 capitalize">
        {date.toLocaleDateString("nl-NL", {
          day: "numeric",
          month: "long",
        })}
      </h3>
    </div>
    <button
      type="button"
      onclick={() => onAdd(dateKey)}
      class="flex items-center gap-1 h-9 px-3 rounded-m3-sm bg-primary-500/15 border border-primary-500/25 text-primary-300 text-label-medium hover:bg-primary-500/25 transition-colors"
      aria-label="Item toevoegen op {dateKey}"
      title="Item toevoegen"
    >
      <span class="text-title-medium leading-none">+</span>
      <span class="hidden sm:inline">Toevoegen</span>
    </button>
  </div>

  {#if merged.length === 0}
    <div class="glass p-6 rounded-m3-md border-white/5 text-center space-y-2">
      <p class="text-title-small text-white">Geen lessen of planning</p>
      <p class="text-body-small text-gray-500 max-w-[280px] mx-auto">
        Tik op een vrij moment of voeg zelf een blok toe.
      </p>
    </div>
  {/if}

  {#each timelineRows as row (row.key)}
    {#if row.kind === "now"}
      <div class="flex items-center gap-2 px-1" aria-hidden="true">
        <span class="w-2 h-2 rounded-full bg-red-500 shrink-0"></span>
        <div class="h-0.5 flex-1 bg-red-500 rounded-full"></div>
        <span class="text-label-small text-red-400 tabular-nums shrink-0">
          Nu · {formatTime(now.toISOString())}
        </span>
      </div>
    {:else if row.kind === "gap"}
      {@const gap = row.gap}
      <button
        type="button"
        onclick={() =>
          onAdd(dateKey, gap.startLabel, preferredDurationForGap(gap.minutes))}
        class="w-full flex items-center gap-3 px-3 py-1.5 rounded-m3-sm border border-dashed border-surface-600/50 text-label-small text-gray-500 hover:border-primary-500/40 hover:text-primary-300 hover:bg-primary-500/5 transition-colors"
        aria-label="Vrij {gap.startLabel} tot {gap.endLabel} — plan iets in"
      >
        <span class="w-8 flex justify-center shrink-0">
          <span class="w-4 h-px bg-surface-600"></span>
        </span>
        <span>Vrij {gap.startLabel}–{gap.endLabel}</span>
        <span class="ml-auto text-primary-400/80">+</span>
      </button>
    {:else if row.kind === "lesson"}
      {@const app = row.event}
      {@const absence = absenceOf(app)}
      <button
        type="button"
        in:fly={{ y: 12, duration: 200 }}
        onclick={() => onOpenLesson(app)}
        aria-label="Open les {app.Vakken?.[0]?.Naam ||
          app.Omschrijving ||
          'vrij'}"
        class="w-full text-left rounded-m3-md {compactView
          ? 'p-2 flex gap-2'
          : 'p-3 md:p-4 flex gap-3 md:gap-4'} border transition-colors hover:border-primary-500/50 {app.InfoType ===
          1 && !app.Afgerond
          ? 'bg-primary-500/14 border-primary-500/40'
          : app.Status === 4 || app.Status === 5
            ? 'bg-red-500/8 border-red-500/30'
            : 'bg-surface-800/60 border-surface-700/40'}"
      >
        <div
          class="flex flex-col items-center justify-center min-w-[36px] md:min-w-[42px] gap-0.5"
        >
          <span
            class="text-label-small {app.Status === 4 || app.Status === 5
              ? 'text-red-400'
              : 'text-primary-400'}"
          >
            Les
          </span>
          <span class="text-title-large text-white leading-none">
            {lesuurLabel(app)}
          </span>
          <div class="h-px w-4 bg-surface-600 my-0.5"></div>
          <span class="text-label-small text-primary-300/80">
            {formatTime(app.Start)}
          </span>
        </div>
        <div class="w-px bg-surface-600/50 my-1"></div>
        <div class="flex-1 min-w-0 flex flex-col justify-center">
          <div class="flex items-center justify-between gap-1.5 mb-0.5">
            <span class="text-title-medium text-white truncate">
              {app.Vakken?.[0]?.Naam || app.Omschrijving || "Vrij"}
            </span>
            {#if app.Docenten?.[0] && !compactView}
              <span
                class="text-label-small text-gray-500 shrink-0 bg-surface-900/60 px-1.5 py-0.5 rounded-m3-sm border border-white/5"
              >
                {displayTeacherName(app.Docenten[0].Naam)}
              </span>
            {/if}
          </div>
          <div class="flex items-center gap-2.5 text-label-small text-gray-400">
            <span class="truncate">{app.Lokatie || "—"}</span>
            <span class="shrink-0">Tot {formatTime(app.Einde)}</span>
            {#if absence && compactView}
              <span
                class="text-amber-300 truncate"
                title={absenceDetail(absence)}
              >
                {absenceLabel(absence)}
              </span>
            {/if}
          </div>
          {#if absence && !compactView}
            <div class="mt-1.5 flex">
              <span
                class="px-2 py-0.5 rounded-m3-sm text-label-small border border-amber-500/40 text-amber-300 bg-amber-500/10"
                title={absenceDetail(absence)}
              >
                Afwezig · {absenceLabel(absence)}
              </span>
            </div>
          {/if}
          {#if !compactView}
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
                    !!app.Afgerond,
                  )}"
                >
                  {getInfoLabel(app.InfoType)}
                </span>
              </div>
            {/if}
          {/if}
        </div>
      </button>
    {:else if row.kind === "break"}
      <div class="flex items-center gap-3 px-4 py-0.5 opacity-60">
        <div class="w-8 flex justify-center">
          <div class="h-4 w-px bg-surface-600"></div>
        </div>
        <span class="text-label-small text-gray-500">
          Pauze · {row.minutes} min
        </span>
      </div>
    {:else}
      {@const item = row.item}
      {#if item.item_type === "sleep"}
        <div class="flex items-center gap-3 px-4 py-1.5 opacity-50">
          <div class="w-8 flex flex-col items-center">
            <div class="h-3 w-0.5 bg-indigo-500/40"></div>
          </div>
          <div class="flex-1 flex items-center gap-2">
            <span
              class="text-label-small text-indigo-300/80 inline-flex items-center gap-1"
            >
              <Moon size={12} /> Slaap {formatTime(item.start)} – {formatTime(
                item.end,
              )}
            </span>
          </div>
        </div>
      {:else if item.item_type === "free_time"}
        <div
          class="flex items-center gap-3 px-4 py-1 opacity-40 hover:opacity-80 transition-opacity"
        >
          <div class="w-8 flex flex-col items-center">
            <div class="h-3 w-0.5 bg-surface-700"></div>
          </div>
          <div class="flex-1 text-label-small text-gray-500">
            Vrij {formatTime(item.start)} – {formatTime(item.end)}
          </div>
        </div>
      {:else}
        {@const dragging = drag?.itemId === item.id && drag.moved}
        {@const mode = drag?.itemId === item.id ? drag?.mode : null}
        <div
          role="button"
          tabindex="0"
          aria-label="{item.title} — tik om te bewerken, sleep om te verplaatsen"
          data-plan-item-id={item.id}
          onpointerdown={(e) => startDrag(e, item, "move")}
          onpointermove={onDragMove}
          onpointerup={onDragEnd}
          onpointercancel={cancelDrag}
          onkeydown={(e) => onCardKeydown(e, item)}
          class="w-full text-left rounded-m3-md {compactView
            ? 'p-2 flex gap-2'
            : 'p-3 md:p-4 flex gap-3 md:gap-4'} border relative overflow-hidden touch-none select-none cursor-grab active:cursor-grabbing {aiCardStyle(
            item,
          )} {dragging ? 'z-20 shadow-xl' : ''} {dragging &&
          dragConflicts.length > 0
            ? 'ring-2 ring-red-500/80 border-red-500/70'
            : ''} {mode === 'resize' && dragging
            ? 'ring-2 ring-primary-400/80'
            : ''}"
          style={dragging && mode === "move"
            ? `transform: translateY(${drag?.deltaMin ?? 0}px);`
            : ""}
        >
          <div
            class="flex flex-col items-center justify-center min-w-[36px] md:min-w-[42px] gap-0.5"
          >
            <span class="text-label-small text-emerald-300">AI</span>
            <span class="text-title-large text-white leading-none">
              U{item.urgency}
            </span>
            <div class="h-px w-4 bg-surface-600 my-0.5"></div>
            <span class="text-label-small text-primary-300/80">
              {labelHm(dragging ? drag!.startIso : item.start)}
            </span>
          </div>
          <div class="w-px bg-surface-600/50 my-1"></div>
          <div class="flex-1 min-w-0 flex flex-col justify-center">
            <div class="flex items-center gap-1.5 mb-0.5 flex-wrap">
              <span class="text-title-medium text-white truncate">
                {item.title}
              </span>
              <span
                class="text-label-small px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/20"
              >
                {aiTypeLabel(item.item_type)}
              </span>
              {#if item.source === "user"}
                <span
                  class="text-label-small px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/20"
                >
                  Jij
                </span>
              {:else if item.source === "auto"}
                <span
                  class="text-label-small px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/20"
                >
                  Auto
                </span>
              {/if}
              {#if item.status === "completed"}
                <span
                  class="text-label-small px-1.5 py-0.5 rounded bg-surface-700 text-gray-300"
                >
                  Klaar
                </span>
              {/if}
            </div>
            {#if dragging}
              <p
                class="text-label-small text-primary-300 tabular-nums font-medium"
              >
                {labelHm(drag!.startIso)}–{labelHm(drag!.endIso)}
              </p>
            {/if}
            {#if dragging && dragConflicts.length > 0}
              <p class="text-label-small text-red-300 leading-snug">
                {describeConflicts(dragConflicts)}
              </p>
            {/if}
            {#if item.description && !compactView}
              <p class="text-body-small text-gray-400 line-clamp-2">
                {item.description}
              </p>
            {/if}
            <p class="text-label-small text-gray-500 mt-0.5">
              Tot {labelHm(
                dragging ? drag!.endIso : item.end,
              )}{item.related_subject
                ? ` · ${item.related_subject}`
                : ""}{item.estimated_minutes
                ? ` · ${item.estimated_minutes} min`
                : ""}
            </p>
            <div class="flex gap-1.5 mt-2 flex-wrap">
              {#if item.status !== "completed"}
                <button
                  type="button"
                  onclick={(e) => {
                    e.stopPropagation();
                    onComplete(item.id);
                  }}
                  class="px-3 py-1.5 rounded-m3-xs bg-emerald-500/15 border border-emerald-500/20 text-emerald-300 text-label-small hover:bg-emerald-500/25"
                >
                  ✓ Klaar
                </button>
                <button
                  type="button"
                  onclick={(e) => {
                    e.stopPropagation();
                    onDismiss(item.id);
                  }}
                  class="px-3 py-1.5 rounded-m3-xs bg-surface-800 border border-white/10 text-gray-400 text-label-small hover:bg-surface-700"
                >
                  Negeren
                </button>
              {/if}
              <button
                type="button"
                onclick={(e) => {
                  e.stopPropagation();
                  onDelete(item.id);
                }}
                class="px-3 py-1.5 rounded-m3-xs bg-red-500/10 border border-red-500/20 text-red-400 text-label-small hover:bg-red-500/20"
              >
                Wis
              </button>
            </div>
          </div>
          <div
            data-resize-handle
            role="slider"
            aria-label="Duur aanpassen"
            aria-valuemin={10}
            aria-valuenow={blockDurationMinutes(item)}
            tabindex="-1"
            class="absolute inset-x-10 bottom-0 h-3 cursor-ns-resize touch-none flex items-end justify-center"
            onpointerdown={(e) => startDrag(e, item, "resize")}
          >
            <span class="w-10 h-1 rounded-full bg-white/15"></span>
          </div>
        </div>
      {/if}
    {/if}
  {/each}
</div>
