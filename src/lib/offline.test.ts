/**
 * Offline-opslag: live resultaat wordt bewaard, bij een fout komt de bewaarde
 * kopie terug, agenda-items worden per bereik vervangen, uitzetten wist.
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/offline.test.ts
 */
import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert";
import { get } from "svelte/store";

import {
  clearOffline,
  clearRangeProgress,
  deleteFilesForOwner,
  hasStored,
  isConnectivityError,
  isQuotaExceededError,
  loadDownloadedPath,
  loadFile,
  loadIdentity,
  loadItem,
  loadLastRun,
  loadRange,
  loadRangeProgress,
  MAX_OFFLINE_FILE_BYTES,
  offlineStatus,
  orderAssignmentsForDetails,
  pruneFilesToLimit,
  pruneItemsBefore,
  pruneOfflineByPolicy,
  reconcileRange,
  reconcileStoredMessages,
  saveDownloadedPath,
  saveFile,
  saveIdentity,
  saveLastRun,
  saveRange,
  saveRangeProgress,
  setOfflineEnabled,
  withOffline,
  withOfflineMeta,
  withOfflineRange,
  withOfflineRangeMeta,
} from "./offline.ts";
import {
  assignmentFetchWindow,
  attachmentPrefetchAction,
  mergeAssignmentsById,
  selectAssignmentTargets,
  shiftDay,
} from "./offline-policy.ts";
import {
  __resetWebCircuitForTests,
  noteWebServerFailure,
} from "./web-circuit.ts";
import { WebApiError } from "./backend.ts";
import { logError, logInfo, logWarn } from "./logger.ts";

type Ev = { Id: number; Start: string; t: string };
const ev = (Id: number, d: string, t = "x"): Ev => ({
  Id,
  Start: `${d}T08:00:00Z`,
  t,
});
const boom = () => Promise.reject(new Error("Magister is down"));

type Hw = { Id: number; InleverenVoor: string };
const hw = (Id: number, d: string): Hw => ({
  Id,
  InleverenVoor: `${d}T23:59:00Z`,
});

const calendarArgs = (
  start: string,
  end: string,
  fetcher: () => Promise<Ev[]>,
) => ({
  kind: "calendar",
  pid: 7,
  start,
  end,
  fetcher,
  idOf: (e: Ev) => e.Id,
  dateOf: (e: Ev) => e.Start,
  // Deze tests gaan over de opslag/terugval, niet over stale-while-revalidate.
  liveFirst: true,
});

const assignmentArgs = (
  start: string,
  end: string,
  fetcher: () => Promise<Hw[]>,
) => ({
  kind: "assignments",
  pid: 7,
  start,
  end,
  fetcher,
  idOf: (a: Hw) => a.Id,
  dateOf: (a: Hw) => a.InleverenVoor,
  liveFirst: true,
});

test("live result is saved and returned; failure falls back to the copy", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  assert.deepStrictEqual(await withOffline("k1", async () => ({ n: 1 })), {
    n: 1,
  });
  assert.strictEqual(get(offlineStatus).stale, false);

  const out = await withOffline("k1", boom as () => Promise<{ n: number }>, {
    liveFirst: true,
  });
  assert.deepStrictEqual(out, { n: 1 });
  assert.strictEqual(get(offlineStatus).stale, true);

  // a later live success clears the offline banner again
  await withOffline("k1", async () => ({ n: 2 }), { liveFirst: true });
  assert.strictEqual(get(offlineStatus).stale, false);
});

test("without a saved copy the original error is thrown", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await assert.rejects(() => withOffline("nothing", boom), /Magister is down/);
});

test("merge keeps earlier entries (bulk grade info)", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  const merge = (a: Record<number, number>, b: Record<number, number>) => ({
    ...a,
    ...b,
  });
  await withOffline("bulk", async () => ({ 1: 10 }), { merge });
  await withOffline("bulk", async () => ({ 2: 20 }), {
    merge,
    liveFirst: true,
  });
  const out = await withOffline(
    "bulk",
    boom as () => Promise<Record<number, number>>,
  );
  assert.deepStrictEqual(out, { 1: 10, 2: 20 });
});

test("skipStore (searches) is never saved", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOffline("search", async () => [1], { skipStore: true });
  await assert.rejects(() => withOffline("search", boom));
});

