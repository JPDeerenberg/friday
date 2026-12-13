/**
 * Tests for the pure todos module (todos.ts) plus a store smoke test.
 *
 * Run: node src/lib/todos.test.ts
 *
 * Fixed "today" for the whole file: Wednesday 7 January 2026 (local noon).
 * That week anchors the weekday expectations: Mon 5, Tue 6, Wed 7, Thu 8,
 * Fri 9, Sat 10, Sun 11, Mon 12 January 2026.
 */
import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { get } from "svelte/store";

import * as todosModule from "./todos.ts";
import {
  MAX_OPEN_TODOS,
  TOMBSTONE_RETENTION_MS,
  addSubtask,
  applySyncEntriesToTodos,
  canAddTodo,
  completeTodo,
  countOpenTodos,
  createTodo,
  deleteTodo,
  isTodoOverdue,
  makeTombstone,
  nextDueDayKey,
  openTodoCapMessage,
  partitionTodoSyncEntries,
  pruneTombstones,
  removeSubtask,
  reopenTodo,
  restoreTodo,
  sanitizeTodo,
  sanitizeTodos,
  selectDueTodayTodos,
  selectOverdueTodos,
  selectTodayTodos,
  sortTodos,
  subtaskProgress,
  syncEntryToTodo,
  todoToSyncEntry,
  todosFromSyncEntries,
  todosToSyncEntries,
  toggleSubtask,
  toggleTodo,
  updateTodo,
  visibleTodos,
  type Todo,
} from "./todos.ts";
import type { SyncEntry } from "./sync-types.ts";

const NOW = new Date(2026, 0, 7, 12, 0, 0); // Wed 2026-01-07 12:00 local
const MS = NOW.getTime();

function make(patch: Partial<Todo> & { title?: string } = {}): Todo {
  return createTodo({ title: "Taak", now: MS, id: "t1", ...patch });
}

test("createTodo applies defaults and trims the title", () => {
  const todo = createTodo({ title: "  Melk halen  ", now: MS, id: "a1" });
  assert.strictEqual(todo.title, "Melk halen");
  assert.strictEqual(todo.id, "a1");
  assert.strictEqual(todo.listId, "inbox");
  assert.strictEqual(todo.priority, "normal");
  assert.strictEqual(todo.done, false);
  assert.deepStrictEqual(todo.subtasks, []);
  assert.strictEqual(todo.rev, 1);
  assert.strictEqual(todo.createdAt, MS);
  assert.strictEqual(todo.updatedAt, MS);
  assert.strictEqual(todo.due, undefined);
  assert.ok(!("notes" in todo) && !("due" in todo) && !("doneAt" in todo));

  assert.throws(() => createTodo({ title: "   ", now: MS }), /titel/);
  assert.throws(
    () => createTodo({ title: "x", due: "2026-02-31", now: MS }),
    /datum/,
  );
  assert.throws(
    () => createTodo({ title: "x", due: "07-01-2026", now: MS }),
    /datum/,
  );
});

test("sanitizeTodo drops junk, keeps tombstones, clamps repeat intervals", () => {
  assert.strictEqual(sanitizeTodo(null), null);
  assert.strictEqual(sanitizeTodo("taak"), null);
  assert.strictEqual(sanitizeTodo({ id: "x" }), null, "title required");
  assert.strictEqual(sanitizeTodo({ title: "zonder id" }), null);

  const clean = sanitizeTodo(
    {
      id: " s1 ",
      title: "  Schoon  ",
      due: "2026-02-31",
      priority: "urgent",
      done: false,
      doneAt: 123,
      repeat: { kind: "custom", intervalDays: 9999 },
      rev: 3,
      createdAt: 100,
      updatedAt: 200,
    },
    MS,
  );
  assert.ok(clean);
  assert.strictEqual(clean.id, "s1");
  assert.strictEqual(clean.title, "Schoon");
  assert.strictEqual(clean.due, undefined, "invalid due is dropped");
  assert.strictEqual(clean.priority, "normal");
  assert.strictEqual(clean.doneAt, undefined, "doneAt only counts when done");
  assert.deepStrictEqual(clean.repeat, {
    kind: "custom",
    intervalDays: 365,
  });
  assert.strictEqual(clean.rev, 3);

  const tombstone = sanitizeTodo(
    { id: "dead", title: "", deletedAt: 500, rev: 2, updatedAt: 500 },
    MS,
  );
  assert.ok(tombstone);
  assert.strictEqual(tombstone.title, "");
  assert.strictEqual(tombstone.deletedAt, 500);

  const list = sanitizeTodos([
    { id: "d", title: "oud", rev: 1, updatedAt: 100 },
    { id: "d", title: "nieuw", rev: 2, updatedAt: 100 },
    "junk",
  ]);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].title, "nieuw");
});

