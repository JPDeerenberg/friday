<script lang="ts">
  import { Check, ChevronRight, Plus, Trash2 } from "@lucide/svelte";
  import { formatTime } from "#lib/format.ts";
  import { displayTeacherName } from "#lib/teachers.ts";
  import type { Absence, CalendarEvent } from "#lib/types.ts";
  import type { AiScheduleItem } from "#lib/ai-schedule-types.ts";
  import type {
    AgendaLesson,
    AgendaWeekListDay,
  } from "#lib/agenda-week-list.ts";

  let {
    days,
    writesEnabled = true,
    onOpenDay,
    onAddDay,
    onOpenLesson,
    onToggleDone,
    onOpenAi,
    onCompleteAi,
    onDeleteAi,
  }: {
    days: AgendaWeekListDay[];
    writesEnabled?: boolean;
    onOpenDay?: (date: Date) => void;
    onAddDay?: (date: Date) => void;
    onOpenLesson?: (app: AgendaLesson) => void;
    onToggleDone?: (app: AgendaLesson) => void;
    onOpenAi?: (item: AiScheduleItem) => void;
    onCompleteAi?: (id: string) => void;
    onDeleteAi?: (id: string) => void;
  } = $props();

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
  function infoLabel(info: number): string | null {
    if (info === 1) return "Huiswerk";
    if (info === 2) return "Toets";
    if (info === 3) return "Tentamen";
    if (info === 4) return "SO";
    if (info === 5) return "Mondeling";
    return null;
  }
  function aiTypeLabel(t: string): string {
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
  function lessonSubline(app: AgendaLesson): string {
    const parts: string[] = [];
    if (app.Lesuur != null && app.Lesuur !== "")
      parts.push(`les ${app.Lesuur}`);
    if (app.Lokatie) parts.push(app.Lokatie);
    if (app.Docenten?.[0]) parts.push(displayTeacherName(app.Docenten[0].Naam));
    return parts.join(" · ");
  }
</script>

<div class="space-y-3">
  {#each days as day (day.date.getTime())}
    <section
      class="rounded-m3-md overflow-hidden border {day.isToday
        ? 'border-primary-500/40 bg-primary-500/5'
        : 'border-surface-800/40 bg-surface-900/30'}"
    >
      <div class="flex items-stretch">
        <button
          type="button"
          onclick={() => onOpenDay?.(new Date(day.date))}
          class="flex-1 min-w-0 flex items-center justify-between gap-2 px-3 py-2.5 text-left {day.isToday
            ? 'bg-primary-500/10'
            : 'bg-surface-900/50'} hover:bg-surface-800/60 transition-colors"
          aria-label="{day.date.toLocaleDateString('nl-NL', {
            weekday: 'long',
            day: 'numeric',
            month: 'long',
          })} openen"
        >
          <span class="flex items-center gap-2 min-w-0">
            <span
              class="text-label-medium capitalize {day.isToday
                ? 'text-primary-300'
                : 'text-gray-400'}"
            >
              {day.date.toLocaleDateString("nl-NL", { weekday: "long" })}
            </span>
            <span
              class="text-title-small {day.isToday
                ? 'text-white'
                : 'text-gray-300'}"
            >
              {day.date.getDate()}
            </span>
            {#if day.isToday}
              <span
                class="text-label-small text-primary-400 px-2 py-0.5 rounded-m3-full bg-primary-500/15"
              >
                Vandaag
              </span>
            {/if}
          </span>
          <ChevronRight size={16} class="text-gray-600 shrink-0" />
        </button>
        {#if onAddDay}
          <button
            type="button"
            onclick={() => onAddDay(new Date(day.date))}
            aria-label="Item toevoegen op {day.date.toLocaleDateString(
              'nl-NL',
            )}"
            title="Item toevoegen"
            class="w-11 shrink-0 flex items-center justify-center text-primary-300 hover:bg-primary-500/15 border-l border-surface-800/40"
          >
            <Plus size={18} />
          </button>
        {/if}
      </div>
      <div class="divide-y divide-surface-800/40">
        {#each day.entries as entry (entry.key)}
          {#if entry.kind === "lesson"}
            {@const app = entry.app}
            {@const absence = absenceOf(app)}
            {@const badge =
              app.Status === 4 || app.Status === 5
                ? "Uitgevallen"
                : infoLabel(app.InfoType)}
            {@const cancelled = app.Status === 4 || app.Status === 5}
            <div class="flex items-stretch">
              <button
                type="button"
                onclick={() => onOpenLesson?.(app)}
                class="flex-1 min-w-0 flex items-center gap-3 px-3 py-2.5 text-left hover:bg-surface-800/50 transition-colors"
              >
                <span
                  class="w-11 shrink-0 text-label-small tabular-nums {cancelled
                    ? 'text-red-400'
                    : 'text-primary-300'}"
                >
                  {formatTime(app.Start)}
                </span>
                <span class="flex-1 min-w-0">
                  <span
                    class="block text-title-small truncate {cancelled
                      ? 'text-red-400 line-through'
                      : app.InfoType === 1 && !app.Afgerond
                        ? 'text-primary-100'
                        : 'text-white'}"
                  >
                    {app.Vakken?.[0]?.Naam || app.Omschrijving || "Vrij"}
                  </span>
                  {#if lessonSubline(app)}
                    <span class="block text-label-small text-gray-500 truncate">
                      {lessonSubline(app)}
                    </span>
                  {/if}
                  <span class="flex items-center gap-1.5 mt-0.5 flex-wrap">
                    {#if absence}
                      <span
                        class="text-label-small text-amber-300 px-1.5 py-0.5 rounded-m3-full bg-amber-500/15 border border-amber-500/30"
                      >
                        {absenceLabel(absence)}
                      </span>
                    {/if}
                    {#if badge}
                      <span
                        class="text-label-small px-1.5 py-0.5 rounded-m3-sm border {cancelled
                          ? 'border-red-500/40 text-red-400 bg-red-500/10'
                          : app.InfoType === 1
                            ? 'border-primary-400/60 text-primary-200 bg-primary-500/25'
                            : 'border-red-400/60 text-red-200 bg-red-500/25'}"
                      >
                        {badge}
                      </span>
                    {/if}
                  </span>
                </span>
              </button>
              {#if app.InfoType === 1 && writesEnabled && onToggleDone}
                <button
                  type="button"
                  onclick={() => onToggleDone(app)}
                  aria-label={app.Afgerond
                    ? "Markeer als niet afgerond"
                    : "Markeer als afgerond"}
                  class="w-11 shrink-0 flex items-center justify-center border-l border-surface-800/40 transition-colors {app.Afgerond
                    ? 'text-emerald-400 bg-emerald-500/10'
                    : 'text-primary-300 hover:bg-primary-500/15'}"
                >
                  <Check size={18} />
                </button>
              {/if}
            </div>
          {:else if entry.kind === "ai"}
            {@const item = entry.item}
            <div class="flex items-stretch bg-emerald-500/5">
              <button
                type="button"
                onclick={() => onOpenAi?.(item)}
                class="flex-1 min-w-0 flex items-center gap-3 px-3 py-2.5 text-left hover:bg-emerald-500/10 transition-colors"
              >
                <span
                  class="w-11 shrink-0 text-label-small tabular-nums text-emerald-300"
                >
                  {formatTime(item.start)}
                </span>
                <span class="flex-1 min-w-0">
                  <span
                    class="block text-title-small truncate {item.status ===
                    'completed'
                      ? 'text-gray-400 line-through'
                      : 'text-emerald-100'}"
                  >
                    {item.title}
                  </span>
                  <span class="block text-label-small text-gray-500 truncate">
                    {aiTypeLabel(item.item_type)} · tot {formatTime(item.end)}
                    {item.related_subject ? ` · ${item.related_subject}` : ""}
                    {item.location ? ` · ${item.location}` : ""}
                  </span>
                </span>
              </button>
              {#if item.status !== "completed" && onCompleteAi}
                <button
                  type="button"
                  onclick={() => onCompleteAi(item.id)}
                  aria-label="Markeer als klaar"
                  title="Markeer als klaar"
                  class="w-11 shrink-0 flex items-center justify-center text-emerald-300 hover:bg-emerald-500/15 border-l border-surface-800/40"
                >
                  <Check size={18} />
                </button>
              {/if}
              {#if onDeleteAi}
                <button
                  type="button"
                  onclick={() => onDeleteAi(item.id)}
                  aria-label="Planitem verwijderen"
                  title="Verwijderen"
                  class="w-11 shrink-0 flex items-center justify-center text-red-300 hover:bg-red-500/15 border-l border-surface-800/40"
                >
                  <Trash2 size={16} />
                </button>
              {/if}
            </div>
          {:else}
            <div class="flex items-center gap-2 px-3 py-1.5">
              <span class="w-11 shrink-0"></span>
              <div class="h-px flex-1 bg-surface-600/50"></div>
              <span
                class="text-label-small text-gray-500 tabular-nums shrink-0"
              >
                {entry.minutes} min pauze
              </span>
            </div>
          {/if}
        {:else}
          <p class="px-3 py-3 text-label-small text-gray-600">Geen lessen</p>
        {/each}
      </div>
    </section>
  {/each}
</div>
