/**
 * Rekensprint: a timed mental-arithmetic sprint, as pure logic.
 *
 * No Svelte, no storage, no clock of its own: the caller passes `nowMs` in
 * and owns the countdown. Given the same seed and the same answers, a whole
 * session replays identically on every device — each question's randomness
 * comes from `mulberry32(hashSeed("reken:<seed>:<index>"))`, so no live RNG
 * closure ever has to be stored in state.
 *
 * Scoring:
 *  - Correct answer: `10 + (level-1)*5 + min(streakBefore, 10)` points.
 *  - Wrong answer: streak resets to 0, no points deducted (friendly by
 *    design, like the quest engine in `quests.ts`).
 *  - Level ramps with the number of correct answers: `1 + ⌊correct/8⌋`,
 *    capped at 6. Bigger operands and more operators unlock per level.
 *
 * Anti-cheat plausibility bound: nobody legitimately answers faster than
 * one question per second, so the maximum score for an elapsed time is the
 * score of a perfect run answering every `REKEN_MIN_MS_PER_ANSWER` ms.
 * `rekenRawXp` clamps a (possibly tampered) score to that bound before
 * converting to XP at 1 XP per 10 points.
 */
import { hashSeed, intInRange, mulberry32, type Rng } from "./shared.ts";

export type RekenOp = "+" | "-" | "×" | "÷";

export interface RekenQuestion {
  index: number;
  a: number;
  b: number;
  op: RekenOp;
  answer: number;
  level: number;
  /** Display text without the answer, e.g. `"7 + 8"`. */
  text: string;
}

export interface RekenState {
  seed: number;
  questionIndex: number;
  current: RekenQuestion;
  score: number;
  streak: number;
  bestStreak: number;
  correct: number;
  wrong: number;
  /** Level of `current` (derived from `correct`, kept for the UI). */
  level: number;
  startedAtMs: number;
  finishedAtMs: number | null;
}

export const REKEN_MAX_LEVEL = 6;
/** Correct answers needed per level step. */
export const REKEN_CORRECT_PER_LEVEL = 8;
/** Fastest legitimate pace assumed by the plausibility bound. */
export const REKEN_MIN_MS_PER_ANSWER = 1000;
/** Raw XP conversion: 1 XP per this many (clamped) score points. */
export const REKEN_POINTS_PER_XP = 10;

export function rekenLevelForCorrect(correct: number): number {
  const n = Number.isFinite(correct) && correct > 0 ? Math.floor(correct) : 0;
  return Math.min(REKEN_MAX_LEVEL, 1 + Math.floor(n / REKEN_CORRECT_PER_LEVEL));
}

export function pointsForCorrect(level: number, streakBefore: number): number {
  const lv =
    Number.isFinite(level) && level > 0
      ? Math.min(REKEN_MAX_LEVEL, Math.floor(level))
      : 1;
  const streak =
    Number.isFinite(streakBefore) && streakBefore > 0
      ? Math.floor(streakBefore)
      : 0;
  return 10 + (lv - 1) * 5 + Math.min(streak, 10);
}

function clampLevel(level: number): number {
  if (!Number.isFinite(level) || level < 1) return 1;
  return Math.min(REKEN_MAX_LEVEL, Math.floor(level));
}

interface LevelSpec {
  ops: RekenOp[];
  /** Addition: `a` in [addAMin, addAMax], `b` in [2, min(addBMax, addSumMax-a)]. */
  addAMin: number;
  addAMax: number;
  addBMax: number;
  addSumMax: number;
  /** Subtraction: `a` in [subAMin, subAMax], `b` in [1, subBMax] capped at a-1. */
  subAMin: number;
  subAMax: number;
  subBMax: number;
  /** Multiplication: a in [mulAMin, mulAMax], b in [mulBMin, mulBMax]. */
  mulAMin: number;
  mulAMax: number;
  mulBMin: number;
  mulBMax: number;
  /** Division is built backwards: quotient in [divQMin, divQMax], divisor in [divBMin, divBMax]. */
  divQMin: number;
  divQMax: number;
  divBMin: number;
  divBMax: number;
}

