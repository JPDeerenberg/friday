import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  mulberry32,
  hashSeed,
  intInRange,
  shuffle,
  awardGameXp,
  diminishedXp,
  dailyCapFor,
  dailyCapRemaining,
} from "./shared.ts";
import {
  answerRekenQuestion,
  clampRekenScore,
  createRekenState,
  finishReken,
  isPlausibleRekenScore,
  maxPlausibleScore,
  nextRekenQuestion,
  pointsForCorrect,
  rekenDailySeed,
  rekenElapsedMs,
  rekenLevelForCorrect,
  rekenQuestionForIndex,
  rekenRawXp,
  type RekenState,
} from "./reken.ts";

describe("seeded PRNG (shared)", () => {
  it("mulberry32 is deterministic and stays in [0,1)", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const seqA = Array.from({ length: 20 }, () => a());
    const seqB = Array.from({ length: 20 }, () => b());
    assert.deepEqual(seqA, seqB);
    for (const v of seqA) assert.ok(v >= 0 && v < 1);
    const c = mulberry32(43);
    const seqC = Array.from({ length: 20 }, () => c());
    assert.notDeepEqual(seqA, seqC);
  });

  it("hashSeed is stable and seed-like", () => {
    assert.equal(hashSeed("2026-12-13"), hashSeed("2026-12-13"));
    assert.notEqual(hashSeed("2026-12-13"), hashSeed("2026-12-14"));
    const h = hashSeed("friday");
    assert.ok(Number.isInteger(h) && h >= 0 && h < 2 ** 32);
  });

  it("intInRange respects bounds, shuffle copies and permutes", () => {
    const rng = mulberry32(7);
    for (let i = 0; i < 200; i++) {
      const v = intInRange(rng, 3, 9);
      assert.ok(Number.isInteger(v) && v >= 3 && v <= 9);
    }
    assert.equal(
      intInRange(() => 0, 4, 4),
      4,
    );
    const input = [1, 2, 3, 4, 5];
    const out = shuffle(mulberry32(1), input);
    assert.deepEqual(input, [1, 2, 3, 4, 5]);
    assert.deepEqual(
      [...out].sort((x, y) => x - y),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(shuffle(mulberry32(1), input), out);
  });
});

describe("daily XP caps and diminishing returns (shared)", () => {
  it("caps: reken 30, memory 20; remaining clamps at zero", () => {
    assert.equal(dailyCapFor("reken"), 30);
    assert.equal(dailyCapFor("memory"), 20);
    assert.equal(dailyCapRemaining("reken", 0), 30);
    assert.equal(dailyCapRemaining("reken", 12), 18);
    assert.equal(dailyCapRemaining("memory", 99), 0);
    assert.equal(dailyCapRemaining("memory", -5), 20);
  });

  it("first half of the cap pays 100%, the rest 50%, hard-capped overall", () => {
    // reken cap 30, half = 15
    assert.equal(diminishedXp("reken", 10, 0), 10); // all in the full-rate zone
    assert.equal(diminishedXp("reken", 30, 0), 22); // 15 + floor(15/2)
    assert.equal(diminishedXp("reken", 30, 15), 15); // all at half rate, reaches cap
    assert.equal(diminishedXp("reken", 30, 20), 10); // clamped to remaining room
    assert.equal(diminishedXp("reken", 30, 30), 0); // cap already reached
    assert.equal(diminishedXp("reken", 30, 45), 0);
    // memory cap 20, half = 10
    assert.equal(diminishedXp("memory", 18, 0), 14); // 10 + floor(8/2)
    assert.equal(diminishedXp("memory", 18, 10), 9); // 50% zone
    assert.equal(diminishedXp("memory", 5, 18), 2); // 2 remaining room wins over floor(5/2)=2
  });

  it("awardGameXp reports raw/capped/remainder and sanitises junk", () => {
    const award = awardGameXp("reken", 30, 0);
    assert.deepEqual(
      {
        awarded: award.awarded,
        rawXp: award.rawXp,
        cap: award.cap,
        remainingBefore: award.remainingBefore,
        capped: award.capped,
      },
      { awarded: 22, rawXp: 30, cap: 30, remainingBefore: 30, capped: true },
    );
    assert.equal(awardGameXp("memory", 4, 0).capped, false);
    assert.equal(diminishedXp("reken", -10, 0), 0);
    assert.equal(diminishedXp("reken", Number.NaN, 0), 0);
    assert.equal(diminishedXp("reken", 7.9, 0), 7);
  });
});