test("range: live replaces only its own window, failure serves saved items", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  const args = (start: string, end: string, fetcher: () => Promise<Ev[]>) => ({
    kind: "calendar",
    pid: 7,
    start,
    end,
    fetcher,
    idOf: (e: Ev) => e.Id,
    dateOf: (e: Ev) => e.Start,
  });
  await withOfflineRange(
    args("2026-11-01", "2026-11-14", async () => [
      ev(1, "2026-11-02"),
      ev(2, "2026-11-10"),
    ]),
  );
  await withOfflineRange(
    args("2026-11-15", "2026-11-28", async () => [ev(3, "2026-11-16")]),
  );
  // Week 1 is fetched again: event 2 was cancelled/removed in Magister.
  await withOfflineRange(
    args("2026-11-01", "2026-11-14", async () => [
      ev(1, "2026-11-02", "changed"),
    ]),
  );

  const offline = await withOfflineRange(
    args("2026-11-01", "2026-11-30", boom),
  );
  assert.deepStrictEqual(offline.map((e) => e.Id).sort(), [1, 3]);
  assert.strictEqual(offline.find((e) => e.Id === 1)!.t, "changed");

  // another person never sees these
  assert.strictEqual(
    await loadRange("calendar", 8, "2026-01-01", "2027-01-01"),
    null,
  );

  await pruneItemsBefore("calendar", 7, "2026-11-10");
  const left = await loadRange<Ev>("calendar", 7, "2026-01-01", "2027-01-01");
  assert.deepStrictEqual(
    left!.items.map((e) => e.Id),
    [3],
  );
});

test("range: fresh empty result clears exactly the successful window", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => [
      ev(1, "2026-11-02"),
      ev(2, "2026-11-10"),
    ]),
  );
  await withOfflineRange(
    calendarArgs("2026-11-15", "2026-11-28", async () => [ev(3, "2026-11-16")]),
  );

  // Magister says the first window is now empty (lessons cancelled/removed).
  const fresh = await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => []),
  );
  assert.deepStrictEqual(fresh, []);
  assert.strictEqual(
    await loadRange("calendar", 7, "2026-11-01", "2026-11-14"),
    null,
  );
  // The neighbouring window must survive: we never touch records outside the
  // range that was just fetched successfully.
  const next = await loadRange<Ev>("calendar", 7, "2026-11-15", "2026-11-28");
  assert.deepStrictEqual(
    next!.items.map((e) => e.Id),
    [3],
  );
  assert.ok(await loadItem("calendar", 7, 3));
});

test("range: stale item with empty or invalid date is removed", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => [
      ev(1, "2026-11-02"),
      { Id: 98, Start: "not-a-date", t: "invalid" },
      { Id: 99, Start: "", t: "empty" },
    ]),
  );
  assert.ok(await loadItem("calendar", 7, 98));
  assert.ok(await loadItem("calendar", 7, 99));

  // Both records cannot be attributed to a window; a successful replace of
  // this range must clean them up because they are no longer fresh.
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => [
      ev(1, "2026-11-02"),
      ev(2, "2026-11-03"),
    ]),
  );
  assert.strictEqual(await loadItem("calendar", 7, 98), null);
  assert.strictEqual(await loadItem("calendar", 7, 99), null);
  const hit = await loadRange<Ev>("calendar", 7, "2026-11-01", "2026-11-14");
  assert.deepStrictEqual(
    hit!.items.map((e) => e.Id),
    [1, 2],
  );
});

test("range: failed fetch returns the stored window and keeps it", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => [
      ev(1, "2026-11-02"),
      ev(2, "2026-11-10"),
    ]),
  );

  const fallback = await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", boom),
  );
  assert.deepStrictEqual(
    fallback.map((e) => e.Id),
    [1, 2],
  );
  // A failed fetch must never delete or overwrite the saved range.
  const stored = await loadRange<Ev>("calendar", 7, "2026-11-01", "2026-11-14");
  assert.deepStrictEqual(
    stored!.items.map((e) => e.Id),
    [1, 2],
  );
  assert.strictEqual(stored!.items[0].t, "x");
});

