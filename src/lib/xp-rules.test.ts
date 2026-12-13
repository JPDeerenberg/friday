import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DAILY_XP_CAP, WEEKLY_XP_CAP } from "./quests.ts";
import {
  canOpenStockPosition,
  canStake,
  clampMissionAward,
  clampStake,
  gameDailyXpCap,
  MAX_STAKE_CAP_XP,
  MAX_STAKE_FRACTION,
  maxStakeXp,
  remainingGameXpToday,
  withinGameDailyCap,
} from "./xp-rules.ts";

describe("mission caps reuse the quests.ts values", () => {
  it("daily 20 / weekly 45, same constants quests.ts enforces", () => {
    assert.equal(DAILY_XP_CAP, 20);
    assert.equal(WEEKLY_XP_CAP, 45);
  });

  it("clampMissionAward never exceeds the remaining day/week room", () => {
    assert.equal(clampMissionAward(15, 0, 0), 15);
    assert.equal(clampMissionAward(15, 18, 0), 2); // daily room left
    assert.equal(clampMissionAward(15, 0, 44), 1); // weekly room left
    assert.equal(clampMissionAward(15, 20, 45), 0);
    assert.equal(clampMissionAward(-3, 0, 0), 0);
    assert.equal(clampMissionAward(3.9, 0, 0), 3);
  });
});

describe("stake limits: max(stake) = min(balance * 20%, 50)", () => {
  it("matches the PLAN formula at the edges", () => {
    assert.equal(MAX_STAKE_FRACTION, 0.2);
    assert.equal(MAX_STAKE_CAP_XP, 50);
    assert.equal(maxStakeXp(0), 0);
    assert.equal(maxStakeXp(4), 0); // 20% of 4 floors to 0: cannot stake yet
    assert.equal(maxStakeXp(5), 1);
    assert.equal(maxStakeXp(100), 20);
    assert.equal(maxStakeXp(250), 50);
    assert.equal(maxStakeXp(10_000), 50); // absolute cap
    assert.equal(maxStakeXp(-50), 0);
    assert.equal(maxStakeXp(Number.NaN), 0);
  });

  it("canStake/clampStake enforce min 1 and the max", () => {
    assert.equal(canStake(100, 20), true);
    assert.equal(canStake(100, 21), false);
    assert.equal(canStake(100, 0), false);
    assert.equal(canStake(100, 2.5), false);
    assert.equal(canStake(4, 1), false);
    assert.equal(clampStake(100, 999), 20);
    assert.equal(clampStake(4, 1), 0);
    assert.equal(clampStake(100, -5), 0);
  });
});

describe("per-game daily caps", () => {
  it("has a cap for blackjack and a sane default for new games", () => {
    assert.ok(gameDailyXpCap("blackjack") > 0);
    assert.ok(gameDailyXpCap("some-future-game") > 0);
    assert.equal(
      remainingGameXpToday("blackjack", 0),
      gameDailyXpCap("blackjack"),
    );
    assert.equal(withinGameDailyCap("blackjack", 90, 10), true);
    assert.equal(
      withinGameDailyCap("blackjack", gameDailyXpCap("blackjack") - 5, 5),
      true,
    );
    assert.equal(
      withinGameDailyCap("blackjack", gameDailyXpCap("blackjack") - 5, 6),
      false,
    );
    assert.equal(remainingGameXpToday("blackjack", 10_000), 0);
  });
});

describe("stock position rules (PLAN 6.2 numbers)", () => {
  it("50% of wallet invested max, at most 5 positions, min size", () => {
    assert.equal(
      canOpenStockPosition({
        balance: 100,
        investedXp: 40,
        openPositions: 1,
        amountXp: 10,
      }),
      true,
    );
    // Would exceed 50% of wallet.
    assert.equal(
      canOpenStockPosition({
        balance: 100,
        investedXp: 40,
        openPositions: 1,
        amountXp: 11,
      }),
      false,
    );
    // Position limit.
    assert.equal(
      canOpenStockPosition({
        balance: 1000,
        investedXp: 0,
        openPositions: 5,
        amountXp: 10,
      }),
      false,
    );
    // Below minimum position size.
    assert.equal(
      canOpenStockPosition({
        balance: 1000,
        investedXp: 0,
        openPositions: 0,
        amountXp: 9,
      }),
      false,
    );
  });
});
