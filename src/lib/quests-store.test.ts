/**
 * Store-level integration for quests-store.ts: ledger persistence, the
 * one-time migration of the pre-ledger wallet, idempotent card credits,
 * stake overspend and earned-vs-wallet derivation.
 *
 * Run: node src/lib/quests-store.test.ts
 * (Not yet wired into the `pnpm test` script — package.json is not owned by
 * the store-integration wave; add `node src/lib/quests-store.test.ts &&`
 * after the quests.test.ts segment when integrating.)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

// Minimal localStorage fake, installed BEFORE importing the store (the store
// loads its persisted state at module init).
class MemStorage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(String(key)) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(String(key));
  }
  setItem(key: string, value: string): void {
    this.map.set(String(key), String(value));
  }
}

const storage = new MemStorage();
globalThis.localStorage = storage as unknown as Storage;

const { emptyQuestState, earnedXp, walletXp } = await import("./quests.ts");
const ledger = await import("./xp-ledger.ts");

// Sync disabled for these ledger/migration tests so card XP credits happen
// immediately (the sync-gate queue is covered in xp-sync-gate.test.ts).
storage.setItem("friday_sync_settings_v1", JSON.stringify({ enabled: false }));

// Pre-ledger wallet: 120 XP already in friday_quests_v1, no ledger yet.
const seedNow = new Date();
storage.setItem(
  "friday_quests_v1",
  JSON.stringify({ ...emptyQuestState(seedNow), xp: 120 }),
);

const store = await import("./quests-store.ts");
const { get } = await import("svelte/store");

describe("quests-store ledger integration", () => {
  it("migrates the pre-ledger wallet once and derives xp from the ledger", () => {
    const entries = get(store.xpLedger);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, "migration");
    assert.equal(entries[0].delta, 120);
    assert.equal(entries[0].id, `migration:v1:${get(store.quests).season}`);
    assert.equal(entries[0].meta?.["season"], get(store.quests).season);
    assert.equal(get(store.quests).xp, 120);
    assert.equal(get(store.ledgerVerified), true);
    // Device id persisted and stable.
    assert.ok(store.deviceId.length > 0);
    assert.equal(storage.getItem("friday_device_id_v1"), store.deviceId);
    // Ledger persisted.
    const persisted = JSON.parse(
      storage.getItem("friday_xp_ledger_v1") ?? "[]",
    );
    assert.equal(persisted.length, 1);
  });

  it("credits a card once (idempotent) and keeps earned == wallet", () => {
    store.creditCardXpOnce(4242, 30);
    store.creditCardXpOnce(4242, 30);
    const entries = get(store.xpLedger);
    assert.equal(entries.filter((e) => e.id === "card:4242").length, 1);
    assert.equal(get(store.quests).xp, 150);
    const seasonEntries = store.entriesForSeason(
      entries,
      get(store.quests).season,
    );
    assert.equal(earnedXp(get(store.quests), seasonEntries), 150);
    assert.equal(walletXp(get(store.quests), seasonEntries), 150);
  });

  it("spendXp rejects overspend and lowers wallet but not earned", () => {
    assert.equal(store.spendXp(999), false);
    assert.equal(get(store.quests).xp, 150);
    assert.equal(store.spendXp(50), true);
    assert.equal(get(store.quests).xp, 100);
    const seasonEntries = store.entriesForSeason(
      get(store.xpLedger),
      get(store.quests).season,
    );
    assert.equal(walletXp(get(store.quests), seasonEntries), 100);
    assert.equal(earnedXp(get(store.quests), seasonEntries), 150);
    assert.equal(get(store.ledgerVerified), true);
  });

  it("awardXp with kind game_payout raises wallet but not earned", () => {
    store.awardXp(20, { kind: "game_payout", ref: "blackjack" });
    assert.equal(get(store.quests).xp, 120);
    const seasonEntries = store.entriesForSeason(
      get(store.xpLedger),
      get(store.quests).season,
    );
    assert.equal(earnedXp(get(store.quests), seasonEntries), 150);
  });

  it("clearXpLedger forgets ledger and trusted-time marks", () => {
    store.clearXpLedger();
    assert.deepEqual(get(store.xpLedger), []);
    assert.equal(get(store.ledgerVerified), true);
    assert.equal(storage.getItem("friday_xp_ledger_v1"), null);
    assert.equal(storage.getItem("friday_trusted_highwater_v1"), null);
    assert.equal(storage.getItem("friday_trusted_serverdate_v1"), null);
    // Device id intentionally survives: it names this device, not the account.
    assert.equal(storage.getItem("friday_device_id_v1"), store.deviceId);
  });
});

// ------------------------------------------------------- sync segment merge

type RemoteDraft = {
  id: string;
  kind: "mission" | "card" | "game_stake";
  delta: number;
  ref?: string;
  season?: string;
};

/** Build one foreign device's sealed segment the way that device would. */
function buildRemoteSegment(
  device: string,
  season: string,
  drafts: RemoteDraft[],
): ReturnType<typeof ledger.makeEntry>[] {
  let entries: ReturnType<typeof ledger.makeEntry>[] = [];
  drafts.forEach((d, i) => {
    const entry = ledger.makeEntry(entries, {
      id: d.id,
      t: 1_700_000_000_000 + i * 1000,
      device,
      kind: d.kind,
      delta: d.delta,
      ...(d.ref !== undefined ? { ref: d.ref } : {}),
      meta: { season: d.season ?? season },
    });
    const res = ledger.appendEntry(entries, entry);
    assert.equal(res.added, true, `remote draft ${d.id} must append`);
    entries = res.entries;
  });
  return entries;
}

