import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "./stores.ts";
import {
  collectSyncedSettings,
  DEFAULT_SYNC_CATEGORIES,
  DEVICE_LOCAL_SETTING_KEYS,
  filterSyncedSettingsPatch,
  isDeviceLocalSettingKey,
  isSyncedSettingKey,
  mergeSyncCategories,
  SYNCED_SETTING_KEYS,
} from "./sync-types.ts";

describe("S-6 settings allow-list", () => {
  it("classifies every DEFAULT_SETTINGS key as synced or explicitly device-local", () => {
    const synced = new Set<string>(SYNCED_SETTING_KEYS);
    const local = new Set<string>(DEVICE_LOCAL_SETTING_KEYS);
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      assert.ok(
        synced.has(key) !== local.has(key),
        `${key} must be in exactly one of SYNCED_SETTING_KEYS / DEVICE_LOCAL_SETTING_KEYS`,
      );
      assert.equal(isSyncedSettingKey(key), synced.has(key));
      assert.equal(isDeviceLocalSettingKey(key), local.has(key));
    }
    for (const key of SYNCED_SETTING_KEYS) {
      assert.equal(local.has(key), false, `${key} is both synced and local`);
    }
    assert.equal(isSyncedSettingKey("updateNotifications"), true);
    assert.equal(isSyncedSettingKey("dashboardLayout"), true);
  });

  it("never collects or applies mcp secrets, scheduler/tray prefs or device capabilities", () => {
    const settings: Record<string, unknown> = {
      ...DEFAULT_SETTINGS,
      mcpEnabled: true,
      mcpToken: "super-secret-token",
      mcpAllowWrite: true,
      updateNotifications: false,
      futureUnknownSetting: "do-not-sync",
    };
    const collected = collectSyncedSettings(settings);
    assert.equal("mcpEnabled" in collected, false);
    assert.equal("mcpToken" in collected, false);
    assert.equal("mcpAllowWrite" in collected, false);
    assert.equal("notifyEnabled" in collected, false);
    assert.equal("notifyIntervalMinutes" in collected, false);
    assert.equal("notifyCloseToTray" in collected, false);
    assert.equal("offlineStorage" in collected, false);
    assert.equal("widgetLessons" in collected, false);
    assert.equal("futureUnknownSetting" in collected, false);
    assert.equal("aiSchedule" in collected, false);
    assert.deepEqual(
      collected.dashboardLayout,
      DEFAULT_SETTINGS.dashboardLayout,
    );
    assert.equal(collected.startPage, DEFAULT_SETTINGS.startPage);
    assert.equal(collected.updateNotifications, false);
    assert.equal(JSON.stringify(collected).includes("super-secret"), false);

    // Even a hand-crafted remote patch cannot set non-allowlisted keys.
    const applied = filterSyncedSettingsPatch({
      mcpToken: "evil",
      mcpAllowWrite: true,
      startPage: "grades",
      futureKey: 1,
      updateNotifications: true,
    });
    assert.deepEqual(applied, {
      startPage: "grades",
      updateNotifications: true,
    });
  });

  it("keeps stocks in the default categories and handles old stored category maps", () => {
    assert.equal(DEFAULT_SYNC_CATEGORIES.stocks.enabled, true);
    const oldStored = {
      settings: { enabled: false },
      todos: { enabled: true },
    };
    const merged = mergeSyncCategories(oldStored);
    assert.equal(merged.settings.enabled, false);
    assert.equal(merged.todos.enabled, true);
    assert.equal(merged.stocks.enabled, true);
    assert.equal(merged.plan.enabled, true);
  });
});
