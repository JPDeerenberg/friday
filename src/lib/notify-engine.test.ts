/**
 * Engine behaviour tests: first-run baseline, toggles, night sleep, failed
 * sections, single-flight/throttle and the IndexedDB seen-state store.
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/notify-engine.test.ts
 */
import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert";

import {
  clearNotifyState,
  loadNotifyState,
  saveNotifyState,
  NotifyEngine,
  notifySettingsFromUserSettings,
  type NotifyEngineSettings,
  type NotifySectionName,
} from "./notify-engine.ts";
import type { NotifyAdapter, NotifyShowResult } from "./notify-adapters.ts";
import type {
  NotifyBaseline,
  NotifyEvent,
  NotifySections,
  RawCalendarEvent,
  RawGrade,
  RawMessage,
} from "./notify-diff.ts";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0); // 13:00 Amsterdam

function settings(
  overrides: Partial<NotifyEngineSettings> = {},
): NotifyEngineSettings {
  return {
    enabled: true,
    intervalMinutes: 15,
    notifyMessages: true,
    notifyGrades: true,
    notifyDeadlines: true,
    notifyCalendar: true,
    nightSleepEnabled: false,
    nightSleepStartHour: 22,
    nightSleepEndHour: 7,
    gradeReveal: true,
    openedGradeIds: [],
    ...overrides,
  };
}

function message(id: number, subject = `bericht ${id}`): RawMessage {
  return {
    id,
    onderwerp: subject,
    van: { voornaam: "Test", achternaam: "Sender" },
  };
}

function grade(id: number): RawGrade {
  return {
    CijferId: id,
    CijferStr: "8,0",
    Vak: { Omschrijving: "Wiskunde" },
  };
}

function event(id: number, start = "2026-12-06T09:00:00Z"): RawCalendarEvent {
  return {
    Id: id,
    Start: start,
    Einde: start,
    Omschrijving: `les ${id}`,
    Status: 0,
  };
}

interface Harness {
  engine: NotifyEngine;
  adapter: NotifyAdapter & { shown: NotifyEvent[] };
  calls: NotifySectionName[];
  sleeps: number[];
  getState: () => NotifyBaseline | null;
  setSettings: (next: NotifyEngineSettings) => void;
  setSaveFails: (fails: boolean) => void;
  setServiceActive: (active: boolean) => void;
  sections: NotifySections;
}

function harness(
  initialSettings: NotifyEngineSettings = settings(),
  opts: {
    isLoggedIn?: () => boolean;
    isOffline?: () => boolean;
    isAndroid?: () => boolean;
    permission?: "granted" | "denied" | "default";
    now?: () => number;
    log?: (message: string, error?: unknown) => void;
    saveFails?: boolean;
    isServiceActive?: () => Promise<boolean> | boolean;
  } = {},
): Harness {
  let stored: NotifyBaseline | null = null;
  let saveFails = opts.saveFails ?? false;
  let serviceActive = opts.isServiceActive;
  let current = initialSettings;
  const calls: NotifySectionName[] = [];
  const sleeps: number[] = [];
  const shown: NotifyEvent[] = [];
  const sections: NotifySections = {
    calendar: [],
    grades: [],
    messages: [],
    assignments: [],
  };
  const adapter: NotifyAdapter & { shown: NotifyEvent[] } = {
    platform: "web",
    shown,
    async permission() {
      return opts.permission ?? "granted";
    },
    async request() {
      return opts.permission ?? "granted";
    },
    async show(event): Promise<NotifyShowResult> {
      shown.push(event);
      return { shown: true };
    },
    async onActivate() {
      return () => {};
    },
  };
  const engine = new NotifyEngine(
    {
      adapter,
      async fetchSection(section) {
        calls.push(section);
        const value = sections[section];
        if (value === null) throw new Error("section failed");
        return value ?? [];
      },
      personId: () => 7,
      isLoggedIn: opts.isLoggedIn ?? (() => true),
      isOffline: opts.isOffline ?? (() => false),
      isAndroid: opts.isAndroid ?? (() => false),
      isServiceActive: serviceActive ? () => serviceActive!() : undefined,
      now: opts.now ?? (() => NOW),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5,
      log: opts.log ?? (() => {}),
      loadState: async () => stored,
      saveState: async (_pid, state) => {
        if (saveFails) throw new Error("indexeddb kapot");
        stored = state;
      },
    },
    () => current,
  );
  return {
    engine,
    adapter,
    calls,
    sleeps,
    sections,
    getState: () => stored,
    setSettings: (next) => {
      current = next;
    },
    setSaveFails: (fails) => {
      saveFails = fails;
    },
    setServiceActive: (active) => {
      serviceActive = () => active;
    },
  };
}

