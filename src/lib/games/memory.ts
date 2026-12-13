/**
 * Memory (pairs), as pure logic.
 *
 * The deck is built from a caller-supplied `symbols` list (the UI can pass
 * the same kind of symbol/shape identifiers it uses for card art), so this
 * module stays free of any rendering or icon assumptions. `flipMemoryCard`
 * is a pure reducer in the style of `blackjack.ts`: no-ops return the same
 * state object, real moves return a new state and never mutate the old one.
 *
 * Turn flow: flip a first card, then a second. A match locks both cards
 * face-up; a miss leaves both face-up (so the UI can show them briefly) and
 * the *next* flip first turns the missed pair back down, then flips the new
 * card. A "move" is counted when the second card of a turn is flipped.
 *
 * Raw XP (only awarded on completion, so partial games earn nothing):
 *  - 10 XP completion base
 *  - efficiency bonus: `clamp(2*pairs - moves, 0, pairs)` (a perfect game
 *    takes exactly `pairs` moves and earns the full bonus)
 *  - speed bonus: +4 under 60 s, +2 under 120 s, +1 under 240 s, else +0
 *    (only when both timestamps are known)
 * Feed the result into `awardGameXp("memory", raw, alreadyEarnedToday)`.
 */
import { mulberry32, shuffle, type Rng } from "./shared.ts";

export interface MemoryCard {
  /** Position id within this deck (0..2*pairs-1), stable for keyed rendering. */
  id: number;
  /** Which pair this card belongs to (index into the symbols list). */
  pairId: number;
  symbol: string;
  faceUp: boolean;
  matched: boolean;
}

export interface MemoryState {
  deck: MemoryCard[];
  /** Indices of the unmatched face-up cards of the current turn (0–2). */
  flipped: number[];
  moves: number;
  misses: number;
  matchedPairs: number;
  totalPairs: number;
  /** Set at creation when `nowMs` is passed, else on the first flip. */
  startedAtMs: number | null;
  finishedAtMs: number | null;
}

export const DEFAULT_MEMORY_SYMBOLS: readonly string[] = [
  "★",
  "♥",
  "♦",
  "♠",
  "●",
  "▲",
  "■",
  "◆",
];

export const MEMORY_COMPLETION_XP = 10;

function validateSymbols(symbols: readonly string[]): readonly string[] {
  if (!Array.isArray(symbols) || symbols.length < 2) {
    throw new Error("Memory needs at least 2 symbols");
  }
  const seen = new Set<string>();
  for (const symbol of symbols) {
    if (typeof symbol !== "string" || symbol.length === 0) {
      throw new Error("Memory symbols must be non-empty strings");
    }
    if (seen.has(symbol)) {
      throw new Error(`Duplicate memory symbol: ${symbol}`);
    }
    seen.add(symbol);
  }
  return symbols;
}

/**
 * Build a shuffled deck with two copies of every symbol.
 * Pass `mulberry32(seed)` for a reproducible deck, or omit `rng` for a
 * one-off game (defaults to `Math.random`, like `blackjack.ts:createShoe`).
 */
export function createMemoryDeck(
  symbols: readonly string[],
  rng: Rng = Math.random,
): MemoryCard[] {
  const valid = validateSymbols(symbols);
  const cards: Array<Omit<MemoryCard, "id">> = [];
  valid.forEach((symbol, pairId) => {
    cards.push({ pairId, symbol, faceUp: false, matched: false });
    cards.push({ pairId, symbol, faceUp: false, matched: false });
  });
  return shuffle(rng, cards).map((card, id) => ({ ...card, id }));
}

export interface CreateMemoryOptions {
  rng?: Rng;
  nowMs?: number;
}