test("range: moved item is overwritten in place, never duplicated", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => [ev(1, "2026-11-05")]),
  );
  // The same event (same id) moved to December.
  await withOfflineRange(
    calendarArgs("2026-12-01", "2026-12-14", async () => [
      ev(1, "2026-12-05", "moved"),
    ]),
  );
  // Refetching the old window must leave the moved copy alone: its stored
  // date is genuinely outside this window.
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => []),
  );

  assert.strictEqual(
    await loadRange("calendar", 7, "2026-11-01", "2026-11-14"),
    null,
  );
  const dec = await loadRange<Ev>("calendar", 7, "2026-12-01", "2026-12-14");
  assert.deepStrictEqual(
    dec!.items.map((e) => e.Id),
    [1],
  );
  assert.strictEqual(dec!.items[0].t, "moved");
  const all = await loadRange<Ev>("calendar", 7, "2026-01-01", "2026-12-31");
  assert.strictEqual(all!.items.length, 1);
});

test("range: invalid payload aborts the replace and keeps stored data", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => [
      ev(1, "2026-11-02"),
      ev(2, "2026-11-10"),
    ]),
  );

  // An item without a usable id must abort the whole replace, not silently
  // drop it and delete everything else in the window.
  const bad = [
    { Id: undefined, Start: "2026-11-03T08:00:00Z", t: "bad" },
  ] as unknown as Ev[];
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => bad),
  );
  // A non-array payload must also leave the stored range untouched.
  await withOfflineRange(
    calendarArgs(
      "2026-11-01",
      "2026-11-14",
      async () => ({ nope: true }) as unknown as Ev[],
    ),
  );

  const stored = await loadRange<Ev>("calendar", 7, "2026-11-01", "2026-11-14");
  assert.deepStrictEqual(
    stored!.items.map((e) => e.Id),
    [1, 2],
  );
});

test("assignments: prune removes old homework and ignores invalid cutoffs", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOfflineRange(
    assignmentArgs("2026-01-01", "2026-12-31", async () => [
      hw(1, "2026-09-01"),
      hw(2, "2026-10-15"),
      hw(3, "2026-11-20"),
    ]),
  );

  // A broken cutoff (e.g. from a bad clock/locale) must not wipe anything.
  await pruneItemsBefore("assignments", 7, "not-a-date");
  assert.strictEqual(
    (await loadRange<Hw>("assignments", 7, "2026-01-01", "2026-12-31"))!.items
      .length,
    3,
  );

  await pruneItemsBefore("assignments", 7, "2026-10-01");
  const left = await loadRange<Hw>(
    "assignments",
    7,
    "2026-01-01",
    "2026-12-31",
  );
  assert.deepStrictEqual(
    left!.items.map((a) => a.Id),
    [2, 3],
  );
});

test("range: failed write rolls back the whole replace", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => [
      ev(1, "2026-11-02"),
      ev(2, "2026-11-10"),
    ]),
  );

  // IndexedDB cannot clone a function, so the insert fails after record 1 was
  // already deleted. The transaction must roll back instead of leaving a
  // half-empty range (record 1 gone, record 2 changed).
  const poison = {
    Id: 9,
    Start: "2026-11-04T08:00:00Z",
    t: "poison",
    notCloneable: () => {},
  } as unknown as Ev;
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => [
      poison,
      ev(2, "2026-11-10", "changed"),
    ]),
  );

  const stored = await loadRange<Ev>("calendar", 7, "2026-11-01", "2026-11-14");
  assert.deepStrictEqual(
    stored!.items.map((e) => e.Id),
    [1, 2],
  );
  assert.strictEqual(stored!.items.find((e) => e.Id === 2)!.t, "x");
  assert.strictEqual(await loadItem("calendar", 7, 9), null);
});

test("disabling storage stops saving and clearOffline wipes it", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOffline("a", async () => 1);
  setOfflineEnabled(false);
  await withOffline("b", async () => 2); // passthrough, not saved
  await assert.rejects(() => withOffline("b", boom)); // disabled: plain error
  setOfflineEnabled(true);
  await assert.rejects(() => withOffline("b", boom)); // never saved
  assert.strictEqual(await withOffline("a", boom as () => Promise<number>), 1);
  await clearOffline();
  await assert.rejects(() => withOffline("a", boom));
});

test("files over 5 MB are not saved, small ones are", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  const small = new Blob(["hello"]);
  assert.strictEqual(await saveFile("u1", small, "a.txt"), true);
  assert.strictEqual((await loadFile("u1"))!.name, "a.txt");
  const big = new Blob([new Uint8Array(MAX_OFFLINE_FILE_BYTES + 1)]);
  assert.strictEqual(await saveFile("u2", big, "big.bin"), false);
  assert.strictEqual(await loadFile("u2"), null);
});

