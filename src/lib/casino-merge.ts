/** Pure merge logic for casino.state + per-device casino.stats.* segments. */
import {
  emptyCasinoStats,
  sanitizeCasinoState,
  sanitizeCasinoStats,
  type CasinoState,
  type CasinoStats,
} from "./casino-store.ts";
import { validStamp, type BlobMergeContext } from "./blob-merge.ts";

export interface CasinoBase {
  version: 1;
  stats: CasinoStats;
}

export interface CasinoSegment extends CasinoStats {
  version: 1;
  device: string;
  lastHandAt: number;
}

export interface CasinoMergeContext extends BlobMergeContext {
  /** Migrated pre-upgrade baseline (casino.base). */
  base?: CasinoBase | null;
  /** All casino.stats.* segments known from both documents. */
  segments?: CasinoSegment[];
}

export function emptyCasinoBase(): CasinoBase {
  return { version: 1, stats: emptyCasinoStats() };
}

export function emptyCasinoSegment(device: string): CasinoSegment {
  return { version: 1, device, lastHandAt: 0, ...emptyCasinoStats() };
}

export function casinoStatsNonZero(stats: CasinoStats): boolean {
  return (
    stats.hands !== 0 ||
    stats.wins !== 0 ||
    stats.losses !== 0 ||
    stats.pushes !== 0 ||
    stats.blackjacks !== 0 ||
    stats.net !== 0 ||
    stats.bestWin !== 0 ||
    stats.streak !== 0 ||
    stats.bestStreak !== 0
  );
}

export function sanitizeCasinoBase(raw: unknown): CasinoBase {
  if (!raw || typeof raw !== "object") return emptyCasinoBase();
  const r = raw as Record<string, unknown>;
  return {
    version: 1,
    stats: sanitizeCasinoStats(r.stats),
  };
}

export function sanitizeCasinoSegment(
  raw: unknown,
  fallbackDevice = "",
): CasinoSegment {
  if (!raw || typeof raw !== "object") {
    return emptyCasinoSegment(fallbackDevice);
  }
  const r = raw as Record<string, unknown>;
  return {
    version: 1,
    device:
      typeof r.device === "string" && r.device ? r.device : fallbackDevice,
    lastHandAt: validStamp(r.lastHandAt) ?? 0,
    ...sanitizeCasinoStats(r),
  };
}

export function mergeCasinoBases(
  aRaw: unknown,
  bRaw: unknown,
  ctx: BlobMergeContext,
): CasinoBase {
  const a = sanitizeCasinoBase(aRaw);
  const b = sanitizeCasinoBase(bRaw);
  const winner = ctx.aNewer ? a : b;
  const s = (key: keyof CasinoStats) =>
    Math.max(a.stats[key] as number, b.stats[key] as number);
  return {
    version: 1,
    stats: {
      hands: s("hands"),
      wins: s("wins"),
      losses: s("losses"),
      pushes: s("pushes"),
      blackjacks: s("blackjacks"),
      bestWin: s("bestWin"),
      bestStreak: s("bestStreak"),
      net: winner.stats.net,
      streak: winner.stats.streak,
    },
  };
}

export function mergeCasinoSegmentsForKey(
  aRaw: unknown,
  bRaw: unknown,
  ctx: BlobMergeContext,
  fallbackDevice = "",
): CasinoSegment {
  const a = sanitizeCasinoSegment(aRaw, fallbackDevice);
  const b = sanitizeCasinoSegment(bRaw, fallbackDevice);
  const aLatest =
    a.lastHandAt > b.lastHandAt ||
    (a.lastHandAt === b.lastHandAt && ctx.aNewer);
  const latest = aLatest ? a : b;
  const s = (key: keyof CasinoStats) =>
    Math.max(a[key] as number, b[key] as number);
  return {
    version: 1,
    device: latest.device || a.device || b.device || fallbackDevice,
    lastHandAt: Math.max(a.lastHandAt, b.lastHandAt),
    hands: s("hands"),
    wins: s("wins"),
    losses: s("losses"),
    pushes: s("pushes"),
    blackjacks: s("blackjacks"),
    bestWin: s("bestWin"),
    bestStreak: s("bestStreak"),
    net: latest.net,
    streak: latest.streak,
  };
}

function segmentAggregate(
  base: CasinoBase,
  segments: CasinoSegment[],
): { stats: CasinoStats; lastHandAt: number } {
  const stats = { ...base.stats };
  let lastHandAt = 0;
  const ordered = [...segments].sort((a, b) => {
    if (a.lastHandAt !== b.lastHandAt) return b.lastHandAt - a.lastHandAt;
    return a.device < b.device ? -1 : a.device > b.device ? 1 : 0;
  });
  for (const seg of segments) {
    stats.hands += seg.hands;
    stats.wins += seg.wins;
    stats.losses += seg.losses;
    stats.pushes += seg.pushes;
    stats.blackjacks += seg.blackjacks;
    stats.net += seg.net;
    stats.bestWin = Math.max(stats.bestWin, seg.bestWin);
    stats.bestStreak = Math.max(stats.bestStreak, seg.bestStreak);
    lastHandAt = Math.max(lastHandAt, seg.lastHandAt);
  }
  const newest = ordered.find((seg) => seg.lastHandAt > 0);
  stats.streak = newest ? newest.streak : base.stats.streak;
  return { stats, lastHandAt };
}

/**
 * Pure join for casino.state: session segments plus casino.base are added by
 * device (each segment counted once), while legacy 2.27.0 blobs act only as a
 * floor for monotonic counters and for signed net/streak when their implied
 * hand count exceeds the segment-derived count.
 */
export function mergeCasinoStates(
  aRaw: unknown,
  bRaw: unknown,
  ctx: CasinoMergeContext,
): CasinoState {
  const a = sanitizeCasinoState(aRaw);
  const b = sanitizeCasinoState(bRaw);
  const base = sanitizeCasinoBase(ctx.base);
  const byDevice = new Map<string, CasinoSegment>();
  (ctx.segments ?? []).forEach((raw, index) => {
    const seg = sanitizeCasinoSegment(raw);
    const key = seg.device || `__${index}`;
    const existing = byDevice.get(key);
    byDevice.set(
      key,
      existing
        ? mergeCasinoSegmentsForKey(existing, seg, ctx, seg.device)
        : seg,
    );
  });
  const segments = [...byDevice.values()];
  const aggregate = segmentAggregate(base, segments).stats;

  const monotonic = (key: keyof CasinoStats) =>
    Math.max(
      aggregate[key] as number,
      a.stats[key] as number,
      b.stats[key] as number,
    );
  const floorBlob =
    a.stats.hands > b.stats.hands
      ? a
      : b.stats.hands > a.stats.hands
        ? b
        : ctx.aNewer
          ? a
          : b;
  const useFloorSigned = floorBlob.stats.hands > aggregate.hands;
  const stats: CasinoStats = {
    hands: monotonic("hands"),
    wins: monotonic("wins"),
    losses: monotonic("losses"),
    pushes: monotonic("pushes"),
    blackjacks: monotonic("blackjacks"),
    bestWin: monotonic("bestWin"),
    bestStreak: monotonic("bestStreak"),
    net: useFloorSigned ? floorBlob.stats.net : aggregate.net,
    streak: useFloorSigned ? floorBlob.stats.streak : aggregate.streak,
  };
  return { version: 1, stats };
}
