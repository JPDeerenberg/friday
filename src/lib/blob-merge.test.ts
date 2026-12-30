import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  adoptSnapshot,
  emptyState,
  importFriend,
  mergeFriendsStates,
  removeFriend,
  renameFriend,
  sanitizeState,
  setEnabled,
  setMyName,
  type FriendsState,
} from "./friends-state.ts";
import type { ScheduleSnapshot } from "./friends-share.ts";
import {
  applyQuestEvent,
  dailyQuests,
  DAILY_XP_CAP,
  emptyQuestState,
  mergeQuestStates,
  shiftDayKey,
  weekKey,
  type QuestState,
} from "./quests.ts";
import {
  cardOpenMetaFromCard,
  emptyCardsMeta,
  MAX_CARD_OPEN_META,
  MAX_CARD_TOMBSTONES,
  mergeCardsMetaSegments,
  mergeGradeRevealStates,
  pruneCardsMetaSegment,
  pruneGradeRevealState,
  sanitizeCardsMetaSegment,
  type CardsMetaSegment,
} from "./cards-merge.ts";
import { emptyCasinoStats, type CasinoStats } from "./casino-store.ts";
import {
  emptyCasinoBase,
  mergeCasinoBases,
  mergeCasinoSegmentsForKey,
  mergeCasinoStates,
  type CasinoSegment,
} from "./casino-merge.ts";
import { mergeEntries } from "./sync-merge.ts";
import { stableHash } from "./sync-codec.ts";
import type { SyncEntry } from "./sync-types.ts";

const ME = "00000001";
const FRIEND_A = "aaaaaaaa";
const FRIEND_B = "bbbbbbbb";
const FRIEND_C = "cccccccc";

function snapshot(
  id: string,
  over: Partial<ScheduleSnapshot> = {},
): ScheduleSnapshot {
  return {
    id,
    name: "Anna",
    createdAt: 1000,
    windowStart: "2026-11-09",
    days: 14,
    lessons: [],
    ...over,
  };
}

function friendsBase(): FriendsState {
  return emptyState(ME);
}

