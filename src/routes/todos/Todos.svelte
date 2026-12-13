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

  // Quick-add form.
  let newTitle = $state("");
  let newDue = $state("");
  let newPriority = $state<TodoPriority>("normal");
  let newRepeat = $state<string>("none");
  let customRepeatDays = $state(3);
  let formError = $state<string | null>(null);

  // Per-todo subtask draft text, keyed by todo id.
  let subtaskDrafts = $state<Record<string, string>>({});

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
        due:
          day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined,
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
    const updated = await setTodoDone(todo.id, !todo.done);
    if (updated && todo.repeat && !todo.done && updated.due) {
      showToast(`Klaar! Volgende keer op ${formatDay(updated.due)}.`);
    }
  }

  async function handleDelete(todo: Todo) {
    await removeTodo(todo.id);
    showToast(`“${todo.title}” verwijderd`, todo.id);
  }

  async function handleAddSubtask(todo: Todo) {
    const title = (subtaskDrafts[todo.id] ?? "").trim();
    if (!title) return;
    await addSubtaskToTodo(todo.id, title);
    subtaskDrafts = { ...subtaskDrafts, [todo.id]: "" };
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

  function dueLabel(
    todo: Todo,
  ): { text: string; tone: "overdue" | "today" | "plain" } | null {
    if (!todo.due) return null;
    const text = formatDay(todo.due);
    if (todo.done) return { text, tone: "plain" };
    if (todo.due < todayKey)
      return { text: `Te laat · ${text}`, tone: "overdue" };
    if (todo.due === todayKey)
      return { text: `Vandaag · ${text}`, tone: "today" };
    const tomorrow = todoDayKey(nowMs + 24 * 60 * 60 * 1000);
    if (todo.due === tomorrow)
      return { text: `Morgen · ${text}`, tone: "plain" };
    return { text, tone: "plain" };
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
    "inline-flex items-center whitespace-nowrap px-2 py-0.5 rounded-m3-sm text-label-small border";
</script>

{#snippet todoRow(todo: Todo)}
  {@const due = dueLabel(todo)}
  {@const repeat = repeatLabel(todo)}
  {@const progress = subtaskProgress(todo)}
  <article
    class="glass p-4 rounded-m3-md border border-white/5 bg-surface-900/40"
  >
    <div class="flex items-start gap-3">
      <input
        type="checkbox"
        checked={todo.done}
        onchange={() => handleToggle(todo)}
        aria-label={todo.done
          ? `Markeer “${todo.title}” als open`
          : `Markeer “${todo.title}” als klaar`}
        class="mt-1 h-5 w-5 shrink-0 accent-[var(--m3-primary)] cursor-pointer"
      />
      <div class="flex-1 min-w-0">
        <p
          class="text-body-large leading-snug {todo.done
            ? 'line-through text-gray-500'
            : 'text-gray-100'}"
        >
          {todo.title}
        </p>
        {#if todo.notes}
          <p class="text-body-small text-gray-400 whitespace-pre-line mt-1">
            {todo.notes}
          </p>
        {/if}

        {#if todo.subtasks.length > 0}
          <ul class="mt-2 space-y-1">
            {#each todo.subtasks as sub (sub.id)}
              <li class="flex items-center gap-2 text-body-small">
                <input
                  type="checkbox"
                  checked={sub.done}
                  onchange={() => toggleSubtaskInTodo(todo.id, sub.id)}
                  aria-label={`Deeltaak “${sub.title}” ${sub.done ? "als open" : "als klaar"} markeren`}
                  class="h-4 w-4 shrink-0 accent-[var(--m3-primary)] cursor-pointer"
                />
                <span
                  class={sub.done
                    ? "line-through text-gray-500"
                    : "text-gray-300"}
                >
                  {sub.title}
                </span>
              </li>
            {/each}
          </ul>
        {/if}

        {#if !todo.done}
          <form
            class="flex items-center gap-2 mt-2"
            onsubmit={(e) => {
              e.preventDefault();
              void handleAddSubtask(todo);
            }}
          >
            <input
              type="text"
              value={subtaskDrafts[todo.id] ?? ""}
              oninput={(e) => (subtaskDrafts[todo.id] = e.currentTarget.value)}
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

        <div class="flex flex-wrap items-center gap-1.5 mt-2.5">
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
              Hoge prioriteit
            </span>
          {:else if todo.priority === "low"}
            <span
              class="{chipBase} border-white/10 bg-surface-800/60 text-gray-400"
            >
              Lage prioriteit
            </span>
          {/if}
          {#if repeat}
            <span
              class="{chipBase} border-white/10 bg-surface-800/60 text-gray-300"
            >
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
              {progress.done}/{progress.total} deeltaken
            </span>
          {/if}
        </div>
      </div>
      <IconButton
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
        >
          <path d="M3 6h18" /><path
            d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"
          /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        </svg>
      </IconButton>
    </div>
  </article>
{/snippet}

<div class="flex flex-col bg-surface-950 min-h-full">
  <header
    class="sticky top-0 z-20 border-b border-surface-800/50 bg-surface-950/95 backdrop-blur"
  >
    <div class="max-w-3xl mx-auto w-full px-4 py-4">
      <div class="flex items-end justify-between gap-3">
        <div class="min-w-0">
          <h1 class="text-title-large text-gray-100 truncate">Taken</h1>
          <p class="text-body-medium text-gray-500 mt-0.5">
            Je eigen takenlijst, alleen op dit apparaat tenzij je sync aanzet.
          </p>
        </div>
        {#if openTodos.length > 0}
          <span class="text-label-large text-gray-400 shrink-0">
            {openTodos.length}
            {openTodos.length === 1 ? "open taak" : "open taken"}
          </span>
        {/if}
      </div>
      <div
        class="flex items-center gap-1.5 mt-3 overflow-x-auto overscroll-contain no-scrollbar"
      >
        <Chip
          variant="filter"
          selected={filter === "alle"}
          onclick={() => (filter = "alle")}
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
          onclick={() => (filter = "vandaag")}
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
          onclick={() => (filter = "te-laat")}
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
          onclick={() => (filter = "voltooid")}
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

  <main class="flex-1 overflow-y-auto overscroll-contain pb-24">
    <div class="max-w-3xl mx-auto w-full p-4 space-y-3">
      <!-- Quick add -->
      <form
        onsubmit={handleAdd}
        class="glass p-4 rounded-m3-md border border-white/5 bg-surface-900/40"
      >
        <div class="flex items-center gap-2">
          <input
            type="text"
            bind:value={newTitle}
            placeholder="Nieuwe taak…"
            autocomplete="off"
            aria-label="Nieuwe taak"
            maxlength="500"
            class="flex-1 min-w-0 bg-surface-800 border border-white/10 rounded-m3-sm h-10 px-3 text-body-large text-gray-100 placeholder:text-gray-500 focus:outline-none focus:border-[var(--m3-primary)]"
          />
          <Button type="submit" disabled={!newTitle.trim()}>Toevoegen</Button>
        </div>
        <div class="flex flex-wrap items-center gap-2 mt-3 text-label-large">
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
        {#if formError}
          <p class="text-body-small text-red-400 mt-2" role="alert">
            {formError}
          </p>
        {/if}
      </form>

      {#if !$todosLoaded}
        <p
          class="text-center text-gray-500 text-body-medium py-16 animate-pulse"
        >
          Taken laden…
        </p>
      {:else if visibleOpen.length === 0 && visibleDone.length === 0}
        <div class="py-16 text-center space-y-3">
          <svg
            class="w-12 h-12 mx-auto text-gray-700"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" />
          </svg>
          <p class="text-gray-500 text-body-medium">
            {filter === "alle"
              ? "Nog geen taken. Voeg hierboven je eerste taak toe."
              : "Niets in deze weergave."}
          </p>
        </div>
      {:else}
        {#each visibleOpen as todo (todo.id)}
          {@render todoRow(todo)}
        {/each}

        {#if visibleDone.length > 0}
          <h2 class="text-title-small text-gray-400 pt-4 px-1">Voltooid</h2>
          {#each visibleDone as todo (todo.id)}
            {@render todoRow(todo)}
          {/each}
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
