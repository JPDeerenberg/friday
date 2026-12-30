/**
 * Blackjack stats and the local in-progress hand.
 *
 * The wallet itself is the shared season XP in `quests-store.ts`; this store
 * only keeps the table statistics (which sync via `casino.state`) and the
 * current hand. The active hand stays local: it belongs to this device/session
 * and must not be overwritten by sync halfway through a deal.
 */
import { writable } from "svelte/store";
import {
  restoreHand,
  type BlackjackHand,
  type HandResult,
} from "./blackjack.ts";
import type { CasinoBase, CasinoSegment } from "./casino-merge.ts";

const STATS_KEY = "friday_casino_v1";
const HAND_KEY = "friday_blackjack_hand_v1";
const OWN_KEY = "friday_casino_own_v1";
const BASE_KEY = "friday_casino_base_v1";

export interface CasinoStats {
  hands: number;
  wins: number;
  losses: number;
  pushes: number;
  blackjacks: number;
  /** Net XP over all settled hands (payout - stake). */
  net: number;
  bestWin: number;
  /** Positive = win streak, negative = loss streak, 0 = neutral. */
  streak: number;
  bestStreak: number;
}

export interface CasinoState {
  version: 1;
  stats: CasinoStats;
}

export function emptyCasinoStats(): CasinoStats {
  return {
    hands: 0,
    wins: 0,
    losses: 0,
    pushes: 0,
    blackjacks: 0,
    net: 0,
    bestWin: 0,
    streak: 0,
    bestStreak: 0,
  };
}

export function sanitizeCasinoStats(raw: unknown): CasinoStats {
  const base = emptyCasinoStats();
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  const count = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  const signed = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : 0;
  return {
    hands: count(r.hands),
    wins: count(r.wins),
    losses: count(r.losses),
    pushes: count(r.pushes),
    blackjacks: count(r.blackjacks),
    net: signed(r.net),
    bestWin: count(r.bestWin),
    streak: signed(r.streak),
    bestStreak: count(r.bestStreak),
  };
}

export function sanitizeCasinoState(raw: unknown): CasinoState {
  if (!raw || typeof raw !== "object")
    return { version: 1, stats: emptyCasinoStats() };
  const r = raw as Record<string, unknown>;
  return { version: 1, stats: sanitizeCasinoStats(r.stats) };
}

function load(): CasinoState {
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(STATS_KEY)
        : null;
    return sanitizeCasinoState(raw ? JSON.parse(raw) : null);
  } catch {
    return { version: 1, stats: emptyCasinoStats() };
  }
}

function loadHand(): BlackjackHand | null {
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(HAND_KEY)
        : null;
    const hand = raw ? restoreHand(JSON.parse(raw)) : null;
    return hand?.phase === "player" ? hand : null;
  } catch {
    return null;
  }
}

function lsGet(key: string): string | null {
  try {
    return typeof localStorage !== "undefined"
      ? localStorage.getItem(key)
      : null;
  } catch {
    return null;
  }
}

function lsSet(key: string, value: unknown): void {
  try {
    if (typeof localStorage !== "undefined")
      localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage full or blocked
  }
}

function loadOwn(): CasinoSegment {
  try {
    const raw = lsGet(OWN_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Record<string, unknown>;
      return {
        version: 1,
        device: typeof p.device === "string" ? p.device : "",
        lastHandAt:
          typeof p.lastHandAt === "number" && Number.isFinite(p.lastHandAt)
            ? p.lastHandAt
            : 0,
        ...sanitizeCasinoStats(p),
      };
    }
  } catch {
    // corrupt value: start empty
  }
  return { version: 1, device: "", lastHandAt: 0, ...emptyCasinoStats() };
}

function loadBase(): CasinoBase {
  try {
    const raw = lsGet(BASE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Record<string, unknown>;
      return { version: 1, stats: sanitizeCasinoStats(p.stats) };
    }
  } catch {
    // corrupt value: empty baseline
  }
  return { version: 1, stats: emptyCasinoStats() };
}

