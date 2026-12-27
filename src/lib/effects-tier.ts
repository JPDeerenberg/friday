/**
 * Shared effects tier for the heavy visual layers (pack reveal, grade cards,
 * Blackjack, Wrapped, dashboard hero).
 *
 * `auto` is the default and resolves to `full`, so nothing changes visually.
 * It only becomes `lite` after the particle engines report real dropped frames
 * (`markEffectsJanky`), and it becomes `off` when the OS asks for reduced
 * motion. Components read `$effectsTier` and skip glow/blur/blend layers when
 * it is not `full`.
 *
 * Future hook for the "Minder effecten" switch (B4): call
 * `setEffectsPreference("lite")` / `"off"` / `"auto"` from Settings. The value
 * is persisted under `friday_effects_tier`, and a root class
 * (`effects-lite` / `effects-off` / `effects-full`) is kept in sync so plain
 * CSS in `app.css` can react without importing this module. On boot the
 * preference is read back from localStorage first, then from those root
 * classes (useful for server/early-boot markup).
 *
 * The `?perf=1` frame recorder is dev-only (`import.meta.env.DEV`) and logs
 * p50/p95/max frame time plus long tasks to the existing logger. It never
 * ships a UI; see `fixes/speed/animations.md` for the device procedure.
 */
import { derived, get, writable, type Readable } from "svelte/store";
import { logInfo } from "./logger.ts";

export type EffectsPreference = "auto" | "full" | "lite" | "off";
/** What the components actually render. */
export type EffectsTier = "full" | "lite" | "off";

export const EFFECTS_STORAGE_KEY = "friday_effects_tier";
const ROOT_CLASSES: Record<EffectsTier, string> = {
  full: "effects-full",
  lite: "effects-lite",
  off: "effects-off",
};

function readRootPreference(): EffectsPreference | null {
  if (typeof document === "undefined") return null;
  const root = document.documentElement.classList;
  if (root.contains("effects-off")) return "off";
  if (root.contains("effects-lite")) return "lite";
  if (root.contains("effects-full")) return "full";
  return null;
}

function readStoredPreference(): EffectsPreference | null {
  try {
    const raw = localStorage.getItem(EFFECTS_STORAGE_KEY);
    if (raw === "auto" || raw === "full" || raw === "lite" || raw === "off")
      return raw;
  } catch {
    /* storage blocked: the root class or auto wins */
  }
  return null;
}

function initialPreference(): EffectsPreference {
  return readStoredPreference() ?? readRootPreference() ?? "auto";
}

/** Set by the future Settings switch; persisted for the next boot. */
const preference = writable<EffectsPreference>(initialPreference());
/** OS reduced-motion; `off` wins over every preference. */
const systemReduced = writable(false);
/**
 * Session flag set by `markEffectsJanky()` when the FxEngine watchdog actually
 * measured slow frames. Keeping it in memory means a bad first minute on a
 * slow phone does not permanently downgrade the app.
 */
const autoLite = writable(false);

export const effectsPreference: Readable<EffectsPreference> = {
  subscribe: preference.subscribe,
};

/** Resolved tier the components render. */
export const effectsTier: Readable<EffectsTier> = derived(
  [preference, systemReduced, autoLite],
  ([$preference, $reduced, $autoLite]): EffectsTier => {
    if ($reduced) return "off";
    if ($preference === "auto") return $autoLite ? "lite" : "full";
    return $preference;
  },
);

/** Persist + apply a preference (future "Minder effecten" hook). */
export function setEffectsPreference(next: EffectsPreference): void {
  preference.set(next);
  try {
    localStorage.setItem(EFFECTS_STORAGE_KEY, next);
  } catch {
    /* private mode: apply for this session only */
  }
}

/**
 * The particle engines call this when their own FPS watchdog sheds quality.
 * Only `auto` follows along; an explicit full/lite/off choice is respected.
 */
export function markEffectsJanky(): void {
  if (get(preference) !== "auto") return;
  autoLite.set(true);
}

/** Forget the measured-jank downgrade (tests / "probeer opnieuw"). */
export function resetAutoLite(): void {
  autoLite.set(false);
}

export function currentEffectsTier(): EffectsTier {
  return get(effectsTier);
}

