/** Pure merge logic for cards.state + the cards.meta.<deviceId> sidecars. */
import {
  emptyTally,
  RARITIES,
  RARITY_META,
  type Rarity,
  type Tally,
} from "./cards.ts";
import {
  pruneTombstones,
  unionTombstones,
  validStamp,
  type BlobMergeContext,
} from "./blob-merge.ts";

export const MAX_OPENED = 5000;
export const MAX_SHOWCASE = 3;

export interface CardOpenMeta {
  at: number;
  rarity: Rarity;
  xp: number;
  shiny: boolean;
  comeback: boolean;
  boss: boolean;
  subject: string;
  passed: boolean;
}

export interface CardsMetaSegment {
  version: 1;
  opens: Record<string, CardOpenMeta>;
  removed: Record<string, number>;
}

export interface GradeRevealSyncState {
  opened: number[];
  unlocked: Record<string, number>;
  showcase: number[];
  tally: Tally;
  openedAt?: Record<string, number>;
  tombstones?: Record<string, number>;
  /** All known open metadata (new clients; old clients ignore/strip it). */
  opens?: Record<string, CardOpenMeta>;
  showcaseAt?: number;
}

export interface CardsMergeContext extends BlobMergeContext {
  /** Metadata folded from cards.meta.* sidecar entries (both documents). */
  meta?: {
    opens?: Record<string, CardOpenMeta>;
    removed?: Record<string, number>;
  };
}

export function emptyCardsMeta(): CardsMetaSegment {
  return { version: 1, opens: {}, removed: {} };
}

export function cardOpenMetaFromCard(
  card: {
    rarity: Rarity;
    xp: number;
    shiny: boolean;
    subject: string;
    passed: boolean;
    stamps: readonly string[];
  },
  at: number,
): CardOpenMeta {
  return {
    at,
    rarity: card.rarity,
    xp: Math.max(0, Math.floor(card.xp)),
    shiny: card.shiny === true,
    comeback: card.stamps.includes("comeback"),
    boss: card.stamps.includes("boss"),
    subject: String(card.subject ?? ""),
    passed: card.passed === true,
  };
}

export function sanitizeCardOpenMeta(raw: unknown): CardOpenMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const at = validStamp(r.at);
  if (at === null) return null;
  if (typeof r.rarity !== "string" || !(r.rarity in RARITY_META)) return null;
  if (
    typeof r.xp !== "number" ||
    !Number.isFinite(r.xp) ||
    r.xp < 0 ||
    typeof r.subject !== "string"
  )
    return null;
  return {
    at,
    rarity: r.rarity as Rarity,
    xp: Math.floor(r.xp),
    shiny: r.shiny === true,
    comeback: r.comeback === true,
    boss: r.boss === true,
    subject: Array.from(r.subject).slice(0, 80).join(""),
    passed: r.passed === true,
  };
}

function canonicalOpen(meta: CardOpenMeta): string {
  return JSON.stringify([
    meta.at,
    meta.rarity,
    meta.xp,
    meta.shiny,
    meta.comeback,
    meta.boss,
    meta.subject,
    meta.passed,
  ]);
}

function mergeOpenMeta(
  a: CardOpenMeta | undefined,
  b: CardOpenMeta | undefined,
): CardOpenMeta | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return canonicalOpen(a) <= canonicalOpen(b) ? a : b;
}

export function sanitizeCardsMetaSegment(raw: unknown): CardsMetaSegment {
  const out = emptyCardsMeta();
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  if (r.opens && typeof r.opens === "object") {
    for (const [id, value] of Object.entries(
      r.opens as Record<string, unknown>,
    )) {
      const meta = sanitizeCardOpenMeta(value);
      if (meta) out.opens[id] = meta;
    }
  }
  const removed: Record<string, number> = {};
  if (r.removed && typeof r.removed === "object") {
    for (const [id, value] of Object.entries(
      r.removed as Record<string, unknown>,
    )) {
      const at = validStamp(value);
      if (at !== null) removed[id] = at;
    }
  }
  out.removed = unionTombstones(removed);
  return out;
}

export function mergeCardsMetaSegments(
  aRaw: unknown,
  bRaw: unknown,
  ctx: BlobMergeContext,
): CardsMetaSegment {
  const a = sanitizeCardsMetaSegment(aRaw);
  const b = sanitizeCardsMetaSegment(bRaw);
  const opens: Record<string, CardOpenMeta> = {};
  for (const seg of [a, b]) {
    for (const [id, meta] of Object.entries(seg.opens)) {
      const merged = mergeOpenMeta(opens[id], meta);
      if (merged) opens[id] = merged;
    }
  }
  const sortedOpens: Record<string, CardOpenMeta> = {};
  for (const id of Object.keys(opens).sort()) sortedOpens[id] = opens[id];
  return {
    version: 1,
    opens: sortedOpens,
    removed: pruneTombstones(unionTombstones(a.removed, b.removed), ctx.now),
  };
}

