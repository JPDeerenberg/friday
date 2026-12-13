/**
 * Shared pure helpers for the mini-games ("Spellen"): seeded randomness and
 * the per-game daily XP economy.
 *
 * No Svelte, no storage, no `#lib` runtime imports, so every function here is
 * importable from plain Node tests. The UI/store layer owns persistence and
 * passes `alreadyEarnedToday` in; these functions never read a clock or a
 * device date themselves.
 *
 * XP economy (chosen for Wave 1, orchestrator may retune the constants):
 *  - Each game has its own daily cap: Rekensprint 30 XP, Memory 20 XP. That
 *    is the same order of magnitude as the quest caps in `quests.ts`
 *    (20/day mission XP), so farming a game all day cannot dwarf cards and
 *    missions. Card XP and Blackjack stay uncapped, exactly as in quests.
 *  - Inside the cap, awards diminish: XP earned up to half the cap is paid
 *    at 100%, XP beyond half the cap is paid at 50% (the remainder of the
 *    raw amount is halved, floored). The cap itself is a hard ceiling on
 *    what is *awarded*, so a huge raw score can never exceed it.
 */

export type Rng = () => number;

/** Deterministic PRNG (mulberry32): returns a function giving floats in [0,1). */
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Small, stable string hash (xmur3-style) → unsigned 32-bit int. Same recipe as `cards.ts:hash32`. */
export function hashSeed(str: string): number {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Integer in [min, max] (both inclusive) drawn from `rng`. Degenerate ranges return `min`. */
export function intInRange(rng: Rng, min: number, max: number): number {
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return lo;
  const span = hi - lo + 1;
  // Clamp the draw so a misbehaving rng returning 1 still stays in range.
  const draw = Math.min(Math.max(rng(), 0), 0.999999999999);
  return lo + Math.floor(draw * span);
}

/** Fisher–Yates shuffle on a copy; the input array is never touched. */
export function shuffle<T>(rng: Rng, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(
      Math.min(Math.max(rng(), 0), 0.999999999999) * (i + 1),
    );
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ---------------------------------------------------------------- daily XP

export type GameId = "reken" | "memory";

/** Hard daily XP caps per game (awarded XP, after diminishing returns). */
export const GAME_DAILY_CAPS: Record<GameId, number> = {
  reken: 30,
  memory: 20,
};

export function dailyCapFor(game: GameId): number {
  return GAME_DAILY_CAPS[game];
}

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/** XP still awardable today for `game`, given what was already awarded today. */
export function dailyCapRemaining(
  game: GameId,
  alreadyEarnedToday: number,
): number {
  return Math.max(
    0,
    GAME_DAILY_CAPS[game] - nonNegativeInt(alreadyEarnedToday),
  );
}

export interface GameXpAward {
  game: GameId;
  /** Raw XP the game earned, before diminishing returns / the cap. */
  rawXp: number;
  /** XP actually awarded after diminishing returns and the hard cap. */
  awarded: number;
  cap: number;
  alreadyEarnedToday: number;
  remainingBefore: number;
  /** True when the raw amount was cut by diminishing returns or by the cap. */
  capped: boolean;
}

/**
 * Diminishing-returns award for one finished game.
 *
 * The first half of the daily cap pays 100% of raw XP; raw XP beyond that
 * point pays 50% (floored). The result is then clamped so
 * `alreadyEarnedToday + awarded <= cap` always holds.
 *
 * Example (reken, cap 30): raw 30 at already 0 → 15 + ⌊15/2⌋ = 22.
 * Example (memory, cap 20): raw 18 at already 0 → 10 + ⌊8/2⌋ = 14.
 */
export function awardGameXp(
  game: GameId,
  rawXp: number,
  alreadyEarnedToday: number,
): GameXpAward {
  const cap = GAME_DAILY_CAPS[game];
  const raw = nonNegativeInt(rawXp);
  const already = nonNegativeInt(alreadyEarnedToday);
  const remainingBefore = Math.max(0, cap - already);

  let awarded = 0;
  if (raw > 0 && remainingBefore > 0) {
    const half = Math.floor(cap / 2);
    let rest = raw;
    let pos = already;
    const fullRoom = Math.max(0, half - pos);
    const atFull = Math.min(rest, fullRoom);
    awarded += atFull;
    rest -= atFull;
    pos += atFull;
    if (rest > 0 && pos < cap) awarded += Math.floor(rest / 2);
    awarded = Math.min(awarded, remainingBefore);
  }

  return {
    game,
    rawXp: raw,
    awarded,
    cap,
    alreadyEarnedToday: already,
    remainingBefore,
    capped: awarded < raw,
  };
}

/** Convenience wrapper: just the awarded XP from {@link awardGameXp}. */
export function diminishedXp(
  game: GameId,
  rawXp: number,
  alreadyEarnedToday: number,
): number {
  return awardGameXp(game, rawXp, alreadyEarnedToday).awarded;
}