describe("quests-store mergeRemoteLedger (sync segments)", () => {
  const season = get(store.quests).season;
  // Device B: earned 40 + 10, spent a 15 stake (wallet +35, earned +50).
  const remoteB = buildRemoteSegment("device-b", season, [
    { id: "b:mission:1", kind: "mission", delta: 40, ref: "homework_done" },
    { id: "b:card:7", kind: "card", delta: 10, ref: "7" },
    { id: "b:stake:1", kind: "game_stake", delta: -15, ref: "blackjack" },
  ]);

  it("unions two devices' segments and re-derives the wallet", () => {
    // Previous describe ended with an empty ledger; earn 100 here (own segment).
    store.awardXp(100);
    assert.equal(get(store.quests).xp, 100);

    const res = store.mergeRemoteLedger(remoteB);
    assert.equal(res.changed, true);
    assert.deepEqual(res.conflicts, []);
    assert.equal(res.verified, true);
    assert.equal(get(store.ledgerVerified), true);

    const entries = get(store.xpLedger);
    assert.equal(entries.length, 4);
    assert.deepEqual(
      [...new Set(entries.map((e) => e.device))].sort(),
      ["device-b", store.deviceId].sort(),
    );
    assert.equal(ledger.segmentOf(entries, "device-b").length, 3);
    assert.equal(ledger.segmentOf(entries, store.deviceId).length, 1);
    // Wallet: 100 (own) + 40 + 10 - 15 (device B) = 135. Earned excludes stake.
    assert.equal(get(store.quests).xp, 135);
    const seasonEntries = store.entriesForSeason(entries, season);
    assert.equal(walletXp(get(store.quests), seasonEntries), 135);
    assert.equal(earnedXp(get(store.quests), seasonEntries), 150);
    // Merged ledger is persisted.
    const persisted = JSON.parse(
      storage.getItem("friday_xp_ledger_v1") ?? "[]",
    );
    assert.equal(persisted.length, 4);
  });

  it("replaying the same remote segment is idempotent", () => {
    const before = get(store.xpLedger);
    const res = store.mergeRemoteLedger(remoteB);
    assert.equal(res.changed, false);
    assert.deepEqual(res.conflicts, []);
    assert.equal(res.verified, true);
    assert.deepEqual(get(store.xpLedger), before);
    assert.equal(get(store.quests).xp, 135);

    // replaceXpLedger with the same content: verified, wallet unchanged.
    const replaced = store.replaceXpLedger(before);
    assert.equal(replaced.verified, true);
    assert.equal(replaced.entries.length, before.length);
    assert.equal(get(store.quests).xp, 135);
  });

  it("derives the wallet per season after a merge", () => {
    const oldSeasonRemote = buildRemoteSegment("device-c", season, [
      { id: "c:old:1", kind: "mission", delta: 50, season: "1999-2000" },
    ]);
    const res = store.mergeRemoteLedger(oldSeasonRemote);
    assert.equal(res.changed, true);
    assert.equal(get(store.xpLedger).length, 5);
    // Current-season wallet is untouched by the old-season entry...
    assert.equal(get(store.quests).xp, 135);
    // ...but that season's own wallet sees it.
    const oldEntries = store.entriesForSeason(get(store.xpLedger), "1999-2000");
    assert.equal(walletXp(get(store.quests), oldEntries), 50);
    const currentEntries = store.entriesForSeason(get(store.xpLedger), season);
    assert.equal(walletXp(get(store.quests), currentEntries), 135);
  });

  it("publishes a broken-chain segment but flags it unverified", () => {
    const sealed = buildRemoteSegment("device-d", season, [
      { id: "d:tamper:1", kind: "mission", delta: 7 },
    ]);
    const tampered = [{ ...sealed[0], delta: 9 }];
    const res = store.mergeRemoteLedger(tampered);
    assert.equal(res.changed, true);
    assert.equal(res.verified, false);
    assert.equal(get(store.ledgerVerified), false);
    // Kept and usable locally — never wiped (xp-ledger semantics).
    assert.ok(get(store.xpLedger).some((e) => e.id === "d:tamper:1"));
    assert.equal(get(store.quests).xp, 144);

    // Leave the store as the first describe left it.
    store.clearXpLedger();
    assert.deepEqual(get(store.xpLedger), []);
    assert.equal(storage.getItem("friday_xp_ledger_v1"), null);
  });
});
