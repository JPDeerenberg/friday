<script lang="ts">
  /**
   * Phase-2 "slots" open gesture: start the reels, they stop one by one
   * (see the `slots` ticks in reveal-choreography.ts) and the card opens.
   * Same contract as the other gestures; the fallback button starts the
   * same spin by tap, hold (pointerdown) or keyboard (click).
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

  const profile = $derived(gestureProfile("slots", reducedMotion));
  const stopAts = $derived(
    profile.haptics.filter((b) => b.at < profile.durationMs).map((b) => b.at),
  );
  const SYMBOLS = ["7", "★", "◆", "●", "▲", "♥"];
  const clampedTier = $derived(Math.max(0, Math.min(6, tier)));

  let progress = $state(0);
  let done = $state(false);
  let spinning = $state(false);
  let reels = $state<number[]>([0, 1, 2]);
  let raf = 0;
  let lastCycle = 0;

  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

  function setP(next: number) {
    progress = clamp01(next);
    onProgress?.(progress);
  }

  function finish() {
    if (done) return;
    done = true;
    spinning = false;
    reels = [0, 0, 0];
    progress = 1;
    onProgress?.(1);
    const impact = profile.haptics.find((b) => b.at === profile.durationMs);
    if (!reducedMotion && impact) buzz(impact.pattern);
    onDone?.();
  }

  /** Reduced motion: no spin at all, just the short fade completion. */
  function fadeToOne() {
    if (done || disabled) return;
    const t0 = performance.now();
    const step = (t: number) => {
      if (done) return;
      const k = Math.min(1, (t - t0) / profile.durationMs);
      setP(k);
      if (k < 1) raf = requestAnimationFrame(step);
      else finish();
    };
    raf = requestAnimationFrame(step);
  }

  function startSpin() {
    if (done || disabled || spinning) return;
    if (reducedMotion) {
      fadeToOne();
      return;
    }
    spinning = true;
    const t0 = performance.now();
    const step = (t: number) => {
      if (done) return;
      const elapsed = t - t0;
      setP(elapsed / profile.durationMs);
      // Cycle the reels ~11×/s; a reel freezes once its stop beat has passed.
      if (t - lastCycle > 90) {
        lastCycle = t;
        reels = reels.map((r, i) =>
          elapsed >= (stopAts[i] ?? profile.durationMs)
            ? 0
            : Math.floor(Math.random() * SYMBOLS.length),
        );
      }
      // One tick buzz per reel that just stopped.
      for (let i = 0; i < stopAts.length; i++) {
        const prev = elapsed - 16;
        if (prev < stopAts[i] && elapsed >= stopAts[i]) {
          const beat = profile.haptics.find((b) => b.at === stopAts[i]);
          if (beat) buzz(beat.pattern);
        }
      }
      if (elapsed >= profile.durationMs) finish();
      else raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  }

  onDestroy(() => cancelAnimationFrame(raf));
</script>

<div class="flex w-full flex-col items-center gap-4">
  <div
    role="presentation"
    aria-hidden="true"
    class="flex items-center justify-center gap-2 rounded-m3-xl border-2 bg-[var(--m3-primary-container)] px-4 py-6 select-none"
    style="border-color: color-mix(in oklch, var(--m3-primary) {35 +
      clampedTier * 10}%, transparent); touch-action: none"
    onpointerdown={startSpin}
  >
    {#each reels as reel, i (i)}
      <span
        class="flex h-20 w-16 items-center justify-center rounded-m3-lg bg-[var(--color-surface-900)] text-display-small-em text-[var(--m3-primary)]"
      >
        {SYMBOLS[reel]}
      </span>
    {/each}
  </div>

  <p class="text-center text-body-small text-on-surface-variant" role="status">
    {#if reducedMotion}
      De slotmachine draait niet door minder beweging. Gebruik de knop
      hieronder.
    {:else if spinning}
      De rollen draaien…
    {:else}
      Tik op de machine om de rollen te laten draaien.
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
    aria-label="Start de slotmachine zonder tikken op de machine: tik op de knop of gebruik Enter"
    class="min-h-12 rounded-m3-lg bg-[var(--m3-primary)] px-6 text-label-large text-on-primary select-none focus-visible:ring-2 focus-visible:ring-[var(--m3-primary)] focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
    style="touch-action: none"
    onpointerdown={startSpin}
    onclick={startSpin}
  >
    {spinning ? "Draaien…" : "Open kaart"}
  </button>
  <p class="-mt-2 text-center text-label-small text-on-surface-variant">
    Tikken, vasthouden of toetsenbord werkt ook.
  </p>
</div>
