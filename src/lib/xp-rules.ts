/**
 * Central XP economy rules (PLAN 1.4): mission caps, stake limits, per-game
 * daily caps, minimum play times/cooldowns and the stock-market limits.
 * Pure constants + pure helpers; callers enforce (e.g. check before appending
 * a ledger entry via `xp-ledger.ts`).
 *
 * Source of truth for the mission caps stays `quests.ts` for now — this
 * module re-uses `DAILY_XP_CAP` / `WEEKLY_XP_CAP` instead of restating them.
 * Wave 2 should flip the direction (define the caps here, re-export from
 * `quests.ts` for compatibility) once `quests.ts` imports `xp-ledger.ts`.
 *
 * Deliberately absent: any cap on card XP. A good grade is always worth the
 * same (existing `quests.ts` design note), so there is no card cap constant.
 */
import { DAILY_XP_CAP, WEEKLY_XP_CAP } from "./quests.ts";

export { DAILY_XP_CAP, WEEKLY_XP_CAP };

/** Mission XP cap per day (only mission kind counts against it). */
export const MISSION_DAILY_XP_CAP = DAILY_XP_CAP;
/** Mission XP cap per week (only mission kind counts against it). */
export const MISSION_WEEKLY_XP_CAP = WEEKLY_XP_CAP;

const nonNegInt = (v: number): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;

// ------------------------------------------------------------------ missions

export interface MissionXpRoom {
  day: number;
  week: number;
}

/** Mission XP still available today/this week given what was already awarded. */
export function missionXpRoom(
  earnedTodayXp: number,
  earnedThisWeekXp: number,
): MissionXpRoom {
  return {
    day: Math.max(0, MISSION_DAILY_XP_CAP - nonNegInt(earnedTodayXp)),
    week: Math.max(0, MISSION_WEEKLY_XP_CAP - nonNegInt(earnedThisWeekXp)),
  };
}

/** Clamp a mission award to the remaining daily and weekly room (never < 0). */
export function clampMissionAward(
  requestedXp: number,
  earnedTodayXp: number,
  earnedThisWeekXp: number,
): number {
  const room = missionXpRoom(earnedTodayXp, earnedThisWeekXp);
  return Math.min(nonNegInt(requestedXp), room.day, room.week);
}

// -------------------------------------------------------------------- stakes

/** Maximum stake as a fraction of the current wallet (20%). */
export const MAX_STAKE_FRACTION = 0.2;
/** Absolute maximum stake per hand, XP (50), however rich the wallet gets. */
export const MAX_STAKE_CAP_XP = 50;
/** Minimum stake, XP. Below `maxStakeXp(balance` a balance simply cannot play. */
export const MIN_STAKE_XP = 1;

/** Highest stake the wallet may place: `floor(min(balance * 20%, 50))`. */
export function maxStakeXp(balance: number): number {
  const b = nonNegInt(balance);
  return Math.floor(Math.min(b * MAX_STAKE_FRACTION, MAX_STAKE_CAP_XP));
}

/** True when `stake` is an integer stake the wallet is allowed to place. */
export function canStake(balance: number, stake: number): boolean {
  return (
    Number.isInteger(stake) &&
    stake >= MIN_STAKE_XP &&
    stake <= maxStakeXp(balance)
  );
}

/** Clamp a desired stake into the allowed range (0 = cannot play at all). */
export function clampStake(balance: number, desiredStake: number): number {
  return Math.min(nonNegInt(desiredStake), maxStakeXp(balance));
}

// --------------------------------------------------------------------- games

/**
 * Per-game daily XP caps (net credited XP per game per trusted day).
 * Tuneable economy knobs for wave 2 / the human — blackjack's 100 allows a
 * couple of capped-stake wins a day without infinite grinding.
 */
export const GAME_DAILY_XP_CAPS: Readonly<Record<string, number>> = {
  blackjack: 100,
};

/** Fallback daily cap for games without a specific entry. */
export const DEFAULT_GAME_DAILY_XP_CAP = 50;

export function gameDailyXpCap(gameId: string): number {
  return GAME_DAILY_XP_CAPS[gameId] ?? DEFAULT_GAME_DAILY_XP_CAP;
}

/** Daily XP still available for a game. */
export function remainingGameXpToday(
  gameId: string,
  earnedTodayXp: number,
): number {
  return Math.max(0, gameDailyXpCap(gameId) - nonNegInt(earnedTodayXp));
}

/** True when crediting another `gainXp` stays within the game's daily cap. */
export function withinGameDailyCap(
  gameId: string,
  earnedTodayXp: number,
  gainXp: number,
): boolean {
  return nonNegInt(earnedTodayXp) + nonNegInt(gainXp) <= gameDailyXpCap(gameId);
}

/**
 * Minimum meaningful play time per game before XP can be credited (ms).
 * Zero for blackjack today (a hand is inherently timed); the seam exists so
 * Phase 5 games can require e.g. 30 s of play before a reward counts.
 */
export const GAME_MIN_PLAY_MS: Readonly<Record<string, number>> = {
  blackjack: 0,
};
export const DEFAULT_GAME_MIN_PLAY_MS = 0;
export const minPlayMsFor = (gameId: string): number =>
  GAME_MIN_PLAY_MS[gameId] ?? DEFAULT_GAME_MIN_PLAY_MS;

/** Per-game cooldown between credited plays (ms). Zero = no cooldown today. */
export const GAME_COOLDOWN_MS: Readonly<Record<string, number>> = {
  blackjack: 0,
};
export const DEFAULT_GAME_COOLDOWN_MS = 0;
export const cooldownMsFor = (gameId: string): number =>
  GAME_COOLDOWN_MS[gameId] ?? DEFAULT_GAME_COOLDOWN_MS;

// -------------------------------------------------------------------- stocks

/** At most this fraction of the wallet may be invested in stocks (50%). */
export const MAX_STOCK_WALLET_FRACTION = 0.5;
/** At most this many open stock positions at once. */
export const MAX_STOCK_POSITIONS = 5;
/** Minimum XP per stock position (proposal; Phase 6 may tune). */
export const MIN_STOCK_POSITION_XP = 10;

/** Most XP that may be invested (already-invested + new) for a wallet. */
export function maxStockInvestedXp(balance: number): number {
  return Math.floor(nonNegInt(balance) * MAX_STOCK_WALLET_FRACTION);
}

export interface StockPositionRequest {
  balance: number;
  investedXp: number;
  openPositions: number;
  amountXp: number;
}

/** True when opening a stock position of `amountXp` obeys all Phase 6 limits. */
export function canOpenStockPosition(request: StockPositionRequest): boolean {
  const amount = request.amountXp;
  if (!Number.isInteger(amount) || amount < MIN_STOCK_POSITION_XP) return false;
  if (
    !Number.isInteger(request.openPositions) ||
    request.openPositions < 0 ||
    request.openPositions >= MAX_STOCK_POSITIONS
  )
    return false;
  const invested = nonNegInt(request.investedXp);
  return invested + amount <= maxStockInvestedXp(request.balance);
}
