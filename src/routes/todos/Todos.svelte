<script lang="ts">
  /**
   * Taken: the user's own todo list. Local-only by default (IndexedDB via
   * todos-store.ts); cross-device sync is the opt-in `todos` category. Pure
   * logic (repeat rollover, sorting, selectors) lives in todos.ts.
   * Completing a todo here awards no XP — self-created todos are not a
   * quest/XP source, by design.
   */
  import { onMount } from "svelte";
  import { fly } from "svelte/transition";
  import Button from "#lib/components/Button.svelte";
  import Chip from "#lib/components/Chip.svelte";
  import IconButton from "#lib/components/IconButton.svelte";
  import {
    addSubtaskToTodo,
    addTodo,
    loadTodos,
    removeSubtaskFromTodo,
    removeTodo,
    restoreTodoById,
    setTodoDone,
    toggleSubtaskInTodo,
    todos,
    todosLoaded,
  } from "#lib/todos-store.ts";
  import {
    DEFAULT_TODO_LIST_ID,
    isTodoOverdue,
    sortTodos,
    subtaskProgress,
    todoDayKey,
    type Todo,
    type TodoPriority,
    type TodoRepeat,
  } from "#lib/todos.ts";

  type Filter = "alle" | "vandaag" | "te-laat" | "voltooid";

  let nowMs = $state(Date.now());
  let filter = $state<Filter>("alle");

  // Quick-add form. The secondary options (date/priority/repeat) are
  // collapsed behind the "Meer" toggle by default so adding a plain todo
  // takes one line; they only eat vertical space when the user opens them.
  let newTitle = $state("");
  let newDue = $state("");
  let newPriority = $state<TodoPriority>("normal");
  let newRepeat = $state<string>("none");
  let customRepeatDays = $state(3);
  let showAdvanced = $state(false);
  let formError = $state<string | null>(null);

  // Per-todo subtask draft text and expanded state, keyed by todo id.
  // Subtasks are collapsed by default (the old page expanded every subtask
  // list plus an add-form on every card, which made the list unusable).
  let subtaskDrafts = $state<Record<string, string>>({});
  let expandedSubtasks = $state<Record<string, boolean>>({});

  // Done todos live in a collapsible section (closed by default); picking
  // the "Voltooid" filter opens it via setFilter.
  let doneExpanded = $state(false);

  // Undo/info toast (delete undo, repeat-rollover notice).
  let toast = $state<{ message: string; undoTodoId?: string } | null>(null);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  // friday://todo/add link (Phase 4): +layout stashes the parsed link in
  // localStorage and navigates here; consume + clear it once on mount (and
  // again if a link arrives while this page is already open).
  let consumingPendingTodo = false;
  async function consumePendingTodoAdd() {
    if (consumingPendingTodo) return;
    let raw: string | null = null;
    try {
      raw = localStorage.getItem("friday_pending_todo_add");
      if (raw) localStorage.removeItem("friday_pending_todo_add");
    } catch {
      return;
    }
    if (!raw) return;
    consumingPendingTodo = true;
    try {
      const link = JSON.parse(raw) as {
        kind?: string;
        title?: string;
        description?: string | null;
        startIso?: string | null;
      };
      if (link?.kind !== "todo_add" || !link.title?.trim()) return;
      const day = link.startIso?.slice(0, 10);
      await addTodo({
        title: link.title.trim(),
        notes: link.description ?? undefined,
        due: day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined,
        priority: "normal",
      });
    } catch {
      // A malformed stash must never break the todos page.
    } finally {
      consumingPendingTodo = false;
    }
  }

  onMount(() => {
    void loadTodos();
    void consumePendingTodoAdd();
    const onPendingTodo = () => void consumePendingTodoAdd();
    window.addEventListener("friday:pending-todo-add", onPendingTodo);
    const tick = setInterval(() => (nowMs = Date.now()), 60_000);
    return () => {
      window.removeEventListener("friday:pending-todo-add", onPendingTodo);
      clearInterval(tick);
      clearTimeout(toastTimer);
    };
  });

  const sorted = $derived(sortTodos($todos));
  const openTodos = $derived(sorted.filter((t) => !t.done));
  const doneTodos = $derived(sorted.filter((t) => t.done));
  const todayKey = $derived(todoDayKey(nowMs));
  const todayCount = $derived(
    openTodos.filter((t) => !!t.due && t.due <= todayKey).length,
  );
  const overdueCount = $derived(
    openTodos.filter((t) => isTodoOverdue(t, nowMs)).length,
  );
  const visibleOpen = $derived.by(() => {
    if (filter === "vandaag")
      return openTodos.filter((t) => !!t.due && t.due <= todayKey);
    if (filter === "te-laat")
      return openTodos.filter((t) => isTodoOverdue(t, nowMs));
    if (filter === "voltooid") return [];
    return openTodos;
  });
  const visibleDone = $derived(
    filter === "alle" || filter === "voltooid" ? doneTodos : [],
  );

  // Group the visible open todos by due status for scannable sections.
  // Filtering preserves sortTodos order within each section.
  const overdueTodos = $derived(
    visibleOpen.filter((t) => isTodoOverdue(t, nowMs)),
  );
  const todayTodos = $derived(visibleOpen.filter((t) => t.due === todayKey));
  const laterTodos = $derived(
    visibleOpen.filter((t) => !!t.due && t.due > todayKey),
  );
  const noDateTodos = $derived(visibleOpen.filter((t) => !t.due));

  const hasAdvancedOptions = $derived(
    !!newDue || newPriority !== "normal" || newRepeat !== "none",
  );

  function setFilter(next: Filter) {
    filter = next;
    // Explicitly opening "Voltooid" should show the done list; other
    // filters keep it collapsed. The user can still toggle it manually.
    doneExpanded = next === "voltooid";
  }

  // ------------------------------------------------------------------ form

  function repeatFromForm(): TodoRepeat | undefined {
    switch (newRepeat) {
      case "daily":
        return { kind: "daily" };
      case "weekly":
        return { kind: "weekly" };
      case "weekdays":
        return { kind: "weekdays" };
      case "custom":
        return { kind: "custom", intervalDays: customRepeatDays };
      default:
        return undefined;
    }
  }

  async function handleAdd(e: Event) {
    e.preventDefault();
    formError = null;
    try {
      await addTodo({
        title: newTitle,
        due: newDue || undefined,
        priority: newPriority,
        repeat: repeatFromForm(),
      });
      newTitle = "";
      newDue = "";
      newPriority = "normal";
      newRepeat = "none";
      customRepeatDays = 3;
      showAdvanced = false;
    } catch (err) {
      formError = err instanceof Error ? err.message : String(err);
    }
  }

  // ----------------------------------------------------------------- toast

  function showToast(message: string, undoTodoId?: string) {
    clearTimeout(toastTimer);
    toast = undoTodoId ? { message, undoTodoId } : { message };
    toastTimer = setTimeout(() => (toast = null), 6000);
  }

  async function undoDelete() {
    const id = toast?.undoTodoId;
    toast = null;
    clearTimeout(toastTimer);
    if (id) await restoreTodoById(id);
  }

  // --------------------------------------------------------------- actions

  async function handleToggle(todo: Todo) {
    const wasDone = todo.done;
    const updated = await setTodoDone(todo.id, !todo.done);
    if (!wasDone) {
      // The row moves to the (collapsed) done section; don't leave its
      // subtasks expanded from the open state.
      expandedSubtasks = { ...expandedSubtasks, [todo.id]: false };
    }
    if (updated && todo.repeat && !todo.done && updated.due) {
      showToast(`Klaar! Volgende keer op ${formatDay(updated.due)}.`);
    }
  }

  async function handleDelete(todo: Todo) {
    await removeTodo(todo.id);
    showToast(`“${todo.title}” verwijderd`, todo.id);
  }

  function toggleSubtasks(todo: Todo) {
    expandedSubtasks = {
      ...expandedSubtasks,
      [todo.id]: !expandedSubtasks[todo.id],
    };
  }

  async function handleAddSubtask(todo: Todo) {
    const title = (subtaskDrafts[todo.id] ?? "").trim();
    if (!title) return;
    await addSubtaskToTodo(todo.id, title);
    subtaskDrafts = { ...subtaskDrafts, [todo.id]: "" };
  }

  async function handleDeleteSubtask(todo: Todo, subtaskId: string) {
    await removeSubtaskFromTodo(todo.id, subtaskId);
  }

  // --------------------------------------------------------------- labels

  function parseDay(day: string): Date {
    const [y, m, d] = day.split("-").map(Number);
    return new Date(y, m - 1, d);
  }

  function formatDay(day: string): string {
    return parseDay(day).toLocaleDateString("nl-NL", {
      weekday: "short",
      day: "numeric",
      month: "short",
    });
  }

  /** Whole days from `fromDay` to `toDay` (negative when toDay is past). */
  function dayDiff(fromDay: string, toDay: string): number {
    return Math.round(
      (parseDay(toDay).getTime() - parseDay(fromDay).getTime()) / 86_400_000,
    );
  }

  function dueLabel(
    todo: Todo,
  ): { text: string; tone: "overdue" | "today" | "plain" } | null {
    if (!todo.due) return null;
    if (todo.done) return { text: formatDay(todo.due), tone: "plain" };
    if (todo.due < todayKey) {
      const daysLate = dayDiff(todo.due, todayKey);
      return {
        text:
          daysLate === 1
            ? "Te laat · gisteren"
            : `Te laat · ${daysLate} dagen geleden`,
        tone: "overdue",
      };
    }
    if (todo.due === todayKey) return { text: "Vandaag", tone: "today" };
    const daysAhead = dayDiff(todayKey, todo.due);
    if (daysAhead === 1) return { text: "Morgen", tone: "plain" };
    if (daysAhead <= 7) return { text: `in ${daysAhead} dagen`, tone: "plain" };
    return { text: formatDay(todo.due), tone: "plain" };
  }

  function repeatLabel(todo: Todo): string | null {
    if (!todo.repeat) return null;
    switch (todo.repeat.kind) {
      case "daily":
        return "Dagelijks";
      case "weekly":
        return "Wekelijks";
      case "weekdays":
        return "Weekdagen";
      case "custom":
        return todo.repeat.intervalDays === 1
          ? "Elke dag"
          : `Elke ${todo.repeat.intervalDays} dagen`;
    }
  }

  const chipBase =
    "inline-flex items-center gap-1 whitespace-nowrap px-2 py-0.5 rounded-m3-sm text-label-small border";

  const emptyState = $derived.by(() => {
    switch (filter) {
      case "vandaag":
        return {
          title: "Niets voor vandaag",
          hint: "Taken met een deadline van vandaag of eerder verschijnen hier.",
        };
      case "te-laat":
        return {
          title: "Niets te laat",
          hint: "Er staat geen open taak meer achter op de planning.",
        };
      case "voltooid":
        return {
          title: "Nog niets voltooid",
          hint: "Afgevinkte taken verschijnen hier.",
        };
      default:
        return {
          title: "Nog geen taken",
          hint: "Voeg hierboven je eerste taak toe.",
        };
    }
  });
