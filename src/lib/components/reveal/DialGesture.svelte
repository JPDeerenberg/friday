<script lang="ts">
  /**
   * Phase-2 "dial" open gesture: drag around the dial (≈270°) to open.
   * Same contract as ShakeGesture — progress/done callbacks, reduced-motion
   * prop, tier is cosmetic, and a tap/hold/keyboard fallback button that
   * never depends on the drag working.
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

  const profile = $derived(gestureProfile("dial", reducedMotion));
  const clampedTier = $derived(Math.max(0, Math.min(6, tier)));
  const fallbackMs = $derived(
    reducedMotion
      ? profile.durationMs
      : Math.max(450, Math.min(900, profile.durationMs)),
  );
  const FULL_TURN = Math.PI * 1.5; // 270°
  const TICKS = [0, 1, 2, 3, 4, 5, 6, 7];

  let progress = $state(0);
  let done = $state(false);
  let dragging = $state(false);
  let lastAngle: number | null = null;
  let accum = 0;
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
    progress = 1;
    onProgress?.(1);
    const impact = profile.haptics.find((b) => b.at === profile.durationMs);
    if (!reducedMotion && impact) buzz(impact.pattern);
    onDone?.();
  }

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

  // ------------------------------------------------------------- dial drag
  function angleOf(e: PointerEvent, el: HTMLElement): number {
    const r = el.getBoundingClientRect();
    return Math.atan2(
      e.clientY - (r.top + r.height / 2),
      e.clientX - (r.left + r.width / 2),
    );
  }

  function dialDown(e: PointerEvent) {
    if (reducedMotion || disabled || done) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    dragging = true;
    lastAngle = angleOf(e, e.currentTarget as HTMLElement);
  }

  function dialMove(e: PointerEvent) {
    if (!dragging || lastAngle === null || done) return;
    const angle = angleOf(e, e.currentTarget as HTMLElement);
    let delta = angle - lastAngle;
    if (delta > Math.PI) delta -= Math.PI * 2;
    if (delta < -Math.PI) delta += Math.PI * 2;
    lastAngle = angle;
    accum = Math.max(-FULL_TURN, Math.min(FULL_TURN, accum + delta));
    setP(Math.abs(accum) / FULL_TURN);
    if (progress >= 1) finish();
  }

  function dialUp() {
    dragging = false;
    lastAngle = null;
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
    class="relative flex h-48 w-48 items-center justify-center rounded-full border-2 bg-[var(--m3-primary-container)] select-none"
    style="border-color: color-mix(in oklch, var(--m3-primary) {35 +
      clampedTier * 10}%, transparent); touch-action: none"
    onpointerdown={dialDown}
    onpointermove={dialMove}
    onpointerup={dialUp}
    onpointercancel={dialUp}
  >
    {#each TICKS as i (i)}
      <span
        class="absolute top-1/2 left-1/2 h-2 w-2 rounded-full bg-[var(--m3-primary)]"
        style="transform: rotate({i *
          45}deg) translateY(-86px) translateX(-50%)"
      ></span>
    {/each}
    <div
      class="flex h-32 w-32 items-center justify-center rounded-full border border-[var(--m3-primary)] bg-[var(--color-surface-900)]"
      style="transform: rotate({reducedMotion ? 0 : progress * 270}deg)"
    >
      <span class="h-3 w-3 -translate-y-10 rounded-full bg-[var(--m3-primary)]"
      ></span>
    </div>
  </div>

  <p class="text-center text-body-small text-on-surface-variant" role="status">
    {#if reducedMotion}
      Draaien is uit door minder beweging. Gebruik de knop hieronder.
    {:else}
      Draai aan de knop om de kaart te openen.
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
    aria-label="Open kaart zonder draaien: tik, houd vast of gebruik Enter"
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
