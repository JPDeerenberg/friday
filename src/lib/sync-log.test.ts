import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SYNC_LOG_KEY,
  SYNC_LOG_LIMIT,
  appendSyncLogRun,
  clearSyncLog,
  formatSyncLog,
  groupSyncKeys,
  loadSyncLog,
  sanitizeSyncLogRun,
  shortDeviceId,
  type SyncLogRun,
} from "./sync-log.ts";

class MemoryStorage {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(String(key)) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(String(key), String(value));
  }
  removeItem(key: string): void {
    this.map.delete(String(key));
  }
}

function run(patch: Partial<SyncLogRun> = {}): SyncLogRun {
  return {
    at: Date.UTC(2026, 11, 30, 10, 0, 0),
    trigger: "manual",
    direction: "both",
    docFound: true,
    sent: {
      settings: {
        count: 2,
        keys: ["settings.startPage", "settings.themeColor"],
      },
      stocks: { count: 1, keys: ["stocks.trades.ab12cd34"] },
    },
    received: {
      quests: {
        count: 2,
        keys: ["quests.state", "xp.ledger.ab12cd34"],
      },
    },
    failedSteps: ["notities"],
    deviceId: "ab12cd34",
    appVersion: "2.30.0",
    ...patch,
  };
}

describe("sync log storage", () => {
  it("keeps only the newest 20 runs", () => {
    const storage = new MemoryStorage();
    for (let i = 0; i < SYNC_LOG_LIMIT + 5; i++) {
      appendSyncLogRun(run({ at: Date.UTC(2026, 11, 30, 10, i, 0) }), storage);
    }
    const loaded = loadSyncLog(storage);
    assert.equal(loaded.length, SYNC_LOG_LIMIT);
    assert.equal(new Date(loaded[0].at).getUTCMinutes(), SYNC_LOG_LIMIT + 4);
    assert.equal(new Date(loaded[loaded.length - 1].at).getUTCMinutes(), 5);
    const stored = JSON.parse(storage.getItem(SYNC_LOG_KEY) ?? "[]");
    assert.equal(stored.length, SYNC_LOG_LIMIT);
  });

  it("sanitizes keys and counts and never stores values", () => {
    const storage = new MemoryStorage();
    const dirty = {
      ...run(),
      sent: {
        settings: {
          count: 2,
          keys: [
            "settings.startPage",
            { key: "settings.themeColor", value: "geheim" },
            "grades.cijfer=9.5",
            "plan.item 1 met waarde",
          ],
        },
      },
      received: {
        grades: { count: 3, keys: ["grades.combinations"], value: "9.5" },
      },
      // Extra fields that must not survive sanitising.
      value: "geheim",
      message: "geheime inhoud",
      token: "secret-token",
    } as unknown as SyncLogRun;
    appendSyncLogRun(dirty, storage);
    const storedRaw = storage.getItem(SYNC_LOG_KEY) ?? "";
    assert.ok(!storedRaw.includes("geheim"));
    assert.ok(!storedRaw.includes("secret-token"));
    assert.ok(!storedRaw.includes("9.5"));
    const [loaded] = loadSyncLog(storage);
    assert.deepEqual(loaded.sent.settings, {
      count: 2,
      keys: ["settings.startPage"],
    });
    assert.deepEqual(loaded.received.grades, {
      count: 3,
      keys: ["grades.combinations"],
    });
    assert.equal(
      (loaded as unknown as Record<string, unknown>).value,
      undefined,
    );
  });

  it("truncates key lists but keeps the full count and drops bad entries", () => {
    const keys = Array.from({ length: 150 }, (_, i) => `plan.item${i}`);
    const grouped = groupSyncKeys(
      keys.map((key) => ({ key, category: "plan" as const })),
    );
    assert.equal(grouped.plan.count, 150);
    assert.equal(grouped.plan.keys.length, 100);

    const storage = new MemoryStorage();
    storage.setItem(
      SYNC_LOG_KEY,
      JSON.stringify([
        run({ at: 1 }),
        { bad: true },
        "nonsense",
        run({ at: 2, trigger: "bogus" as never }),
      ]),
    );
    const loaded = loadSyncLog(storage);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].at, 1);
  });

  it("loads empty on corrupt storage and clears", () => {
    const storage = new MemoryStorage();
    storage.setItem(SYNC_LOG_KEY, "{not json");
    assert.deepEqual(loadSyncLog(storage), []);
    appendSyncLogRun(run(), storage);
    clearSyncLog(storage);
    assert.equal(storage.getItem(SYNC_LOG_KEY), null);
  });

  it("shortens device ids and normalizes versions", () => {
    assert.equal(shortDeviceId("abcdef1234567890"), "abcdef12");
    assert.equal(shortDeviceId("dev-abc_123456"), "dev-abc_");
    const clean = sanitizeSyncLogRun(
      run({ deviceId: "abcdef1234567890", appVersion: "2.30.0-beta" }),
    );
    assert.equal(clean?.deviceId, "abcdef12");
    assert.equal(clean?.appVersion, "2.30.0-beta");
  });

  it("formats corrupt or out-of-range timestamps without throwing", () => {
    const text = formatSyncLog([
      run({ at: 1e300 }),
      run({ at: -1e300 }),
      run({ at: 8_640_000_000_000_001 }),
    ]);
    assert.equal(text.match(/ongeldige datum/g)?.length, 3);
    assert.ok(text.includes("trigger=manual direction=both"));
  });

  it("formats a copyable log with keys, counts and no values", () => {
    const text = formatSyncLog([
      run(),
      run({
        at: Date.UTC(2026, 11, 30, 11, 0, 0),
        trigger: "change",
        direction: "pull",
        docFound: false,
        sent: {},
        received: {},
        failedSteps: [],
      }),
    ]);
    assert.ok(text.startsWith("Friday sync-logboek (2 rondes"));
    assert.ok(text.includes("trigger=manual direction=both docFound=ja"));
    assert.ok(text.includes("device=ab12cd34 app=2.30.0"));
    assert.ok(
      text.includes(
        "verzonden: settings (2): settings.startPage, settings.themeColor; stocks (1): stocks.trades.ab12cd34",
      ),
    );
    assert.ok(
      text.includes("ontvangen: quests (2): quests.state, xp.ledger.ab12cd34"),
    );
    assert.ok(text.includes("mislukt: notities"));
    assert.ok(text.includes("trigger=change direction=pull docFound=nee"));
    assert.ok(text.includes("verzonden: geen"));
    assert.ok(text.includes("mislukt: geen"));
  });
});
