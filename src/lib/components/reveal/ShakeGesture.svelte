<script lang="ts">
  /**
   * Phase-2 "shake" open gesture: shake the phone to charge the card.
   *
   * Contract (shared by all reveal gestures): the parent passes
   * `onProgress(0..1)` / `onDone()`, `reducedMotion`, `tier` (0–6, cosmetic
   * only) and `disabled`. `onDone` fires exactly once; remount (`{#key}`)
   * to replay. The sensor is never the only path — the fallback button below
   * always works by tap, hold, or keyboard (Enter/Space).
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
    /** Rarity tier 0–6. Colour/scale only — never affects the outcome. */
    tier?: number;
    disabled?: boolean;
  } = $props();

  const profile = $derived(gestureProfile("shake", reducedMotion));
  const clampedTier = $derived(Math.max(0, Math.min(6, tier)));
  const fallbackMs = $derived(
    reducedMotion
      ? profile.durationMs
      : Math.max(450, Math.min(900, profile.durationMs)),
  );

  let progress = $state(0);
  let done = $state(false);
  let offset = $state(0);
  let sensorActive = $state(false);
  let listening = false;
  let destroyed = false;
  let lastMag: number | null = null;
  let raf = 0;
  let holdRaf = 0;
  let offsetTimer = 0;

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
    stopSensor();
    progress = 1;
    onProgress?.(1);
    const impact = profile.haptics.find((b) => b.at === profile.durationMs);
    if (!reducedMotion && impact) buzz(impact.pattern);
    onDone?.();
  }

  /** Animated tap/auto completion used by the fallback button. */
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

  // ------------------------------------------------------------- sensor
  function onMotion(e: DeviceMotionEvent) {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x === null || a.y === null || a.z === null || done || destroyed)
      return;
    const mag = Math.hypot(a.x, a.y, a.z);
    if (lastMag !== null) {
      const delta = Math.abs(mag - lastMag);
      if (delta > 6) {
        setP(progress + Math.min(0.22, delta / 70));
        if (!reducedMotion) {
          offset = (offset === 0 ? 1 : -1) * Math.min(12, delta / 3);
          window.clearTimeout(offsetTimer);
          offsetTimer = window.setTimeout(() => (offset = 0), 90);
        }
        if (progress >= 1) finish();
      }
    }
    lastMag = lastMag === null ? mag : lastMag * 0.7 + mag * 0.3;
  }

  function stopSensor() {
    if (!listening || typeof window === "undefined") return;
    window.removeEventListener("devicemotion", onMotion);
    listening = false;
    sensorActive = false;
    lastMag = null;
  }

  /** iOS needs a user-gesture permission request; every step is guarded. */
  async function enableSensor() {
    if (reducedMotion || disabled || done || listening) return;
    if (typeof window === "undefined" || !("DeviceMotionEvent" in window))
      return;
    try {
      const DM = window.DeviceMotionEvent as typeof DeviceMotionEvent & {
        requestPermission?: () => Promise<string>;
      };
      if (typeof DM.requestPermission === "function") {
        const answer = await DM.requestPermission();
        // Destroyed while the permission prompt was up (remount/navigate):
        // never attach a listener the unmounted component cannot remove.
        if (destroyed || answer !== "granted") return;
      }
      if (destroyed) return;
      window.addEventListener("devicemotion", onMotion);
      listening = true;
      sensorActive = true;
    } catch {
      /* sensor unavailable/denied: the fallback button below still works */
    }
  }

  onDestroy(() => {
    destroyed = true;
    cancelAnimationFrame(raf);
    cancelAnimationFrame(holdRaf);
    window.clearTimeout(offsetTimer);
    stopSensor();
  });
</script>

<div class="flex w-full flex-col items-center gap-4">
  <div
    role="presentation"
    aria-hidden="true"
    class="flex h-56 w-40 items-center justify-center rounded-m3-xl border-2 bg-[var(--m3-primary-container)] text-on-primary-container select-none"
    style="border-color: color-mix(in oklch, var(--m3-primary) {35 +
      clampedTier *
        10}%, transparent); touch-action: none; transform: translateX({offset}px) rotate({offset /
      5}deg)"
    onpointerdown={enableSensor}
  >
    <span class="px-4 text-center text-label-large">
      {profile.mode === "shake" && reducedMotion
        ? "Kaart"
        : sensorActive
          ? "Blijf schudden…"
          : "Tik hier en schud"}
    </span>
  </div>

  <p class="text-center text-body-small text-on-surface-variant" role="status">
    {#if reducedMotion}
      Schudden is uit door minder beweging. Gebruik de knop hieronder.
    {:else if sensorActive}
      Schud je telefoon heen en weer om de kaart te openen.
    {:else}
      Schud je telefoon, of open de kaart met onderstaande knop.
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
    aria-label="Open kaart zonder schudden: tik, houd vast of gebruik Enter"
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