function applyRootClass(tier: EffectsTier): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement.classList;
  for (const name of Object.values(ROOT_CLASSES)) {
    if (root.contains(name)) root.remove(name);
  }
  root.add(ROOT_CLASSES[tier]);
}

let started = false;

export function initEffectsTier(): void {
  if (started || typeof window === "undefined") return;
  started = true;

  const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  systemReduced.set(mq?.matches === true);
  mq?.addEventListener?.("change", (event) => {
    systemReduced.set(event.matches);
  });

  effectsTier.subscribe(applyRootClass);
  maybeStartPerfRecorder();
}

// Dev-only frame recorder (?perf=1). isDev must be declared BEFORE the
// initEffectsTier() call below: maybeStartPerfRecorder reads it, and a const
// used before its declaration throws a TDZ ReferenceError at module init
// (broke `pnpm dev` entirely; prod bundling happened to reorder it).
const isDev =
  (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV === true;

if (typeof window !== "undefined") initEffectsTier();

interface PerfWindow {
  frames: number[];
  longTasks: number;
  longestTask: number;
  startedAt: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[i];
}

function startPerfRecorder(): void {
  if (typeof window === "undefined") return;
  const sample: PerfWindow = {
    frames: [],
    longTasks: 0,
    longestTask: 0,
    startedAt: performance.now(),
  };
  let lastFrame = 0;
  let raf = 0;
  let longTaskObserver: PerformanceObserver | null = null;

  const report = (label = "perf") => {
    if (sample.frames.length === 0) return;
    const sorted = [...sample.frames].sort((a, b) => a - b);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const max = sorted[sorted.length - 1];
    logInfo(
      "perf",
      `${label} frames=${sorted.length} p50=${p50.toFixed(1)}ms p95=${p95.toFixed(
        1,
      )}ms max=${max.toFixed(1)}ms longTasks=${sample.longTasks} longest=${
        sample.longestTask > 0 ? `${sample.longestTask.toFixed(0)}ms` : "-"
      }`,
    );
    sample.frames = [];
    sample.longTasks = 0;
    sample.longestTask = 0;
    sample.startedAt = performance.now();
  };

  const tick = (now: number) => {
    if (lastFrame > 0) {
      sample.frames.push(now - lastFrame);
      // ~6 s at 60 Hz; a bounded buffer keeps the recorder allocation-free.
      if (sample.frames.length > 400) sample.frames.shift();
    }
    lastFrame = now;
    if (now - sample.startedAt > 5000) report();
    raf = requestAnimationFrame(tick);
  };

  try {
    longTaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        sample.longTasks++;
        sample.longestTask = Math.max(sample.longestTask, entry.duration);
      }
    });
    longTaskObserver.observe({ entryTypes: ["longtask"] });
  } catch {
    /* longtask is Chromium-only; frame times still work */
  }

  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      report("perf-hidden");
      cancelAnimationFrame(raf);
      raf = 0;
    } else if (!raf) {
      lastFrame = 0;
      raf = requestAnimationFrame(tick);
    }
  };

  document.addEventListener("visibilitychange", onVisibility);
  raf = requestAnimationFrame(tick);
  logInfo(
    "perf",
    "recorder aan (?perf=1): p50/p95/max every ~5 s, long tasks via PerformanceObserver",
  );

  // Manual flow marks from the console:
  //   __fridayPerf.mark() before a reveal, __fridayPerf.report("pack") after.
  (
    window as Window & {
      __fridayPerf?: { report: (label?: string) => void; reset: () => void };
    }
  ).__fridayPerf = {
    report,
    reset: () => {
      sample.frames = [];
      sample.longTasks = 0;
      sample.longestTask = 0;
      sample.startedAt = performance.now();
    },
  };

  window.addEventListener(
    "pagehide",
    () => {
      report("perf-pagehide");
      longTaskObserver?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    },
    { once: true },
  );
}

function maybeStartPerfRecorder(): void {
  if (!isDev || typeof window === "undefined") return;
  try {
    if (new URLSearchParams(window.location.search).get("perf") === "1")
      startPerfRecorder();
  } catch {
    /* no URL API: skip */
  }
}
