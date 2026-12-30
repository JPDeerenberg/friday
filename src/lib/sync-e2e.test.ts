import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SyncHarness, E2E_SYNC_DATE } from "./sync-e2e-harness.ts";
import { MICRO_PER_EURO, MICRO_PER_SHARE } from "./stocks.ts";
import { encodeSyncDoc, parseSyncChunk } from "./sync-codec.ts";
import type { SyncDoc } from "./sync-types.ts";
import { dailyQuests, dayKey } from "./quests.ts";

const ID_ORDERS: Array<[string, string]> = [
  ["zzzz-a", "aaaa-b"],
  ["aaaa-a", "zzzz-b"],
];

function friendSnap(id: string, name: string, createdAt = 1000) {
  return {
    id,
    name,
    createdAt,
    windowStart: "2026-11-09",
    days: 14,
    lessons: [],
  };
}

function cardFixture(id: number, subject: string, rarity = "gewoon", xp = 10) {
  return {
    id,
    subject,
    title: subject,
    value: "8",
    valueNum: 8,
    passed: true,
    rarity,
    shiny: false,
    mode: "tear",
    seed: id,
    hue: 0,
    icon: "star",
    weight: 1,
    date: null,
    stamps: [] as string[],
    xp,
  };
}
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

  it("fresh device matching all remote defaults receives 0/conflicts 0 and writes no backup", async () => {
    const sim = new SyncHarness();
    try {
      sim.createDevice({
        id: "a",
        syncDeviceId: "zzzz-a",
        xpDeviceId: "zzzz-a",
      });
      assert.equal(sim.sync("a").ok, true);
      const aFriends = sim.snapshot("a").friends;
      sim.createDevice({
        id: "b",
        syncDeviceId: "aaaa-b",
        xpDeviceId: "aaaa-b",
        localStorage: { friday_friends_v1: JSON.stringify(aFriends) },
      });
      const before = JSON.stringify(sim.readCalendar());
      const run = sim.sync("b");
      assert.equal(run.ok, true, run.error);
      assert.equal(run.result?.pulled, 0);
      assert.equal(run.result?.conflicts, 0);
      assert.equal(run.result?.pushed, 0);
      const snap = sim.snapshot("b");
      assert.equal(snap.backup, null);
      assert.equal(JSON.stringify(sim.readCalendar()), before);
    } finally {
      sim.cleanup();
    }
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

describe("sync 1.8: whole-object blobs merge instead of LWW", () => {
  it("friends: concurrent edits merge (stamps, union, tombstones) in both device-id orders", async () => {
    const T = Date.now() - 120_000;
    for (const [aId, bId] of ID_ORDERS) {
      const sim = new SyncHarness();
      try {
        sim.createDevice({
          id: "a",
          syncDeviceId: aId,
          xpDeviceId: aId,
        });
        sim.createDevice({
          id: "b",
          syncDeviceId: bId,
          xpDeviceId: bId,
        });
        const F1 = "aaaaaaaa";
        const F2 = "bbbbbbbb";
        const F3 = "cccccccc";
        sim.friendOp("a", "import", {
          snapshot: friendSnap(F1, "Anna", 1000),
          now: T + 100,
        });
        sim.friendOp("a", "rename", {
          id: F1,
          nickname: "Annie",
          now: T + 200,
        });
        sim.friendOp("a", "enable", { id: F1, enabled: false, now: T + 300 });
        sim.friendOp("a", "import", {
          snapshot: friendSnap(F2, "Ben", 1000),
          now: T + 250,
        });
        sim.friendOp("a", "setMyName", { name: "Sam", now: T + 700 });

        sim.friendOp("b", "import", {
          snapshot: friendSnap(F1, "Anna Nieuw", 2000),
          now: T + 400,
        });
        sim.friendOp("b", "import", {
          snapshot: friendSnap(F3, "Cato", 1000),
          now: T + 350,
        });
        sim.friendOp("b", "rename", {
          id: F1,
          nickname: "Anne",
          now: T + 500,
        });
        sim.friendOp("b", "enable", { id: F1, enabled: true, now: T + 450 });
        sim.friendOp("b", "setMyName", { name: "Bas", now: T + 600 });

        for (const device of ["a", "b", "a", "b", "a"]) {
          const run = sim.sync(device);
          assert.equal(run.ok, true, run.error);
        }
        for (const device of ["a", "b"]) {
          const snap = sim.snapshot(device);
          assert.equal(snap.friends.myName, "Sam");
          assert.deepEqual(snap.friends.friends.map((f: any) => f.id).sort(), [
            F1,
            F2,
            F3,
          ]);
          const f1 = snap.friends.friends.find((f: any) => f.id === F1);
          assert.equal(f1.name, "Anna Nieuw");
          assert.equal(f1.snapshot.createdAt, 2000);
          assert.equal(f1.nickname, "Anne");
          assert.equal(f1.enabled, true);
        }

        sim.friendOp("a", "remove", { id: F2, now: T + 2000 });
        assert.equal(sim.sync("a").ok, true);
        assert.equal(sim.sync("b").ok, true);
        assert.equal(sim.sync("a").ok, true);
        for (const device of ["a", "b"]) {
          const snap = sim.snapshot(device);
          assert.deepEqual(snap.friends.friends.map((f: any) => f.id).sort(), [
            F1,
            F3,
          ]);
        }
        const remote = await sim.readRemoteDoc();
        assert.ok(remote);
        const tombstones = remote.entries.find(
          (e) => e.key === "friends.tombstones",
        );
        assert.ok(tombstones && (tombstones.value as any)[F2] === T + 2000);
      } finally {
        sim.cleanup();
      }
    }
  });

  it("cards: opened union + covered tally/tombstone re-open, no extra card XP, both orders", async () => {
    for (const [aId, bId] of ID_ORDERS) {
      const sim = new SyncHarness();
      try {
        sim.createDevice({ id: "a", syncDeviceId: aId, xpDeviceId: aId });
        sim.createDevice({ id: "b", syncDeviceId: bId, xpDeviceId: bId });
        sim.cardsOp("a", "open", { card: cardFixture(1, "Wiskunde") });
        sim.cardsOp("b", "open", {
          card: cardFixture(2, "Frans", "zeldzaam", 20),
        });
        for (const device of ["a", "b", "a", "b"]) {
          assert.equal(sim.sync(device).ok, true);
        }
        for (const device of ["a", "b"]) {
          const snap = sim.snapshot(device);
          assert.deepEqual(snap.cards.opened, [1, 2]);
          assert.equal(snap.cards.tally.total, 2);
          assert.equal(snap.cards.tally.xp, 30);
          assert.equal(snap.cards.tally.byRarity.zeldzaam, 1);
          assert.deepEqual(snap.ledger, []);
          assert.equal(snap.xp, 0);
        }

        sim.cardsOp("a", "reset", {});
        assert.equal(sim.sync("a").ok, true);
        assert.equal(sim.sync("b").ok, true);
        for (const device of ["a", "b"]) {
          const snap = sim.snapshot(device);
          assert.deepEqual(snap.cards.opened, []);
          assert.equal(snap.cards.tally.total, 0);
          assert.ok(snap.cards.tombstones?.["1"]);
          assert.ok(snap.cards.tombstones?.["2"]);
        }

        sim.cardsOp("b", "open", { card: cardFixture(1, "Wiskunde") });
        assert.equal(sim.sync("b").ok, true);
        assert.equal(sim.sync("a").ok, true);
        for (const device of ["a", "b"]) {
          const snap = sim.snapshot(device);
          assert.deepEqual(snap.cards.opened, [1]);
          assert.equal(snap.cards.tally.total, 1);
          assert.equal(snap.cards.tally.xp, 10);
          assert.deepEqual(snap.ledger, []);
        }
        // Settled syncs without changes must not re-apply or report conflicts.
        for (const device of ["a", "b", "a", "b"]) {
          const run = sim.sync(device);
          assert.equal(run.ok, true, run.error);
        }
        for (const device of ["a", "b"]) {
          const before = JSON.stringify(sim.readCalendar());
          const run = sim.sync(device);
          assert.equal(run.ok, true, run.error);
          assert.equal(run.result?.pulled, 0, `${device} pulled`);
          assert.equal(run.result?.conflicts, 0, `${device} conflicts`);
          assert.equal(JSON.stringify(sim.readCalendar()), before);
        }
      } finally {
        sim.cleanup();
      }
    }
  });

  it("casino: base migration + per-device segments merge stats without touching XP in both orders", async () => {
    for (const [aId, bId] of ID_ORDERS) {
      const sim = new SyncHarness();
      try {
        const oldStats = {
          hands: 1,
          wins: 1,
          losses: 0,
          pushes: 0,
          blackjacks: 0,
          net: 10,
          bestWin: 10,
          streak: 1,
          bestStreak: 1,
        };
        sim.createDevice({
          id: "a",
          syncDeviceId: aId,
          xpDeviceId: aId,
          localStorage: {
            friday_casino_v1: JSON.stringify({ version: 1, stats: oldStats }),
          },
        });
        sim.createDevice({ id: "b", syncDeviceId: bId, xpDeviceId: bId });
        assert.equal(sim.sync("a").ok, true);
        sim.casinoOp("b", [{ result: "win", totalWager: 10, payout: 20 }]);
        assert.equal(sim.sync("b").ok, true);
        assert.equal(sim.sync("a").ok, true);
        for (const device of ["a", "b"]) {
          const snap = sim.snapshot(device);
          assert.equal(snap.casino.stats.hands, 2);
          assert.equal(snap.casino.stats.wins, 2);
          assert.equal(snap.casino.stats.net, 20);
          assert.equal(snap.casino.stats.streak, 1);
          assert.equal(snap.xp, 0);
        }
        sim.casinoOp("a", [{ result: "lose", totalWager: 10, payout: 0 }]);
        assert.equal(sim.sync("a").ok, true);
        assert.equal(sim.sync("b").ok, true);
        for (const device of ["a", "b"]) {
          const snap = sim.snapshot(device);
          assert.equal(snap.casino.stats.hands, 3);
          assert.equal(snap.casino.stats.wins, 2);
          assert.equal(snap.casino.stats.losses, 1);
          assert.equal(snap.casino.stats.net, 10);
          assert.equal(snap.casino.stats.streak, -1);
          assert.equal(snap.xp, 0);
        }
      } finally {
        sim.cleanup();
      }
    }
  });

  it("quests: deterministic mission ids prevent double XP and union claims across devices", async () => {
    const today = dayKey(new Date());
    const quests = dailyQuests(today);
    const q1 = quests[0];
    const q2 = quests[1];
    for (const [aId, bId] of ID_ORDERS) {
      const sim = new SyncHarness();
      try {
        sim.createDevice({ id: "a", syncDeviceId: aId, xpDeviceId: aId });
        sim.createDevice({ id: "b", syncDeviceId: bId, xpDeviceId: bId });
        // Both devices complete the same daily mission offline.
        sim.questOp("a", "event", { event: q1.event });
        sim.questOp("b", "event", { event: q1.event });
        // A also completes a second daily mission.
        sim.questOp("a", "event", { event: q2.event, amount: q2.target });
        for (const device of ["a", "b", "a", "b"]) {
          assert.equal(sim.sync(device).ok, true);
        }
        const snapA = sim.snapshot("a");
        const snapB = sim.snapshot("b");
        for (const snap of [snapA, snapB]) {
          assert.ok(snap.questState.dailyDone.includes(q1.id));
          assert.ok(snap.questState.dailyDone.includes(q2.id));
          const ids = (snap.ledger as Array<{ id: string }>).map((e) => e.id);
          assert.equal(new Set(ids).size, ids.length);
          assert.equal(
            ids.filter((id) => id === `mission:${q1.id}:${today}`).length,
            1,
          );
          assert.equal(
            ids.filter((id) => id === `mission:${q2.id}:${today}`).length,
            1,
          );
          const total = (snap.ledger as Array<{ delta: number }>).reduce(
            (sum, e) => sum + e.delta,
            0,
          );
          assert.equal(snap.xp, total);
        }
        assert.deepEqual(snapA.ledger, snapB.ledger);
      } finally {
        sim.cleanup();
      }
    }
  });

  it("old 2.27.0 shape push keeps sidecar tombstones/meta and still merges", async () => {
    const sim = new SyncHarness();
    const T = Date.now() - 120_000;
    try {
      sim.createDevice({
        id: "a",
        syncDeviceId: "mmmm-a",
        xpDeviceId: "mmmm-a",
      });
      const F1 = "aaaaaaaa";
      const F2 = "bbbbbbbb";
      sim.friendOp("a", "import", {
        snapshot: friendSnap(F1, "Anna"),
        now: T,
      });
      sim.friendOp("a", "import", {
        snapshot: friendSnap(F2, "Ben"),
        now: T,
      });
      sim.cardsOp("a", "open", { card: cardFixture(1, "Wiskunde") });
      assert.equal(sim.sync("a").ok, true);
      const beforeRemove = await sim.readRemoteDoc();
      assert.ok(beforeRemove);
      const oldFriends = beforeRemove.entries.find(
        (e) => e.key === "friends.state",
      )!;
      const oldFriendsValue = oldFriends.value as any;
      sim.friendOp("a", "remove", { id: F1, now: T + 1000 });
      sim.cardsOp("a", "open", {
        card: cardFixture(2, "Frans", "zeldzaam", 20),
      });
      assert.equal(sim.sync("a").ok, true);
      const remote = await sim.readRemoteDoc();
      assert.ok(remote);
      const maxRev = Math.max(...remote.entries.map((e) => e.rev));
      const maxClock = Math.max(...remote.entries.map((e) => e.clock ?? 0));
      const stripped = remote.entries.map((entry) => {
        if (entry.key === "friends.state") {
          const f = entry.value as any;
          return {
            ...entry,
            rev: maxRev + 1,
            clock: maxClock + 1,
            updatedAt: Date.now(),
            device: "old",
            value: {
              version: 1,
              myId: f.myId,
              myName: f.myName,
              lastShared: f.lastShared,
              // Old device still has F1 (stale) and no tombstones/stamps.
              friends: oldFriendsValue.friends.map((x: any) => ({
                id: x.id,
                name: x.name,
                nickname: x.nickname,
                snapshot: x.snapshot,
                importedAt: x.importedAt,
                enabled: x.enabled,
              })),
            },
          };
        }
        if (entry.key === "cards.state") {
          const c = entry.value as any;
          return {
            ...entry,
            rev: maxRev + 1,
            clock: maxClock + 1,
            updatedAt: Date.now(),
            device: "old",
            value: {
              opened: [...c.opened, 3],
              unlocked: c.unlocked,
              showcase: c.showcase,
              tally: c.tally,
            },
          };
        }
        return entry;
      });
      await sim.setRemoteDoc(stripped, { updatedAt: remote.updatedAt + 1000 });
      const run = sim.sync("a");
      assert.equal(run.ok, true, run.error);
      const snap = sim.snapshot("a");
      assert.deepEqual(
        snap.friends.friends.map((f: any) => f.id),
        [F2],
      );
      assert.deepEqual(snap.cards.opened, [1, 2, 3]);
      assert.equal(snap.cards.tally.total, 3);
      assert.ok(snap.cards.opens?.["1"]);
      const after = await sim.readRemoteDoc();
      assert.ok(after);
      const keys = after.entries.map((e) => e.key);
      assert.ok(keys.includes("friends.tombstones"));
      assert.ok(keys.includes("cards.meta.mmmm-a"));
    } finally {
      sim.cleanup();
    }
  });
});

function variedText(length: number, seed = 0x1234abcd): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let s = seed >>> 0;
  let out = "";
  for (let i = 0; i < length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out += alphabet[s % alphabet.length];
  }
  return out;
}

describe("sync review fixes (F1/F3/F4)", () => {
  it("F1: our orphan partial write is cleaned up next sync; foreign damaged chunks still abort", async () => {
    const sim = new SyncHarness();
    try {
      sim.createDevice({
        id: "a",
        syncDeviceId: "mmmm-a",
        xpDeviceId: "mmmm-a",
        settings: { startPage: "calendar" },
      });
      // Large varied notes force a multi-chunk document (>1 chunk).
      sim.saveNotes("a", variedText(4000));
      const failed = sim.sync("a", {
        calendarFault: { storeThenFailCreate: true },
      });
      assert.equal(failed.ok, false);
      const orphanEvents = sim.readCalendar().filter((e) => {
        const chunk = parseSyncChunk(e.Inhoud ?? "");
        return !!chunk;
      });
      assert.equal(
        orphanEvents.length,
        1,
        "first create was stored then acked late",
      );
      const orphanChunk = parseSyncChunk(orphanEvents[0].Inhoud ?? "")!;
      assert.ok(orphanChunk.total > 1, "document must have multiple chunks");
      const orphanDocId = orphanChunk.docId;
      const afterFail = sim.snapshot("a");
      assert.ok(
        ((afterFail.orphans?.records as unknown[]) ?? []).length > 0,
        "orphan attempt must be recorded locally",
      );

      const retry = sim.sync("a");
      assert.equal(retry.ok, true, retry.error);
      const remote = await sim.readRemoteDoc();
      assert.ok(remote);
      assert.ok(
        remote.entries.some((entry) => entry.key === "settings.startPage"),
      );
      const leftover = sim.readCalendar().filter((event) => {
        const chunk = parseSyncChunk(event.Inhoud ?? "");
        return chunk?.docId === orphanDocId;
      });
      assert.equal(leftover.length, 0, "orphan chunk must be cleaned up");
      const afterRetry = sim.snapshot("a");
      assert.equal(
        ((afterRetry.orphans?.records as unknown[]) ?? []).length,
        0,
      );

      // Foreign (never-recorded) undecodable chunks still abort and are not deleted.
      const foreignChunks = await encodeSyncDoc(
        {
          version: 2,
          docId: "friday-1-foreign",
          schoolYear: E2E_SYNC_DATE.slice(0, 4),
          device: "foreign",
          updatedAt: 123,
          entries: [],
        },
        null,
        20,
      );
      sim.setRawSyncChunkEvents(foreignChunks.slice(0, -1), E2E_SYNC_DATE);
      const before = JSON.stringify(sim.readCalendar());
      const bad = sim.sync("a");
      assert.equal(bad.ok, false);
      assert.match(
        `${bad.error} ${bad.status.message}`,
        /onleesbaar|onvolledig/i,
      );
      assert.equal(JSON.stringify(sim.readCalendar()), before);
    } finally {
      sim.cleanup();
    }
  });

  it("F3: invalid/ignored remote values are not treated as applied and save no meta", async () => {
    const sim = new SyncHarness();
    try {
      sim.createDevice({
        id: "a",
        syncDeviceId: "mmmm-a",
        xpDeviceId: "mmmm-a",
        categories: { todos: { enabled: true } },
      });
      const badKeys = [
        "friends.state",
        "friends.tombstones",
        "cards.state",
        "cards.meta.dev",
        "casino.state",
        "casino.base",
        "casino.stats.dev",
        "letterScan.state",
        "ai.state",
        "notes.state",
        "chats.state",
        "calendar.overrides",
        "grades.combinations",
        "settings.mcpToken",
        "ui.gradesUi",
        "todo:bad",
      ];
      const entry = (key: string, category: any, value: unknown) => ({
        key,
        category,
        rev: 1,
        updatedAt: 1000,
        device: "seed",
        clock: 1,
        value,
      });
      const entries = [
        entry("settings.startPage", "settings", "grades"),
        entry("friends.state", "friends", "garbage"),
        entry("friends.tombstones", "friends", "not-a-map"),
        entry("cards.state", "cards", { opened: "nope" }),
        entry("cards.meta.dev", "cards", ["not", "an", "object"]),
        entry("casino.state", "casino", ["bad"]),
        entry("casino.base", "casino", "bad"),
        entry("casino.stats.dev", "casino", { hands: "many" }),
        entry("letterScan.state", "letterScan", { bad: true }),
        entry("ai.state", "ai", { model: 42 }),
        entry("notes.state", "notes", { content: 123 }),
        entry("chats.state", "chats", { conversations: "nope" }),
        entry("calendar.overrides", "calendar", ["not", "object"]),
        entry("grades.combinations", "grades", [{ id: 1 }]),
        entry("settings.mcpToken", "settings", "secret"),
        entry("ui.gradesUi", "settings", 42),
        entry("todo:bad", "todos", { bad: true }),
      ];
      await sim.setRemoteDoc(entries, { updatedAt: 1000 });
      const run = sim.sync("a");
      assert.equal(run.ok, true, run.error);
      const snap = sim.snapshot("a", ["startPage", "mcpToken"]);
      assert.equal(snap.settings.startPage, "grades");
      assert.ok(snap.meta["settings.startPage"]);
      for (const key of badKeys) {
        assert.equal(
          snap.meta[key],
          undefined,
          `${key} must not get meta for an ignored value`,
        );
      }
      // Local state stayed intact instead of being corrupted.
      assert.equal(snap.friends.friends.length, 0);
      assert.deepEqual(snap.cards.opened, []);
      assert.equal(snap.casino.stats.hands, 0);
      assert.ok(snap.notes.includes("## Over mij"));
      assert.equal(snap.settings.mcpToken, "");

      // A follow-up unchanged sync must not push a spurious local edit and
      // must not report skipped keys as received/applied in the log.
      const before = JSON.stringify(sim.readCalendar());
      const second = sim.sync("a");
      assert.equal(second.ok, true, second.error);
      assert.equal(second.result?.pushed, 0);
      assert.equal(JSON.stringify(sim.readCalendar()), before);
      const snap2 = sim.snapshot("a");
      for (const key of badKeys) {
        assert.equal(snap2.meta[key], undefined);
      }
      const latestLog = snap2.syncLog?.[0];
      assert.ok(latestLog);
      assert.deepEqual(latestLog.sent, {});
      assert.deepEqual(latestLog.received, {});
      // The first sync's log should list startPage as received, not the bad keys.
      const firstLog = snap2.syncLog?.[snap2.syncLog.length - 1];
      assert.ok(
        firstLog?.received?.settings?.keys.includes("settings.startPage"),
      );
      for (const key of badKeys) {
        const listed = Object.values(firstLog.received ?? {}).some((g: any) =>
          g.keys?.includes(key),
        );
        assert.equal(listed, false, `${key} must not be logged as received`);
      }
    } finally {
      sim.cleanup();
    }
  });

  it("F4: sync log sent/received reflect actual push/apply, not all local keys", async () => {
    const sim = new SyncHarness();
    try {
      sim.createDevice({
        id: "a",
        syncDeviceId: "zzzz-a",
        xpDeviceId: "zzzz-a",
        settings: { startPage: "calendar" },
      });
      sim.createDevice({
        id: "b",
        syncDeviceId: "aaaa-b",
        xpDeviceId: "aaaa-b",
      });
      const first = sim.sync("a");
      assert.equal(first.ok, true, first.error);
      assert.ok((first.result?.pushed ?? 0) > 0);
      assert.equal(
        first.logAtOk,
        true,
        "sync log must be written before publishing ok status",
      );
      const logA1 = sim.snapshot("a").syncLog[0];
      assert.ok(logA1.sent?.settings?.keys.includes("settings.startPage"));
      assert.deepEqual(logA1.received, {});

      // Unchanged sync: nothing sent, nothing received.
      const second = sim.sync("a");
      assert.equal(second.ok, true);
      assert.equal(second.result?.pushed, 0);
      const logA2 = sim.snapshot("a").syncLog[0];
      assert.deepEqual(logA2.sent, {});
      assert.deepEqual(logA2.received, {});

      // Fresh B pulls A's document without pushing.
      const firstB = sim.sync("b");
      assert.equal(firstB.ok, true, firstB.error);
      assert.equal(firstB.result?.pushed, 0);
      const logB1 = sim.snapshot("b").syncLog[0];
      assert.deepEqual(logB1.sent, {});
      assert.ok(logB1.received?.settings?.keys.includes("settings.startPage"));

      // Failed push: nothing sent, nothing received.
      sim.updateSettings("b", { compactView: true });
      const failed = sim.sync("b", { failCalendar: ["create"] });
      assert.equal(failed.ok, false);
      const logB2 = sim.snapshot("b").syncLog[0];
      assert.deepEqual(logB2.sent, {});
      assert.deepEqual(logB2.received, {});

      // Pull direction never logs local keys as sent.
      sim.updateSettings("b", { showSummary: false });
      const pulled = sim.sync("b", { direction: "pull" });
      assert.equal(pulled.ok, true, pulled.error);
      const logB3 = sim.snapshot("b").syncLog[0];
      assert.deepEqual(logB3.sent, {});
    } finally {
      sim.cleanup();
    }
  });
});