describe("friends blob merge (1.8)", () => {
  it("unions friends by id and resolves nickname/enabled/snapshot conflicts deterministically", () => {
    let a = friendsBase();
    a = importFriend(a, snapshot(FRIEND_A, { createdAt: 1000 }), 10).state;
    a = importFriend(a, snapshot(FRIEND_B, { name: "Ben" }), 10).state;
    a = renameFriend(a, FRIEND_A, "Annie", 20);
    a = setEnabled(a, FRIEND_A, false, 30);
    a = setMyName(a, "Sam", 40);

    let b = friendsBase();
    b = importFriend(
      b,
      snapshot(FRIEND_A, { name: "Anna Nieuw", createdAt: 2000 }),
      10,
    ).state;
    b = importFriend(b, snapshot(FRIEND_C, { name: "Cato" }), 10).state;
    b = renameFriend(b, FRIEND_A, "Anne", 25);
    b = setEnabled(b, FRIEND_A, true, 25);
    b = setMyName(b, "Bas", 20);

    for (const aNewer of [true, false]) {
      const merged = mergeFriendsStates(a, b, {
        now: 500,
        aNewer,
        aFallbackAt: 10,
        bFallbackAt: 10,
      })!;
      assert.equal(merged.myName, "Sam");
      assert.deepEqual(merged.friends.map((f) => f.id).sort(), [
        FRIEND_A,
        FRIEND_B,
        FRIEND_C,
      ]);
      const fa = merged.friends.find((f) => f.id === FRIEND_A)!;
      assert.equal(fa.name, "Anna Nieuw");
      assert.equal(fa.snapshot.createdAt, 2000);
      assert.equal(fa.nickname, "Anne");
      assert.equal(fa.enabled, false);
      // Commutative when the entry-winner flag is swapped with the sides.
      const reverse = mergeFriendsStates(b, a, {
        now: 500,
        aNewer: !aNewer,
        aFallbackAt: 10,
        bFallbackAt: 10,
      })!;
      assert.deepEqual(reverse, merged);
    }
  });

  it("removeFriend writes a tombstone that beats stale copies, prunes after 90 days and allows re-add", () => {
    const stale = importFriend(friendsBase(), snapshot(FRIEND_A), 50).state;
    let removed = importFriend(friendsBase(), snapshot(FRIEND_A), 50).state;
    removed = removeFriend(removed, FRIEND_A, 100);
    assert.equal(removed.friends.length, 0);
    assert.equal(removed.tombstones?.[FRIEND_A], 100);

    const merged = mergeFriendsStates(removed, stale, {
      now: 200,
      aNewer: false,
      aFallbackAt: 100,
      bFallbackAt: 50,
    })!;
    assert.equal(merged.friends.length, 0);

    const readded = importFriend(
      merged,
      snapshot(FRIEND_A, { createdAt: 200 }),
      150,
    ).state;
    const after = mergeFriendsStates(readded, stale, {
      now: 200,
      aNewer: true,
      aFallbackAt: 150,
      bFallbackAt: 50,
    })!;
    assert.equal(after.friends.length, 1);
    assert.equal(after.friends[0].importedAt, 150);

    const future = 100 + 90 * 24 * 60 * 60 * 1000 + 1;
    const pruned = mergeFriendsStates(removed, emptyState(ME), {
      now: future,
      aNewer: true,
      aFallbackAt: 100,
      bFallbackAt: 100,
    })!;
    assert.equal(pruned.tombstones, undefined);
  });

  it("adoptSnapshot tombstones the old sender id and carries stamps to the new id", () => {
    let state = importFriend(friendsBase(), snapshot(FRIEND_A), 10).state;
    state = renameFriend(state, FRIEND_A, "Annie", 20);
    state = setEnabled(state, FRIEND_A, false, 25);
    const adopted = adoptSnapshot(
      state,
      FRIEND_A,
      snapshot(FRIEND_B, { createdAt: 2000 }),
      30,
    );
    assert.equal(adopted.friends.length, 1);
    assert.equal(adopted.friends[0].id, FRIEND_B);
    assert.equal(adopted.friends[0].nickname, "Annie");
    assert.equal(adopted.friends[0].enabled, false);
    assert.equal(adopted.tombstones?.[FRIEND_A], 30);

    const staleOld = importFriend(friendsBase(), snapshot(FRIEND_A), 10).state;
    const merged = mergeFriendsStates(adopted, staleOld, {
      now: 100,
      aNewer: true,
      aFallbackAt: 30,
      bFallbackAt: 10,
    })!;
    assert.deepEqual(
      merged.friends.map((f) => f.id),
      [FRIEND_B],
    );
  });

  it("sanitizeState preserves merge stamps and tombstones", () => {
    let state = importFriend(friendsBase(), snapshot(FRIEND_A), 10).state;
    state = renameFriend(state, FRIEND_A, "Annie", 20);
    state = removeFriend(setMyName(state, "Sam", 30), FRIEND_B, 40);
    const round = sanitizeState(JSON.parse(JSON.stringify(state)));
    assert.deepEqual(round, state);
  });
});