export function sanitizeGradeRevealSyncState(
  raw: unknown,
): GradeRevealSyncState | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (
    !Array.isArray(p.opened) ||
    !p.opened.every((n) => typeof n === "number" && Number.isFinite(n))
  )
    return null;
  const unlocked: Record<string, number> = {};
  if (p.unlocked && typeof p.unlocked === "object") {
    for (const [id, at] of Object.entries(
      p.unlocked as Record<string, unknown>,
    )) {
      if (typeof at === "number" && Number.isFinite(at)) unlocked[id] = at;
    }
  }
  const openedAtRaw = p.openedAt;
  const openedAt: Record<string, number> = {};
  if (openedAtRaw && typeof openedAtRaw === "object") {
    for (const [id, at] of Object.entries(
      openedAtRaw as Record<string, unknown>,
    )) {
      const stamp = validStamp(at);
      if (stamp !== null) openedAt[id] = stamp;
    }
  }
  const opens: Record<string, CardOpenMeta> = {};
  if (p.opens && typeof p.opens === "object") {
    for (const [id, value] of Object.entries(
      p.opens as Record<string, unknown>,
    )) {
      const meta = sanitizeCardOpenMeta(value);
      if (meta) opens[id] = meta;
    }
  }
  const showcaseAt = validStamp(p.showcaseAt);
  const base = emptyTally();
  const tallyRaw =
    p.tally && typeof p.tally === "object" ? (p.tally as Partial<Tally>) : {};
  const tombstones = unionTombstones(
    p.tombstones && typeof p.tombstones === "object"
      ? (p.tombstones as Record<string, number>)
      : undefined,
  );
  const out: GradeRevealSyncState = {
    opened: (p.opened as number[]).slice(0, MAX_OPENED),
    unlocked,
    showcase: Array.isArray(p.showcase)
      ? (p.showcase as unknown[])
          .filter(
            (n): n is number => typeof n === "number" && Number.isFinite(n),
          )
          .slice(0, MAX_SHOWCASE)
      : [],
    tally: {
      ...base,
      ...tallyRaw,
      byRarity: { ...base.byRarity, ...(tallyRaw.byRarity ?? {}) },
    },
  };
  if (Object.keys(openedAt).length > 0) out.openedAt = openedAt;
  if (Object.keys(opens).length > 0) out.opens = opens;
  if (Object.keys(tombstones).length > 0) out.tombstones = tombstones;
  if (showcaseAt !== null) out.showcaseAt = showcaseAt;
  return out;
}

function addOpen(
  map: Record<string, CardOpenMeta>,
  id: string,
  meta: CardOpenMeta,
): void {
  const merged = mergeOpenMeta(map[id], meta);
  if (merged) map[id] = merged;
}

function tallyFromOpens(
  live: Array<{ id: number; openAt: number; meta: CardOpenMeta }>,
): Tally {
  const tally = emptyTally();
  for (const { meta } of live) {
    tally.total += 1;
    tally.xp += meta.xp;
    tally.byRarity[meta.rarity] = (tally.byRarity[meta.rarity] ?? 0) + 1;
    if (meta.shiny) tally.shiny += 1;
    if (meta.comeback) tally.comebacks += 1;
    if (meta.boss) tally.bosses += 1;
    if (meta.subject && !tally.subjects.includes(meta.subject))
      tally.subjects.push(meta.subject);
    const streak = meta.passed ? tally.streak + 1 : 0;
    tally.streak = streak;
    if (streak > tally.bestStreak) tally.bestStreak = streak;
  }
  return tally;
}

function maxTally(a: Tally, b: Tally, total: number): Tally {
  const byRarity = Object.fromEntries(
    RARITIES.map((r) => [
      r,
      Math.max(a.byRarity?.[r] ?? 0, b.byRarity?.[r] ?? 0),
    ]),
  ) as Record<Rarity, number>;
  return {
    total,
    xp: Math.max(a.xp ?? 0, b.xp ?? 0),
    byRarity,
    shiny: Math.max(a.shiny ?? 0, b.shiny ?? 0),
    comebacks: Math.max(a.comebacks ?? 0, b.comebacks ?? 0),
    bosses: Math.max(a.bosses ?? 0, b.bosses ?? 0),
    subjects: [
      ...new Set([...(a.subjects ?? []), ...(b.subjects ?? [])]),
    ].sort(),
    streak: Math.max(a.streak ?? 0, b.streak ?? 0),
    bestStreak: Math.max(a.bestStreak ?? 0, b.bestStreak ?? 0),
  };
}

/**
 * Pure join for cards.state (plus cards.meta.* sidecars in ctx.meta):
 * opened ids union with reset/re-open timestamp precedence, unlocked keeps
 * the earliest unlock, showcase is scalar LWW, tally is recomputed from
 * metadata (or field-wise max for legacy 2.27.0 ids without metadata).
 */
