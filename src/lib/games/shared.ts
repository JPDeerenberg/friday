/**
 * Shared pure helpers for the mini-games ("Spellen"): seeded randomness.
 *
 * No Svelte, no storage, no `#lib` runtime imports, so every function here is
 * importable from plain Node tests.
 *
 * The daily-capped game XP economy that used to live here was removed
 * together with the games that used it. Blackjack is unaffected: it stakes and pays out
 * XP directly through the quests wallet (`spendXp`/`awardXp` in
 * `quests-store.ts`), with no daily cap helper in between.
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
