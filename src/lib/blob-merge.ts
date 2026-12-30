/** Shared context/types for join-merging whole-object sync blobs (Phase 1.8). */

export const BLOB_TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export interface BlobMergeContext {
  now: number;
  /** True when side A's containing sync entry wins LWW over side B's. */
  aNewer: boolean;
  /** Containing entry timestamps for legacy records without per-field stamps. */
  aFallbackAt: number;
  bFallbackAt: number;
}

export function validStamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export function stampOrZero(value: unknown): number {
  return validStamp(value) ?? 0;
}

export function maxStamp(a: unknown, b: unknown): number {
  return Math.max(stampOrZero(a), stampOrZero(b));
}

/** Union two tombstone maps (id -> timestamp), keeping the latest timestamp. */
export function unionTombstones(
  ...maps: Array<Record<string, number> | null | undefined>
): Record<string, number> {
  const out = new Map<string, number>();
  for (const map of maps) {
    if (!map || typeof map !== "object") continue;
    for (const [id, raw] of Object.entries(map)) {
      if (typeof id !== "string" || !id) continue;
      const at = validStamp(raw);
      if (at === null) continue;
      out.set(id, Math.max(out.get(id) ?? 0, at));
    }
  }
  const sorted = [...out.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  return Object.fromEntries(sorted);
}

export function pruneTombstones(
  map: Record<string, number> | null | undefined,
  now: number,
  retentionMs: number = BLOB_TOMBSTONE_RETENTION_MS,
): Record<string, number> {
  const clean = unionTombstones(map);
  const cutoff = now - Math.max(0, retentionMs);
  const out: Record<string, number> = {};
  for (const [id, at] of Object.entries(clean)) {
    if (at > cutoff) out[id] = at;
  }
  return out;
}