export function mergeGradeRevealStates(
  aRaw: unknown,
  bRaw: unknown,
  ctx: CardsMergeContext,
): GradeRevealSyncState | null {
  const a = sanitizeGradeRevealSyncState(aRaw);
  const b = sanitizeGradeRevealSyncState(bRaw);
  if (!a && !b) return null;
  if (!a) return b;
  if (!b) return a;

  const opens: Record<string, CardOpenMeta> = {};
  for (const state of [a, b]) {
    if (state.opens) {
      for (const [id, meta] of Object.entries(state.opens))
        addOpen(opens, id, meta);
    }
  }
  if (ctx.meta?.opens) {
    for (const [id, meta] of Object.entries(ctx.meta.opens))
      addOpen(opens, id, meta);
  }
  const removed = pruneTombstones(
    unionTombstones(a.tombstones, b.tombstones, ctx.meta?.removed),
    ctx.now,
  );

  const aOpened = new Set(a.opened);
  const bOpened = new Set(b.opened);
  const candidateIds = new Set<number>();
  for (const id of a.opened) candidateIds.add(id);
  for (const id of b.opened) candidateIds.add(id);
  for (const key of Object.keys(opens)) {
    const n = Number(key);
    if (Number.isFinite(n)) candidateIds.add(n);
  }

  const live: Array<{
    id: number;
    openAt: number;
    meta: CardOpenMeta | undefined;
  }> = [];
  for (const id of candidateIds) {
    const key = String(id);
    const meta = opens[key];
    const aAt = validStamp(a.openedAt?.[key]);
    const bAt = validStamp(b.openedAt?.[key]);
    let openAt: number;
    if (meta) openAt = meta.at;
    else if (aAt !== null && bAt !== null) openAt = Math.max(aAt, bAt);
    else if (aAt !== null) openAt = aAt;
    else if (bAt !== null) openAt = bAt;
    else if (aOpened.has(id) && bOpened.has(id))
      openAt = Math.max(ctx.aFallbackAt, ctx.bFallbackAt);
    else if (aOpened.has(id)) openAt = ctx.aFallbackAt;
    else if (bOpened.has(id)) openAt = ctx.bFallbackAt;
    else openAt = 0;
    const removedAt = removed[key] ?? 0;
    if (removedAt > 0 && openAt <= removedAt) continue;
    live.push({ id, openAt, meta });
  }
  live.sort((x, y) => x.openAt - y.openAt || x.id - y.id);
  const kept = live.slice(-MAX_OPENED);
  const opened = kept.map((entry) => entry.id);
  const liveSet = new Set(opened);
  const missingMeta = kept.some((entry) => !entry.meta);
  const tally = missingMeta
    ? maxTally(a.tally, b.tally, opened.length)
    : tallyFromOpens(
        kept.map((entry) => ({
          id: entry.id,
          openAt: entry.openAt,
          meta: entry.meta!,
        })),
      );
  tally.total = opened.length;

  const unlocked: Record<string, number> = {};
  for (const state of [a, b]) {
    for (const [id, at] of Object.entries(state.unlocked)) {
      if (!Number.isFinite(at)) continue;
      unlocked[id] =
        unlocked[id] === undefined ? at : Math.min(unlocked[id], at);
    }
  }
  const sortedUnlocked = Object.fromEntries(
    Object.keys(unlocked)
      .sort()
      .map((id) => [id, unlocked[id]]),
  );

  let showcaseSource = ctx.aNewer ? a : b;
  if (a.showcaseAt !== undefined || b.showcaseAt !== undefined) {
    const aAt = validStamp(a.showcaseAt) ?? 0;
    const bAt = validStamp(b.showcaseAt) ?? 0;
    if (aAt !== bAt) showcaseSource = aAt > bAt ? a : b;
  }
  const showcase = showcaseSource.showcase
    .filter((id, index, list) => liveSet.has(id) && list.indexOf(id) === index)
    .slice(-MAX_SHOWCASE);

  const openedAt: Record<string, number> = {};
  for (const entry of kept) {
    openedAt[String(entry.id)] = entry.openAt;
  }
  const sortedOpens: Record<string, CardOpenMeta> = {};
  for (const id of Object.keys(opens).sort()) sortedOpens[id] = opens[id];
  const out: GradeRevealSyncState = {
    opened,
    unlocked: sortedUnlocked,
    showcase,
    tally,
  };
  if (Object.keys(openedAt).length > 0) out.openedAt = openedAt;
  if (Object.keys(opens).length > 0) out.opens = sortedOpens;
  if (Object.keys(removed).length > 0) out.tombstones = removed;
  if (showcaseSource.showcaseAt !== undefined) {
    out.showcaseAt = Math.max(
      validStamp(a.showcaseAt) ?? 0,
      validStamp(b.showcaseAt) ?? 0,
    );
  }
  return out;
}
