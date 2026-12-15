import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  entryNewer,
  maxLogicalClock,
  mergeEntries,
  pruneDeletedEntries,
  TOMBSTONE_RETENTION_MS,
} from "./sync-merge.ts";
import { stableHash } from "./sync-codec.ts";
import type { SyncEntry } from "./sync-types.ts";
import {
  canonicalEntry,
  makeEntry,
  mergeLedgers,
  appendEntry,
  segmentOf,
  stockEntryId,
  type LedgerEntry,
} from "./xp-ledger.ts";
import { MICRO_PER_EURO, MICRO_PER_SHARE } from "./stocks.ts";
import {
  canonicalStockTrade,
  mergeStockTrades,
  planBuyTrade,
  planSellTrade,
  replayStockTrades,
  stocksToSyncEntries,
  syncEntriesToStocks,
  type StockTrade,
} from "./stocks-sync.ts";

function entry(patch: Partial<SyncEntry> = {}): SyncEntry {
  return {
    key: "settings.startPage",
    category: "settings",
    rev: 1,
    updatedAt: 1000,
    device: "aaaa",
    value: "dashboard",
    ...patch,
  };
}

describe("S-2 hybrid logical clock vs clock skew", () => {
  it("ignores a +10 min device clock when logical clocks decide a conflict", () => {
    const correct = entry({
      rev: 3,
      clock: 12,
      updatedAt: 1_000_000,
      device: "aaaa",
      value: "agenda",
    });
    const skewed = entry({
      rev: 3,
      clock: 11,
      updatedAt: 1_000_000 + 10 * 60_000,
      device: "bbbb",
      value: "cijfers",
    });
    assert.equal(entryNewer(correct, skewed), true);
    assert.equal(entryNewer(skewed, correct), false);
    const merged = mergeEntries([correct], [skewed]).merged;
    assert.equal(merged[0].value, "agenda");
  });

  it("breaks equal rev+clock by device id, never by skewed wall time", () => {
    const early = entry({
      rev: 2,
      clock: 5,
      updatedAt: 1_000_000,
      device: "bbbb",
    });
    const late = entry({
      rev: 2,
      clock: 5,
      updatedAt: 1_000_000 + 10 * 60_000,
      device: "aaaa",
    });
    // device "bbbb" wins regardless of the +10min clock on "aaaa".
    assert.equal(entryNewer(early, late), true);
    assert.equal(entryNewer(late, early), false);
  });

  it("advances the logical clock beyond every observed remote entry", () => {
    const entries = [
      entry({ clock: 3 }),
      entry({ key: "plan.a", clock: 9 }),
      entry({ key: "settings.x", clock: undefined }),
    ];
    assert.equal(maxLogicalClock(entries), 9);
  });
});

describe("S-6 persistent tombstones + 90-day GC", () => {
  it("a recent tombstone beats a stale live upsert and survives repeated merges", () => {
    const live = entry({ rev: 2, updatedAt: 5000, clock: 2, value: "old" });
    const tomb = entry({
      rev: 3,
      updatedAt: 6000,
      clock: 3,
      deleted: true,
      value: undefined,
    });
    const first = mergeEntries([live], [tomb]).merged;
    assert.equal(first[0].deleted, true);
    // Re-merging the same old live entry cannot resurrect it while retained.
    const again = mergeEntries(first, [live]).merged;
    assert.equal(again[0].deleted, true);
    const pruned = pruneDeletedEntries(again, 7000, TOMBSTONE_RETENTION_MS);
    assert.equal(pruned.prunedKeys.size, 0);
    assert.equal(pruned.entries.length, 1);
  });

  it("prunes tombstones older than 90 days but keeps live entries", () => {
    const now = 400 * 24 * 60 * 60 * 1000;
    const oldTomb = entry({
      key: "plan.old",
      rev: 3,
      updatedAt: now - TOMBSTONE_RETENTION_MS - 1,
      clock: 3,
      deleted: true,
    });
    const recentTomb = entry({
      key: "plan.recent",
      rev: 3,
      updatedAt: now - TOMBSTONE_RETENTION_MS + 1,
      clock: 3,
      deleted: true,
    });
    const live = entry({
      key: "plan.live",
      rev: 1,
      updatedAt: 0,
      value: { id: "live" },
    });
    const { entries, prunedKeys } = pruneDeletedEntries(
      [oldTomb, recentTomb, live],
      now,
      TOMBSTONE_RETENTION_MS,
    );
    assert.deepEqual([...prunedKeys], ["plan.old"]);
    assert.deepEqual(entries.map((e) => e.key).sort(), [
      "plan.live",
      "plan.recent",
    ]);
  });
});