test("identity and downloaded path survive for offline cold starts", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await saveIdentity({ personId: 42, account: { naam: "x" }, picture: null });
  assert.strictEqual((await loadIdentity())!.personId, 42);
  await saveDownloadedPath("url", "/data/file.pdf");
  assert.strictEqual(await loadDownloadedPath("url"), "/data/file.pdf");
  setOfflineEnabled(false);
  assert.strictEqual(await loadIdentity(), null);
  setOfflineEnabled(true);
});

test("withOfflineMeta reports live data vs a saved copy", async () => {
  setOfflineEnabled(true);
  await clearOffline();

  const live = await withOfflineMeta("meta-key", async () => ({ n: 1 }));
  assert.deepStrictEqual(live, {
    data: { n: 1 },
    stale: false,
    savedAt: null,
    error: null,
  });

  const stale = await withOfflineMeta(
    "meta-key",
    boom as () => Promise<{ n: number }>,
    { liveFirst: true },
  );
  assert.deepStrictEqual(stale.data, { n: 1 });
  assert.strictEqual(stale.stale, true);
  assert.strictEqual(typeof stale.savedAt, "number");
  assert.ok(stale.error);

  // A later live success is reported as live again.
  const again = await withOfflineMeta("meta-key", async () => ({ n: 2 }), {
    liveFirst: true,
  });
  assert.strictEqual(again.stale, false);
  assert.deepStrictEqual(again.data, { n: 2 });
});

test("range meta with persist:false never repopulates the store", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOfflineRangeMeta(
    calendarArgs("2026-11-01", "2026-11-14", async () => [ev(1, "2026-11-02")]),
  );

  const history = await withOfflineRangeMeta({
    ...calendarArgs("2013-01-01", "2026-11-30", async () => [
      ev(1, "2026-11-02"),
      ev(2, "2014-01-01"),
    ]),
    persist: false,
  });
  assert.strictEqual(history.stale, false);
  assert.deepStrictEqual(
    history.data.map((e) => e.Id),
    [1, 2],
  );
  // The old history item was shown live but must not be stored.
  assert.strictEqual(
    await loadRange("calendar", 7, "2013-01-01", "2014-12-31"),
    null,
  );
  const kept = await loadRange<Ev>("calendar", 7, "2026-11-01", "2026-11-14");
  assert.deepStrictEqual(
    kept!.items.map((e) => e.Id),
    [1],
  );

  const fallback = await withOfflineRangeMeta({
    ...calendarArgs("2013-01-01", "2026-11-30", boom),
    persist: false,
  });
  assert.strictEqual(fallback.stale, true);
  assert.deepStrictEqual(
    fallback.data.map((e) => e.Id),
    [1],
  );
});

test("connectivity errors are separated from 401/429", () => {
  assert.strictEqual(isConnectivityError({ status: 0 }), true);
  assert.strictEqual(isConnectivityError({ status: 502 }), true);
  assert.strictEqual(isConnectivityError({ status: 503 }), true);
  assert.strictEqual(isConnectivityError({ status: 504 }), true);
  assert.strictEqual(
    isConnectivityError(new TypeError("Failed to fetch")),
    true,
  );
  assert.strictEqual(isConnectivityError(new Error("offline-timeout")), true);
  assert.strictEqual(isConnectivityError(new Error("offline")), true);
  assert.strictEqual(isConnectivityError(new Error("request timed out")), true);
  assert.strictEqual(isConnectivityError({ status: 401 }), false);
  assert.strictEqual(isConnectivityError({ status: 429 }), false);
  assert.strictEqual(isConnectivityError(new Error("Magister is down")), false);
  assert.strictEqual(isConnectivityError(null), false);
});

test("last run summary is persisted for Settings", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  assert.strictEqual(await loadLastRun(), null);

  await saveLastRun({
    at: 123,
    done: 4,
    failed: ["opdrachten", "berichten"],
    offline: false,
  });
  assert.deepStrictEqual(await loadLastRun(), {
    at: 123,
    done: 4,
    failed: ["opdrachten", "berichten"],
    offline: false,
  });
});

