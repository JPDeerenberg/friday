import test from "node:test";
import assert from "node:assert/strict";

import {
  buildDesktopNotifyPrefs,
  clampNotifierIntervalMinutes,
  heartbeatIsFresh,
  isDesktopTauriRuntime,
  NOTIFY_SERVICE_FRESH_MS,
  readOpenedGradeIdsFromStorage,
  sanitizeOpenedGradeIds,
  syncDesktopNotifyPrefs,
} from "./notify-desktop.ts";

const NOW = 1_800_000_000_000;

test("desktop prefs clamp interval floor 15 and hours 0..23", () => {
  assert.equal(clampNotifierIntervalMinutes(5), 15);
  assert.equal(clampNotifierIntervalMinutes(10), 15);
  assert.equal(clampNotifierIntervalMinutes(30), 30);
  assert.equal(clampNotifierIntervalMinutes("nope"), 15);

  const prefs = buildDesktopNotifyPrefs(
    {
      notifyEnabled: false,
      notifyIntervalMinutes: 5,
      notifyMessages: false,
      notifyGrades: true,
      notifyDeadlines: false,
      notifyCalendar: false,
      notifyAutoDnd: true,
      notifyNightSleep: true,
      notifyNightSleepStart: 99,
      notifyNightSleepEnd: -3,
    },
    true,
    [2, 2, "3", -1, "x"],
    NOW,
  );
  assert.deepEqual(prefs, {
    notifyEnabled: false,
    notifyIntervalMinutes: 15,
    notifyMessages: false,
    notifyGrades: true,
    notifyDeadlines: false,
    notifyCalendar: false,
    notifyAutoDnd: true,
    notifyNightSleep: true,
    notifyNightSleepStart: 23,
    notifyNightSleepEnd: 0,
    gradeReveal: true,
    openedGradeIds: [2, 3],
    updatedAt: NOW,
  });
});

test("desktop prefs fail closed when grade reveal state is missing", () => {
  const defaults = buildDesktopNotifyPrefs({}, undefined, undefined, NOW);
  assert.equal(defaults.gradeReveal, true);
  assert.deepEqual(defaults.openedGradeIds, []);
  assert.equal(defaults.notifyEnabled, true);
  assert.equal(defaults.notifyIntervalMinutes, 15);

  const explicitOff = buildDesktopNotifyPrefs({}, false, undefined, NOW);
  assert.equal(explicitOff.gradeReveal, false);
});

test("opened grade ids parse from current and legacy storage safely", () => {
  const store = (value: string | null) => ({
    getItem: (key: string) =>
      key === "friday_grade_reveal_v2"
        ? value
        : key === "friday_grade_reveal"
          ? '{"opened":[9]}'
          : null,
  });
  assert.deepEqual(
    readOpenedGradeIdsFromStorage(store('{"opened":[1,"2",0,-5,1]}')),
    [1, 2],
  );
  assert.deepEqual(readOpenedGradeIdsFromStorage(store("not json")), [9]);
  assert.deepEqual(readOpenedGradeIdsFromStorage(store(null)), [9]);
  assert.deepEqual(sanitizeOpenedGradeIds("nope"), []);
});

test("heartbeat freshness is <3 minutes with tolerance for small skew", () => {
  assert.equal(heartbeatIsFresh(null, NOW), false);
  assert.equal(heartbeatIsFresh({}, NOW), false);
  assert.equal(
    heartbeatIsFresh({ lastCheck: NOW - NOTIFY_SERVICE_FRESH_MS + 1 }, NOW),
    true,
  );
  assert.equal(
    heartbeatIsFresh({ lastCheck: NOW - NOTIFY_SERVICE_FRESH_MS }, NOW),
    false,
  );
  assert.equal(heartbeatIsFresh({ lastCheck: NOW + 30_000 }, NOW), true);
  assert.equal(heartbeatIsFresh({ lastCheck: NOW + 120_000 }, NOW), false);
});

test("desktop runtime detection excludes web and mobile", () => {
  assert.equal(isDesktopTauriRuntime({}), false);
  assert.equal(
    isDesktopTauriRuntime({
      __TAURI__: {},
      navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
    }),
    true,
  );
  assert.equal(
    isDesktopTauriRuntime({
      __TAURI__: {},
      navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14)" },
    }),
    false,
  );
});

test("syncDesktopNotifyPrefs invokes the desktop command and fails closed", async () => {
  const calls: Array<{ cmd: string; args: unknown }> = [];
  const host = {
    __TAURI__: {
      core: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          calls.push({ cmd, args });
          return null;
        },
      },
    },
    navigator: { userAgent: "Friday Desktop" },
  };
  assert.equal(
    await syncDesktopNotifyPrefs(
      { notifyIntervalMinutes: 30, gradeReveal: true },
      true,
      [4],
      NOW,
      host,
    ),
    true,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "write_desktop_notify_prefs");
  const prefs = (calls[0].args as { prefs: Record<string, unknown> }).prefs;
  assert.equal(prefs.notifyIntervalMinutes, 30);
  assert.equal(prefs.gradeReveal, true);
  assert.deepEqual(prefs.openedGradeIds, [4]);
  assert.equal(prefs.updatedAt, NOW);

  // Plain web host never invokes the desktop bridge.
  assert.equal(
    await syncDesktopNotifyPrefs({}, true, [], NOW, { __TAURI__: undefined }),
    false,
  );
});