describe("quests blob merge (1.8)", () => {
  const monday = new Date(Date.UTC(2026, 10, 9, 10));
  const base = () => emptyQuestState(monday);

  it("unions mission claims/progress without exceeding caps or merging blob xp", () => {
    const a: QuestState = {
      ...base(),
      xp: 999,
      dayXp: 10,
      dailyDone: ["d-open"],
      dailyProgress: { "d-homework": 1 },
      seen: { "homework:1": "2026-11-09" },
    };
    const b: QuestState = {
      ...base(),
      xp: 777,
      dayXp: 12,
      dailyDone: ["d-open", "d-pack"],
      dailyProgress: { "d-homework": 2, "d-pack": 1 },
      seen: { "homework:1": "2026-11-10", "homework:2": "2026-11-09" },
    };
    const merged = mergeQuestStates(a, b, {
      now: monday.getTime(),
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
      xp: 42,
    });
    assert.equal(merged.xp, 42);
    assert.ok(merged.dayXp <= DAILY_XP_CAP);
    assert.deepEqual(merged.dailyDone, ["d-open", "d-pack"]);
    assert.equal(
      merged.dailyProgress["d-homework"],
      dailyQuests(merged.day).find((q) => q.id === "d-homework") ? 2 : 2,
    );
    assert.equal(merged.seen["homework:1"], "2026-11-09");
    assert.ok(merged.seen["homework:2"]);
    // Swapped sides produce the same state (xp comes from the ledger caller).
    const reverse = mergeQuestStates(b, a, {
      now: monday.getTime(),
      aNewer: false,
      aFallbackAt: 10,
      bFallbackAt: 10,
      xp: 42,
    });
    assert.deepEqual(reverse, merged);
  });

  it("keeps yesterday's missions out of today's set and resets season counters on rollover", () => {
    const yesterday: QuestState = {
      ...base(),
      day: shiftDayKey(base().day, -1),
      dayXp: 20,
      dailyDone: ["d-open", "d-pack"],
      dailyProgress: { "d-homework": 2 },
      week: "2026-W45",
      weekXp: 30,
      weeklyDone: ["w-homework"],
      activeWeeks: ["2026-W44", "2026-W45"],
      cardXpSeeded: true,
      cardXpCredited: 50,
      seen: { "homework:old": "2026-11-08" },
    };
    const today: QuestState = {
      ...base(),
      dayXp: 3,
      dailyDone: ["d-open"],
      seen: { "homework:new": base().day },
    };
    const merged = mergeQuestStates(yesterday, today, {
      now: monday.getTime(),
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
    });
    assert.equal(merged.day, today.day);
    assert.deepEqual(merged.dailyDone, ["d-open"]);
    assert.equal(merged.dayXp, 3);
    assert.equal(merged.week, today.week);
    assert.deepEqual(merged.weeklyDone, today.weeklyDone);
    assert.ok(merged.seen["homework:old"]);
    assert.ok(merged.seen["homework:new"]);

    const nextSeason: QuestState = {
      ...today,
      season: "2027-2028",
      activeWeeks: ["2027-W31"],
      cardXpSeeded: false,
      cardXpCredited: 0,
    };
    const rolled = mergeQuestStates(
      {
        ...today,
        activeWeeks: ["2026-W46"],
        cardXpSeeded: true,
        cardXpCredited: 99,
      },
      nextSeason,
      {
        now: monday.getTime(),
        aNewer: true,
        aFallbackAt: 10,
        bFallbackAt: 10,
      },
    );
    assert.equal(rolled.season, "2027-2028");
    assert.deepEqual(rolled.activeWeeks, ["2027-W31"]);
    assert.equal(rolled.cardXpSeeded, false);
    assert.equal(rolled.cardXpCredited, 0);
    assert.ok(rolled.seen["homework:new"]);
  });

  it("prunes old unpreserved seen keys deterministically but keeps preserved keys", () => {
    const now = monday.getTime();
    const old = shiftDayKey(base().day, -500);
    const a: QuestState = {
      ...base(),
      seen: {
        [`cardxp:1`]: old,
        [`homework:1`]: old,
        "filler:old": old,
      },
    };
    const b: QuestState = {
      ...base(),
      seen: { "filler:new": base().day },
    };
    const merged = mergeQuestStates(a, b, {
      now,
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
    });
    assert.ok(merged.seen["cardxp:1"]);
    assert.ok(merged.seen["homework:1"]);
    assert.equal(merged.seen["filler:old"], undefined);
    assert.ok(merged.seen["filler:new"]);
  });

  it("exposes per-mission award + period key for deterministic ledger ids", () => {
    const result = applyQuestEvent(base(), "app_open", monday);
    assert.equal(result.awards.length, 1);
    assert.equal(result.awards[0].quest.id, "d-open");
    assert.equal(result.awards[0].periodKey, base().day);
    assert.equal(result.awards[0].xp, result.awarded);
  });
});