test("assignment details: upcoming first, then recent overdue", () => {
  const items = [
    { Id: 1, InleverenVoor: "2026-01-10T23:59:00Z", Afgesloten: false },
    { Id: 2, InleverenVoor: "2026-12-05T23:59:00Z", Afgesloten: false },
    { Id: 3, InleverenVoor: "2026-12-20T23:59:00Z", Afgesloten: false },
    { Id: 4, InleverenVoor: "2026-11-01T23:59:00Z", Afgesloten: false },
    { Id: 5, InleverenVoor: "2026-12-01T23:59:00Z", Afgesloten: false },
    { Id: 6, InleverenVoor: "2026-12-10T23:59:00Z", Afgesloten: true },
  ];
  assert.deepStrictEqual(
    orderAssignmentsForDetails(items, "2026-12-05").map((a) => a.Id),
    [2, 3, 5, 4, 1],
  );
});

test("open breaker returns the saved copy immediately, without calling the fetcher", async () => {
  setOfflineEnabled(true);
  __resetWebCircuitForTests();
  await clearOffline();
  await withOffline("breaker", async () => ({ n: 1 }), { liveFirst: true });

  noteWebServerFailure(new TypeError("Failed to fetch"));
  noteWebServerFailure(new TypeError("Failed to fetch"));

  let called = false;
  const started = Date.now();
  const out = await withOfflineMeta("breaker", async () => {
    called = true;
    return { n: 2 };
  });
  assert.deepStrictEqual(out.data, { n: 1 });
  assert.strictEqual(out.stale, true);
  assert.strictEqual(typeof out.savedAt, "number");
  assert.strictEqual(called, false);
  assert.ok(Date.now() - started < 2000, "must not wait for the live timeout");

  // A page-level timestamp is available for the banner.
  assert.strictEqual(typeof get(offlineStatus).pages.breaker, "number");

  __resetWebCircuitForTests();
});

test("open breaker also serves a saved range immediately", async () => {
  setOfflineEnabled(true);
  __resetWebCircuitForTests();
  await clearOffline();
  await withOfflineRange(
    calendarArgs("2026-11-01", "2026-11-14", async () => [ev(1, "2026-11-02")]),
  );
  noteWebServerFailure(new TypeError("Failed to fetch"));
  noteWebServerFailure(new TypeError("Failed to fetch"));

  let called = false;
  const out = await withOfflineRangeMeta(
    calendarArgs("2026-11-01", "2026-11-14", async () => {
      called = true;
      return [];
    }),
  );
  assert.strictEqual(out.stale, true);
  assert.deepStrictEqual(
    out.data.map((e) => e.Id),
    [1],
  );
  assert.strictEqual(called, false);
  __resetWebCircuitForTests();
});

test("saved copy is shown first and revalidated (SWR); liveFirst waits for live", async () => {
  setOfflineEnabled(true);
  __resetWebCircuitForTests();
  await clearOffline();
  await withOffline("swr", async () => ({ n: 1 }), { liveFirst: true });

  const quick = await withOfflineMeta("swr", async () => ({ n: 2 }));
  assert.deepStrictEqual(quick.data, { n: 1 });
  assert.strictEqual(quick.stale, false);
  assert.strictEqual(typeof quick.savedAt, "number");

  // The background refresh writes n=2 without blocking the caller.
  await new Promise((r) => setTimeout(r, 50));
  const afterBackground = await withOfflineMeta(
    "swr",
    boom as () => Promise<{ n: number }>,
    { liveFirst: true },
  );
  assert.deepStrictEqual(afterBackground.data, { n: 2 });

  const live = await withOfflineMeta("swr", async () => ({ n: 3 }), {
    liveFirst: true,
  });
  assert.deepStrictEqual(live.data, { n: 3 });
  assert.strictEqual(live.stale, false);
  assert.strictEqual(live.savedAt, null);
  __resetWebCircuitForTests();
});

test("without a saved copy an open breaker throws a Dutch WebApiError 503", async () => {
  setOfflineEnabled(true);
  __resetWebCircuitForTests();
  await clearOffline();
  noteWebServerFailure(new TypeError("Failed to fetch"));
  noteWebServerFailure(new TypeError("Failed to fetch"));

  let called = false;
  await assert.rejects(
    () =>
      withOffline("no-copy", async () => {
        called = true;
        return 1;
      }),
    (e: unknown) =>
      e instanceof WebApiError &&
      e.status === 503 &&
      /Server niet bereikbaar/.test(e.message),
  );
  assert.strictEqual(called, false);
  __resetWebCircuitForTests();
});