// ---------------------------------------------------------- 3-device property

interface MetaLike {
  rev: number;
  updatedAt: number;
  hash: string;
  clock?: number;
  deleted?: boolean;
}

interface Device {
  id: string;
  skewMs: number;
  lww: Map<string, unknown>;
  meta: Map<string, MetaLike>;
  ledger: LedgerEntry[];
  trades: StockTrade[];
  seq: number;
}

const DAY1 = "2026-12-10";
const DAY2 = "2026-12-11";
const euro = (n: number) => n * MICRO_PER_EURO;
const shares = (n: number) => n * MICRO_PER_SHARE;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function collectDevice(
  dev: Device,
  now: number,
): { entries: SyncEntry[]; meta: Map<string, MetaLike> } {
  const nextMeta = new Map(dev.meta);
  const entries: SyncEntry[] = [];
  const deviceNow = now + dev.skewMs;
  let clockFloor = maxLogicalClock(dev.meta.values());
  const allocate = () => ++clockFloor;

  const add = (
    key: string,
    category: SyncEntry["category"],
    value: unknown,
  ) => {
    const hash = stableHash(value);
    const prev = dev.meta.get(key);
    let rev = prev?.rev ?? 0;
    let updatedAt = prev?.updatedAt ?? 0;
    let clock = prev?.clock;
    const changed = !prev || prev.hash !== hash || prev.deleted === true;
    if (changed) {
      rev = (prev?.rev ?? 0) + 1;
      updatedAt = deviceNow;
      clock = allocate();
    } else if (typeof clock !== "number") {
      clock = allocate();
    }
    nextMeta.set(key, { rev, updatedAt, hash, clock });
    entries.push({
      key,
      category,
      rev,
      updatedAt,
      device: dev.id,
      clock,
      value,
    });
  };

  for (const [key, value] of dev.lww) {
    add(key, key.startsWith("plan.") ? "plan" : "settings", value);
  }
  // Persistent tombstones for locally removed LWW keys that still have meta.
  for (const [key, prev] of dev.meta) {
    if (key.startsWith("xp.ledger.") || key.startsWith("stocks.trades."))
      continue;
    if (dev.lww.has(key)) continue;
    const category: SyncEntry["category"] = key.startsWith("plan.")
      ? "plan"
      : "settings";
    if (prev.deleted) {
      entries.push({
        key,
        category,
        rev: prev.rev,
        updatedAt: prev.updatedAt,
        device: dev.id,
        ...(prev.clock != null ? { clock: prev.clock } : {}),
        deleted: true,
      });
      continue;
    }
    const rev = prev.rev + 1;
    const clock = allocate();
    nextMeta.set(key, {
      rev,
      updatedAt: deviceNow,
      hash: "",
      clock,
      deleted: true,
    });
    entries.push({
      key,
      category,
      rev,
      updatedAt: deviceNow,
      device: dev.id,
      clock,
      deleted: true,
    });
  }

  const ownLedger = segmentOf(dev.ledger, dev.id);
  if (ownLedger.length > 0) {
    add(`xp.ledger.${dev.id}`, "quests", ownLedger);
  }
  for (const entry of stocksToSyncEntries(dev.trades, dev.id)) {
    add(entry.key, "stocks", entry.value);
  }
  return { entries, meta: nextMeta };
}