test("nextDueDayKey advances daily/weekly/weekdays/custom", () => {
  assert.strictEqual(
    nextDueDayKey({ kind: "daily" }, "2026-01-07"),
    "2026-01-08",
  );
  assert.strictEqual(
    nextDueDayKey({ kind: "weekly" }, "2026-01-07"),
    "2026-01-14",
  );
  assert.strictEqual(
    nextDueDayKey({ kind: "custom", intervalDays: 3 }, "2026-01-07"),
    "2026-01-10",
  );
  // Weekdays: Thu -> Fri, Fri/Sat/Sun -> Mon.
  assert.strictEqual(
    nextDueDayKey({ kind: "weekdays" }, "2026-01-08"),
    "2026-01-09",
  );
  assert.strictEqual(
    nextDueDayKey({ kind: "weekdays" }, "2026-01-09"),
    "2026-01-12",
  );
  assert.strictEqual(
    nextDueDayKey({ kind: "weekdays" }, "2026-01-10"),
    "2026-01-12",
  );
  assert.strictEqual(
    nextDueDayKey({ kind: "weekdays" }, "2026-01-11"),
    "2026-01-12",
  );
  assert.throws(() => nextDueDayKey({ kind: "daily" }, "2026-13-01"), /datum/);
});

test("completing a repeating todo rolls over instead of closing", () => {
  // Late daily: due Mon, completed Wed -> next is Thu (from today), not Tue.
  const lateDaily = completeTodo(
    make({ due: "2026-01-05", repeat: { kind: "daily" } }),
    NOW,
  );
  assert.strictEqual(lateDaily.done, false);
  assert.strictEqual(lateDaily.due, "2026-01-08");
  assert.ok(!("doneAt" in lateDaily));
  assert.strictEqual(lateDaily.rev, 2);
  assert.strictEqual(lateDaily.updatedAt, MS);

  // Early daily: due Fri, completed Wed -> next is Sat (from the due day).
  const earlyDaily = completeTodo(
    make({ due: "2026-01-09", repeat: { kind: "daily" } }),
    NOW,
  );
  assert.strictEqual(earlyDaily.due, "2026-01-10");

  // Weekly completed on its due weekday window: base is today.
  const weekly = completeTodo(
    make({ due: "2026-01-05", repeat: { kind: "weekly" } }),
    NOW,
  );
  assert.strictEqual(weekly.due, "2026-01-14");

  // Weekdays due Fri, completed Wed -> Mon.
  const weekdays = completeTodo(
    make({ due: "2026-01-09", repeat: { kind: "weekdays" } }),
    NOW,
  );
  assert.strictEqual(weekdays.due, "2026-01-12");

  // No due date at all: rolls from today.
  const noDue = completeTodo(make({ repeat: { kind: "daily" } }), NOW);
  assert.strictEqual(noDue.due, "2026-01-08");

  // Subtasks reset for the next round.
  const withSubs = make({
    repeat: { kind: "weekly" },
    due: "2026-01-07",
    subtasks: [
      { id: "s1", title: "deel 1", done: true },
      { id: "s2", title: "deel 2", done: false },
    ],
  });
  const rolled = completeTodo(withSubs, NOW);
  assert.deepStrictEqual(
    rolled.subtasks.map((s) => s.done),
    [false, false],
  );
  assert.strictEqual(rolled.due, "2026-01-14");
});