describe("rekenDailySeed", () => {
  it("same date → same seed, different date → different seed", () => {
    assert.equal(rekenDailySeed("2026-12-13"), rekenDailySeed("2026-12-13"));
    assert.notEqual(rekenDailySeed("2026-12-13"), rekenDailySeed("2026-12-14"));
  });

  it("rejects malformed date keys", () => {
    assert.throws(() => rekenDailySeed("13-12-2026"));
    assert.throws(() => rekenDailySeed("2026/12/13"));
    assert.throws(() => rekenDailySeed(""));
  });
});

describe("question generation", () => {
  it("answers are correct, integer and non-negative at every level", () => {
    for (let level = 1; level <= 6; level++) {
      for (let seed = 0; seed < 40; seed++) {
        const rng = mulberry32(seed * 31 + level);
        for (let i = 0; i < 12; i++) {
          const q = nextRekenQuestion(rng, level, i);
          assert.equal(q.level, level);
          assert.equal(q.index, i);
          assert.ok(Number.isInteger(q.answer) && q.answer >= 0, q.text);
          assert.equal(q.text, `${q.a} ${q.op} ${q.b}`);
          if (q.op === "+") assert.equal(q.answer, q.a + q.b);
          if (q.op === "-") {
            assert.equal(q.answer, q.a - q.b);
            assert.ok(q.a >= q.b);
          }
          if (q.op === "×") assert.equal(q.answer, q.a * q.b);
          if (q.op === "÷") {
            assert.equal(q.a, q.b * q.answer);
            assert.ok(q.answer >= 2);
          }
        }
      }
    }
  });

  it("level 1 has no multiplication/division; stub RNGs terminate deterministically", () => {
    const rng = mulberry32(99);
    for (let i = 0; i < 50; i++) {
      const q = nextRekenQuestion(rng, 1, i);
      assert.ok(q.op === "+" || q.op === "-");
    }
    const a = nextRekenQuestion(() => 0.42, 3, 0);
    const b = nextRekenQuestion(() => 0.42, 3, 0);
    assert.deepEqual(a, b);
    const c = nextRekenQuestion(() => 0.42, 6, 0);
    assert.ok(Number.isInteger(c.answer));
  });

  it("seeded questions replay identically and differ across seeds", () => {
    const seq = (seed: number) =>
      Array.from({ length: 6 }, (_, i) => rekenQuestionForIndex(seed, i, 2));
    assert.deepEqual(seq(123), seq(123));
    assert.notDeepEqual(seq(123), seq(124));
  });
});

describe("difficulty ramp and scoring", () => {
  it("level = 1 + floor(correct/8), capped at 6", () => {
    assert.equal(rekenLevelForCorrect(0), 1);
    assert.equal(rekenLevelForCorrect(7), 1);
    assert.equal(rekenLevelForCorrect(8), 2);
    assert.equal(rekenLevelForCorrect(15), 2);
    assert.equal(rekenLevelForCorrect(16), 3);
    assert.equal(rekenLevelForCorrect(40), 6);
    assert.equal(rekenLevelForCorrect(10_000), 6);
    assert.equal(rekenLevelForCorrect(-3), 1);
  });

  it("points = 10 + (level-1)*5 + min(streakBefore,10)", () => {
    assert.equal(pointsForCorrect(1, 0), 10);
    assert.equal(pointsForCorrect(1, 3), 13);
    assert.equal(pointsForCorrect(1, 50), 20);
    assert.equal(pointsForCorrect(2, 8), 23);
    assert.equal(pointsForCorrect(6, 99), 45);
  });
});