test("first run records a baseline without show() and fetches sequentially", async () => {
  const h = harness();
  h.sections.messages = [message(1)];
  h.sections.grades = [grade(1)];
  h.sections.assignments = [];
  h.sections.calendar = [event(1)];
  const result = await h.engine.tick();
  assert.equal(result.status, "ok");
  assert.equal(result.baseline, true);
  assert.equal(result.events.length, 0);
  assert.equal(h.adapter.shown.length, 0);
  assert.deepEqual(h.calls, ["calendar", "grades", "messages", "assignments"]);
  assert.equal(h.sleeps.length, 3);
  assert.ok(h.sleeps.every((ms) => ms === 500));
  assert.equal(h.getState()?.messages?.length, 1);
});

test("second run notifies new items", async () => {
  const h = harness();
  h.sections.messages = [message(1)];
  await h.engine.tick();
  h.sections.messages = [message(1), message(2, "Nieuw")];
  const result = await h.engine.tick(true);
  assert.equal(result.status, "ok");
  assert.equal(result.baseline, false);
  assert.equal(result.shown, 1);
  assert.equal(h.adapter.shown[0].title, "Nieuw bericht");
  assert.equal(h.adapter.shown[0].page, "messages");
});

test("master switch, night sleep, offline and Android skip without fetching", async () => {
  const off = harness(settings({ enabled: false }));
  assert.equal((await off.engine.tick()).reason, "disabled");
  assert.equal(off.calls.length, 0);

  const night = harness(settings({ nightSleepEnabled: true }), {
    now: () => Date.UTC(2026, 11, 6, 22, 30), // 23:30 Amsterdam
  });
  assert.equal((await night.engine.tick()).reason, "night-sleep");
  assert.equal(night.calls.length, 0);

  const offline = harness(settings(), { isOffline: () => true });
  assert.equal((await offline.engine.tick()).reason, "offline");
  assert.equal(offline.calls.length, 0);

  const android = harness(settings(), { isAndroid: () => true });
  assert.equal((await android.engine.tick()).reason, "android");
  assert.equal(android.calls.length, 0);
});

test("per-type toggle suppresses the notification but still updates the baseline", async () => {
  const h = harness();
  h.sections.messages = [message(1)];
  await h.engine.tick();
  h.setSettings(settings({ notifyMessages: false }));
  h.sections.messages = [message(1), message(2)];
  const suppressed = await h.engine.tick(true);
  assert.equal(suppressed.events.length, 0);
  assert.equal(h.getState()?.messages?.length, 2);

  h.setSettings(settings({ notifyMessages: true }));
  const later = await h.engine.tick(true);
  assert.equal(later.events.length, 0);
  assert.equal(h.adapter.shown.length, 0);
});

test("a failed section keeps its baseline and does not block the others", async () => {
  const h = harness();
  h.sections.messages = [message(1)];
  h.sections.grades = [];
  await h.engine.tick();
  const before = h.getState();
  h.sections.messages = null;
  h.sections.grades = [grade(1)];

  const result = await h.engine.tick(true);
  assert.equal(result.status, "ok");
  assert.deepEqual(result.failedSections, ["messages"]);
  assert.deepEqual(h.getState()?.messages, before?.messages);
  assert.equal(h.adapter.shown[0].type, "grade");
});

test("all sections failing is an error and leaves the baseline untouched", async () => {
  const h = harness();
  h.sections.messages = [message(1)];
  await h.engine.tick();
  const before = h.getState();
  h.sections.messages = null;
  h.sections.grades = null;
  h.sections.assignments = null;
  h.sections.calendar = null;
  const result = await h.engine.tick(true);
  assert.equal(result.status, "error");
  assert.equal(result.failedSections.length, 4);
  assert.equal(h.getState(), before);
});

test("permission denied skips polling", async () => {
  const h = harness(settings(), { permission: "denied" });
  const result = await h.engine.tick();
  assert.equal(result.reason, "permission");
  assert.equal(h.calls.length, 0);
});

test("permission skip is logged (no silent no-op)", async () => {
  const logs: string[] = [];
  const h = harness(settings(), {
    permission: "default",
    log: (message, error) => logs.push(`${message} :: ${String(error)}`),
  });
  const result = await h.engine.tick();
  assert.equal(result.reason, "permission");
  assert.equal(result.permission, "default");
  assert.ok(
    logs.some((l) => l.includes("geen toestemming (default)")),
    `expected permission-skip log, got: ${JSON.stringify(logs)}`,
  );
});