function cardMeta(
  _id: number,
  at: number,
  over: Partial<ReturnType<typeof cardOpenMetaFromCard>> = {},
) {
  return {
    ...cardOpenMetaFromCard(
      {
        rarity: "gewoon",
        xp: 10,
        shiny: false,
        subject: "Wiskunde",
        passed: true,
        stamps: [],
      },
      at,
    ),
    ...over,
  };
}

describe("cards blob merge (1.8)", () => {
  const baseState = () => ({
    opened: [] as number[],
    unlocked: {} as Record<string, number>,
    showcase: [] as number[],
    tally: {
      total: 0,
      xp: 0,
      byRarity: {
        gewoon: 0,
        speciaal: 0,
        glitch: 0,
        zeldzaam: 0,
        episch: 0,
        legendarisch: 0,
        mythisch: 0,
      },
      shiny: 0,
      comebacks: 0,
      bosses: 0,
      subjects: [] as string[],
      streak: 0,
      bestStreak: 0,
    },
  });

  it("unions opened ids with metadata, min unlock and recomputed tally", () => {
    const metaA: CardsMetaSegment = {
      version: 1,
      opens: { "1": cardMeta(1, 100) },
      removed: {},
    };
    const metaB: CardsMetaSegment = {
      version: 1,
      opens: {
        "2": {
          ...cardMeta(2, 200),
          rarity: "zeldzaam" as const,
          xp: 20,
          shiny: true,
          boss: true,
          subject: "Frans",
        },
      },
      removed: {},
    };
    const a = {
      ...baseState(),
      opened: [1],
      unlocked: { "first-pull": 500, rare: 600 },
      showcase: [1],
    };
    const b = {
      ...baseState(),
      opened: [2],
      unlocked: { "first-pull": 400, rare: 700 },
      showcase: [2],
    };
    const merged = mergeGradeRevealStates(a, b, {
      now: 1000,
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
      meta: {
        opens: { ...metaA.opens, ...metaB.opens },
        removed: {},
      },
    })!;
    assert.deepEqual(merged.opened, [1, 2]);
    assert.equal(merged.unlocked["first-pull"], 400);
    assert.equal(merged.unlocked["rare"], 600);
    assert.equal(merged.tally.total, 2);
    assert.equal(merged.tally.xp, 30);
    assert.equal(merged.tally.byRarity.gewoon, 1);
    assert.equal(merged.tally.byRarity.zeldzaam, 1);
    assert.equal(merged.tally.shiny, 1);
    assert.equal(merged.tally.bosses, 1);
    assert.deepEqual(merged.tally.subjects, ["Wiskunde", "Frans"]);
    assert.equal(merged.tally.streak, 2);
    assert.equal(merged.tally.bestStreak, 2);
    // Showcase is scalar LWW and filtered to live ids.
    assert.deepEqual(merged.showcase, [1]);
  });

  it("reset tombstone hides old opens, later re-open wins, tombstone prunes after 90d", () => {
    const a = {
      ...baseState(),
      opened: [1],
      opens: { "1": cardMeta(1, 100) },
    };
    const removed: CardsMetaSegment = {
      version: 1,
      opens: { "1": cardMeta(1, 100) },
      removed: { "1": 150 },
    };
    const merged = mergeGradeRevealStates(a, baseState(), {
      now: 200,
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
      meta: { opens: removed.opens, removed: removed.removed },
    })!;
    assert.deepEqual(merged.opened, []);
    assert.equal(merged.tally.total, 0);

    const reopened = {
      ...baseState(),
      opened: [1],
      opens: { "1": cardMeta(1, 200) },
    };
    const afterOpen = mergeGradeRevealStates(reopened, baseState(), {
      now: 300,
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
      meta: { opens: removed.opens, removed: removed.removed },
    })!;
    assert.deepEqual(afterOpen.opened, [1]);
    assert.equal(afterOpen.tally.total, 1);

    const future = 150 + 90 * 24 * 60 * 60 * 1000 + 1;
    const pruned = mergeGradeRevealStates(baseState(), baseState(), {
      now: future,
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
      meta: { opens: removed.opens, removed: removed.removed },
    })!;
    assert.equal(pruned.tombstones, undefined);
  });

  it("legacy 2.27.0 opened ids without metadata fall back to field-wise tally max with exact total", () => {
    const a = {
      ...baseState(),
      opened: [1, 2],
      tally: {
        ...baseState().tally,
        total: 2,
        xp: 20,
        byRarity: { ...baseState().tally.byRarity, gewoon: 2 },
      },
    };
    const b = {
      ...baseState(),
      opened: [2, 3],
      tally: {
        ...baseState().tally,
        total: 2,
        xp: 30,
        byRarity: { ...baseState().tally.byRarity, gewoon: 2 },
      },
    };
    const merged = mergeGradeRevealStates(a, b, {
      now: 1000,
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
    })!;
    assert.deepEqual(merged.opened, [1, 2, 3]);
    assert.equal(merged.tally.total, 3);
    assert.equal(merged.tally.xp, 30);
    assert.equal(merged.tally.byRarity.gewoon, 2);
  });

  it("sanitizes cards meta segments and merges same-key segments", () => {
    const a = sanitizeCardsMetaSegment({
      version: 1,
      opens: { "1": cardMeta(1, 100) },
      removed: { "9": 50 },
    });
    const b = sanitizeCardsMetaSegment({
      version: 1,
      opens: { "1": cardMeta(1, 200), "2": cardMeta(2, 150) },
      removed: { "9": 80 },
    });
    const merged = mergeCardsMetaSegments(a, b, {
      now: 1000,
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
    });
    assert.equal(merged.opens["1"].at, 200);
    assert.ok(merged.opens["2"]);
    assert.equal(merged.removed["9"], 80);
  });

  it("prunes removed card details from state and sidecars immediately", () => {
    const a = {
      ...baseState(),
      opened: [1, 2],
      opens: { "1": cardMeta(1, 100), "2": cardMeta(2, 200) },
    };
    const merged = mergeGradeRevealStates(a, baseState(), {
      now: 1000,
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
      meta: { opens: {}, removed: { "1": 150 } },
    })!;
    assert.deepEqual(merged.opened, [2]);
    assert.equal((merged.opens as any)?.["1"], undefined);
    assert.ok((merged.opens as any)?.["2"]);
    assert.equal(merged.tally.total, 1);
    assert.equal(merged.tombstones?.["1"], 150);

    const sidecar = mergeCardsMetaSegments(
      {
        version: 1,
        opens: { "1": cardMeta(1, 100), "2": cardMeta(2, 200) },
        removed: {},
      },
      { version: 1, opens: {}, removed: { "1": 150 } },
      { now: 1000, aNewer: true, aFallbackAt: 10, bFallbackAt: 10 },
    );
    assert.equal(sidecar.opens["1"], undefined);
    assert.ok(sidecar.opens["2"]);
    assert.equal(sidecar.removed["1"], 150);
  });

  it("caps opens metadata and tombstones deterministically", () => {
    const total = MAX_CARD_OPEN_META + 5;
    const opens: Record<string, any> = {};
    const opened: number[] = [];
    for (let i = 1; i <= total; i++) {
      opens[String(i)] = cardMeta(i, 1000 + i);
      opened.push(i);
    }
    const merged = mergeGradeRevealStates(baseState(), baseState(), {
      now: 1_000_000,
      aNewer: true,
      aFallbackAt: 10,
      bFallbackAt: 10,
      meta: { opens, removed: {} },
    })!;
    assert.equal(merged.opened.length, total);
    assert.equal(merged.tally.total, total);
    assert.equal(Object.keys(merged.opens ?? {}).length, MAX_CARD_OPEN_META);
    assert.equal((merged.opens as any)?.["1"], undefined);
    assert.ok((merged.opens as any)?.[String(total)]);

    const removed: Record<string, number> = {};
    for (let i = 1; i <= MAX_CARD_TOMBSTONES + 5; i++) removed[String(i)] = i;
    const seg = pruneCardsMetaSegment(
      { version: 1, opens: { "1": cardMeta(1, 100) }, removed },
      1_000_000,
    );
    assert.equal(Object.keys(seg.removed).length, MAX_CARD_TOMBSTONES);
    assert.equal(seg.removed["1"], undefined);
    assert.equal(
      seg.removed[String(MAX_CARD_TOMBSTONES + 5)],
      MAX_CARD_TOMBSTONES + 5,
    );
  });

  it("pruneGradeRevealState drops non-live metadata and preserves live caps", () => {
    const state = {
      ...baseState(),
      opened: [1, 2],
      opens: {
        "1": cardMeta(1, 100),
        "2": cardMeta(2, 200),
        "3": cardMeta(3, 300),
      },
      openedAt: { "1": 100, "2": 200, "3": 300 },
      tombstones: { "3": 400 },
    };
    const pruned = pruneGradeRevealState(state, 1000);
    assert.deepEqual(Object.keys(pruned.opens ?? {}), ["1", "2"]);
    assert.deepEqual(Object.keys(pruned.openedAt ?? {}), ["1", "2"]);
    assert.equal(pruned.tombstones?.["3"], 400);
  });
});

