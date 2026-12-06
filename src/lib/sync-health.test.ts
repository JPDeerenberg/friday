/**
 * Unit tests for the background-sync health rules (src/lib/sync-health.ts).
 *
 * Bound to E1f: the Settings card and the layout banner must agree on "stale"
 * (≥45 min without a successful background sync, outside night sleep) and on
 * which permissions deserve a warning.
 *
 * Run: node src/lib/sync-health.test.ts   (also part of `pnpm test`)
 */
import test from "node:test";
import assert from "node:assert";

import {
  EMPTY_SYNC_HEALTH,
  STALE_SYNC_MS,
  formatSyncAge,
  isNightSleepActive,
  isSyncStale,
  lastErrorMessage,
  normalizeSyncHealth,
  syncHealthBanner,
  syncHealthIssues,
  type SyncHealth,
} from "./sync-health.ts";

const MIN = 60_000;

/** Local-time anchor (the night-sleep window uses the device's local hour). */
function at(hour: number, minute = 0): number {
  return new Date(2026, 0, 6, hour, minute, 0, 0).getTime();
}

function health(patch: Partial<SyncHealth> = {}): SyncHealth {
  return {
    ...EMPTY_SYNC_HEALTH,
    supported: true,
    platform: "android",
    canScheduleExactAlarms: true,
    ignoringBatteryOptimizations: true,
    postNotificationsGranted: true,
    dndAccessGranted: true,
    syncIntervalMinutes: 15,
    nightSleepEnabled: false,
    ...patch,
  };
}

// ─── Staleness boundary (44 / 45 / 46 min) ──────────────────────────────────

test("44 minutes since last success is not stale", () => {
  const now = at(12, 0);
  const h = health({ lastSuccessAt: now - 44 * MIN });
  assert.strictEqual(isSyncStale(h, now), false);
  assert.strictEqual(syncHealthBanner(h, now), null);
});

test("45 minutes since last success is stale (inclusive boundary)", () => {
  const now = at(12, 0);
  const h = health({ lastSuccessAt: now - 45 * MIN });
  assert.strictEqual(isSyncStale(h, now), true);
  assert.match(
    syncHealthBanner(h, now) ?? "",
    /Meldingen komen mogelijk te laat/,
  );
  assert.match(syncHealthBanner(h, now) ?? "", /45 min/);
});

test("46 minutes since last success is stale", () => {
  const now = at(12, 0);
  const h = health({ lastSuccessAt: now - 46 * MIN });
  assert.strictEqual(isSyncStale(h, now), true);
  const issues = syncHealthIssues(h, now);
  assert.ok(issues.some((i) => i.kind === "stale"));
});

test("a recent success has no stale issue", () => {
  const now = at(12, 0);
  const issues = syncHealthIssues(
    health({ lastSuccessAt: now - 10 * MIN }),
    now,
  );
  assert.deepStrictEqual(issues, []);
});

// ─── Missing lastSuccess ────────────────────────────────────────────────────

test("missing lastSuccessAt counts as stale with a dedicated banner", () => {
  const now = at(12, 0);
  const h = health({ lastSuccessAt: null });
  assert.strictEqual(isSyncStale(h, now), true);
  assert.match(syncHealthBanner(h, now) ?? "", /nog niet gelukt/);
  const issues = syncHealthIssues(h, now);
  assert.ok(issues.some((i) => /nog geen succesvolle/.test(i.text)));
});

// ─── Night-sleep suppression ────────────────────────────────────────────────

test("night sleep suppresses the stale warning", () => {
  // Night 22:00-07:00; last success yesterday 23:40, now 23:50 → 3h40 old.
  const now = at(23, 50);
  const h = health({
    lastSuccessAt: now - 220 * MIN,
    nightSleepEnabled: true,
    nightSleepStart: 22,
    nightSleepEnd: 7,
  });
  assert.strictEqual(isSyncStale(h, now), false);
  assert.strictEqual(syncHealthBanner(h, now), null);
});

test("the same age outside night sleep is stale", () => {
  const now = at(12, 0);
  const h = health({
    lastSuccessAt: now - 220 * MIN,
    nightSleepEnabled: true,
    nightSleepStart: 22,
    nightSleepEnd: 7,
  });
  assert.strictEqual(isSyncStale(h, now), true);
});