describe("reducer flow", () => {
  it("correct answers score, extend streaks and ramp the level", () => {
    let s = createRekenState(5, 1000);
    const first = s.current;
    s = answerRekenQuestion(s, first.answer, 2000);
    assert.equal(s.score, 10);
    assert.equal(s.streak, 1);
    assert.equal(s.correct, 1);
    assert.equal(s.questionIndex, 1);

    // Answer correctly until level 2 unlocks (8 correct in total).
    while (s.correct < 8) s = answerRekenQuestion(s, s.current.answer, 3000);
    assert.equal(s.level, 2);
    assert.equal(s.current.level, 2);
    assert.equal(s.streak, 8);
    assert.equal(s.bestStreak, 8);
    // 8 correct at level 1: bases 10*8 + streak bonuses 0+1+...+7 = 80+28.
    assert.equal(s.score, 108);
  });

  it("wrong answers reset the streak without deducting points", () => {
    let s = createRekenState(5, 0);
    s = answerRekenQuestion(s, s.current.answer, 100);
    const score = s.score;
    s = answerRekenQuestion(s, s.current.answer + 1, 200);
    assert.equal(s.score, score);
    assert.equal(s.streak, 0);
    assert.equal(s.wrong, 1);
    assert.equal(s.bestStreak, 1);
  });

  it("finish freezes elapsed time and blocks further answers", () => {
    let s = createRekenState(5, 1000);
    s = answerRekenQuestion(s, s.current.answer, 2500);
    assert.equal(rekenElapsedMs(s, 4000), 3000);
    const finished = finishReken(s, 5000);
    assert.equal(finished.finishedAtMs, 5000);
    assert.equal(rekenElapsedMs(finished, 999_999), 4000);
    assert.equal(
      answerRekenQuestion(finished, finished.current.answer, 6000),
      finished,
    );
    assert.equal(finishReken(finished, 7000), finished);
    // Clock regression clamps to the start, never negative.
    assert.equal(rekenElapsedMs(createRekenState(1, 5000), 1000), 0);
  });

  it("is pure: answering never mutates the previous state", () => {
    const s = createRekenState(77, 0);
    const snapshot = structuredClone(s);
    answerRekenQuestion(s, s.current.answer, 10);
    assert.deepEqual(s, snapshot);
  });

  it("same seed + same answers replay to the same session", () => {
    const play = (seed: number): RekenState => {
      let s = createRekenState(seed, 0);
      for (let i = 0; i < 12; i++) {
        s = answerRekenQuestion(s, s.current.answer, (i + 1) * 1000);
      }
      return finishReken(s, 12_000);
    };
    assert.deepEqual(play(9), play(9));
    assert.notDeepEqual(play(9).current, play(10).current);
  });
});

describe("plausibility bound and raw XP", () => {
  it("max score assumes at most one correct answer per second", () => {
    assert.equal(maxPlausibleScore(0), 0);
    assert.equal(maxPlausibleScore(999), 0);
    assert.equal(maxPlausibleScore(1000), 10);
    // 8 perfect answers within level 1: 10*8 + (0+1+...+7) = 108.
    assert.equal(maxPlausibleScore(8000), 108);
    // 9th perfect answer is level 2 with streak 8 → +23.
    assert.equal(maxPlausibleScore(9000), 131);
    assert.ok(maxPlausibleScore(60_000) > maxPlausibleScore(9_000));
    assert.equal(maxPlausibleScore(-5), 0);
  });

  it("clamp/isPlausible reject inflated claims", () => {
    assert.equal(clampRekenScore(999_999, 10_000), 155);
    assert.equal(clampRekenScore(50, 10_000), 50);
    assert.equal(clampRekenScore(-1, 10_000), 0);
    assert.equal(isPlausibleRekenScore(155, 10_000), true);
    assert.equal(isPlausibleRekenScore(156, 10_000), false);
    assert.equal(isPlausibleRekenScore(10.5, 10_000), false);
  });

  it("rekenRawXp is 1 XP per 10 clamped points", () => {
    // Perfect 10 s session: max plausible 155 points → 15 raw XP.
    let s = createRekenState(3, 0);
    for (let i = 0; i < 10; i++)
      s = answerRekenQuestion(s, s.current.answer, (i + 1) * 1000);
    s = finishReken(s, 10_000);
    assert.equal(s.score, 155);
    assert.equal(rekenRawXp(s), 15);

    // A tampered score is clamped to the same bound.
    const tampered: RekenState = { ...s, score: 999_999 };
    assert.equal(rekenRawXp(tampered), 15);

    // An honest slow session keeps its (smaller) score.
    let slow = createRekenState(3, 0);
    slow = answerRekenQuestion(slow, slow.current.answer, 5000);
    slow = finishReken(slow, 5000);
    assert.equal(rekenRawXp(slow), 1); // 10 points → 1 XP
  });
});