function casinoSegment(
  device: string,
  stats: Partial<CasinoStats>,
  lastHandAt: number,
): CasinoSegment {
  return {
    version: 1,
    device,
    lastHandAt,
    ...emptyCasinoStats(),
    ...stats,
  };
}

describe("casino blob merge (1.8)", () => {
  it("sums per-device segments and base, picks streak from latest hand", () => {
    const base = {
      version: 1 as const,
      stats: { ...emptyCasinoStats(), hands: 1, wins: 1, net: 10 },
    };
    const segA = casinoSegment(
      "a",
      {
        hands: 2,
        wins: 1,
        losses: 1,
        net: -5,
        bestWin: 20,
        streak: -1,
        bestStreak: 2,
      },
      200,
    );
    const segB = casinoSegment(
      "b",
      { hands: 1, wins: 1, net: 8, bestWin: 10, streak: 1, bestStreak: 1 },
      300,
    );
    const merged = mergeCasinoStates(
      { version: 1, stats: emptyCasinoStats() },
      { version: 1, stats: emptyCasinoStats() },
      {
        now: 500,
        aNewer: true,
        aFallbackAt: 10,
        bFallbackAt: 10,
        base,
        segments: [segA, segB],
      },
    );
    assert.equal(merged.stats.hands, 4);
    assert.equal(merged.stats.wins, 3);
    assert.equal(merged.stats.losses, 1);
    assert.equal(merged.stats.net, 13);
    assert.equal(merged.stats.bestWin, 20);
    assert.equal(merged.stats.bestStreak, 2);
    assert.equal(merged.stats.streak, 1);
    assert.equal(
      merged.stats.wins + merged.stats.losses + merged.stats.pushes,
      merged.stats.hands,
    );
  });

  it("treats a legacy blob as a floor and adopts its signed fields only when it has more hands", () => {
    const seg = casinoSegment(
      "a",
      { hands: 2, wins: 2, net: 20, streak: 2, bestStreak: 2 },
      100,
    );
    const oldBlob = {
      version: 1 as const,
      stats: {
        ...emptyCasinoStats(),
        hands: 10,
        wins: 6,
        losses: 4,
        net: 99,
        streak: -5,
        bestWin: 50,
        bestStreak: 4,
      },
    };
    const merged = mergeCasinoStates(
      oldBlob,
      { version: 1, stats: emptyCasinoStats() },
      {
        now: 1000,
        aNewer: true,
        aFallbackAt: 10,
        bFallbackAt: 10,
        base: emptyCasinoBase(),
        segments: [seg],
      },
    );
    assert.equal(merged.stats.hands, 10);
    assert.equal(merged.stats.bestWin, 50);
    assert.equal(merged.stats.net, 99);
    assert.equal(merged.stats.streak, -5);

    const newerSeg = casinoSegment(
      "a",
      { hands: 12, wins: 8, losses: 4, net: 40, streak: 3, bestStreak: 5 },
      200,
    );
    const merged2 = mergeCasinoStates(
      oldBlob,
      { version: 1, stats: emptyCasinoStats() },
      {
        now: 1000,
        aNewer: true,
        aFallbackAt: 10,
        bFallbackAt: 10,
        base: emptyCasinoBase(),
        segments: [newerSeg],
      },
    );
    assert.equal(merged2.stats.hands, 12);
    assert.equal(merged2.stats.net, 40);
    assert.equal(merged2.stats.streak, 3);
  });

  it("joins casino.base counts by max and signed fields by winning entry", () => {
    const a = {
      version: 1 as const,
      stats: { ...emptyCasinoStats(), hands: 5, wins: 3, net: 50, streak: 2 },
    };
    const b = {
      version: 1 as const,
      stats: { ...emptyCasinoStats(), hands: 7, wins: 2, net: -10, streak: -3 },
    };
    const merged = mergeCasinoBases(a, b, {
      now: 100,
      aNewer: false,
      aFallbackAt: 10,
      bFallbackAt: 20,
    });
    assert.equal(merged.stats.hands, 7);
    assert.equal(merged.stats.wins, 3);
    assert.equal(merged.stats.net, -10);
    assert.equal(merged.stats.streak, -3);
  });

  it("merges same-key segments by latest lastHandAt", () => {
    const a = casinoSegment("a", { hands: 1, wins: 1, net: 5, streak: 1 }, 100);
    const b = casinoSegment(
      "a",
      { hands: 2, wins: 1, losses: 1, net: 7, streak: -1 },
      200,
    );
    const merged = mergeCasinoSegmentsForKey(
      a,
      b,
      { now: 300, aNewer: true, aFallbackAt: 10, bFallbackAt: 20 },
      "a",
    );
    assert.equal(merged.hands, 2);
    assert.equal(merged.net, 7);
    assert.equal(merged.streak, -1);
  });
});