export function createMemoryState(
  symbols: readonly string[] = DEFAULT_MEMORY_SYMBOLS,
  opts: CreateMemoryOptions = {},
): MemoryState {
  const deck = createMemoryDeck(symbols, opts.rng ?? Math.random);
  return {
    deck,
    flipped: [],
    moves: 0,
    misses: 0,
    matchedPairs: 0,
    totalPairs: deck.length / 2,
    startedAtMs:
      opts.nowMs !== undefined && Number.isFinite(opts.nowMs)
        ? opts.nowMs
        : null,
    finishedAtMs: null,
  };
}

export function isMemoryFinished(state: MemoryState): boolean {
  return state.totalPairs > 0 && state.matchedPairs >= state.totalPairs;
}

/**
 * Flip the card at `index`. No-ops (finished game, invalid index, matched
 * card, or an already face-up card) return the same state object.
 * `nowMs` starts the timer on the first flip and stamps the finish time.
 */
export function flipMemoryCard(
  state: MemoryState,
  index: number,
  nowMs?: number,
): MemoryState {
  if (isMemoryFinished(state)) return state;
  if (!Number.isInteger(index) || index < 0 || index >= state.deck.length) {
    return state;
  }
  const target = state.deck[index];
  if (target.matched || target.faceUp) return state;

  const now = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : undefined;
  const startedAtMs = state.startedAtMs ?? now ?? null;

  let deck = state.deck;
  let flipped = [...state.flipped];

  // A pending miss (two face-up cards that did not match) turns back down
  // before the new card flips up.
  if (flipped.length === 2) {
    for (const i of flipped) {
      deck = deck.map((card, ci) =>
        ci === i ? { ...card, faceUp: false } : card,
      );
    }
    flipped = [];
  }

  deck = deck.map((card, ci) =>
    ci === index ? { ...card, faceUp: true } : card,
  );
  flipped = [...flipped, index];

  if (flipped.length < 2) {
    return { ...state, deck, flipped, startedAtMs };
  }

  const moves = state.moves + 1;
  const [firstIdx, secondIdx] = flipped;
  const first = deck[firstIdx];
  const second = deck[secondIdx];

  if (first.pairId !== second.pairId) {
    return {
      ...state,
      deck,
      flipped,
      moves,
      misses: state.misses + 1,
      startedAtMs,
    };
  }

  const matchedDeck = deck.map((card, ci) =>
    ci === firstIdx || ci === secondIdx
      ? { ...card, matched: true, faceUp: true }
      : card,
  );
  const matchedPairs = state.matchedPairs + 1;
  const finished = state.totalPairs > 0 && matchedPairs >= state.totalPairs;

  return {
    ...state,
    deck: matchedDeck,
    flipped: [],
    moves,
    matchedPairs,
    startedAtMs,
    finishedAtMs: finished ? (now ?? startedAtMs) : state.finishedAtMs,
  };
}

/** Elapsed time: 0 before the first flip, frozen at the finish stamp afterwards. */
export function memoryElapsedMs(state: MemoryState, nowMs?: number): number {
  if (state.startedAtMs === null) return 0;
  const end =
    state.finishedAtMs ??
    (nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : state.startedAtMs);
  return Math.max(0, end - state.startedAtMs);
}

/** Raw (pre-diminishing, pre-cap) XP for a finished game; 0 while unfinished. */
export function memoryRawXp(state: MemoryState): number {
  if (!isMemoryFinished(state)) return 0;
  const efficiency = Math.max(
    0,
    Math.min(state.totalPairs, 2 * state.totalPairs - state.moves),
  );
  let speedBonus = 0;
  if (state.startedAtMs !== null && state.finishedAtMs !== null) {
    const elapsed = state.finishedAtMs - state.startedAtMs;
    if (elapsed >= 0 && elapsed < 60_000) speedBonus = 4;
    else if (elapsed >= 0 && elapsed < 120_000) speedBonus = 2;
    else if (elapsed >= 0 && elapsed < 240_000) speedBonus = 1;
  }
  return MEMORY_COMPLETION_XP + efficiency + speedBonus;
}
