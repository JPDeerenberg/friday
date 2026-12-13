import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createMemoryDeck,
  createMemoryState,
  flipMemoryCard,
  isMemoryFinished,
  memoryElapsedMs,
  memoryRawXp,
  DEFAULT_MEMORY_SYMBOLS,
  type MemoryState,
} from "./memory.ts";
import { mulberry32 } from "./shared.ts";

const SYMBOLS = ["appel", "peer", "banaan", "druif"];

/** Indices of both cards of pair `pairId`, in deck order. */
function pairIndices(state: MemoryState, pairId: number): [number, number] {
  const out = state.deck
    .map((c, i) => (c.pairId === pairId ? i : -1))
    .filter((i) => i >= 0);
  assert.equal(out.length, 2);
  return [out[0], out[1]];
}

/** Play a perfect game: flip every true pair, one move each. */
function playPerfect(
  symbols: readonly string[],
  seed: number,
  opts: { stepMs?: number; startMs?: number } = {},
): MemoryState {
  const stepMs = opts.stepMs ?? 1000;
  const startMs = opts.startMs ?? 0;
  let s = createMemoryState(symbols, { rng: mulberry32(seed), nowMs: startMs });
  let t = startMs;
  for (let p = 0; p < symbols.length; p++) {
    const [i, j] = pairIndices(s, p);
    t += stepMs;
    s = flipMemoryCard(s, i, t);
    t += stepMs;
    s = flipMemoryCard(s, j, t);
  }
  return s;
}

describe("deck building", () => {
  it("creates two copies of every symbol with unique ids", () => {
    const deck = createMemoryDeck(SYMBOLS, mulberry32(1));
    assert.equal(deck.length, 8);
    assert.equal(new Set(deck.map((c) => c.id)).size, 8);
    for (const symbol of SYMBOLS) {
      assert.equal(deck.filter((c) => c.symbol === symbol).length, 2);
    }
    assert.ok(deck.every((c) => !c.faceUp && !c.matched));
    const pairs = new Set(deck.map((c) => c.pairId));
    assert.equal(pairs.size, 4);
  });

  it("a seeded deck shuffles reproducibly; the default deck has 8 pairs", () => {
    const a = createMemoryDeck(SYMBOLS, mulberry32(42));
    const b = createMemoryDeck(SYMBOLS, mulberry32(42));
    assert.deepEqual(
      a.map((c) => c.pairId),
      b.map((c) => c.pairId),
    );
    const def = createMemoryState(undefined, { rng: mulberry32(3) });
    assert.equal(def.totalPairs, 8);
    assert.equal(def.deck.length, 16);
    assert.equal(DEFAULT_MEMORY_SYMBOLS.length, 8);
  });

  it("rejects too few, duplicate or empty symbols", () => {
    assert.throws(() => createMemoryDeck(["alleen"], mulberry32(1)));
    assert.throws(() => createMemoryDeck([], mulberry32(1)));
    assert.throws(() => createMemoryDeck(["a", "a"], mulberry32(1)));
    assert.throws(() => createMemoryDeck(["a", ""], mulberry32(1)));
  });
});

