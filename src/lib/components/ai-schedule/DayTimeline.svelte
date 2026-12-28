<script lang="ts">
  import { GripVertical, Moon } from "@lucide/svelte";
  import AgendaLessonCard from "#lib/components/AgendaLessonCard.svelte";
  import { fly } from "svelte/transition";
  import { formatTime } from "#lib/format.ts";
  import { userSettings } from "#lib/stores.ts";
  import { localDateKey, localIsoNoTz } from "#lib/local-date.ts";
  import type { AiScheduleItem, PlanDayEntry } from "#lib/ai-schedule-types.ts";
  import type { CalendarEvent } from "#lib/types.ts";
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
    writesEnabled = true,
    onAdd,
    onOpenLesson,
    onToggleDone,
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
    writesEnabled?: boolean;
    onAdd: (
      dayKey: string,
      preferredStart?: string,
      preferredDuration?: number,
    ) => void;
    onOpenLesson: (event: CalendarEvent) => void;
    onToggleDone?: (event: CalendarEvent) => void;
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
  {#if merged.length === 0}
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
          /><path d="M3 10h18" /><path d="M18 22 13 17l-3 3-5-5" />
        </svg>
      </div>
      <div>
        <h3 class="text-headline-small text-white mb-1">Geen lessen gepland</h3>
        <p class="text-body-medium text-gray-500 max-w-[220px] leading-relaxed">
          Tik op een vrij moment of voeg zelf een blok toe.
        </p>
      </div>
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
      <AgendaLessonCard
        {app}
        {writesEnabled}
        onOpen={onOpenLesson}
        {onToggleDone}
      />
    {:else if row.kind === "break"}
      <div
        class="flex items-center gap-3 px-4 py-1 opacity-40 group hover:opacity-100 transition-opacity"
      >
        <div class="w-8 flex flex-col items-center">
          <div class="h-3 w-0.5 bg-surface-700"></div>
        </div>
        <div class="flex-1 flex items-center gap-2">
          <div
            class="h-[1px] flex-1 bg-gradient-to-r from-surface-700 to-transparent"
          ></div>
          <span class="text-label-small text-gray-500 whitespace-nowrap">
            {row.minutes} min pauze
          </span>
          <div
            class="h-[1px] flex-1 bg-gradient-to-l from-surface-700 to-transparent"
          ></div>
        </div>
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
          aria-label="{item.title} — tik om te bewerken"
          data-plan-item-id={item.id}
          onclick={() => onOpenItem(item)}
          onkeydown={(e) => onCardKeydown(e, item)}
          class="w-full text-left rounded-m3-md {compactView
            ? 'p-2 flex gap-2'
            : 'p-3 md:p-4 flex gap-3 md:gap-4'} border relative overflow-hidden cursor-pointer active:scale-[0.995] {aiCardStyle(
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
            data-drag-handle
            role="button"
            tabindex="-1"
            aria-label="Sleep om te verplaatsen"
            title="Sleep om te verplaatsen"
            onpointerdown={(e) => startDrag(e, item, "move")}
            onpointermove={onDragMove}
            onpointerup={onDragEnd}
            onpointercancel={cancelDrag}
            onclick={(e) => e.stopPropagation()}
            onkeydown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpenItem(item);
              }
            }}
            class="absolute top-1 right-1 z-10 p-1.5 rounded-m3-sm text-gray-500 hover:text-white hover:bg-white/10 cursor-grab touch-none select-none"
          >
            <GripVertical size={16} />
          </div>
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
                : ""}{item.location
                ? ` · ${item.location}`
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
                Verwijder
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
            onpointermove={onDragMove}
            onpointerup={onDragEnd}
            onpointercancel={cancelDrag}
          >
            <span class="w-10 h-1 rounded-full bg-white/15"></span>
          </div>
        </div>
      {/if}
    {/if}
  {/each}
</div>
