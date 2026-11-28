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
  loadDownloadedPath,
  loadFile,
  loadIdentity,
  loadItem,
  loadRange,
  MAX_OFFLINE_FILE_BYTES,
  offlineStatus,
  pruneItemsBefore,
  saveDownloadedPath,
  saveFile,
  saveIdentity,
  setOfflineEnabled,
  withOffline,
  withOfflineRange,
} from "./offline.ts";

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
});

test("live result is saved and returned; failure falls back to the copy", async () => {
  setOfflineEnabled(true);
  await clearOffline();
  assert.deepStrictEqual(await withOffline("k1", async () => ({ n: 1 })), {
    n: 1,
  });
  assert.strictEqual(get(offlineStatus).stale, false);

  const out = await withOffline("k1", boom as () => Promise<{ n: number }>);
  assert.deepStrictEqual(out, { n: 1 });
  assert.strictEqual(get(offlineStatus).stale, true);

  // a later live success clears the offline banner again
  await withOffline("k1", async () => ({ n: 2 }));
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
  await withOffline("bulk", async () => ({ 2: 20 }), { merge });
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
