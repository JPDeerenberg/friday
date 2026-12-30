import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SyncHarness, E2E_SYNC_DATE } from "./sync-e2e-harness.ts";
import { MICRO_PER_EURO, MICRO_PER_SHARE } from "./stocks.ts";
import { encodeSyncDoc } from "./sync-codec.ts";
import type { SyncDoc } from "./sync-types.ts";
import { stockEntryId } from "./xp-ledger.ts";

const A_SETTINGS = {
  startPage: "grades",
  compactView: true,
  showSummary: false,
};

async function assertNewDeviceReceivesA(
  bDeviceId: string,
  failFirstSync: boolean,
): Promise<void> {
  const sim = new SyncHarness();
  try {
    sim.createDevice({
      id: "a",
      syncDeviceId: "mmmm-a",
      xpDeviceId: "mmmm-a",
      settings: A_SETTINGS,
    });
    sim.createDevice({
      id: "b",
      syncDeviceId: bDeviceId,
      xpDeviceId: bDeviceId,
    });

    let run = sim.sync("a");
    assert.equal(run.ok, true, run.error);
    assert.ok((run.result?.pushed ?? 0) > 0);

    if (failFirstSync) {
      const failed = sim.sync("b", { failCalendar: ["get"] });
      assert.equal(failed.ok, false);
      assert.match(failed.error ?? "", /network|verbinding|mislukt/i);
      const afterFail = sim.snapshot("b", [
        "startPage",
        "compactView",
        "showSummary",
      ]);
      assert.deepEqual(afterFail.settings, {
        startPage: "dashboard",
        compactView: false,
        showSummary: true,
      });
    }

    run = sim.sync("b");
    assert.equal(run.ok, true, run.error);
    const snapB = sim.snapshot("b", [
      "startPage",
      "compactView",
      "showSummary",
    ]);
    assert.deepEqual(snapB.settings, A_SETTINGS);
    assert.ok(snapB.backup, "replaced local values must be backed up");

    run = sim.sync("a");
    assert.equal(run.ok, true, run.error);
    const snapA = sim.snapshot("a", [
      "startPage",
      "compactView",
      "showSummary",
    ]);
    assert.deepEqual(snapA.settings, A_SETTINGS);

    const remote = await sim.readRemoteDoc();
    assert.ok(remote);
    const byKey = new Map(remote.entries.map((e) => [e.key, e]));
    assert.equal(byKey.get("settings.startPage")?.value, "grades");
    assert.equal(byKey.get("settings.compactView")?.value, true);
    assert.equal(byKey.get("settings.showSummary")?.value, false);
  } finally {
    sim.cleanup();
  }
}

describe("sync e2e harness (Phase 0)", () => {
  it("runs a device step per process and finds the pushed remote document", async () => {
    const sim = new SyncHarness();
    try {
      sim.createDevice({
        id: "alpha",
        syncDeviceId: "ffff-alpha",
        xpDeviceId: "ffff-alpha",
        settings: { startPage: "calendar", compactView: true },
      });
      const run = sim.sync("alpha");
      assert.equal(run.ok, true, run.error);
      assert.ok((run.result?.pushed ?? 0) > 0);
      const remote = await sim.readRemoteDoc();
      assert.ok(remote);
      const startPage = remote.entries.find(
        (e) => e.key === "settings.startPage",
      );
      assert.equal(startPage?.value, "calendar");
      assert.ok(sim.readCalendar().length > 0);
      const snap = sim.snapshot("alpha", ["startPage", "compactView"]);
      assert.equal(snap.settings.startPage, "calendar");
      assert.equal(snap.settings.compactView, true);
      assert.equal(snap.syncSettings?.deviceId, "ffff-alpha");
    } finally {
      sim.cleanup();
    }
  });
});

