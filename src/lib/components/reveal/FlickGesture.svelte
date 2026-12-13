<script lang="ts">
  /**
   * Phase-2 "flick" open gesture: flick upward fast (or far) to open.
   * A flick released past ~55% / with enough upward velocity completes;
   * anything weaker springs back. Same contract as the other gestures,
   * including the tap/hold/keyboard fallback button.
   */
  import { onDestroy } from "svelte";
  import { buzz } from "#lib/card-feedback.ts";
  import { gestureProfile } from "#lib/reveal-choreography.ts";

  let {
    onProgress,
    onDone,
    reducedMotion = false,
    tier = 0,
    disabled = false,
  }: {
    onProgress?: (progress: number) => void;
    onDone?: () => void;
    reducedMotion?: boolean;
    tier?: number;
    disabled?: boolean;
  } = $props();

  const profile = $derived(gestureProfile("flick", reducedMotion));
  const clampedTier = $derived(Math.max(0, Math.min(6, tier)));
  const fallbackMs = $derived(
    reducedMotion
      ? profile.durationMs
      : Math.max(450, Math.min(900, profile.durationMs)),
  );
  const FLICK_PX = 160;

  let progress = $state(0);
  let done = $state(false);
  let flicking = $state(false);
  let startY = 0;
  let lastY = 0;
  let lastT = 0;
  let velocity = 0; // px per ms, upward positive
  let raf = 0;
  let holdRaf = 0;

  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

  function fireBeats(prev: number, next: number) {
    if (reducedMotion) return;
    for (const beat of profile.haptics) {
      const at = beat.at / profile.durationMs;
      if (prev < at && next >= at && at < 1) buzz(beat.pattern);
    }
  }

  function setP(next: number) {
    const v = clamp01(next);
    fireBeats(progress, v);
    progress = v;
    onProgress?.(v);
  }

  function finish() {
    if (done) return;
    done = true;
    flicking = false;
    cancelAnimationFrame(raf);
    cancelAnimationFrame(holdRaf);
    progress = 1;
    onProgress?.(1);
    const impact = profile.haptics.find((b) => b.at === profile.durationMs);
    if (!reducedMotion && impact) buzz(impact.pattern);
    onDone?.();
  }

  /** Animate the current progress to an endpoint (finish or spring back). */
  function settleTo(target: 0 | 1, ms: number) {
    cancelAnimationFrame(raf);
    const from = progress;
    if (from === target) {
      if (target === 1) finish();
      return;
    }
    const t0 = performance.now();
    const step = (t: number) => {
      if (done) return;
      const k = Math.min(1, (t - t0) / ms);
      setP(from + (target - from) * k);
      if (k < 1) raf = requestAnimationFrame(step);
      else if (target === 1) finish();
    };
    raf = requestAnimationFrame(step);
  }

  function flickDown(e: PointerEvent) {
    if (reducedMotion || disabled || done) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    flicking = true;
    cancelAnimationFrame(raf);
    startY = lastY = e.clientY;
    lastT = performance.now();
    velocity = 0;
  }

  function flickMove(e: PointerEvent) {
    if (!flicking || done) return;
    const now = performance.now();
    const dt = now - lastT;
    if (dt > 0) velocity = Math.max(0, (lastY - e.clientY) / dt);
    lastY = e.clientY;
    lastT = now;
    setP((startY - e.clientY) / FLICK_PX);
  }

  function flickUp() {
    if (!flicking || done) return;
    flicking = false;
    if (progress >= 0.55 || velocity > 0.45) settleTo(1, 180);
    else settleTo(0, 220);
  }

  /** Fallback button: click/Enter animates to done; holding fills directly. */
  function animateToOne(ms: number) {
    cancelAnimationFrame(raf);
    if (done || disabled) return;
    const from = progress;
    const t0 = performance.now();
    const step = (t: number) => {
      if (done) return;
      const k = Math.min(1, (t - t0) / ms);
      setP(from + (1 - from) * k);
      if (k < 1) raf = requestAnimationFrame(step);
      else finish();
    };
    raf = requestAnimationFrame(step);
  }

  function holdStart() {
    if (done || disabled || holdRaf) return;
    cancelAnimationFrame(raf);
    let last = performance.now();
    const loop = (t: number) => {
      const dt = Math.min(0.05, (t - last) / 1000);
      last = t;
      setP(progress + dt / (fallbackMs / 1000));
      if (progress >= 1) {
        holdRaf = 0;
        finish();
        return;
      }
      holdRaf = requestAnimationFrame(loop);
    };
    holdRaf = requestAnimationFrame(loop);
  }

  function holdEnd() {
    cancelAnimationFrame(holdRaf);
    holdRaf = 0;
  }

  onDestroy(() => {
    cancelAnimationFrame(raf);
    cancelAnimationFrame(holdRaf);
  });
</script>

<div class="flex w-full flex-col items-center gap-4">
  <div
    role="presentation"
    aria-hidden="true"
    class="flex h-56 w-40 items-center justify-center rounded-m3-xl border-2 bg-[var(--m3-primary-container)] text-on-primary-container select-none"
    style="border-color: color-mix(in oklch, var(--m3-primary) {35 +
      clampedTier *
        10}%, transparent); touch-action: none; transform: translateY({reducedMotion
      ? 0
      : -progress * 56}px) rotate({reducedMotion ? 0 : -progress * 6}deg)"
    onpointerdown={flickDown}
    onpointermove={flickMove}
    onpointerup={flickUp}
    onpointercancel={flickUp}
  >
    <span class="px-4 text-center text-label-large">Veeg omhoog ↑</span>
  </div>

  <p class="text-center text-body-small text-on-surface-variant" role="status">
    {#if reducedMotion}
      Vegen is uit door minder beweging. Gebruik de knop hieronder.
    {:else}
      Flick omhoog om de kaart te openen.
    {/if}
  </p>

  <div
    class="h-2 w-full max-w-xs overflow-hidden rounded-m3-full bg-[var(--color-surface-800)]"
    role="progressbar"
    aria-label="Voortgang van het openen"
    aria-valuemin="0"
    aria-valuemax="100"
    aria-valuenow={Math.round(progress * 100)}
  >
    <div
      class="h-full bg-[var(--m3-primary)] {reducedMotion
        ? ''
        : 'transition-[width] duration-75'}"
      style="width: {progress * 100}%"
    ></div>
  </div>

  <button
    type="button"
    {disabled}
    aria-label="Open kaart zonder vegen: tik op de knop of gebruik Enter"
    class="min-h-12 rounded-m3-lg bg-[var(--m3-primary)] px-6 text-label-large text-on-primary select-none focus-visible:ring-2 focus-visible:ring-[var(--m3-primary)] focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
    style="touch-action: none"
    onpointerdown={holdStart}
    onpointerup={holdEnd}
    onpointercancel={holdEnd}
    onpointerleave={holdEnd}
    onclick={() => animateToOne(fallbackMs)}
  >
    Open kaart
  </button>
  <p class="-mt-2 text-center text-label-small text-on-surface-variant">
    Tikken, vasthouden of toetsenbord werkt ook.
  </p>
</div>