const LEVELS: Record<number, LevelSpec> = {
  1: {
    ops: ["+", "-"],
    addAMin: 2,
    addAMax: 14,
    addBMax: 12,
    addSumMax: 20,
    subAMin: 5,
    subAMax: 20,
    subBMax: 19,
    mulAMin: 2,
    mulAMax: 5,
    mulBMin: 2,
    mulBMax: 9,
    divQMin: 2,
    divQMax: 12,
    divBMin: 2,
    divBMax: 9,
  },
  2: {
    ops: ["+", "-", "×"],
    addAMin: 5,
    addAMax: 30,
    addBMax: 25,
    addSumMax: 50,
    subAMin: 10,
    subAMax: 50,
    subBMax: 49,
    mulAMin: 2,
    mulAMax: 5,
    mulBMin: 2,
    mulBMax: 9,
    divQMin: 2,
    divQMax: 12,
    divBMin: 2,
    divBMax: 9,
  },
  3: {
    ops: ["+", "-", "×", "÷"],
    addAMin: 10,
    addAMax: 60,
    addBMax: 40,
    addSumMax: 100,
    subAMin: 20,
    subAMax: 100,
    subBMax: 99,
    mulAMin: 2,
    mulAMax: 9,
    mulBMin: 2,
    mulBMax: 12,
    divQMin: 2,
    divQMax: 12,
    divBMin: 2,
    divBMax: 9,
  },
  4: {
    ops: ["+", "-", "×", "÷"],
    addAMin: 25,
    addAMax: 120,
    addBMax: 80,
    addSumMax: 200,
    subAMin: 50,
    subAMax: 200,
    subBMax: 199,
    mulAMin: 6,
    mulAMax: 12,
    mulBMin: 3,
    mulBMax: 9,
    divQMin: 6,
    divQMax: 15,
    divBMin: 3,
    divBMax: 12,
  },
  5: {
    ops: ["+", "-", "×", "÷"],
    addAMin: 100,
    addAMax: 600,
    addBMax: 400,
    addSumMax: 999,
    subAMin: 200,
    subAMax: 900,
    subBMax: 850,
    mulAMin: 11,
    mulAMax: 19,
    mulBMin: 6,
    mulBMax: 9,
    divQMin: 11,
    divQMax: 19,
    divBMin: 6,
    divBMax: 12,
  },
  6: {
    ops: ["+", "-", "×", "÷"],
    addAMin: 250,
    addAMax: 750,
    addBMax: 500,
    addSumMax: 1500,
    subAMin: 500,
    subAMax: 1500,
    subBMax: 1400,
    mulAMin: 12,
    mulAMax: 29,
    mulBMin: 7,
    mulBMax: 12,
    divQMin: 12,
    divQMax: 29,
    divBMin: 7,
    divBMax: 12,
  },
};

/**
 * Generate one question at `level` from an injectable RNG. Construction is
 * rejection-free (operands are built so the constraints hold by design), so
 * even a constant stub RNG terminates. Answers are always integers ≥ 0 and
 * division is always exact.
 */
export function nextRekenQuestion(
  rng: Rng,
  level: number,
  index = 0,
): RekenQuestion {
  const lv = clampLevel(level);
  const spec = LEVELS[lv];
  const op = spec.ops[intInRange(rng, 0, spec.ops.length - 1)];
  let a = 0;
  let b = 0;
  let answer = 0;

  if (op === "+") {
    a = intInRange(rng, spec.addAMin, spec.addAMax);
    const bMax = Math.min(spec.addBMax, spec.addSumMax - a);
    b = intInRange(rng, 2, Math.max(2, bMax));
    answer = a + b;
  } else if (op === "-") {
    a = intInRange(rng, spec.subAMin, spec.subAMax);
    b = intInRange(rng, 1, Math.min(spec.subBMax, a - 1));
    answer = a - b;
  } else if (op === "×") {
    a = intInRange(rng, spec.mulAMin, spec.mulAMax);
    b = intInRange(rng, spec.mulBMin, spec.mulBMax);
    answer = a * b;
  } else {
    const quotient = intInRange(rng, spec.divQMin, spec.divQMax);
    b = intInRange(rng, spec.divBMin, spec.divBMax);
    a = b * quotient;
    answer = quotient;
  }

  return { index, a, b, op, answer, level: lv, text: `${a} ${op} ${b}` };
}

/** The question for position `index` of a seeded session (pure, replayable). */
export function rekenQuestionForIndex(
  seed: number,
  index: number,
  level: number,
): RekenQuestion {
  const idx = Number.isFinite(index) && index > 0 ? Math.floor(index) : 0;
  const rng = mulberry32(hashSeed(`reken:${seed >>> 0}:${idx}`));
  return nextRekenQuestion(rng, level, idx);
}

/**
 * Daily seed for a date key `"YYYY-MM-DD"`: everyone gets the same question
 * sequence on the same day. Throws on a malformed key so a UI bug cannot
 * silently mint a different "daily" seed.
 */
