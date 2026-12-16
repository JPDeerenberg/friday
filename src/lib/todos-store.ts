/**
 * Persisted todos store: IndexedDB (via `idb`, same pattern as cache.ts and
 * web-ai-chats-store.ts) behind a Svelte writable, with the pure transforms
 * from todos.ts. Todos are LOCAL-ONLY by default: nothing here talks to a
 * server. Cross-device sync is opt-in via the `todos` sync category
 * (default off); sync-service feeds entries built by `todosToSyncEntries`
 * in and applies remote ones via `replaceTodosForSync`.
 *
 * Import-safe in Node: the DB is opened lazily on first use, and when
 * IndexedDB is unavailable (plain Node tests, blocked storage) the store
 * falls back to in-memory only instead of crashing.
 *
 * Completing a todo here intentionally awards NO XP and records NO quest
 * event — see the invariant in todos.ts.
 */
import { get, writable } from "svelte/store";
import { openDB, type IDBPDatabase } from "idb";
import {
  addSubtask as addSubtaskPure,
  canAddTodo,
  cloneTodo,
  completeTodo,
  createTodo,
  deleteTodo as deleteTodoPure,
  openTodoCapMessage,
  removeSubtask as removeSubtaskPure,
  reopenTodo,
  restoreTodo as restoreTodoPure,
  sanitizeTodos,
  setSubtaskDone as setSubtaskDonePure,
  toggleSubtask as toggleSubtaskPure,
  updateTodo as updateTodoPure,
  type CreateTodoInput,
  type Todo,
} from "./todos.ts";

const DB_NAME = "friday-todos";
const STORE_NAME = "todos";
const DB_VERSION = 1;

/** All todos including tombstones, in storage order (not display order). */
export const todos = writable<Todo[]>([]);
/** True once the first load from IndexedDB (or the in-memory fallback) ran. */
export const todosLoaded = writable<boolean>(false);

let dbPromise: Promise<IDBPDatabase | null> | null = null;

/** Close this module's cached IndexedDB connection (full wipe/logout). */
export async function closeFridayDb(): Promise<void> {
  const pending = dbPromise;
  dbPromise = null;
  if (!pending) return;
  try {
    const db = await pending;
    db?.close();
  } catch {
    // Connection already closed/unavailable; nothing to do.
  }
}
let loadPromise: Promise<Todo[]> | null = null;

function getDb(): Promise<IDBPDatabase | null> {
  if (!dbPromise) {
    dbPromise = (async (): Promise<IDBPDatabase | null> => {
      if (typeof indexedDB === "undefined") return null;
      try {
        return await openDB(DB_NAME, DB_VERSION, {
          upgrade(db) {
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME, { keyPath: "id" });
            }
          },
        });
      } catch (e) {
        console.warn("[Todos] IndexedDB niet beschikbaar, alleen geheugen:", e);
        dbPromise = null;
        return null;
      }
    })();
  }
  return dbPromise;
}

async function persistTodo(todo: Todo): Promise<void> {
  try {
    const db = await getDb();
    if (!db) return;
    await db.put(STORE_NAME, cloneTodo(todo));
  } catch (e) {
    console.warn("[Todos] Opslaan mislukt (geheugen blijft werken):", e);
  }
}

async function persistTodos(list: readonly Todo[]): Promise<void> {
  try {
    const db = await getDb();
    if (!db || list.length === 0) return;
    const tx = db.transaction(STORE_NAME, "readwrite");
    for (const todo of list) await tx.store.put(cloneTodo(todo));
    await tx.done;
  } catch (e) {
    console.warn("[Todos] Opslaan mislukt (geheugen blijft werken):", e);
  }
}

async function deletePersistedTodoIds(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    const db = await getDb();
    if (!db) return;
    const tx = db.transaction(STORE_NAME, "readwrite");
    for (const id of ids) await tx.store.delete(id);
    await tx.done;
  } catch (e) {
    console.warn("[Todos] Records verwijderen mislukt:", e);
  }
}

async function loadFromDb(): Promise<Todo[]> {
  try {
    const db = await getDb();
    if (!db) return [];
    const all = ((await db.getAll(STORE_NAME)) as Todo[]) ?? [];
    return sanitizeTodos(all);
  } catch (e) {
    console.warn("[Todos] Laden mislukt, lege lijst:", e);
    return [];
  }
}

/**
 * Hydrate the store from IndexedDB once (later calls return the current
 * snapshot). Safe to call on every mount and before every mutation — it
 * never overwrites edits made since the first load.
 */
export function loadTodos(): Promise<Todo[]> {
  if (!loadPromise) {
    loadPromise = (async (): Promise<Todo[]> => {
      const loaded = await loadFromDb();
      // Only seed when nothing has been added in the meantime (a mutation
      // that raced the load already called loadTodos() first, so this is
      // normally the empty initial state).
      if (get(todos).length === 0) todos.set(loaded);
      todosLoaded.set(true);
      return get(todos);
    })();
  }
  return loadPromise;
}

/** Force a reload from IndexedDB (e.g. after applying synced entries). */
export async function refreshTodos(): Promise<Todo[]> {
  loadPromise = null;
  const loaded = await loadFromDb();
  todos.set(loaded);
  todosLoaded.set(true);
  return loaded;
}

export function getTodosSnapshot(): Todo[] {
  return get(todos);
}

/** All todos including tombstones — what a sync collector should read. */
export async function getAllTodosIncludingTombstones(): Promise<Todo[]> {
  await loadTodos();
  return cloneTodoList(get(todos));
}

function cloneTodoList(list: readonly Todo[]): Todo[] {
  return list.map(cloneTodo);
}