</script>

{#snippet todoRow(todo: Todo)}
  {@const due = dueLabel(todo)}
  {@const repeat = repeatLabel(todo)}
  {@const progress = subtaskProgress(todo)}
  {@const expanded = !!expandedSubtasks[todo.id]}
  {@const hasMeta =
    !!due ||
    todo.priority !== "normal" ||
    !!repeat ||
    todo.listId !== DEFAULT_TODO_LIST_ID ||
    progress.total > 0}
  <article
    in:fly={{ y: 8, duration: 200 }}
    out:fly={{ x: -16, duration: 180 }}
    class="glass p-3 rounded-m3-md border border-white/5 bg-surface-900/40 {todo.done
      ? 'opacity-70'
      : isTodoOverdue(todo, nowMs)
        ? 'border-l-2 border-l-red-400/70'
        : ''}"
  >
    <div class="flex items-start gap-2.5">
      <button
        type="button"
        role="checkbox"
        aria-checked={todo.done}
        aria-label={todo.done
          ? `Markeer “${todo.title}” als open`
          : `Markeer “${todo.title}” als klaar`}
        onclick={() => handleToggle(todo)}
        class="mt-0.5 flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full border-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 focus-visible:ring-offset-2 focus-visible:ring-offset-surface-950 {todo.done
          ? 'border-transparent bg-[var(--m3-primary)] text-on-primary'
          : 'border-gray-500 text-transparent hover:border-gray-300'}"
      >
        {#if todo.done}
          <svg
            class="h-5 w-5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="3"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <polyline points="20 6 9 17 4 12" />
          </svg>
        {/if}
      </button>
      <div class="flex-1 min-w-0">
        <p
          class="text-body-large leading-snug {todo.done
            ? 'line-through text-gray-500'
            : 'text-gray-100'}"
        >
          {todo.title}
        </p>
        {#if todo.notes}
          <p class="text-body-small text-gray-400 whitespace-pre-line mt-0.5">
            {todo.notes}
          </p>
        {/if}

        {#if hasMeta}
          <div class="flex flex-wrap items-center gap-1.5 mt-1.5">
            {#if due}
              <span
                class="{chipBase} {due.tone === 'overdue'
                  ? 'border-red-400/40 bg-red-500/15 text-red-300'
                  : due.tone === 'today'
                    ? 'border-transparent bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]'
                    : 'border-white/10 bg-surface-800/60 text-gray-300'}"
              >
                {due.text}
              </span>
            {/if}
            {#if todo.priority === "high"}
              <span
                class="{chipBase} border-amber-400/40 bg-amber-500/15 text-amber-300"
              >
                <span
                  class="h-1.5 w-1.5 rounded-full bg-amber-400"
                  aria-hidden="true"
                ></span>
                Hoog
              </span>
            {:else if todo.priority === "low"}
              <span
                class="{chipBase} border-white/10 bg-surface-800/60 text-gray-400"
              >
                <span
                  class="h-1.5 w-1.5 rounded-full bg-gray-500"
                  aria-hidden="true"
                ></span>
                Laag
              </span>
            {/if}
            {#if repeat}
              <span
                class="{chipBase} border-white/10 bg-surface-800/60 text-gray-300"
              >
                <svg
                  class="h-3 w-3"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 12a9 9 0 0 1 15-6.7L21 8" /><path
                    d="M21 3v5h-5"
                  /><path d="M21 12a9 9 0 0 1-15 6.7L3 16" /><path
                    d="M3 21v-5h5"
                  />
                </svg>
                {repeat}
              </span>
            {/if}
            {#if todo.listId !== DEFAULT_TODO_LIST_ID}
              <span
                class="{chipBase} border-white/10 bg-surface-800/60 text-gray-300"
              >
                {todo.listId}
              </span>
            {/if}
            {#if progress.total > 0}
              <span
                class="{chipBase} border-white/10 bg-surface-800/60 text-gray-300"
              >
                {progress.done}/{progress.total}
              </span>
            {/if}
          </div>
        {/if}

        {#if expanded}
          <div
            in:fly={{ y: -4, duration: 150 }}
            class="mt-2 space-y-1 border-t border-white/5 pt-2"
          >
            {#if todo.subtasks.length > 0}
              <ul class="space-y-1">
                {#each todo.subtasks as sub (sub.id)}
                  <li class="flex items-center gap-2 text-body-small">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={sub.done}
                      aria-label={`Deeltaak “${sub.title}” ${sub.done ? "als open" : "als klaar"} markeren`}
                      onclick={() => void toggleSubtaskInTodo(todo.id, sub.id)}
                      class="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-m3-sm border-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 {sub.done
                        ? 'border-transparent bg-[var(--m3-primary)] text-on-primary'
                        : 'border-gray-500 text-transparent hover:border-gray-300'}"
                    >
                      {#if sub.done}
                        <svg
                          class="h-3.5 w-3.5"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="3"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      {/if}
                    </button>
                    <span
                      class="flex-1 min-w-0 {sub.done
                        ? 'line-through text-gray-500'
                        : 'text-gray-300'}"
                    >
                      {sub.title}
                    </span>
                    <IconButton
                      size="sm"
                      onclick={() => handleDeleteSubtask(todo, sub.id)}
                      aria-label={`Verwijder deeltaak “${sub.title}”`}
                      title="Deeltaak verwijderen"
                    >
                      <svg
                        class="w-4 h-4"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.5"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M18 6 6 18M6 6l12 12" />
                      </svg>
                    </IconButton>
                  </li>
                {/each}
              </ul>
            {/if}

            {#if !todo.done}
              <form
                class="flex items-center gap-2"
                onsubmit={(e) => {
                  e.preventDefault();
                  void handleAddSubtask(todo);
                }}
              >
                <input
                  type="text"
                  value={subtaskDrafts[todo.id] ?? ""}
                  oninput={(e) =>
                    (subtaskDrafts[todo.id] = e.currentTarget.value)}
                  placeholder="Deeltaak…"
                  autocomplete="off"
                  aria-label={`Deeltaak toevoegen aan “${todo.title}”`}
                  class="flex-1 min-w-0 bg-surface-800 border border-white/10 rounded-m3-sm h-8 px-2 text-body-small text-gray-200 focus:outline-none focus:border-[var(--m3-primary)]"
                />
                <Button
                  variant="text"
                  size="sm"
                  type="submit"
                  disabled={!(subtaskDrafts[todo.id] ?? "").trim()}
                >
                  Toevoegen
                </Button>
              </form>
            {/if}
          </div>
        {/if}
      </div>
      <div class="flex shrink-0 items-start gap-0.5">
        <IconButton
          size="sm"
          onclick={() => toggleSubtasks(todo)}
          aria-expanded={expanded}
          aria-label={expanded
            ? `Deeltaken verbergen voor “${todo.title}”`
            : progress.total > 0
              ? `Deeltaken tonen voor “${todo.title}” (${progress.done}/${progress.total})`
              : `Deeltaak toevoegen aan “${todo.title}”`}
          title="Deeltaken"
        >
          <svg
            class="w-5 h-5 transition-transform {expanded ? 'rotate-180' : ''}"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </IconButton>
        <IconButton
          size="sm"
          onclick={() => handleDelete(todo)}
          aria-label={`Verwijder “${todo.title}”`}
          title="Verwijderen"
        >
          <svg
            class="w-5 h-5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M3 6h18" /><path
              d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"
            /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
        </IconButton>
      </div>
    </div>
  </article>
{/snippet}

{#snippet sectionHeader(label: string, count: number, toneClass: string)}
  <h2 class="flex items-center gap-2 px-1 pt-2 text-label-large {toneClass}">
    {label}
    <span
      class="text-label-small px-1.5 py-0.5 rounded-full bg-surface-700 text-gray-300"
    >
      {count}
    </span>
  </h2>
{/snippet}

<div class="flex flex-col bg-surface-950 h-full min-h-0">
  <header
    class="sticky top-0 z-20 border-b border-surface-800/50 bg-surface-950/95 backdrop-blur"
  >
    <div class="max-w-3xl mx-auto w-full px-4 py-3">
      <div class="flex items-center gap-2 min-w-0">
        <h1 class="text-title-large text-gray-100 truncate">Taken</h1>
        <span
          class="{chipBase} border-white/10 bg-surface-800/60 text-gray-300 shrink-0"
        >
          {openTodos.length} open
        </span>
        {#if overdueCount > 0}
          <span
            class="{chipBase} border-red-400/40 bg-red-500/15 text-red-300 shrink-0"
          >
            {overdueCount} te laat
          </span>
        {/if}
      </div>
      <div
        class="flex items-center gap-1.5 mt-2 overflow-x-auto overscroll-contain no-scrollbar"
      >
        <Chip
          variant="filter"
          selected={filter === "alle"}
          onclick={() => setFilter("alle")}
        >
          Alle
          {#if sorted.length > 0}
            <span
              class="text-label-small px-1.5 py-0.5 rounded-full bg-surface-700"
            >
              {sorted.length}
            </span>
          {/if}
        </Chip>
        <Chip
          variant="filter"
          selected={filter === "vandaag"}
          onclick={() => setFilter("vandaag")}
        >
          Vandaag
          {#if todayCount > 0}
            <span
              class="text-label-small px-1.5 py-0.5 rounded-full bg-surface-700"
            >
              {todayCount}
            </span>
          {/if}
        </Chip>
        <Chip
          variant="filter"
          selected={filter === "te-laat"}
          onclick={() => setFilter("te-laat")}
        >
          Te laat
          {#if overdueCount > 0}
            <span
              class="text-label-small px-1.5 py-0.5 rounded-full bg-surface-700"
            >
              {overdueCount}
            </span>
          {/if}
        </Chip>
        <Chip
          variant="filter"
          selected={filter === "voltooid"}
          onclick={() => setFilter("voltooid")}
        >
          Voltooid
          {#if doneTodos.length > 0}
            <span
              class="text-label-small px-1.5 py-0.5 rounded-full bg-surface-700"
            >
              {doneTodos.length}
            </span>
          {/if}
        </Chip>
      </div>
    </div>
  </header>

  <main class="flex-1 min-h-0 overflow-y-auto overscroll-contain pb-24">
    <div class="max-w-3xl mx-auto w-full p-4 space-y-2">
      <!-- Quick add: primary row always visible; date/priority/repeat
           behind the sliders toggle, collapsed by default. Sticky so it
           stays reachable while scrolling a long list. -->
      <form
        onsubmit={handleAdd}
        class="sticky top-2 z-10 p-3 rounded-m3-md border border-white/10 bg-surface-900 shadow-lg"
      >
        <div class="flex items-center gap-2">
          <input
            type="text"
            bind:value={newTitle}
            placeholder="Nieuwe taak…"
            autocomplete="off"
            aria-label="Nieuwe taak"
            maxlength="500"
            class="flex-1 min-w-0 bg-surface-800 border border-white/10 rounded-m3-sm h-10 px-3 text-body-medium text-gray-100 placeholder:text-gray-500 focus:outline-none focus:border-[var(--m3-primary)]"
          />
          <IconButton
            size="sm"
            onclick={() => (showAdvanced = !showAdvanced)}
            aria-expanded={showAdvanced}
            aria-label={showAdvanced
              ? "Minder opties tonen"
              : "Meer opties tonen"}
            title="Meer opties"
          >
            <svg
              class="w-5 h-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M4 7h9" /><circle cx="16" cy="7" r="2" /><path
                d="M4 12h3"
              /><circle cx="10" cy="12" r="2" /><path d="M4 17h11" /><circle
                cx="18"
                cy="17"
                r="2"
              />
            </svg>
            {#if hasAdvancedOptions}
              <span
                class="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-amber-400"
                aria-hidden="true"
              ></span>
            {/if}
          </IconButton>
          <Button type="submit" disabled={!newTitle.trim()}>Toevoegen</Button>
        </div>
        {#if showAdvanced}
          <div
            in:fly={{ y: -4, duration: 150 }}
            class="flex flex-wrap items-center gap-2 mt-3 text-label-large"
          >
            <label class="flex items-center gap-1.5 text-gray-400">
              Datum
              <input
                type="date"
                bind:value={newDue}
                aria-label="Deadline (optioneel)"
                class="bg-surface-800 border border-white/10 rounded-m3-sm h-8 px-2 text-gray-200 focus:outline-none focus:border-[var(--m3-primary)]"
              />
            </label>
            <label class="flex items-center gap-1.5 text-gray-400">
              Prioriteit
              <select
                bind:value={newPriority}
                aria-label="Prioriteit"
                class="bg-surface-800 border border-white/10 rounded-m3-sm h-8 px-2 text-gray-200 focus:outline-none focus:border-[var(--m3-primary)]"
              >
                <option value="low">Laag</option>
                <option value="normal">Normaal</option>
                <option value="high">Hoog</option>
              </select>
            </label>
            <label class="flex items-center gap-1.5 text-gray-400">
              Herhaling
              <select
                bind:value={newRepeat}
                aria-label="Herhaling (optioneel)"
                class="bg-surface-800 border border-white/10 rounded-m3-sm h-8 px-2 text-gray-200 focus:outline-none focus:border-[var(--m3-primary)]"
              >
                <option value="none">Geen</option>
                <option value="daily">Dagelijks</option>
                <option value="weekly">Wekelijks</option>
                <option value="weekdays">Weekdagen</option>
                <option value="custom">Op maat</option>
              </select>
            </label>
            {#if newRepeat === "custom"}
              <label class="flex items-center gap-1.5 text-gray-400">
                Elke
                <input
                  type="number"
                  bind:value={customRepeatDays}
                  min="1"
                  max="365"
                  aria-label="Interval in dagen"
                  class="w-16 bg-surface-800 border border-white/10 rounded-m3-sm h-8 px-2 text-gray-200 focus:outline-none focus:border-[var(--m3-primary)]"
                />
                dagen
              </label>
            {/if}
          </div>
        {/if}
        {#if formError}
          <p class="text-body-small text-red-400 mt-2" role="alert">
            {formError}
          </p>
        {/if}
      </form>

      {#if !$todosLoaded}
        <p
          class="text-center text-gray-500 text-body-medium py-12 animate-pulse"
        >
          Taken laden…
        </p>
      {:else if visibleOpen.length === 0 && visibleDone.length === 0}
        <div class="py-12 text-center space-y-1.5">
          <svg
            class="w-10 h-10 mx-auto text-gray-700"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" />
          </svg>
          <p class="text-gray-300 text-body-medium">{emptyState.title}</p>
          <p class="text-gray-500 text-body-small">{emptyState.hint}</p>
        </div>
      {:else}
        {#if overdueTodos.length > 0}
          {@render sectionHeader(
            "Te laat",
            overdueTodos.length,
            "text-red-300",
          )}
          {#each overdueTodos as todo (todo.id)}
            {@render todoRow(todo)}
          {/each}
        {/if}

        {#if todayTodos.length > 0}
          {@render sectionHeader("Vandaag", todayTodos.length, "text-gray-200")}
          {#each todayTodos as todo (todo.id)}
            {@render todoRow(todo)}
          {/each}
        {/if}

        {#if laterTodos.length > 0}
          {@render sectionHeader("Later", laterTodos.length, "text-gray-400")}
          {#each laterTodos as todo (todo.id)}
            {@render todoRow(todo)}
          {/each}
        {/if}

        {#if noDateTodos.length > 0}
          {@render sectionHeader(
            "Zonder datum",
            noDateTodos.length,
            "text-gray-400",
          )}
          {#each noDateTodos as todo (todo.id)}
            {@render todoRow(todo)}
          {/each}
        {/if}

        {#if visibleDone.length > 0}
          <button
            type="button"
            onclick={() => (doneExpanded = !doneExpanded)}
            aria-expanded={doneExpanded}
            class="flex w-full cursor-pointer items-center gap-2 px-1 pt-3 text-left text-label-large text-gray-400"
          >
            <svg
              class="h-4 w-4 transition-transform {doneExpanded
                ? 'rotate-180'
                : ''}"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
            Voltooid
            <span
              class="text-label-small px-1.5 py-0.5 rounded-full bg-surface-700 text-gray-300"
            >
              {visibleDone.length}
            </span>
          </button>
          {#if doneExpanded}
            {#each visibleDone as todo (todo.id)}
              {@render todoRow(todo)}
            {/each}
          {/if}
        {/if}
      {/if}
    </div>
  </main>

  {#if toast}
    <div
      in:fly={{ y: 16, duration: 250 }}
      class="fixed bottom-[calc(6rem+env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 z-30 flex items-center gap-3 max-w-[calc(100vw-2rem)] px-4 py-2.5 rounded-m3-md bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)] shadow-xl"
      role="status"
    >
      <span class="text-body-medium truncate">{toast.message}</span>
      {#if toast.undoTodoId}
        <Button variant="text" size="sm" onclick={undoDelete}>
          Ongedaan maken
        </Button>
      {/if}
      <IconButton
        size="sm"
        onclick={() => {
          toast = null;
          clearTimeout(toastTimer);
        }}
        aria-label="Melding sluiten"
      >
        <svg
          class="w-4 h-4"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </IconButton>
    </div>
  {/if}
</div>

<style>
  .glass {
    background: oklch(0.12 0.02 290 / 0.5);
    backdrop-filter: blur(25px);
    -webkit-backdrop-filter: blur(25px);
    border: 1px solid oklch(1 0 0 / 0.05);
  }
  .no-scrollbar::-webkit-scrollbar {
    display: none;
  }
  .no-scrollbar {
    -ms-overflow-style: none;
    scrollbar-width: none;
  }
</style>