test("attachments are pruned LRU-style and owner files follow pruned homework", async () => {
  setOfflineEnabled(true);
  __resetWebCircuitForTests();
  await clearOffline();

  await saveFile("a", new Blob(["aaaa"]), "a.txt");
  await new Promise((r) => setTimeout(r, 5));
  await saveFile("b", new Blob(["bb"]), "b.txt");
  await new Promise((r) => setTimeout(r, 5));
  await saveFile("c", new Blob(["ccc"]), "c.txt");
  await new Promise((r) => setTimeout(r, 5));
  // Reading "a" makes it the most recently used; "b" is now the oldest.
  assert.ok(await loadFile("a"));

  const removed = await pruneFilesToLimit(4);
  assert.strictEqual(removed, 2);
  assert.ok(await loadFile("a"));
  assert.strictEqual(await loadFile("b"), null);
  assert.strictEqual(await loadFile("c"), null);

  await withOfflineRange(
    assignmentArgs("2026-11-01", "2026-11-30", async () => [
      hw(1, "2026-11-10"),
    ]),
  );
  await saveFile("owner-file", new Blob(["x"]), "huiswerk.pdf", "assignment:1");
  assert.ok(await loadFile("owner-file"));
  await pruneItemsBefore("assignments", 7, "2026-11-15");
  assert.strictEqual(await loadFile("owner-file"), null);
  assert.strictEqual(await deleteFilesForOwner("assignment:1"), 0);
  __resetWebCircuitForTests();
});

test("quota errors are detected and a write prunes once before retrying", async () => {
  setOfflineEnabled(true);
  __resetWebCircuitForTests();
  await clearOffline();
  assert.strictEqual(
    isQuotaExceededError({ name: "QuotaExceededError" }),
    true,
  );
  assert.strictEqual(
    isQuotaExceededError(new DOMException("full", "QuotaExceededError")),
    true,
  );
  assert.strictEqual(isQuotaExceededError(new Error("nope")), false);

  const originalPut = IDBObjectStore.prototype.put;
  let thrown = false;
  // The first KV write fails as if the browser quota is full; the recovery
  // path prunes and retries, so the value must still land.
  IDBObjectStore.prototype.put = function (
    this: IDBObjectStore,
    ...args: Parameters<IDBObjectStore["put"]>
  ) {
    if (this.name === "kv" && !thrown) {
      thrown = true;
      throw new DOMException("full", "QuotaExceededError");
    }
    return originalPut.apply(this, args);
  } as typeof IDBObjectStore.prototype.put;
  try {
    await withOffline("quota", async () => ({ ok: true }), {
      liveFirst: true,
    });
  } finally {
    IDBObjectStore.prototype.put = originalPut;
  }
  assert.strictEqual(thrown, true);
  const recovered = await withOfflineMeta(
    "quota",
    boom as () => Promise<{ ok: boolean }>,
    { liveFirst: true },
  );
  assert.deepStrictEqual(recovered.data, { ok: true });
  __resetWebCircuitForTests();
});

test("logger never throws, even with circular metadata", () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const info = console.info;
  const warn = console.warn;
  const error = console.error;
  console.info = () => {};
  console.warn = () => {};
  console.error = () => {};
  try {
    assert.doesNotThrow(() => logInfo("Test", "info", circular));
    assert.doesNotThrow(() => logWarn("Test", "warn", new Error("x")));
    assert.doesNotThrow(() => logError("Test", "error", { a: 1 }));
  } finally {
    console.info = info;
    console.warn = warn;
    console.error = error;
  }
});

// ─── E4: bewaarvenster, details, gedeeltelijke pagina's en reconcile ───────

const hwOn = (Id: number, d: string): Hw => ({
  Id,
  InleverenVoor: `${d}T23:59:00Z`,
});