describe("flip reducer", () => {
  it("matches a pair: both cards lock face-up and the move counts", () => {
    let s = createMemoryState(SYMBOLS, { rng: mulberry32(5), nowMs: 1000 });
    const [i, j] = pairIndices(s, 0);
    s = flipMemoryCard(s, i, 2000);
    assert.equal(s.deck[i].faceUp, true);
    assert.deepEqual(s.flipped, [i]);
    assert.equal(s.moves, 0);
    s = flipMemoryCard(s, j, 3000);
    assert.equal(s.moves, 1);
    assert.equal(s.misses, 0);
    assert.equal(s.matchedPairs, 1);
    assert.deepEqual(s.flipped, []);
    assert.ok(s.deck[i].matched && s.deck[j].matched);
    assert.ok(s.deck[i].faceUp && s.deck[j].faceUp);
  });

  it("a miss stays face-up until the next flip turns it down", () => {
    let s = createMemoryState(SYMBOLS, { rng: mulberry32(5), nowMs: 0 });
    const [a] = pairIndices(s, 0);
    const [b] = pairIndices(s, 1);
    const [c] = pairIndices(s, 2);
    s = flipMemoryCard(s, a, 100);
    s = flipMemoryCard(s, b, 200);
    assert.equal(s.moves, 1);
    assert.equal(s.misses, 1);
    assert.deepEqual(s.flipped, [a, b]);
    assert.ok(s.deck[a].faceUp && s.deck[b].faceUp);

    s = flipMemoryCard(s, c, 300);
    assert.equal(s.deck[a].faceUp, false);
    assert.equal(s.deck[b].faceUp, false);
    assert.equal(s.deck[c].faceUp, true);
    assert.deepEqual(s.flipped, [c]);
    assert.equal(s.moves, 1); // resolving a miss is not a new move
  });

  it("no-ops return the same state object", () => {
    let s = createMemoryState(SYMBOLS, { rng: mulberry32(5), nowMs: 0 });
    const [i, j] = pairIndices(s, 0);
    assert.equal(flipMemoryCard(s, -1, 0), s);
    assert.equal(flipMemoryCard(s, 999, 0), s);
    assert.equal(flipMemoryCard(s, 1.5, 0), s);
    s = flipMemoryCard(s, i, 100);
    assert.equal(flipMemoryCard(s, i, 200), s); // already face-up
    s = flipMemoryCard(s, j, 300); // matched now
    assert.equal(flipMemoryCard(s, i, 400), s); // matched card
    const done = playPerfect(SYMBOLS, 8);
    assert.equal(flipMemoryCard(done, 0, 999_999), done);
  });

  it("is pure: flipping never mutates the previous state", () => {
    const s = createMemoryState(SYMBOLS, { rng: mulberry32(11) });
    const snapshot = structuredClone(s);
    const [i] = pairIndices(s, 0);
    const next = flipMemoryCard(s, i, 1234);
    assert.deepEqual(s, snapshot);
    assert.notEqual(next, s);
    assert.equal(next.startedAtMs, 1234);
  });
});

describe("timer and finish", () => {
  it("timer starts on creation/first flip and freezes at the finish", () => {
    // Creation timestamp given.
    let s = createMemoryState(SYMBOLS, { rng: mulberry32(2), nowMs: 10_000 });
    assert.equal(memoryElapsedMs(s, 25_000), 15_000);

    // No creation timestamp: clock starts at the first flip.
    let late = createMemoryState(SYMBOLS, { rng: mulberry32(2) });
    assert.equal(memoryElapsedMs(late, 99_999), 0);
    const [i] = pairIndices(late, 0);
    late = flipMemoryCard(late, i, 5000);
    assert.equal(memoryElapsedMs(late, 8000), 3000);

    const done = playPerfect(SYMBOLS, 21, { stepMs: 1000, startMs: 0 });
    assert.equal(isMemoryFinished(done), true);
    assert.equal(done.finishedAtMs, 8000);
    assert.equal(memoryElapsedMs(done, 999_999), 8000);
    void s;
  });
});

describe("raw XP", () => {
  it("is zero until the game is finished", () => {
    const s = createMemoryState(SYMBOLS, { rng: mulberry32(4) });
    assert.equal(memoryRawXp(s), 0);
    const [i, j] = pairIndices(s, 0);
    const partial = flipMemoryCard(flipMemoryCard(s, i, 0), j, 100);
    assert.equal(memoryRawXp(partial), 0);
  });

  it("perfect fast game: 10 base + full efficiency + speed bonus", () => {
    // 4 pairs, 4 moves, finished in 8 s → 10 + 4 + 4 = 18.
    assert.equal(memoryRawXp(playPerfect(SYMBOLS, 21)), 18);
    // 8 pairs perfect, each flip 3 s apart → 48 s elapsed → 10 + 8 + 4 = 22.
    assert.equal(
      memoryRawXp(playPerfect(DEFAULT_MEMORY_SYMBOLS, 21, { stepMs: 3000 })),
      22,
    );
  });

  it("wasted moves and slow play reduce the bonus", () => {
    let s = createMemoryState(SYMBOLS, { rng: mulberry32(6), nowMs: 0 });
    let t = 0;
    const flip = (idx: number) => {
      t += 30_000; // 30 s per flip → slow game
      s = flipMemoryCard(s, idx, t);
    };
    // One deliberate miss (pair 0 vs pair 1), then solve everything.
    // The first flip after the miss resolves it by turning the pair down.
    flip(pairIndices(s, 0)[0]);
    flip(pairIndices(s, 1)[0]);
    flip(pairIndices(s, 2)[0]);
    flip(pairIndices(s, 2)[1]);
    for (const p of [0, 1, 3]) {
      const [i, j] = pairIndices(s, p);
      flip(i);
      flip(j);
    }
    assert.equal(isMemoryFinished(s), true);
    assert.equal(s.moves, 5);
    assert.equal(s.misses, 1);
    // 10 + clamp(2*4-5,0,4)=3, elapsed >240 s → no speed bonus = 13.
    assert.equal(memoryRawXp(s), 13);
  });
});
