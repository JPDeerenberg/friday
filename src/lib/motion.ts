import type { TransitionConfig } from "svelte/transition";
import { makeSpring, SPRINGS } from "./spring.ts";

export type MotionMode = "expressief" | "rustig" | "uit";

const spatial = makeSpring(SPRINGS.spatial.stiffness, SPRINGS.spatial.damping);
const spatialFast = makeSpring(
  SPRINGS.spatialFast.stiffness,
  SPRINGS.spatialFast.damping,
);
const effects = makeSpring(SPRINGS.effects.stiffness, SPRINGS.effects.damping);

let mode: MotionMode = "expressief";
/** Called by +layout.svelte whenever the effective motion mode changes. */
export function setMotionMode(next: MotionMode): void {
  mode = next;
}
export function getMotionMode(): MotionMode {
  return mode;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  );
}

/**
 * Springy entrance: slides/scales in with a spatial spring while opacity follows
 * the (non-overshooting) effects spring. Use as `in:springIn={{ y: 16, delay: i * 50 }}`.
 * Opacity is clamped to 1 so it never flashes; position may overshoot slightly.
 */
export function springIn(
  _node: Element,
  {
    x = 0,
    y = 12,
    from = 1,
    delay = 0,
    fast = false,
  }: {
    x?: number;
    y?: number;
    from?: number;
    delay?: number;
    fast?: boolean;
  } = {},
): TransitionConfig {
  if (mode === "uit") return { duration: 0 };
  const calm = mode === "rustig";
  const pos = calm ? effects : fast ? spatialFast : spatial;
  const duration = calm
    ? SPRINGS.effects.ms + 60
    : fast
      ? SPRINGS.spatialFast.ms
      : SPRINGS.spatial.ms;
  return {
    delay,
    duration,
    easing: (t) => t, // the springs below do the easing
    css: (t) => {
      const p = pos(t);
      const o = Math.min(1, effects(t));
      return `opacity:${o};transform:translate3d(${(1 - p) * x}px,${(1 - p) * y}px,0) scale(${from + (1 - from) * p});`;
    },
  };
}
