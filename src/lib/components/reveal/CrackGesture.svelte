<script lang="ts">
  /**
   * Phase-2 "crack" open gesture: press and hold while cracks spread across
   * the foil, until it gives way. Releasing early lets the cracks heal back
   * (progress decays), exactly like PackReveal's hold. Same contract as the
   * other gestures, including the tap/hold/keyboard fallback button.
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

  const profile = $derived(gestureProfile("crack", reducedMotion));
  const clampedTier = $derived(Math.max(0, Math.min(6, tier)));
  const fallbackMs = $derived(
    reducedMotion
      ? profile.durationMs
      : Math.max(450, Math.min(900, profile.durationMs)),
  );

  let progress = $state(0);
  let done = $state(false);
  let holding = $state(false);
  let loopRaf = 0;
  let tapRaf = 0;
  let holdRaf = 0;

  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  const crackAt = (threshold: number) =>
    reducedMotion ? 1 : clamp01((progress - threshold) / 0.18);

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
    holding = false;
    cancelAnimationFrame(loopRaf);
    cancelAnimationFrame(tapRaf);
    cancelAnimationFrame(holdRaf);
    progress = 1;
    onProgress?.(1);
    const impact = profile.haptics.find((b) => b.at === profile.durationMs);
    if (!reducedMotion && impact) buzz(impact.pattern);
    onDone?.();
  }

  /** Press-loop: fills while held, decays back when released. */
  function runLoop() {
    cancelAnimationFrame(loopRaf);
    let last = performance.now();
    const loop = (t: number) => {
      const dt = Math.min(0.05, (t - last) / 1000);
      last = t;
      if (holding) setP(progress + dt / (profile.durationMs / 1000));
      else setP(progress - dt / 1.2);
      if (progress >= 1) {
        finish();
        return;
      }
      if (holding || progress > 0) loopRaf = requestAnimationFrame(loop);
    };
    loopRaf = requestAnimationFrame(loop);
  }

  function pressStart(e: PointerEvent) {
    if (reducedMotion || disabled || done) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    holding = true;
    runLoop();
  }

  function pressEnd() {
    holding = false;
  }

  /** Fallback button: click/Enter animates to done; holding fills directly. */
  function animateToOne(ms: number) {
    cancelAnimationFrame(tapRaf);
    if (done || disabled) return;
    const from = progress;
    const t0 = performance.now();
    const step = (t: number) => {
      if (done) return;
      const k = Math.min(1, (t - t0) / ms);
      setP(from + (1 - from) * k);
      if (k < 1) tapRaf = requestAnimationFrame(step);
      else finish();
    };
    tapRaf = requestAnimationFrame(step);
  }

  function holdStart() {
    if (done || disabled || holdRaf) return;
    cancelAnimationFrame(tapRaf);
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
    cancelAnimationFrame(loopRaf);
    cancelAnimationFrame(tapRaf);
    cancelAnimationFrame(holdRaf);
  });
</script>

<div class="flex w-full flex-col items-center gap-4">
  <div
    role="presentation"
    aria-hidden="true"
    class="relative flex h-56 w-40 items-center justify-center overflow-hidden rounded-m3-xl border-2 bg-[var(--m3-primary-container)] select-none"
    style="border-color: color-mix(in oklch, var(--m3-primary) {35 +
      clampedTier * 10}%, transparent); touch-action: none"
    onpointerdown={pressStart}
    onpointerup={pressEnd}
    onpointercancel={pressEnd}
    onpointerleave={pressEnd}
  >
    <svg
      class="absolute inset-0 h-full w-full"
      viewBox="0 0 160 224"
      fill="none"
    >
      <path
        d="M80 10 L70 55 L88 95 L66 140 L82 185 L76 214"
        stroke="var(--m3-primary)"
        stroke-width="3"
        stroke-linecap="round"
        opacity={crackAt(0.2)}
      />
      <path
        d="M70 55 L30 80 L18 120"
        stroke="var(--m3-primary)"
        stroke-width="2"
        stroke-linecap="round"
        opacity={crackAt(0.45)}
      />
      <path
        d="M88 95 L125 115 L142 100"
        stroke="var(--m3-primary)"
        stroke-width="2"
        stroke-linecap="round"
        opacity={crackAt(0.45)}
      />
      <path
        d="M66 140 L35 165 L22 200"
        stroke="var(--m3-primary)"
        stroke-width="2"
        stroke-linecap="round"
        opacity={crackAt(0.7)}
      />
      <path
        d="M82 185 L120 200 L138 215"
        stroke="var(--m3-primary)"
        stroke-width="2"
        stroke-linecap="round"
        opacity={crackAt(0.7)}
      />
    </svg>
    <span class="px-4 text-center text-label-large text-on-primary-container">
      {holding ? "Blijf drukken…" : "Houd vast"}
    </span>
  </div>

  <p class="text-center text-body-small text-on-surface-variant" role="status">
    {#if reducedMotion}
      Barsten is uit door minder beweging. Gebruik de knop hieronder.
    {:else}
      Houd de kaart ingedrukt tot hij barst.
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
    aria-label="Open kaart zonder vasthouden: tik op de knop of gebruik Enter"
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