test("night-sleep windows wrap around midnight and include start only", () => {
  assert.strictEqual(isNightSleepActive(true, 22, 7, 22), true);
  assert.strictEqual(isNightSleepActive(true, 22, 7, 3), true);
  assert.strictEqual(isNightSleepActive(true, 22, 7, 7), false);
  assert.strictEqual(isNightSleepActive(true, 22, 7, 12), false);
  assert.strictEqual(isNightSleepActive(false, 22, 7, 23), false);
});

// ─── Permission / alarm / battery states ────────────────────────────────────

test("all switches on produces no issues", () => {
  const now = at(12, 0);
  const h = health({ lastSuccessAt: now - 5 * MIN });
  assert.deepStrictEqual(syncHealthIssues(h, now), []);
  assert.strictEqual(syncHealthBanner(h, now), null);
});

test("blocked notifications, exact alarms and battery exemption each warn", () => {
  const now = at(12, 0);
  const h = health({
    lastSuccessAt: now - 5 * MIN,
    postNotificationsGranted: false,
    canScheduleExactAlarms: false,
    ignoringBatteryOptimizations: false,
  });
  const kinds = syncHealthIssues(h, now).map((i) => i.kind);
  assert.deepStrictEqual(kinds, ["permission", "alarm", "battery"]);
});

test("permission values are tri-state: null (unknown) does not warn", () => {
  const now = at(12, 0);
  const h = health({
    lastSuccessAt: now - 5 * MIN,
    postNotificationsGranted: null,
    canScheduleExactAlarms: null,
    ignoringBatteryOptimizations: null,
    dndAccessGranted: null,
  });
  assert.deepStrictEqual(syncHealthIssues(h, now), []);
});

test("failure code and streak are shown, unknown codes are ignored", () => {
  const now = at(12, 0);
  const withStore = health({
    lastSuccessAt: now - 5 * MIN,
    lastError: "store_unavailable",
    consecutiveFailures: 3,
  });
  const issue = syncHealthIssues(withStore, now).find(
    (i) => i.kind === "error",
  );
  assert.ok(issue);
  assert.match(issue!.text, /3 mislukte pogingen/);

  const unknown = health({
    lastSuccessAt: now - 5 * MIN,
    lastError: "raw-provider-junk",
  });
  assert.strictEqual(
    syncHealthIssues(unknown, now).some((i) => i.kind === "error"),
    false,
  );
});

// ─── Platforms without a background scheduler ───────────────────────────────

test("desktop/web health is never stale and has no issues", () => {
  const now = at(12, 0);
  const h = normalizeSyncHealth({ platform: "linux" });
  assert.strictEqual(h.supported, false);
  assert.strictEqual(isSyncStale(h, now), false);
  assert.strictEqual(syncHealthBanner(h, now), null);
  assert.deepStrictEqual(syncHealthIssues(h, now), []);
});

// ─── Normalisation / formatting ─────────────────────────────────────────────

test("normalizeSyncHealth defaults and 0 nextAlarmAt", () => {
  const h = normalizeSyncHealth({
    supported: true,
    platform: "android",
    nextAlarmAt: 0,
    syncIntervalMinutes: 15,
    nightSleepEnabled: true,
    nightSleepStart: 23,
    nightSleepEnd: 6,
    lastSuccessAt: 123,
    consecutiveFailures: "not-a-number",
  });
  assert.strictEqual(h.nextAlarmAt, null);
  assert.strictEqual(h.syncIntervalMinutes, 15);
  assert.strictEqual(h.nightSleepEnabled, true);
  assert.strictEqual(h.nightSleepStart, 23);
  assert.strictEqual(h.lastSuccessAt, 123);
  assert.strictEqual(h.consecutiveFailures, 0);
  assert.strictEqual(normalizeSyncHealth(null).supported, false);
});

test("formatSyncAge picks minutes, hours and days", () => {
  assert.strictEqual(formatSyncAge(44 * MIN), "44 min");
  assert.strictEqual(formatSyncAge(3 * 60 * MIN), "3 uur");
  assert.strictEqual(formatSyncAge(72 * 60 * MIN), "3 dagen");
});

test("every failure code has a Dutch message", () => {
  for (const code of [
    "store_unavailable",
    "auth_rejected",
    "no_tokens",
    "no_person",
    "auth_error",
    "sections_failed",
    "error",
  ]) {
    assert.ok(lastErrorMessage(code), `missing message for ${code}`);
  }
  assert.strictEqual(lastErrorMessage(null), null);
});

test("staleness constant matches the plan (45 min)", () => {
  assert.strictEqual(STALE_SYNC_MS, 45 * MIN);
});