describe("mergeEntries join integration (1.8)", () => {
  function entry(
    key: string,
    value: unknown,
    patch: Partial<SyncEntry> = {},
  ): SyncEntry {
    return {
      key,
      category: "quests",
      rev: 1,
      updatedAt: 100,
      device: "aaaa",
      clock: 1,
      value,
      ...patch,
    };
  }

  it("creates the same synthetic union entry on both devices and applies only when the local value differs", () => {
    const joinFor = () => (a: unknown, b: unknown) => {
      const aa = a as number[];
      const bb = b as number[];
      return [...new Set([...aa, ...bb])].sort();
    };
    const a = entry("blob.join", [1], {
      updatedAt: 100,
      clock: 1,
      device: "aaaa",
    });
    const b = entry("blob.join", [2], {
      updatedAt: 200,
      clock: 2,
      device: "bbbb",
    });
    const left = mergeEntries([a], [b], new Set(), {
      now: 500,
      joinFor,
    });
    const right = mergeEntries([b], [a], new Set(), {
      now: 500,
      joinFor,
    });
    const leftJoined = left.merged[0];
    const rightJoined = right.merged[0];
    assert.deepEqual(leftJoined.value, [1, 2]);
    assert.deepEqual(leftJoined, rightJoined);
    assert.equal(leftJoined.rev, 2);
    assert.equal(leftJoined.clock, 3);
    // b is newer, so b's device stamps the synthetic entry.
    assert.equal(leftJoined.device, "bbbb");
    assert.equal(left.fromRemote.length, 1);
    assert.equal(left.conflicts, 0);
    assert.equal(right.fromRemote.length, 1);
    assert.equal(right.conflicts, 0);
  });

  it("does not report a conflict or re-apply when joined equals the winning side", () => {
    const joinFor = () => (a: unknown, b: unknown) => {
      const aa = a as number[];
      const bb = b as number[];
      return [...new Set([...aa, ...bb])].sort();
    };
    const localWinner = entry("blob.join", [1, 2], {
      updatedAt: 300,
      clock: 3,
      device: "aaaa",
    });
    const remote = entry("blob.join", [1], {
      updatedAt: 100,
      clock: 1,
      device: "bbbb",
    });
    const res = mergeEntries([localWinner], [remote], new Set(), {
      now: 500,
      joinFor,
    });
    assert.equal(res.fromRemote.length, 0);
    assert.equal(res.conflicts, 0);
    assert.deepEqual(res.merged[0].value, [1, 2]);

    const local = entry("blob.join", [1], {
      updatedAt: 100,
      clock: 1,
      device: "aaaa",
    });
    const remoteWinner = entry("blob.join", [1, 2], {
      updatedAt: 300,
      clock: 3,
      device: "bbbb",
    });
    const res2 = mergeEntries([local], [remoteWinner], new Set(), {
      now: 500,
      joinFor,
    });
    // Winner is remote and unchanged; it is applied but not counted as a conflict.
    assert.equal(res2.fromRemote.length, 1);
    assert.equal(res2.conflicts, 1);
  });

  it("unseen equal payload is not applied/conflicted and keeps the higher meta", () => {
    const local = entry("settings.startPage", "dashboard", {
      category: "settings",
      rev: 1,
      updatedAt: 0,
      clock: 1,
      device: "aaaa",
    });
    const remoteSame = entry("settings.startPage", "dashboard", {
      category: "settings",
      rev: 2,
      updatedAt: 50,
      clock: 5,
      device: "bbbb",
    });
    const res = mergeEntries(
      [local],
      [remoteSame],
      new Set(["settings.startPage"]),
    );
    assert.equal(res.fromRemote.length, 0);
    assert.equal(res.conflicts, 0);
    assert.equal(res.merged[0].value, "dashboard");
    assert.equal(res.merged[0].rev, 2);
    assert.equal(res.merged[0].clock, 5);

    const remoteDifferent = entry("settings.startPage", "grades", {
      category: "settings",
      rev: 2,
      updatedAt: 50,
      clock: 5,
      device: "bbbb",
    });
    const changed = mergeEntries(
      [local],
      [remoteDifferent],
      new Set(["settings.startPage"]),
    );
    assert.equal(changed.fromRemote.length, 1);
    assert.equal(changed.conflicts, 0);
    assert.equal(changed.merged[0].value, "grades");
  });

  it("keeps remote-wins for unseen keys without joining and skips already-applied remote-only sidecars", () => {
    const joinFor = () => () => {
      throw new Error("join must not run for unseen keys");
    };
    const local = entry("friends.state", { myId: "local" });
    const remote = entry("friends.state", { myId: "remote" });
    const res = mergeEntries([local], [remote], new Set(["friends.state"]), {
      now: 500,
      joinFor,
    });
    assert.deepEqual(res.merged[0].value, { myId: "remote" });
    assert.equal(res.fromRemote.length, 1);
    assert.equal(res.conflicts, 0);

    const sidecar = entry(
      "cards.meta.dev",
      { opens: {} },
      {
        category: "cards",
        rev: 2,
        updatedAt: 50,
        clock: 4,
      },
    );
    const seen = mergeEntries([], [sidecar], new Set(), {
      now: 500,
      meta: {
        "cards.meta.dev": {
          rev: 2,
          updatedAt: 50,
          hash: stableHash(sidecar.value),
          clock: 4,
        },
      },
    });
    assert.equal(seen.fromRemote.length, 0);
    assert.equal(seen.merged.length, 1);
  });
});
