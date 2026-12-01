/**
 * Pure spring maths for the Material 3 Expressive motion system (no Svelte
 * imports, so it can be unit-tested with plain `node`).
 * mass = 1, `stiffness` in N/m, `damping` is the damping RATIO (ζ).
 * The returned function maps t in 0..1 (0 = start, 1 = settled) to position
 * 0..1; underdamped springs overshoot 1 on the way.
 */
export type Spring = (t: number) => number;

export function makeSpring(stiffness: number, damping: number): Spring {
  const w0 = Math.sqrt(stiffness);
  const raw = (s: number): number => {
    if (damping < 1) {
      const wd = w0 * Math.sqrt(1 - damping * damping);
      return (
        1 -
        Math.exp(-damping * w0 * s) *
          (Math.cos(wd * s) + ((damping * w0) / wd) * Math.sin(wd * s))
      );
    }
    return 1 - (1 + w0 * s) * Math.exp(-w0 * s);
  };
  // Settle time = last moment the spring is more than 0.2 % away from 1.
  let settle = 0;
  for (let s = 0; s < 3; s += 0.001)
    if (Math.abs(raw(s) - 1) > 0.002) settle = s;
  return (t) => (t <= 0 ? 0 : t >= 1 ? 1 : raw(t * settle));
}

/** M3 Expressive spring tokens (stiffness, damping ratio) + CSS duration in ms. */
export const SPRINGS = {
  spatialFast: { stiffness: 800, damping: 0.6, ms: 350 },
  spatial: { stiffness: 380, damping: 0.8, ms: 410 },
  spatialSlow: { stiffness: 200, damping: 0.8, ms: 570 },
  effects: { stiffness: 1600, damping: 1, ms: 210 },
} as const;