const initial = load();
let ownSegment: CasinoSegment = loadOwn();
let localBase: CasinoBase = loadBase();

// One-time migration baseline: pre-upgrade local stats become casino.base
// once, and new hands from here on go into this device's own segment.
if (lsGet(BASE_KEY) === null) {
  const hadOwn = lsGet(OWN_KEY) !== null;
  localBase = {
    version: 1,
    stats: hadOwn ? emptyCasinoStats() : { ...initial.stats },
  };
  lsSet(BASE_KEY, localBase);
}
if (lsGet(OWN_KEY) === null) {
  lsSet(OWN_KEY, ownSegment);
}

export const casino = writable<CasinoState>(initial);
casino.subscribe((state) => {
  try {
    localStorage.setItem(STATS_KEY, JSON.stringify(state));
  } catch {
    // storage full or blocked
  }
});

export const activeHand = writable<BlackjackHand | null>(loadHand());
activeHand.subscribe((hand) => {
  try {
    if (hand) localStorage.setItem(HAND_KEY, JSON.stringify(hand));
    else localStorage.removeItem(HAND_KEY);
  } catch {
    // storage full or blocked
  }
});

export function clearActiveHand(): void {
  activeHand.set(null);
}

function nextStats(
  prev: CasinoStats,
  result: HandResult,
  totalWager: number,
  payout: number,
): CasinoStats {
  const stats = { ...prev };
  const net = payout - totalWager;
  stats.hands += 1;
  if (result === "win") stats.wins += 1;
  else if (result === "blackjack") {
    stats.wins += 1;
    stats.blackjacks += 1;
  } else if (result === "lose") stats.losses += 1;
  else stats.pushes += 1;

  stats.net += net;
  if (net > stats.bestWin) stats.bestWin = net;
  if (result === "win" || result === "blackjack") {
    stats.streak = stats.streak < 0 ? 1 : stats.streak + 1;
    if (stats.streak > stats.bestStreak) stats.bestStreak = stats.streak;
  } else if (result === "lose") {
    stats.streak = stats.streak > 0 ? -1 : stats.streak - 1;
  }
  return stats;
}

/** Called once per settled hand, after the payout has been credited. */
export function recordHand(
  result: HandResult,
  totalWager: number,
  payout: number,
): void {
  const now = Date.now();
  casino.update((state) => ({
    ...state,
    stats: nextStats(state.stats, result, totalWager, payout),
  }));
  ownSegment = {
    ...ownSegment,
    ...nextStats(
      {
        hands: ownSegment.hands,
        wins: ownSegment.wins,
        losses: ownSegment.losses,
        pushes: ownSegment.pushes,
        blackjacks: ownSegment.blackjacks,
        net: ownSegment.net,
        bestWin: ownSegment.bestWin,
        streak: ownSegment.streak,
        bestStreak: ownSegment.bestStreak,
      },
      result,
      totalWager,
      payout,
    ),
    lastHandAt: now,
  };
  lsSet(OWN_KEY, ownSegment);
}

export function getCasinoOwnSegment(): CasinoSegment {
  return {
    ...ownSegment,
    version: 1,
  };
}

export function getCasinoBase(): CasinoBase {
  return {
    version: 1,
    stats: { ...localBase.stats },
  };
}

export function setCasinoBase(base: CasinoBase): void {
  localBase = { version: 1, stats: { ...base.stats } };
  lsSet(BASE_KEY, localBase);
}

/** Wipe-all hook: forget in-memory sync segments (storage keys are cleared separately). */
export function resetCasinoSyncMeta(): void {
  ownSegment = { version: 1, device: "", lastHandAt: 0, ...emptyCasinoStats() };
  localBase = { version: 1, stats: emptyCasinoStats() };
}