test("plain completion sets doneAt; reopening and toggling round-trip", () => {
  const open = make({ due: "2026-01-07" });
  const done = completeTodo(open, MS + 5000);
  assert.strictEqual(done.done, true);
  assert.strictEqual(done.doneAt, MS + 5000);
  assert.strictEqual(done.rev, 2);
  // Completing again is a no-op (same object, no extra revision).
  assert.strictEqual(completeTodo(done, MS + 9000), done);

  const reopened = reopenTodo(done, MS + 6000);
  assert.strictEqual(reopened.done, false);
  assert.ok(!("doneAt" in reopened));
  assert.strictEqual(reopened.rev, 3);

  assert.strictEqual(toggleTodo(open, NOW).done, true);
  assert.strictEqual(toggleTodo(done, NOW).done, false);
});

test("completing a todo produces NO xp ledger event (by design)", () => {
  const done = completeTodo(make({ title: "Eigen taak" }), NOW);
  const rolled = completeTodo(
    make({ title: "Herhalende taak", repeat: { kind: "daily" } }),
    NOW,
  );
  for (const todo of [done, rolled]) {
    assert.ok(!("xp" in todo), "todo carries no xp field");
    assert.ok(!JSON.stringify(todo).includes('"xp"'));
  }
  assert.ok(
    !Object.keys(todosModule).some((key) => /xp/i.test(key)),
    "todos module exports no xp API",
  );
  // Static guard: no quest/XP call exists in the pure module or the store.
  for (const file of ["./todos.ts", "./todos-store.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(
      !/awardXp|recordQuestEvent|applyQuestEvent|creditCardXpOnce|quests-store/.test(
        source,
      ),
      `${file} must not reference the XP/quest system`,
    );
  }
});

test("today/overdue selectors split on the fixed day", () => {
  const todos: Todo[] = [
    make({ id: "overdue", due: "2026-01-05" }),
    make({ id: "today", due: "2026-01-07" }),
    make({ id: "future", due: "2026-01-09" }),
    make({ id: "nodue" }),
    make({ id: "done-late", due: "2026-01-05" }),
    make({ id: "deleted", due: "2026-01-05" }),
  ];
  todos[4] = completeTodo(todos[4], NOW);
  todos[5] = deleteTodo(todos[5], NOW);

  assert.deepStrictEqual(
    selectOverdueTodos(todos, NOW).map((t) => t.id),
    ["overdue"],
  );
  assert.deepStrictEqual(
    selectDueTodayTodos(todos, NOW).map((t) => t.id),
    ["today"],
  );
  // "Vandaag" view = due today + overdue, still excluding done/deleted.
  assert.deepStrictEqual(
    selectTodayTodos(todos, NOW).map((t) => t.id),
    ["overdue", "today"],
  );
  assert.strictEqual(isTodoOverdue(todos[0], NOW), true);
  assert.strictEqual(isTodoOverdue(todos[1], NOW), false);
  assert.strictEqual(countOpenTodos(todos), 4);
});