test("events are shown before the baseline is persisted", async () => {
  const h = harness();
  h.sections.messages = [message(1)];
  const first = await h.engine.tick(true);
  assert.equal(first.status, "ok");
  assert.equal(h.getState()?.messages?.length, 1);

  // Now the save fails: the new item must still be shown first, and the
  // tick reports the save error with the real shown count.
  h.setSaveFails(true);
  h.sections.messages = [message(1), message(2, "Nieuw")];
  const second = await h.engine.tick(true);
  assert.equal(second.status, "error");
  assert.equal(second.shown, 1);
  assert.equal(h.adapter.shown.length, 1);
  assert.equal(h.adapter.shown[0].title, "Nieuw bericht");
  assert.equal(h.getState()?.messages?.length, 1);
});

test("concurrent ticks share one poll (single-flight)", async () => {
  const h = harness();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const deps = (h.engine as any).deps;
  const original = deps.fetchSection;
  deps.fetchSection = async (section: NotifySectionName) => {
    await gate;
    return original(section);
  };
  const first = h.engine.tick(true);
  const second = h.engine.tick(true);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.strictEqual(a, b);
  assert.deepEqual(h.calls, ["calendar", "grades", "messages", "assignments"]);
});

test("the interval throttle applies unless force is set", async () => {
  const h = harness(settings({ intervalMinutes: 15 }));
  await h.engine.tick();
  const throttled = await h.engine.tick();
  assert.equal(throttled.reason, "throttled");
  assert.equal(h.calls.length, 4);
  await h.engine.tick(true);
  assert.equal(h.calls.length, 8);
});

test("a fresh desktop service heartbeat makes the TS engine stand down", async () => {
  const h = harness(settings(), { isServiceActive: async () => true });
  h.sections.messages = [message(1)];
  const result = await h.engine.tick(true);
  assert.equal(result.status, "skipped");
  assert.equal(result.reason, "service");
  assert.equal(h.calls.length, 0);
  assert.equal(h.getState(), null);

  // Stale/absent heartbeat -> fallback engine polls again.
  h.setServiceActive(false);
  const resumed = await h.engine.tick(true);
  assert.equal(resumed.status, "ok");
  assert.equal(h.calls.length, 4);
});

test("engine never leaks an unopened grade value into the notification", async () => {
  const sentinel = "SENTINEL-ENGINE-9,87";
  const h = harness(settings({ gradeReveal: true, openedGradeIds: [] }));
  h.sections.grades = [];
  await h.engine.tick(true);
  h.sections.grades = [
    {
      CijferId: 2,
      CijferStr: sentinel,
      CijferKolom: { KolomOmschrijving: "SENTINEL-KOLOM" },
      Vak: { Omschrijving: "SENTINEL-VAK" },
    },
  ];
  const hidden = await h.engine.tick(true);
  assert.equal(hidden.shown, 1);
  assert.equal(h.adapter.shown[0].body, "Open Friday om je cijfer te bekijken");
  assert.ok(!JSON.stringify(h.adapter.shown[0]).includes(sentinel));
  assert.ok(!JSON.stringify(h.getState()).includes(sentinel));

  // Opening the grade allows the value and title in a later notification.
  h.setSettings(settings({ gradeReveal: true, openedGradeIds: [3] }));
  h.sections.grades = [
    ...h.sections.grades,
    {
      CijferId: 3,
      CijferStr: "8,8",
      Vak: { Omschrijving: "Frans" },
    },
  ];
  const revealed = await h.engine.tick(true);
  assert.equal(revealed.shown, 1);
  assert.equal(h.adapter.shown[1].body, "Frans: 8,8");
});

test("userSettings mapping clamps interval and hours", () => {
  assert.deepEqual(notifySettingsFromUserSettings({}), settings());
  assert.equal(
    notifySettingsFromUserSettings({ notifyIntervalMinutes: 7 })
      .intervalMinutes,
    15,
  );
  assert.equal(
    notifySettingsFromUserSettings({ notifyIntervalMinutes: 5 })
      .intervalMinutes,
    5,
  );
  assert.equal(
    notifySettingsFromUserSettings({ notifyNightSleepStart: 99 })
      .nightSleepStartHour,
    23,
  );
  assert.equal(
    notifySettingsFromUserSettings({ notifyEnabled: false }).enabled,
    false,
  );
});

test("IndexedDB state round-trips per person and clears on logout", async () => {
  await clearNotifyState();
  const state: NotifyBaseline = {
    version: 1,
    messages: [message(1)],
    notifiedDeadlines: {},
    lastSync: NOW,
  };
  await saveNotifyState(11, state);
  await saveNotifyState(12, { ...state, messages: [message(2)] });
  assert.deepEqual(await loadNotifyState(11), state);
  assert.equal((await loadNotifyState(12))?.messages?.[0]?.id, 2);

  await clearNotifyState(11);
  assert.equal(await loadNotifyState(11), null);
  assert.ok(await loadNotifyState(12));

  await clearNotifyState();
  assert.equal(await loadNotifyState(12), null);
});
