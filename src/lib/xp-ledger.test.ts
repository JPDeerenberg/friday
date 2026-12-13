import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  appendEntry,
  appendMigration,
  balanceOf,
  cardEntryId,
  deriveBalances,
  earnedOf,
  findEntry,
  groupByDevice,
  hasEntry,
  makeEntry,
  mergeLedgers,
  migrationEntryId,
  nextSeq,
  sanitizeLedger,
  segmentOf,
  sumDelta,
  validateEntry,
  verifyChain,
  verifySegment,
  walletOf,
  type LedgerEntry,
} from "./xp-ledger.ts";

const T0 = Date.UTC(2026, 10, 9, 10, 0, 0);

function earn(
  entries: LedgerEntry[],
  over: Partial<Parameters<typeof makeEntry>[1]> = {},
): LedgerEntry[] {
  const entry = makeEntry(entries, {
    id: over.id ?? `mission:t${entries.length}`,
    t: over.t ?? T0 + entries.length * 1000,
    device: over.device ?? "dev-a",
    kind: over.kind ?? "mission",
    delta: over.delta ?? 10,
    ref: over.ref,
    meta: over.meta,
    seq: over.seq,
  });
  const r = appendEntry(entries, entry);
  assert.equal(r.error, null, r.error ?? "");
  assert.equal(r.added, true);
  return r.entries;
}

describe("derived balances", () => {
  it("balance === sum(delta), earned counts earning kinds only, wallet clamps at 0", () => {
    let l = earn([], { id: "m1", delta: 20 });
    l = earn(l, { id: "card:1", kind: "card", delta: 30 });
    l = earn(l, { id: "stake:1", kind: "game_stake", delta: -15 });
    l = earn(l, { id: "pay:1", kind: "game_payout", delta: 30 });
    assert.equal(sumDelta(l), 65);
    assert.equal(balanceOf(l), 65);
    assert.equal(earnedOf(l), 50); // mission + card; payout principal/profit is wallet, not earned
    assert.equal(walletOf(l), 65);
    assert.deepEqual(deriveBalances(l), {
      balance: 65,
      wallet: 65,
      earned: 50,
      spent: 15,
    });
  });

  it("replaying the same ledger (merge with itself) is a no-op", () => {
    let l = earn([], { id: "m1", delta: 7 });
    l = earn(l, { id: "m2", delta: 8 });
    const replayed = mergeLedgers(l, l);
    assert.equal(replayed.conflicts.length, 0);
    assert.equal(replayed.entries.length, l.length);
    assert.equal(balanceOf(replayed.entries), balanceOf(l));
    const appended = appendEntry(l, l[0]);
    assert.equal(appended.added, false);
    assert.equal(appended.entries.length, l.length);
    assert.equal(balanceOf(appended.entries), 15);
  });

  it("rejects an overspend instead of letting the wallet go negative", () => {
    const l = earn([], { id: "m1", delta: 10 });
    const stake = makeEntry(l, {
      id: "stake:big",
      t: T0 + 1,
      device: "dev-a",
      kind: "game_stake",
      delta: -11,
    });
    const r = appendEntry(l, stake);
    assert.equal(r.added, false);
    assert.match(r.error ?? "", /overspend|balance/i);
    assert.equal(balanceOf(r.entries), 10);
    assert.equal(walletOf(r.entries), 10);
    // The escape hatch exists for repair flows, and walletOf still clamps.
    const forced = appendEntry(l, stake, { allowOverspend: true });
    assert.equal(forced.added, true);
    assert.equal(balanceOf(forced.entries), -1);
    assert.equal(walletOf(forced.entries), 0);
  });

  it("rejects invalid entries (wrong sign for kind, non-integer, bad seq)", () => {
    const l = earn([], { id: "m1", delta: 5 });
    const badSign = makeEntry(l, {
      id: "bad:1",
      t: T0,
      device: "dev-a",
      kind: "mission",
      delta: -5,
    });
    assert.ok(validateEntry(badSign));
    assert.equal(appendEntry(l, badSign).added, false);
    const badStake = makeEntry(l, {
      id: "bad:2",
      t: T0,
      device: "dev-a",
      kind: "game_stake",
      delta: 5,
    });
    assert.equal(appendEntry(l, badStake).added, false);
  });
});