test("120 assignments over 2 years: stored set equals the retention window", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  const today = "2026-12-06";
  const { start, end } = assignmentFetchWindow(today);
  const all = Array.from({ length: 120 }, (_, i) =>
    hwOn(i + 1, shiftDay("2025-01-01", i * 6)),
  );
  const inWindow = all.filter((a) => {
    const d = a.InleverenVoor.slice(0, 10);
    return d >= start && d <= end;
  });
  assert.ok(inWindow.length > 0 && inWindow.length < all.length);

  // An older, broader store (the historical all-or-nothing behaviour).
  await saveRange(
    "assignments",
    7,
    "2000-01-01",
    "2100-01-01",
    all,
    (a) => a.Id,
    (a) => a.InleverenVoor,
  );
  assert.strictEqual(
    (await loadRange<Hw>("assignments", 7, "2000-01-01", "2100-01-01"))!.items
      .length,
    120,
  );

  // The sync fetches only the window and prunes older rows afterwards.
  await saveRange(
    "assignments",
    7,
    start,
    end,
    inWindow,
    (a) => a.Id,
    (a) => a.InleverenVoor,
  );
  await pruneItemsBefore("assignments", 7, start);
  const stored = await loadRange<Hw>(
    "assignments",
    7,
    "2000-01-01",
    "2100-01-01",
  );
  assert.deepStrictEqual(
    stored!.items.map((a) => a.Id).sort((a, b) => a - b),
    inWindow.map((a) => a.Id).sort((a, b) => a - b),
  );
});

test("details are chosen upcoming-first, then recent overdue, capped", () => {
  const today = "2026-12-06";
  const items: Hw[] = [
    hwOn(1, "2026-11-01"),
    hwOn(2, "2026-12-20"),
    hwOn(3, "2026-12-08"),
    hwOn(4, "2026-12-07"),
    hwOn(5, "2026-12-01"),
  ];
  const targets = selectAssignmentTargets(items, today);
  assert.deepStrictEqual(
    targets.map((a) => a.Id),
    [4, 3, 2, 5, 1],
  );
  assert.deepStrictEqual(
    selectAssignmentTargets(items, today, 2).map((a) => a.Id),
    [4, 3],
  );
  // Closed homework never gets a detail refresh.
  assert.deepStrictEqual(
    selectAssignmentTargets(
      [{ Id: 9, InleverenVoor: "2026-12-09", Afgesloten: true } as Hw],
      today,
    ),
    [],
  );
});

test("attachment prefetch action skips stored and large files without budget", () => {
  assert.strictEqual(
    attachmentPrefetchAction(MAX_OFFLINE_FILE_BYTES + 1, false, 5),
    "skipped-large",
  );
  assert.strictEqual(
    attachmentPrefetchAction(MAX_OFFLINE_FILE_BYTES, false, 5),
    "download",
  );
  // Already stored costs no download budget.
  assert.strictEqual(attachmentPrefetchAction(1234, true, 0), "already");
  assert.strictEqual(attachmentPrefetchAction(1234, false, 0), "defer");
  assert.strictEqual(attachmentPrefetchAction(1234, false, 1), "download");
});

test("reconcile removes exactly the missing ids inside the window", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  const items = [
    hwOn(1, "2026-12-01"),
    hwOn(2, "2026-12-05"),
    hwOn(3, "2026-12-10"),
    hwOn(4, "2026-12-20"),
    hwOn(6, "2027-02-01"),
  ];
  await saveRange(
    "assignments",
    7,
    "2000-01-01",
    "2100-01-01",
    items,
    (a) => a.Id,
    (a) => a.InleverenVoor,
  );

  const removed = await reconcileRange(
    "assignments",
    7,
    "2026-12-01",
    "2026-12-31",
    [1, 3, 5],
  );
  assert.deepStrictEqual(removed.sort(), ["2", "4"]);
  const stored = await loadRange<Hw>(
    "assignments",
    7,
    "2000-01-01",
    "2100-01-01",
  );
  assert.deepStrictEqual(
    stored!.items.map((a) => a.Id).sort((a, b) => a - b),
    [1, 3, 6],
    "the neighbour outside the window stays",
  );
});