test("sortTodos: open by due/priority, undated last, done newest first", () => {
  const base = { now: MS };
  const todos: Todo[] = [
    createTodo({
      ...base,
      id: "done-old",
      title: "oud klaar",
      due: "2026-01-05",
    }),
    createTodo({ ...base, id: "nodue-low", title: "laag", priority: "low" }),
    createTodo({
      ...base,
      id: "future-high",
      title: "straks",
      due: "2026-01-09",
      priority: "high",
    }),
    createTodo({
      ...base,
      id: "today-low",
      title: "vandaag",
      due: "2026-01-07",
      priority: "low",
    }),
    createTodo({ ...base, id: "overdue-b", title: "b", due: "2026-01-06" }),
    createTodo({ ...base, id: "overdue-a", title: "a", due: "2026-01-05" }),
    createTodo({ ...base, id: "nodue-high", title: "hoog", priority: "high" }),
    createTodo({ ...base, id: "done-new", title: "nieuw klaar" }),
    createTodo({ ...base, id: "gone", title: "weg", due: "2026-01-01" }),
  ];
  todos[0] = { ...completeTodo(todos[0], MS + 1000) };
  todos[7] = { ...completeTodo(todos[7], MS + 2000) };
  todos[8] = deleteTodo(todos[8], NOW);

  const inputOrder = todos.map((t) => t.id);
  assert.deepStrictEqual(
    sortTodos(todos).map((t) => t.id),
    [
      "overdue-a",
      "overdue-b",
      "today-low",
      "future-high",
      "nodue-high",
      "nodue-low",
      "done-new",
      "done-old",
    ],
  );
  assert.deepStrictEqual(
    todos.map((t) => t.id),
    inputOrder,
    "sorting must not mutate the input array",
  );

  // Same due day: priority breaks the tie before the title does.
  const tie = sortTodos([
    createTodo({
      ...base,
      id: "low",
      title: "AAA",
      due: "2026-01-07",
      priority: "low",
    }),
    createTodo({
      ...base,
      id: "high",
      title: "ZZZ",
      due: "2026-01-07",
      priority: "high",
    }),
  ]);
  assert.deepStrictEqual(
    tie.map((t) => t.id),
    ["high", "low"],
  );
});

test("subtask helpers add/toggle/remove without auto-completing the parent", () => {
  let todo = make({
    subtasks: [{ id: "s1", title: "eerste", done: false }],
  });
  todo = addSubtask(todo, { title: "tweede", id: "s2" }, MS + 1);
  assert.strictEqual(todo.subtasks.length, 2);
  assert.strictEqual(todo.rev, 2);
  // Duplicate id and empty title are no-ops.
  assert.strictEqual(
    addSubtask(todo, { title: "dup", id: "s2" }, MS + 2),
    todo,
  );
  assert.strictEqual(addSubtask(todo, { title: "  " }, MS + 2), todo);

  todo = toggleSubtask(todo, "s1", MS + 3);
  todo = toggleSubtask(todo, "s2", MS + 4);
  assert.deepStrictEqual(subtaskProgress(todo), { done: 2, total: 2 });
  assert.strictEqual(
    todo.done,
    false,
    "all subtasks done does not close the todo",
  );

  todo = removeSubtask(todo, "s1", MS + 5);
  assert.deepStrictEqual(
    todo.subtasks.map((s) => s.id),
    ["s2"],
  );
  assert.strictEqual(removeSubtask(todo, "bestaat-niet", MS + 6), todo);
});

test("updateTodo patches content fields and clears with empty values", () => {
  const todo = make({ notes: "oud", due: "2026-01-07" });
  const edited = updateTodo(
    todo,
    { title: "Nieuw", notes: "  ", due: undefined, priority: "high" },
    MS + 10,
  );
  assert.strictEqual(edited.title, "Nieuw");
  assert.ok(!("notes" in edited), "blank notes clear the field");
  assert.ok(!("due" in edited), "undefined due clears the field");
  assert.strictEqual(edited.priority, "high");
  assert.strictEqual(edited.rev, todo.rev + 1);
  assert.throws(() => updateTodo(todo, { title: " " }, MS), /titel/);
  assert.throws(() => updateTodo(todo, { due: "morgen" }, MS), /datum/);
});