function syncDevice(
  dev: Device,
  remote: { entries: SyncEntry[]; updatedAt: number },
  now: number,
  fail: boolean,
): boolean {
  const collected = collectDevice(dev, now);
  if (fail) return false;
  const mergedResult = mergeEntries(collected.entries, remote.entries);
  const merged = mergedResult.merged;

  const nextLww = new Map<string, unknown>();
  const nextMeta = new Map<string, MetaLike>();
  for (const entry of merged) {
    if (entry.category === "settings" || entry.category === "plan") {
      if (!entry.deleted) nextLww.set(entry.key, entry.value);
    }
    nextMeta.set(entry.key, {
      rev: entry.rev,
      updatedAt: entry.updatedAt,
      hash: entry.deleted ? "" : stableHash(entry.value),
      ...(entry.clock != null ? { clock: entry.clock } : {}),
      ...(entry.deleted ? { deleted: true } : {}),
    });
  }

  const remoteLedger: LedgerEntry[] = [];
  for (const entry of merged) {
    if (
      entry.category === "quests" &&
      entry.key.startsWith("xp.ledger.") &&
      !entry.deleted &&
      Array.isArray(entry.value)
    ) {
      remoteLedger.push(...(entry.value as LedgerEntry[]));
    }
  }
  const mergedLedger = mergeLedgers(dev.ledger, remoteLedger).entries;

  const stockEntries = merged.filter(
    (entry) => entry.category === "stocks" && !entry.deleted,
  );
  const mergedStocks = syncEntriesToStocks(dev.trades, stockEntries).trades;

  dev.lww = nextLww;
  dev.meta = nextMeta;
  dev.ledger = mergedLedger;
  dev.trades = mergedStocks;
  remote.entries = merged;
  remote.updatedAt = now;
  return true;
}