test("a partial range save keeps the earlier pages and never prunes", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  const args = assignmentArgs("2026-12-01", "2026-12-31", async () => []);
  await saveRange(
    "assignments",
    7,
    args.start,
    args.end,
    [hwOn(1, "2026-12-05"), hwOn(2, "2026-12-06"), hwOn(3, "2026-12-07")],
    (a) => a.Id,
    (a) => a.InleverenVoor,
  );

  // Pages 1-2 arrived; page 3 failed: write them without pruning.
  await saveRange(
    "assignments",
    7,
    args.start,
    args.end,
    [hwOn(1, "2026-12-05")],
    (a) => a.Id,
    (a) => a.InleverenVoor,
    { prune: false },
  );
  assert.strictEqual(
    (await loadRange<Hw>("assignments", 7, args.start, args.end))!.items.length,
    3,
  );

  const partial = await withOfflineRangeMeta<Hw>({
    ...args,
    liveFirst: true,
    fetcher: async () => ({
      items: [hwOn(1, "2026-12-05")],
      complete: false,
    }),
  });
  assert.strictEqual(partial.complete, false);
  assert.strictEqual(partial.data.length, 1);
  assert.strictEqual(
    (await loadRange<Hw>("assignments", 7, args.start, args.end))!.items.length,
    3,
    "a failed page never mass-deletes the baseline",
  );

  // The next complete run is allowed to reconcile.
  const complete = await withOfflineRangeMeta<Hw>({
    ...args,
    liveFirst: true,
    fetcher: async () => ({
      items: [hwOn(1, "2026-12-05")],
      complete: true,
    }),
  });
  assert.strictEqual(complete.complete, true);
  assert.deepStrictEqual(
    (await loadRange<Hw>("assignments", 7, args.start, args.end))!.items.map(
      (a) => a.Id,
    ),
    [1],
  );
});

test("range progress round-trips and clears", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await saveRangeProgress("assignments", 7, "2026-11-08", "2027-12-06", {
    nextSkip: 100,
    complete: false,
    updatedAt: 1,
  });
  const hit = await loadRangeProgress(
    "assignments",
    7,
    "2026-11-08",
    "2027-12-06",
  );
  assert.deepStrictEqual(hit, { nextSkip: 100, complete: false, updatedAt: 1 });
  await clearRangeProgress("assignments", 7, "2026-11-08", "2027-12-06");
  assert.strictEqual(
    await loadRangeProgress("assignments", 7, "2026-11-08", "2027-12-06"),
    null,
  );
});

test("message reconcile keeps the last list and leaves folders alone", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  await withOffline("message:https://m/1", async () => ({ n: 1 }));
  await withOffline("message:https://m/2", async () => ({ n: 2 }));
  await withOffline("message-folders", async () => ({ n: 3 }));
  const removed = await reconcileStoredMessages(["https://m/1"]);
  assert.strictEqual(removed, 1);
  assert.strictEqual(await hasStored("message:https://m/1"), true);
  assert.strictEqual(await hasStored("message:https://m/2"), false);
  assert.strictEqual(await hasStored("message-folders"), true);
});

test("pruneOfflineByPolicy applies the calendar/assignment windows", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  const today = "2026-12-06";
  await saveRange(
    "assignments",
    7,
    "2000-01-01",
    "2100-01-01",
    [hwOn(1, "2026-10-01"), hwOn(2, "2026-12-05")],
    (a) => a.Id,
    (a) => a.InleverenVoor,
  );
  await saveRange(
    "calendar",
    7,
    "2000-01-01",
    "2100-01-01",
    [ev(1, "2026-10-01"), ev(2, "2026-12-05")],
    (e) => e.Id,
    (e) => e.Start,
  );
  await pruneOfflineByPolicy(7, today);
  const assignments = await loadRange<Hw>(
    "assignments",
    7,
    "2000-01-01",
    "2100-01-01",
  );
  assert.deepStrictEqual(
    assignments!.items.map((a) => a.Id),
    [2],
  );
  const calendar = await loadRange<Ev>(
    "calendar",
    7,
    "2000-01-01",
    "2100-01-01",
  );
  assert.deepStrictEqual(
    calendar!.items.map((e) => e.Id),
    [2],
  );
});

test("a resumed complete run merges the already stored pages by id", () => {
  const merged = mergeAssignmentsById(
    [
      { Id: 1, Titel: "oud" },
      { Id: 2, Titel: "bewaard" },
    ],
    [
      { Id: 2, Titel: "vers" },
      { Id: 3, Titel: "nieuw" },
    ],
  );
  assert.deepStrictEqual(
    merged.map((a) => [a.Id, a.Titel]),
    [
      [1, "oud"],
      [2, "vers"],
      [3, "nieuw"],
    ],
  );
});