test("tombstones hide, restore revives, and pruning drops only old ones", () => {
  const todo = make({ title: "Tijdelijk" });
  const deleted = deleteTodo(todo, MS + 100);
  assert.strictEqual(deleted.deletedAt, MS + 100);
  assert.strictEqual(deleted.rev, todo.rev + 1);
  assert.deepStrictEqual(
    visibleTodos([todo, deleted]).map((t) => t.id),
    ["t1"],
  );
  assert.strictEqual(
    deleteTodo(deleted, MS + 200),
    deleted,
    "double delete is a no-op",
  );

  const viaAlias = makeTombstone(todo, MS + 100);
  assert.strictEqual(viaAlias.deletedAt, MS + 100);

  const restored = restoreTodo(deleted, MS + 300);
  assert.ok(!("deletedAt" in restored));
  assert.strictEqual(restored.rev, deleted.rev + 1);
  assert.strictEqual(restored.title, "Tijdelijk");

  const day = 24 * 60 * 60 * 1000;
  const old = deleteTodo(make({ id: "old" }), MS - 40 * day);
  const recent = deleteTodo(make({ id: "recent" }), MS - 1 * day);
  assert.deepStrictEqual(
    pruneTombstones([todo, old, recent], MS).map((t) => t.id),
    ["t1", "recent"],
  );
});

test("open-todos cap is 500 (done todos do not count)", () => {
  assert.strictEqual(MAX_OPEN_TODOS, 500);
  const open: Todo[] = Array.from({ length: 500 }, (_, i) =>
    createTodo({ title: `taak ${i}`, id: `cap-${i}`, now: MS }),
  );
  assert.strictEqual(countOpenTodos(open), 500);
  assert.strictEqual(canAddTodo(open), false);
  assert.match(openTodoCapMessage(open) ?? "", /500/);

  const almostFull = open.slice(0, 499);
  assert.strictEqual(canAddTodo(almostFull), true);
  assert.strictEqual(openTodoCapMessage(almostFull), null);

  const withDone = [...almostFull, completeTodo(open[499], NOW)];
  assert.strictEqual(countOpenTodos(withDone), 499);
  assert.strictEqual(canAddTodo(withDone), true);
});

test("sync entry mapping uses todo:<id> keys and deleted tombstones", () => {
  const todo = make({
    title: "Sync mij",
    due: "2026-01-09",
    subtasks: [{ id: "s1", title: "deel", done: true }],
  });
  const entry = todoToSyncEntry(todo, "device-a");
  assert.strictEqual(entry.key, "todo:t1");
  assert.strictEqual(entry.category, "todos");
  assert.strictEqual(entry.rev, todo.rev);
  assert.strictEqual(entry.updatedAt, MS);
  assert.strictEqual(entry.device, "device-a");
  assert.deepStrictEqual(entry.value, todo);

  // The entry value is a copy: mutating it must not touch the source todo.
  (entry.value as Todo).subtasks[0].done = false;
  assert.strictEqual(todo.subtasks[0].done, true);

  const deleted = todoToSyncEntry(deleteTodo(todo, MS + 50), "device-a");
  assert.strictEqual(deleted.key, "todo:t1");
  assert.strictEqual(deleted.deleted, true);
  assert.ok(!("value" in deleted), "tombstone entries carry no value");

  const revived = syncEntryToTodo(entry);
  assert.ok(revived);
  assert.strictEqual(revived.id, "t1");
  assert.strictEqual(revived.title, "Sync mij");
  assert.strictEqual(revived.rev, entry.rev);

  const tombstone = syncEntryToTodo(deleted);
  assert.ok(tombstone);
  assert.strictEqual(tombstone.title, "");
  assert.strictEqual(tombstone.deletedAt, MS + 50);

  assert.strictEqual(syncEntryToTodo({ ...entry, category: "plan" }), null);
  assert.strictEqual(syncEntryToTodo({ ...entry, key: "plan.x" }), null);
  assert.deepStrictEqual(todosToSyncEntries([todo], "d").length, 1);
});