describe("S acceptance: 3 simulated devices converge without minting XP", () => {
  it("random ops + random failures + ±10 min clock skew converge to identical state", () => {
    const rand = mulberry32(0x5eed1234);
    const baseNow = Date.UTC(2026, 11, 15, 10, 0, 0);
    const devices: Device[] = [
      {
        id: "dev-a",
        skewMs: 10 * 60_000,
        lww: new Map(),
        meta: new Map(),
        ledger: [],
        trades: [],
        seq: 0,
      },
      {
        id: "dev-b",
        skewMs: -10 * 60_000,
        lww: new Map(),
        meta: new Map(),
        ledger: [],
        trades: [],
        seq: 0,
      },
      {
        id: "dev-c",
        skewMs: 3 * 60_000,
        lww: new Map(),
        meta: new Map(),
        ledger: [],
        trades: [],
        seq: 0,
      },
    ];
    const remote: { entries: SyncEntry[]; updatedAt: number } = {
      entries: [],
      updatedAt: baseNow,
    };
    const allowed = new Map<string, number>();
    let failures = 0;
    let successfulSyncs = 0;

    const addLedger = (
      dev: Device,
      id: string,
      kind: any,
      delta: number,
      now: number,
    ) => {
      if (dev.ledger.some((e) => e.id === id)) return;
      const entry = makeEntry(dev.ledger, {
        id,
        t: now,
        device: dev.id,
        kind,
        delta,
        ref: "test",
      });
      const res = appendEntry(dev.ledger, entry, { allowOverspend: true });
      if (res.added) {
        dev.ledger = res.entries;
        allowed.set(id, delta);
      }
    };

    for (let step = 0; step < 180; step++) {
      const now = baseNow + step * 1000;
      const dev = devices[Math.floor(rand() * devices.length)];
      const roll = rand();
      if (roll < 0.32) {
        const target = devices[Math.floor(rand() * devices.length)];
        const fail = rand() < 0.3;
        const beforeRemote = JSON.stringify(remote.entries);
        const beforeMeta = target.meta.size;
        const ok = syncDevice(target, remote, now, fail);
        if (fail) {
          failures++;
          assert.equal(JSON.stringify(remote.entries), beforeRemote);
          assert.equal(target.meta.size, beforeMeta);
        } else if (ok) {
          successfulSyncs++;
        }
      } else if (roll < 0.5) {
        const key = `settings.voorkeur${Math.floor(rand() * 3)}`;
        dev.lww.set(key, Math.floor(rand() * 1000));
      } else if (roll < 0.66) {
        const idx = Math.floor(rand() * 3);
        const key = `plan.item${idx}`;
        if (rand() < 0.25 && dev.lww.has(key)) {
          dev.lww.delete(key);
        } else {
          dev.lww.set(key, {
            id: `item${idx}`,
            title: `Blok ${idx}`,
            start: `2026-12-15T0${8 + idx}:00:00`,
            end: `2026-12-15T0${8 + idx}:30:00`,
          });
        }
      } else if (roll < 0.76) {
        const id = `mission:${dev.id}:${++dev.seq}`;
        addLedger(dev, id, "mission", 10 + Math.floor(rand() * 20), now);
      } else if (roll < 0.84) {
        const cardId = 1 + Math.floor(rand() * 4);
        addLedger(
          dev,
          `card:${dev.id}:${cardId}`,
          "card",
          10 + cardId * 5,
          now,
        );
      } else if (roll < 0.92) {
        const buy = planBuyTrade(
          dev.trades,
          { ticker: "KPN", priceMicro: euro(1), date: DAY1 },
          shares(50),
          {
            device: dev.id,
            t: now,
            walletCashMicro: euro(100_000),
            id: `trade:${dev.id}:${++dev.seq}`,
          },
        );
        if (buy.ok) {
          dev.trades = mergeStockTrades(dev.trades, [buy.trade]).trades;
          addLedger(
            dev,
            stockEntryId(buy.trade.id),
            "stock_buy",
            -Math.ceil(buy.trade.amountMicro / MICRO_PER_EURO),
            now,
          );
        }
      } else {
        const replay = replayStockTrades(dev.trades);
        if (replay.lots.length > 0) {
          const lot = replay.lots[Math.floor(rand() * replay.lots.length)];
          const price = lot.ticker === "KPN" ? euro(1.2) : euro(110);
          const quoteDate = lot.date < DAY2 ? DAY2 : "2026-12-14";
          const sell = planSellTrade(
            dev.trades,
            { ticker: lot.ticker, priceMicro: price, date: quoteDate },
            lot.qtyMicro,
            { device: dev.id, t: now },
          );
          if (sell.ok) {
            dev.trades = mergeStockTrades(dev.trades, [sell.trade]).trades;
            const payout = Math.floor(sell.trade.amountMicro / MICRO_PER_EURO);
            if (payout > 0) {
              addLedger(
                dev,
                stockEntryId(sell.trade.id),
                "stock_sell",
                payout,
                now,
              );
            }
          }
        }
      }
    }

    // Final successful syncs in both orders until every device has the latest.
    for (let pass = 0; pass < 2; pass++) {
      for (const dev of devices) {
        assert.equal(syncDevice(dev, remote, baseNow + 999_000, false), true);
      }
    }
    assert.ok(failures > 0, "random failures should have occurred");
    assert.ok(successfulSyncs > 0);

    const snapshot = (dev: Device) => ({
      lww: [...dev.lww.entries()]
        .map(([key, value]) => [key, JSON.stringify(value)] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : 1)),
      ledger: dev.ledger.map(canonicalEntry).sort(),
      trades: dev.trades.map(canonicalStockTrade).sort(),
      portfolio: replayStockTrades(dev.trades).portfolio,
    });
    const ref = snapshot(devices[0]);
    for (const dev of devices.slice(1)) {
      assert.deepEqual(snapshot(dev), ref);
    }
    assert.deepEqual(
      new Set(devices.map((d) => JSON.stringify(d.meta.size))).size,
      1,
      "all devices have the same meta key count",
    );
    // No plan item that was deleted at the end survives.
    for (const key of ["plan.item0", "plan.item1", "plan.item2"]) {
      if (!devices[0].lww.has(key)) {
        for (const dev of devices) assert.equal(dev.lww.has(key), false);
      }
    }

    // Never minted XP: every entry is legitimate, unique, and the balance is
    // exactly derived from the unique ledger entries.
    const ledger = devices[0].ledger;
    const ids = ledger.map((e) => e.id);
    assert.equal(new Set(ids).size, ids.length, "no duplicate ledger ids");
    let balance = 0;
    let positive = 0;
    for (const e of ledger) {
      assert.ok(allowed.has(e.id), `unexpected ledger id ${e.id}`);
      assert.equal(e.delta, allowed.get(e.id));
      balance += e.delta;
      if (e.delta > 0) positive += e.delta;
    }
    let maxAllowedPositive = 0;
    for (const delta of allowed.values())
      if (delta > 0) maxAllowedPositive += delta;
    assert.ok(balance <= maxAllowedPositive);
    assert.ok(positive <= maxAllowedPositive);
    // Replaying the merged ledger is idempotent.
    const mergedAgain = mergeLedgers(ledger, ledger).entries;
    assert.equal(mergedAgain.length, ledger.length);
    assert.equal(
      new Set(mergedAgain.map((e) => e.id)).size,
      mergedAgain.length,
    );
    // push-only ("Alleen versturen") preserves remote-only entries too.
    const remoteOnly = entry({
      key: "plan.remote-only",
      category: "plan",
      rev: 1,
      clock: 1,
      device: "dev-z",
      value: { id: "remote-only" },
    });
    const pushOnly = mergeEntries(
      [entry({ key: "plan.local", clock: 2 })],
      [remoteOnly],
    );
    assert.ok(pushOnly.merged.some((e) => e.key === "plan.remote-only"));
  });

  it("two devices selling the same lot produce one trade and one payout", () => {
    const baseNow = Date.UTC(2026, 11, 15, 10, 0, 0);
    const dir = "dev-a";
    const legacy = [
      {
        id: "trade:legacy:1",
        kind: "buy" as const,
        device: "legacy",
        t: 1,
        ticker: "ASML",
        qtyMicro: shares(2),
        priceMicro: euro(100),
        date: DAY1,
        amountMicro: euro(200),
      },
    ];
    const sellA = planSellTrade(
      legacy,
      { ticker: "ASML", priceMicro: euro(110), date: DAY2 },
      shares(2),
      {
        device: "dev-a",
        t: baseNow,
      },
    );
    const sellB = planSellTrade(
      legacy,
      { ticker: "ASML", priceMicro: euro(110), date: DAY2 },
      shares(2),
      {
        device: "dev-b",
        t: baseNow + 1000,
      },
    );
    assert.equal(sellA.ok && sellB.ok, true);
    if (!sellA.ok || !sellB.ok) return;
    assert.equal(sellA.trade.id, sellB.trade.id);
    const ledgerA = [
      makeEntry([], {
        id: stockEntryId(sellA.trade.id),
        t: baseNow,
        device: "dev-a",
        kind: "stock_sell",
        delta: 220,
        ref: "beurs",
      }),
    ];
    const ledgerB = [
      makeEntry([], {
        id: stockEntryId(sellB.trade.id),
        t: baseNow + 1000,
        device: "dev-b",
        kind: "stock_sell",
        delta: 220,
        ref: "beurs",
      }),
    ];
    const mergedLedger = mergeLedgers(ledgerA, ledgerB);
    assert.equal(mergedLedger.entries.length, 1);
    assert.equal(
      mergedLedger.entries.reduce((sum, e) => sum + e.delta, 0),
      220,
    );
    const trades = mergeStockTrades(
      [...legacy, sellA.trade],
      [...legacy, sellB.trade],
    ).trades;
    assert.equal(trades.filter((t) => t.kind === "sell").length, 1);
    assert.equal(replayStockTrades(trades).lots.length, 0);
    assert.equal(dir, "dev-a");
  });
});