describe("sync 1.1: new device must not overwrite existing data", () => {
  it("new device B with a higher device id receives A's settings; A keeps them", async () => {
    await assertNewDeviceReceivesA("zzzz-b", false);
  });

  it("new device B with a lower device id receives A's settings; A keeps them", async () => {
    await assertNewDeviceReceivesA("aaaa-b", false);
  });

  it("failed first sync followed by retry (higher B id) still lets A's settings win", async () => {
    await assertNewDeviceReceivesA("zzzz-b", true);
  });

  it("failed first sync followed by retry (lower B id) still lets A's settings win", async () => {
    await assertNewDeviceReceivesA("aaaa-b", true);
  });

  it("saves replaced local values to friday_sync_backup_v1 before the first remote-wins apply", async () => {
    const sim = new SyncHarness();
    try {
      sim.createDevice({
        id: "a",
        syncDeviceId: "mmmm-a",
        settings: A_SETTINGS,
      });
      sim.createDevice({ id: "b", syncDeviceId: "zzzz-b" });
      assert.equal(sim.sync("a").ok, true);
      assert.equal(sim.sync("b").ok, true);
      const snap = sim.snapshot("b", ["startPage"]);
      const backup = snap.backup as {
        values?: Record<string, unknown>;
      } | null;
      assert.ok(backup && backup.values);
      assert.equal(backup.values["settings.startPage"], "dashboard");
      assert.equal(backup.values["settings.compactView"], false);
    } finally {
      sim.cleanup();
    }
  });

  it("1.2: two syncs without changes receive 0, report 0 conflicts and write no calendar events", async () => {
    const sim = new SyncHarness();
    try {
      sim.createDevice({
        id: "a",
        syncDeviceId: "mmmm-a",
        settings: A_SETTINGS,
      });
      sim.createDevice({ id: "b", syncDeviceId: "aaaa-b" });
      assert.equal(sim.sync("a").ok, true);
      assert.equal(sim.sync("b").ok, true);

      for (const device of ["b", "a"]) {
        const before = JSON.stringify(sim.readCalendar());
        const run = sim.sync(device);
        assert.equal(run.ok, true, run.error);
        assert.equal(run.result?.pulled, 0);
        assert.equal(run.result?.conflicts, 0);
        assert.equal(run.result?.pushed, 0);
        assert.equal(
          JSON.stringify(sim.readCalendar()),
          before,
          `${device} must not write calendar events when nothing changed`,
        );
      }
    } finally {
      sim.cleanup();
    }
  });

  it("1.4: a failing notes apply still delivers XP and stock trades, reports the failure and keeps no meta for it", async () => {
    const sim = new SyncHarness();
    try {
      sim.createDevice({ id: "a", syncDeviceId: "mmmm-a" });
      assert.equal(
        sim.awardXp("a", 1000, { id: "a-xp", kind: "mission" }).ok,
        true,
      );
      const bought = sim.buyStock("a", {
        ticker: "KPN",
        priceMicro: 1 * MICRO_PER_EURO,
        qtyMicro: 60 * MICRO_PER_SHARE,
        date: "2026-12-10",
        id: "trade:a-kpn",
        t: Date.UTC(2026, 11, 10, 10, 0, 0),
        device: "a",
        allowStale: true,
      });
      assert.equal(bought.ok, true, JSON.stringify(bought));
      assert.equal(sim.sync("a").ok, true);
      const remote = await sim.readRemoteDoc();
      assert.ok(remote);
      const entries = remote.entries.map((entry) =>
        entry.key === "notes.state"
          ? { ...entry, value: { content: "x".repeat(6500) } }
          : entry,
      );
      assert.ok(entries.some((entry) => entry.key === "notes.state"));
      await sim.setRemoteDoc(entries, { updatedAt: remote.updatedAt + 1 });

      sim.createDevice({ id: "b", syncDeviceId: "aaaa-b" });
      const run = sim.sync("b");
      assert.equal(run.ok, true, run.error);
      assert.match(run.status.message, /notities/i);
      assert.ok(run.result?.failedSteps?.includes("notities"));

      const snapB = sim.snapshot("b", ["startPage"]);
      assert.ok(
        (snapB.ledger as Array<{ id: string }>).some((e) => e.id === "a-xp"),
      );
      assert.equal((snapB.trades as unknown[]).length, 1);
      assert.ok(snapB.xp > 0);
      assert.equal(snapB.notes.includes("xxxx"), false);
      assert.equal(snapB.meta["notes.state"], undefined);
    } finally {
      sim.cleanup();
    }
  });

  it("1.5: aborts without deleting or overwriting undecodable remote chunks", async () => {
    const baseDoc: SyncDoc = {
      version: 2,
      docId: "friday-1-123-seed",
      schoolYear: E2E_SYNC_DATE.slice(0, 4),
      device: "seed",
      updatedAt: 123,
      entries: [
        {
          key: "settings.startPage",
          category: "settings",
          rev: 1,
          updatedAt: 123,
          device: "seed",
          value: "grades",
        },
      ],
    };
    const multiChunk = await encodeSyncDoc(baseDoc, null, 20);
    assert.ok(multiChunk.length > 1);
    const damaged = [...multiChunk];
    const parts = damaged[0].split("|");
    const data = parts[5];
    parts[5] = (data[0] === "A" ? "B" : "A") + data.slice(1);
    damaged[0] = parts.join("|");
    const unknownVersion = await encodeSyncDoc(
      { ...baseDoc, version: 3 } as unknown as SyncDoc,
      null,
      1200,
    );
    const cases: Array<{ name: string; chunks: string[] }> = [
      { name: "truncated", chunks: multiChunk.slice(0, -1) },
      { name: "damaged", chunks: damaged },
      { name: "unknown version", chunks: unknownVersion },
    ];

    for (const testCase of cases) {
      const sim = new SyncHarness();
      try {
        sim.createDevice({
          id: "a",
          syncDeviceId: "mmmm-a",
          settings: A_SETTINGS,
        });
        sim.setRawSyncChunkEvents(testCase.chunks, E2E_SYNC_DATE);
        const before = JSON.stringify(sim.readCalendar());
        const run = sim.sync("a");
        assert.equal(run.ok, false, `${testCase.name}: sync must abort`);
        assert.match(
          `${run.error} ${run.status.message}`,
          /onleesbaar|onvolledig|niets overschreven/i,
          testCase.name,
        );
        assert.equal(
          JSON.stringify(sim.readCalendar()),
          before,
          `${testCase.name}: calendar must stay untouched`,
        );
        assert.deepEqual(run.meta, {});
      } finally {
        sim.cleanup();
      }
    }
  });

  async function assertTradeSyncRoundTrip(bDeviceId: string): Promise<void> {
    const sim = new SyncHarness();
    try {
      sim.createDevice({
        id: "a",
        syncDeviceId: "mmmm-a",
        xpDeviceId: "mmmm-a",
      });
      sim.createDevice({
        id: "b",
        syncDeviceId: bDeviceId,
        xpDeviceId: bDeviceId,
      });

      const START_XP = 1000;
      assert.equal(
        sim.awardXp("a", START_XP, { id: "a-xp", kind: "mission" }).ok,
        true,
      );
      const bought = sim.buyStock("a", {
        ticker: "KPN",
        priceMicro: 1 * MICRO_PER_EURO,
        qtyMicro: 60 * MICRO_PER_SHARE,
        date: "2026-12-10",
        t: Date.UTC(2026, 11, 10, 10, 0, 0),
        allowStale: true,
      });
      assert.equal(bought.ok, true, JSON.stringify(bought));
      const buyTrade = bought.trade as { id: string; amountMicro: number };
      const buyCostXp = Math.ceil(buyTrade.amountMicro / MICRO_PER_EURO);
      const xpAfterBuy = START_XP - buyCostXp;

      const snapA0 = sim.snapshot("a", ["startPage"]);
      assert.equal(snapA0.xp, xpAfterBuy);
      const ledgerIdsA0 = (snapA0.ledger as Array<{ id: string }>).map(
        (e) => e.id,
      );
      assert.ok(ledgerIdsA0.includes(stockEntryId(buyTrade.id)));

      assert.equal(sim.sync("a").ok, true);
      assert.equal(sim.sync("b").ok, true);

      const snapB1 = sim.snapshot("b", ["startPage"]);
      const tradesB1 = snapB1.trades as Array<{ id: string; kind: string }>;
      assert.ok(
        tradesB1.some((t) => t.id === buyTrade.id && t.kind === "buy"),
        "B must receive the buy trade",
      );
      const ledgerB1 = snapB1.ledger as Array<{ id: string; delta: number }>;
      assert.ok(
        ledgerB1.some((e) => e.id === stockEntryId(buyTrade.id)),
        "B must receive the stock ledger entry",
      );
      assert.equal(snapB1.xp, xpAfterBuy);
      assert.ok(snapB1.xp < START_XP, "B must have the lower XP");

      const sold = sim.sellStock("b", {
        ticker: "KPN",
        priceMicro: 2 * MICRO_PER_EURO,
        qtyMicro: 60 * MICRO_PER_SHARE,
        date: "2026-12-11",
        t: Date.UTC(2026, 11, 11, 10, 0, 0),
        allowStale: true,
      });
      assert.equal(sold.ok, true, JSON.stringify(sold));
      const sellTrade = sold.trade as { id: string; amountMicro: number };
      const sellProceedsXp = Math.floor(sellTrade.amountMicro / MICRO_PER_EURO);
      const xpAfterSell = xpAfterBuy + sellProceedsXp;
      const expectedTradeIds = [buyTrade.id, sellTrade.id].sort();

      const snapB2 = sim.snapshot("b", ["startPage"]);
      assert.equal(snapB2.xp, xpAfterSell);
      assert.ok(
        (snapB2.ledger as Array<{ id: string }>).some(
          (e) => e.id === stockEntryId(sellTrade.id),
        ),
        "B must record the sell's XP ledger entry",
      );
      assert.deepEqual(
        (snapB2.trades as Array<{ id: string }>).map((t) => t.id).sort(),
        expectedTradeIds,
      );

      assert.equal(sim.sync("b").ok, true);
      const syncA = sim.sync("a");
      assert.equal(syncA.ok, true, syncA.error);

      const snapA1 = sim.snapshot("a", ["startPage"]);
      assert.equal(snapA1.xp, xpAfterSell);
      assert.equal(snapA1.xp, snapB2.xp);
      assert.deepEqual(
        (snapA1.trades as Array<{ id: string }>).map((t) => t.id).sort(),
        expectedTradeIds,
      );
      assert.deepEqual(
        (snapA1.ledger as Array<{ id: string }>).map((e) => e.id).sort(),
        (snapB2.ledger as Array<{ id: string }>).map((e) => e.id).sort(),
      );

      // Repeated syncs without changes must not duplicate trades or XP.
      for (const device of ["a", "b", "a", "b"]) {
        const run = sim.sync(device);
        assert.equal(run.ok, true, run.error);
      }
      for (const device of ["a", "b"]) {
        const snap = sim.snapshot(device, ["startPage"]);
        const tradeIds = (snap.trades as Array<{ id: string }>)
          .map((t) => t.id)
          .sort();
        const ledgerIds = (snap.ledger as Array<{ id: string }>)
          .map((e) => e.id)
          .sort();
        assert.deepEqual(tradeIds, expectedTradeIds);
        assert.equal(new Set(tradeIds).size, tradeIds.length);
        assert.equal(new Set(ledgerIds).size, ledgerIds.length);
        assert.deepEqual(
          ledgerIds,
          (snapB2.ledger as Array<{ id: string }>).map((e) => e.id).sort(),
        );
        assert.equal(snap.xp, xpAfterSell);
      }

      const remote = await sim.readRemoteDoc();
      assert.ok(remote);
      const remoteTradeIds: string[] = [];
      const remoteLedgerIds: string[] = [];
      for (const entry of remote.entries) {
        if (
          entry.key.startsWith("stocks.trades.") &&
          Array.isArray(entry.value)
        ) {
          for (const trade of entry.value as Array<{ id: string }>) {
            remoteTradeIds.push(trade.id);
          }
        }
        if (entry.key.startsWith("xp.ledger.") && Array.isArray(entry.value)) {
          for (const ledgerEntry of entry.value as Array<{ id: string }>) {
            remoteLedgerIds.push(ledgerEntry.id);
          }
        }
      }
      assert.deepEqual(remoteTradeIds.sort(), expectedTradeIds);
      assert.equal(
        new Set(remoteTradeIds).size,
        remoteTradeIds.length,
        "remote stock segments must not duplicate trades",
      );
      assert.equal(
        new Set(remoteLedgerIds).size,
        remoteLedgerIds.length,
        "remote ledger segments must not duplicate XP entries",
      );
      assert.ok(remoteLedgerIds.includes(stockEntryId(buyTrade.id)));
      assert.ok(remoteLedgerIds.includes(stockEntryId(sellTrade.id)));
    } finally {
      sim.cleanup();
    }
  }

  it("1.7: A buys, B has the trade/ledger/lower XP and sells, A matches (B id higher)", async () => {
    await assertTradeSyncRoundTrip("zzzz-b");
  });

  it("1.7: A buys, B has the trade/ledger/lower XP and sells, A matches (B id lower)", async () => {
    await assertTradeSyncRoundTrip("aaaa-b");
  });

  it("union data (xp.ledger.*, stocks.trades.*) ends up as the union on both sides after two syncs", async () => {
    const sim = new SyncHarness();
    try {
      sim.createDevice({ id: "a", syncDeviceId: "mmmm-a" });
      sim.createDevice({ id: "b", syncDeviceId: "mmmm-b" });
      for (const [device, id] of [
        ["a", "a-xp"],
        ["b", "b-xp"],
      ] as const) {
        const awarded = sim.awardXp(device, 1000, { id, kind: "mission" });
        assert.equal(awarded.ok, true);
        const bought = sim.buyStock(device, {
          ticker: "KPN",
          priceMicro: 1 * MICRO_PER_EURO,
          qtyMicro: 60 * MICRO_PER_SHARE,
          date: "2026-12-10",
          id: `trade:${device}-kpn`,
          t: Date.UTC(2026, 11, 10, 10, 0, 0),
          device,
          allowStale: true,
        });
        assert.equal(bought.ok, true, JSON.stringify(bought));
      }

      assert.equal(sim.sync("a").ok, true);
      assert.equal(sim.sync("b").ok, true);
      assert.equal(sim.sync("a").ok, true);
      assert.equal(sim.sync("b").ok, true);

      const snapA = sim.snapshot("a", ["startPage"]);
      const snapB = sim.snapshot("b", ["startPage"]);
      const ledgerIds = (snap: typeof snapA) =>
        (snap.ledger as Array<{ id: string }>).map((e) => e.id).sort();
      const tradeIds = (snap: typeof snapA) =>
        (snap.trades as Array<{ id: string }>).map((t) => t.id).sort();
      assert.ok(ledgerIds(snapA).includes("a-xp"));
      assert.ok(ledgerIds(snapA).includes("b-xp"));
      assert.deepEqual(ledgerIds(snapA), ledgerIds(snapB));
      assert.equal(tradeIds(snapA).length, 2);
      assert.deepEqual(tradeIds(snapA), tradeIds(snapB));
      assert.equal(snapA.xp, snapB.xp);
    } finally {
      sim.cleanup();
    }
  });
});