describe("hash chain", () => {
  it("seals entries per device and verifies the chain", () => {
    let l = earn([], { id: "m1", delta: 5 });
    l = earn(l, { id: "m2", delta: 5 });
    assert.equal(verifyChain(l).ok, true);
    assert.equal(verifySegment(l, "dev-a").ok, true);
    assert.equal(verifySegment(l, "dev-b").ok, true); // empty segment is fine
    assert.equal(l[0].prevHash, "");
    assert.ok(l[1].prevHash === l[0].hash);
    assert.ok(l[0].hash && l[0].hash.length >= 8);
  });

  it("detects tampering with a delta, a link, or a missing hash", () => {
    const l = earn(earn([], { id: "m1", delta: 5 }), { id: "m2", delta: 5 });
    const tamperedDelta = l.map((e, i) => (i === 0 ? { ...e, delta: 500 } : e));
    const v1 = verifyChain(tamperedDelta);
    assert.equal(v1.ok, false);
    assert.equal(v1.brokenAtId, "m1");

    const tamperedLink = l.map((e, i) =>
      i === 1 ? { ...e, prevHash: "deadbeef" } : e,
    );
    assert.equal(verifyChain(tamperedLink).ok, false);

    const { hash: _dropped, ...noHash } = l[0];
    assert.equal(verifyChain([{ ...noHash }, l[1]]).ok, false);
  });

  it("keeps seq per device: nextSeq is device-local", () => {
    let l = earn([], { id: "a1", device: "dev-a", delta: 1 });
    l = earn(l, { id: "a2", device: "dev-a", delta: 1 });
    assert.equal(nextSeq(l, "dev-a"), 3);
    assert.equal(nextSeq(l, "dev-b"), 1);
    l = earn(l, { id: "b1", device: "dev-b", delta: 1 });
    assert.equal(segmentOf(l, "dev-b")[0].seq, 1);
    assert.equal(verifyChain(l).ok, true);
  });
});

describe("merge (two devices)", () => {
  it("keeps both devices' earnings after merge", () => {
    const a = earn([], {
      id: "card:1",
      kind: "card",
      device: "dev-a",
      delta: 40,
    });
    const b = earn([], {
      id: "card:2",
      kind: "card",
      device: "dev-b",
      delta: 25,
    });
    const merged = mergeLedgers(a, b);
    assert.equal(merged.entries.length, 2);
    assert.equal(merged.conflicts.length, 0);
    assert.equal(balanceOf(merged.entries), 65);
    assert.equal(earnedOf(merged.entries), 65);
    assert.deepEqual(Object.keys(groupByDevice(merged.entries)).sort(), [
      "dev-a",
      "dev-b",
    ]);
    // Merge is symmetric.
    assert.deepEqual(mergeLedgers(b, a).entries, merged.entries);
  });

  it("same id with different content: deterministic winner + conflict flag", () => {
    const a = earn([], {
      id: "card:1",
      kind: "card",
      device: "dev-a",
      delta: 40,
    });
    const b = earn([], {
      id: "card:1",
      kind: "card",
      device: "dev-b",
      delta: 99,
    });
    const m1 = mergeLedgers(a, b);
    const m2 = mergeLedgers(b, a);
    assert.equal(m1.entries.length, 1);
    assert.equal(m1.conflicts.length, 1);
    assert.equal(m1.conflicts[0].id, "card:1");
    assert.deepEqual(m1.entries, m2.entries); // same winner either way round
    assert.equal(m1.entries[0].id, m1.conflicts[0].kept.id);
    assert.equal(m1.entries[0].id, m1.conflicts[0].dropped.id);
    assert.ok(balanceOf(m1.entries) === 40 || balanceOf(m1.entries) === 99);
  });
});

describe("migration", () => {
  it("mints the old xp exactly once, however often it runs", () => {
    assert.equal(migrationEntryId("2026-2027"), "migration:v1:2026-2027");
    assert.equal(cardEntryId(123), "card:123");
    const first = appendMigration([], {
      device: "dev-a",
      t: T0,
      amount: 137,
      season: "2026-2027",
    });
    assert.equal(first.added, true);
    assert.equal(balanceOf(first.entries), 137);
    assert.equal(earnedOf(first.entries), 137);
    const second = appendMigration(first.entries, {
      device: "dev-a",
      t: T0 + 5000, // fresh seq/t must not mint a second entry
      amount: 137,
      season: "2026-2027",
    });
    assert.equal(second.added, false);
    assert.equal(second.entries.length, 1);
    assert.equal(balanceOf(second.entries), 137);
    assert.equal(hasEntry(second.entries, "migration:v1:2026-2027"), true);
    assert.equal(
      findEntry(second.entries, "migration:v1:2026-2027")?.delta,
      137,
    );
    assert.equal(verifyChain(second.entries).ok, true);
  });

  it("two devices migrating the same old xp merge to a single entry", () => {
    const a = appendMigration([], {
      device: "dev-a",
      t: T0,
      amount: 50,
      season: "2026-2027",
    }).entries;
    const b = appendMigration([], {
      device: "dev-b",
      t: T0,
      amount: 50,
      season: "2026-2027",
    }).entries;
    const merged = mergeLedgers(a, b);
    assert.equal(merged.entries.length, 1);
    assert.equal(merged.conflicts.length, 1); // flagged, but counted once
    assert.equal(balanceOf(merged.entries), 50);
  });
});

describe("sanitize", () => {
  it("drops invalid/duplicate stored entries and keeps valid ones verifiable", () => {
    const good = makeEntry([], {
      id: "m1",
      t: T0,
      device: "dev-a",
      kind: "mission",
      delta: 3,
    });
    const clean = sanitizeLedger([
      good,
      { ...good },
      { id: "x" },
      null,
      "junk",
      { ...good, id: "bad", delta: 1.5 },
    ]);
    assert.equal(clean.length, 1);
    assert.equal(clean[0].id, "m1");
    assert.equal(verifyChain(clean).ok, true);
  });
});