test("applySyncEntriesToTodos merges rev-wise and cannot resurrect", () => {
  const local = make({ title: "lokaal" }); // rev 1 @ MS
  const newerRemote: SyncEntry = {
    key: "todo:t1",
    category: "todos",
    rev: 3,
    updatedAt: MS + 3000,
    device: "device-b",
    value: { ...local, title: "remote nieuw", rev: 3, updatedAt: MS + 3000 },
  };
  const olderRemote: SyncEntry = {
    ...newerRemote,
    rev: 0,
    updatedAt: MS - 1000,
    value: { ...local, title: "remote oud" },
  };
  const merged = applySyncEntriesToTodos([local], [olderRemote, newerRemote]);
  assert.strictEqual(merged[0].title, "remote nieuw");

  const tombstone: SyncEntry = {
    key: "todo:t1",
    category: "todos",
    rev: 4,
    updatedAt: MS + 4000,
    device: "device-b",
    deleted: true,
  };
  const afterDelete = applySyncEntriesToTodos(merged, [tombstone]);
  assert.strictEqual(afterDelete[0].deletedAt, MS + 4000);
  assert.strictEqual(
    afterDelete[0].title,
    "remote nieuw",
    "content survives on the tombstone",
  );

  // A stale upsert arriving after the delete must not resurrect the todo,
  // in either entry order.
  const staleValue = syncEntryToTodo({ ...newerRemote, rev: 2 });
  assert.ok(staleValue);
  const staleEntry: SyncEntry = todoToSyncEntry(staleValue, "device-b");
  for (const entries of [
    [tombstone, staleEntry],
    [staleEntry, tombstone],
  ]) {
    const out = applySyncEntriesToTodos([local], entries);
    assert.strictEqual(out[0].deletedAt, MS + 4000);
  }

  // Fresh device: a lone tombstone still lands as a placeholder so a later
  // stale value cannot resurrect it either.
  const fresh = todosFromSyncEntries([tombstone]);
  assert.strictEqual(fresh.length, 1);
  assert.strictEqual(fresh[0].deletedAt, MS + 4000);

  // Non-todos entries are ignored.
  const ignored = applySyncEntriesToTodos(
    [local],
    [
      {
        key: "plan.x",
        category: "plan",
        rev: 9,
        updatedAt: MS,
        device: "device-b",
        value: { id: "x" },
      },
    ],
  );
  assert.deepStrictEqual(ignored, [local]);
});

test("partitionTodoSyncEntries keeps only todos entries (incl. tombstones)", () => {
  const todo = make({ title: "Alleen voor partition" });
  const valueEntry = todoToSyncEntry(todo, "device-a");
  const tombstoneEntry = todoToSyncEntry(deleteTodo(todo, MS + 50), "device-a");
  const mixed: SyncEntry[] = [
    {
      key: "plan.p1",
      category: "plan",
      rev: 9,
      updatedAt: MS,
      device: "device-b",
      value: { id: "p1" },
    },
    valueEntry,
    // Right key, wrong category.
    {
      key: "todo:t1",
      category: "plan",
      rev: 9,
      updatedAt: MS,
      device: "device-b",
      value: todo,
    },
    // Right category, wrong key.
    {
      key: "settings.startPage",
      category: "todos",
      rev: 1,
      updatedAt: MS,
      device: "device-b",
      value: "dashboard",
    },
    tombstoneEntry,
  ];
  const partitioned = partitionTodoSyncEntries(mixed);
  assert.deepEqual(partitioned, [valueEntry, tombstoneEntry]);
  assert.deepEqual(partitionTodoSyncEntries([]), []);

  // The partition is exactly what applySyncEntriesToTodos consumes.
  const applied = applySyncEntriesToTodos([], partitioned);
  assert.strictEqual(applied.length, 1);
  assert.strictEqual(applied[0].title, "Alleen voor partition");
  assert.strictEqual(applied[0].deletedAt, MS + 50);
});