export function rekenDailySeed(dateKey: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new Error("Reken daily seed expects a YYYY-MM-DD date key");
  }
  return hashSeed(`reken:daily:${dateKey}`);
}

function saneNow(nowMs: number, fallback: number): number {
  return Number.isFinite(nowMs) ? nowMs : fallback;
}

/** Start a session. `startedAtMs` is the caller's clock reading. */
export function createRekenState(
  seed: number,
  startedAtMs: number,
): RekenState {
  const started = saneNow(startedAtMs, 0);
  const level = 1;
  return {
    seed: seed >>> 0,
    questionIndex: 0,
    current: rekenQuestionForIndex(seed, 0, level),
    score: 0,
    streak: 0,
    bestStreak: 0,
    correct: 0,
    wrong: 0,
    level,
    startedAtMs: started,
    finishedAtMs: null,
  };
}

/**
 * Answer the current question. Pure: returns a new state (or the same state
 * object when the session is already finished). `nowMs` is accepted for
 * symmetry with the other reducers and to clamp clock regressions; pacing
 * is judged at award time via {@link rekenRawXp}.
 */
export function answerRekenQuestion(
  state: RekenState,
  answer: number,
  nowMs: number,
): RekenState {
  if (state.finishedAtMs !== null) return state;
  void saneNow(nowMs, state.startedAtMs);

  const isCorrect =
    Number.isFinite(answer) && Math.floor(answer) === state.current.answer;
  const correct = state.correct + (isCorrect ? 1 : 0);
  const streak = isCorrect ? state.streak + 1 : 0;
  const level = rekenLevelForCorrect(correct);
  const index = state.questionIndex + 1;

  return {
    ...state,
    questionIndex: index,
    current: rekenQuestionForIndex(state.seed, index, level),
    score: isCorrect
      ? state.score + pointsForCorrect(state.current.level, state.streak)
      : state.score,
    streak,
    bestStreak: Math.max(state.bestStreak, streak),
    correct,
    wrong: state.wrong + (isCorrect ? 0 : 1),
    level,
  };
}

/** Finish the session, freezing the elapsed time at `nowMs` (never before start). */
export function finishReken(state: RekenState, nowMs: number): RekenState {
  if (state.finishedAtMs !== null) return state;
  return {
    ...state,
    finishedAtMs: Math.max(
      state.startedAtMs,
      saneNow(nowMs, state.startedAtMs),
    ),
  };
}

/** Elapsed session time: frozen at finish, otherwise measured up to `nowMs`. */
export function rekenElapsedMs(state: RekenState, nowMs?: number): number {
  const end =
    state.finishedAtMs ??
    saneNow(nowMs ?? state.startedAtMs, state.startedAtMs);
  return Math.max(0, end - state.startedAtMs);
}

/**
 * Highest score achievable in `elapsedMs` by a perfect player answering at
 * the fastest legitimate pace (one answer per `minMsPerAnswer` ms).
 */
export function maxPlausibleScore(
  elapsedMs: number,
  minMsPerAnswer: number = REKEN_MIN_MS_PER_ANSWER,
): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  const pace =
    Number.isFinite(minMsPerAnswer) && minMsPerAnswer > 0
      ? minMsPerAnswer
      : REKEN_MIN_MS_PER_ANSWER;
  const answers = Math.floor(elapsedMs / pace);
  let total = 0;
  for (let i = 0; i < answers; i++) {
    total += pointsForCorrect(rekenLevelForCorrect(i), i);
  }
  return total;
}

/** Clamp any claimed score to the plausibility bound for its elapsed time. */
export function clampRekenScore(score: number, elapsedMs: number): number {
  if (!Number.isFinite(score) || score <= 0) return 0;
  return Math.min(Math.floor(score), maxPlausibleScore(elapsedMs));
}

export function isPlausibleRekenScore(
  score: number,
  elapsedMs: number,
): boolean {
  return (
    Number.isFinite(score) &&
    score >= 0 &&
    Math.floor(score) === score &&
    score <= maxPlausibleScore(elapsedMs)
  );
}

/**
 * Raw (pre-diminishing, pre-cap) XP for a session: the plausibility-clamped
 * score at 1 XP per {@link REKEN_POINTS_PER_XP} points. Feed this into
 * `awardGameXp("reken", raw, alreadyEarnedToday)` from `shared.ts`.
 */
export function rekenRawXp(state: RekenState, nowMs?: number): number {
  const clamped = clampRekenScore(state.score, rekenElapsedMs(state, nowMs));
  return Math.floor(clamped / REKEN_POINTS_PER_XP);
}