type TodoPatch = Partial<
  Pick<
    Todo,
    | "title"
    | "notes"
    | "due"
    | "priority"
    | "listId"
    | "repeat"
    | "link"
    | "subtasks"
  >
>;

async function mutate(
  id: string,
  transform: (todo: Todo) => Todo,
): Promise<Todo | null> {
  await loadTodos();
  const current = get(todos).find((t) => t.id === id);
  if (!current) return null;
  const next = transform(current);
  if (next === current) return cloneTodo(current);
  todos.set(get(todos).map((t) => (t.id === id ? next : t)));
  await persistTodo(next);
  return cloneTodo(next);
}

// ------------------------------------------------------------------- CRUD

/**
 * Add a todo. Throws with a Dutch message when the title is empty or the
 * 500-open-todos cap is reached; the page shows `err.message` as-is.
 */
export async function addTodo(input: CreateTodoInput): Promise<Todo> {
  await loadTodos();
  const cap = openTodoCapMessage(get(todos));
  if (cap) throw new Error(cap);
  const todo = createTodo(input);
  todos.set([...get(todos), todo]);
  await persistTodo(todo);
  return cloneTodo(todo);
}

export async function editTodo(
  id: string,
  patch: TodoPatch,
): Promise<Todo | null> {
  return mutate(id, (todo) => updateTodoPure(todo, patch));
}

/** Complete (with repeat rollover) or reopen a todo. Awards no XP, ever. */
export async function setTodoDone(
  id: string,
  done: boolean,
  now: Date | number = Date.now(),
): Promise<Todo | null> {
  return mutate(id, (todo) =>
    done ? completeTodo(todo, now) : reopenTodo(todo, now),
  );
}

export async function toggleTodoById(
  id: string,
  now: Date | number = Date.now(),
): Promise<Todo | null> {
  return mutate(id, (todo) =>
    todo.done ? reopenTodo(todo, now) : completeTodo(todo, now),
  );
}

/** Tombstone a todo (hidden, kept for sync). Returns it so undo can restore. */
export async function removeTodo(
  id: string,
  now: Date | number = Date.now(),
): Promise<Todo | null> {
  return mutate(id, (todo) => deleteTodoPure(todo, now));
}

/** Undo a delete: clears the tombstone. */
export async function restoreTodoById(
  id: string,
  now: Date | number = Date.now(),
): Promise<Todo | null> {
  return mutate(id, (todo) => restoreTodoPure(todo, now));
}

export async function addSubtaskToTodo(
  todoId: string,
  title: string,
): Promise<Todo | null> {
  return mutate(todoId, (todo) => addSubtaskPure(todo, { title }));
}

export async function toggleSubtaskInTodo(
  todoId: string,
  subtaskId: string,
): Promise<Todo | null> {
  return mutate(todoId, (todo) => toggleSubtaskPure(todo, subtaskId));
}

export async function setSubtaskDoneInTodo(
  todoId: string,
  subtaskId: string,
  done: boolean,
): Promise<Todo | null> {
  return mutate(todoId, (todo) => setSubtaskDonePure(todo, subtaskId, done));
}

export async function removeSubtaskFromTodo(
  todoId: string,
  subtaskId: string,
): Promise<Todo | null> {
  return mutate(todoId, (todo) => removeSubtaskPure(todo, subtaskId));
}

// ------------------------------------------------------------ sync/logout

/**
 * Exact-replace the stored list with `incoming` (after sanitizing): ids that
 * were stored but are absent from `incoming` are deleted from IndexedDB as
 * well, so pruning tombstones during sync collect actually sticks.
 *
 * Callers MUST pass the full intended list. Both sync-service callers do:
 * collect passes `pruneTombstones(getAllTodosIncludingTombstones())` and
 * apply passes the full `applySyncEntriesToTodos(snapshot, entries)` merge
 * result (which never drops snapshot ids), so exact-replace cannot lose a
 * record on either path. Records added to the store after this call began
 * (a user edit racing sync) are preserved — the deletion basis is captured
 * synchronously at entry, before any await.
 */
export async function replaceTodosForSync(
  incoming: readonly Todo[],
): Promise<void> {
  const basisAtEntry = get(todosLoaded)
    ? new Set(get(todos).map((t) => t.id))
    : null;
  await loadTodos();
  // Not loaded at entry: capture the basis after hydration so freshly loaded
  // records are not mistaken for concurrent additions below.
  const basisIds = basisAtEntry ?? new Set(get(todos).map((t) => t.id));
  const clean = sanitizeTodos(incoming);
  const cleanIds = new Set(clean.map((t) => t.id));
  const concurrent = get(todos).filter(
    (t) => !basisIds.has(t.id) && !cleanIds.has(t.id),
  );
  todos.set([...clean, ...concurrent]);
  await persistTodos(clean);
  await deletePersistedTodoIds([...basisIds].filter((id) => !cleanIds.has(id)));
}

/** Hard-remove one record (incl. tombstone) from store and IndexedDB. */
export async function clearTodo(id: string): Promise<void> {
  todos.set(get(todos).filter((t) => t.id !== id));
  try {
    const db = await getDb();
    if (db) await db.delete(STORE_NAME, id);
  } catch (e) {
    console.warn("[Todos] Record verwijderen mislukt:", e);
  }
}

/** Forget everything locally — call on logout alongside the other stores. */
export async function clearAllTodos(): Promise<void> {
  todos.set([]);
  todosLoaded.set(false);
  loadPromise = null;
  try {
    const db = await getDb();
    if (db) await db.clear(STORE_NAME);
  } catch (e) {
    console.warn("[Todos] Lijst wissen mislukt:", e);
  }
}

/** Whether another todo could still be added under the open-todos cap. */
export function canAddTodoToStore(): boolean {
  return canAddTodo(get(todos));
}