test("store smoke test: in-memory CRUD without IndexedDB (node)", async () => {
  // Plain `node todos.test.ts` has no indexedDB global: the store must fall
  // back to memory instead of crashing (lazy init), and still do full CRUD.
  const store = await import("./todos-store.ts");
  await store.clearAllTodos();

  const added = await store.addTodo({
    title: "Melk halen",
    id: "store-1",
    now: MS,
  });
  assert.strictEqual(added.title, "Melk halen");
  assert.strictEqual(get(store.todos).length, 1);
  assert.strictEqual(get(store.todosLoaded), true);

  const done = await store.setTodoDone("store-1", true, MS + 1000);
  assert.strictEqual(done?.done, true);
  assert.ok(done && !("xp" in done), "store completion awards no XP either");

  const removed = await store.removeTodo("store-1", MS + 2000);
  assert.strictEqual(removed?.deletedAt, MS + 2000);
  assert.strictEqual(visibleTodos(get(store.todos)).length, 0);

  const restored = await store.restoreTodoById("store-1", MS + 3000);
  assert.strictEqual(restored?.deletedAt, undefined);
  assert.strictEqual(visibleTodos(get(store.todos)).length, 1);

  await store.clearAllTodos();
  assert.deepStrictEqual(get(store.todos), []);
});

test("store replaceTodosForSync exact-replaces: pruned tombstone leaves storage", async () => {
  // Regression: replaceTodosForSync used to be upsert-only, so a tombstone
  // pruned by sync-service collect (replaceTodosForSync(prunedTodos)) never
  // left the store/IndexedDB. Both sync callers pass a full intended list
  // (collect: pruned getAllTodosIncludingTombstones(); apply: full
  // applySyncEntriesToTodos(snapshot, entries) merge), so exact-replace is
  // safe. In-memory fallback (no indexedDB in plain node) exercises the
  // same store semantics.
  const store = await import("./todos-store.ts");
  await store.clearAllTodos();

  await store.addTodo({ title: "Blijft", id: "keep-1", now: MS });
  await store.addTodo({ title: "Wordt verwijderd", id: "prune-1", now: MS });
  await store.removeTodo("prune-1", MS + 1000);

  // Apply path first: a remote update + a brand-new remote todo merge in,
  // and the local tombstone is preserved (apply never drops ids).
  const remoteKeep = createTodo({
    title: "Remote versie",
    id: "keep-1",
    now: MS + 5000,
  });
  const remoteNew = createTodo({
    title: "Van ander apparaat",
    id: "remote-1",
    now: MS + 6000,
  });
  await store.replaceTodosForSync(
    applySyncEntriesToTodos(store.getTodosSnapshot(), [
      ...todosToSyncEntries([remoteKeep], "device-b"),
      ...todosToSyncEntries([remoteNew], "device-b"),
    ]),
  );
  const afterApply = await store.getAllTodosIncludingTombstones();
  assert.deepStrictEqual(afterApply.map((t) => t.id).sort(), [
    "keep-1",
    "prune-1",
    "remote-1",
  ]);
  assert.strictEqual(
    afterApply.find((t) => t.id === "keep-1")?.title,
    "Remote versie",
  );

  // Collect path: pruned list replaces storage exactly — the expired
  // tombstone is gone from getAllTodosIncludingTombstones(), not just
  // hidden from the UI.
  const pruned = pruneTombstones(
    afterApply,
    MS + 1000 + TOMBSTONE_RETENTION_MS + 1000,
  );
  assert.ok(!pruned.some((t) => t.id === "prune-1"));
  await store.replaceTodosForSync(pruned);
  const afterPrune = await store.getAllTodosIncludingTombstones();
  assert.deepStrictEqual(afterPrune.map((t) => t.id).sort(), [
    "keep-1",
    "remote-1",
  ]);
  assert.ok(
    !("deletedAt" in (afterPrune.find((t) => t.id === "keep-1") as Todo)),
  );

  // A todo added while a replace is in flight is not deleted by it.
  const pending = store.replaceTodosForSync(afterPrune);
  await store.addTodo({
    title: "Tijdens sync toegevoegd",
    id: "during-1",
    now: MS + 7000,
  });
  await pending;
  const afterRace = await store.getAllTodosIncludingTombstones();
  assert.deepStrictEqual(afterRace.map((t) => t.id).sort(), [
    "during-1",
    "keep-1",
    "remote-1",
  ]);

  await store.clearAllTodos();
});
