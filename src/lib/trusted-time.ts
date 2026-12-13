/**
 * Trusted clock: device time corrected by server time and a high-water mark,
 * so casually setting the device clock cannot farm fresh daily/weekly
 * missions (PLAN 1.3). Pure core with injectable clocks — every input is a
 * millisecond timestamp supplied by the caller; nothing here reads `Date.now()`.
 *
 * Honest limits (same spirit as the XP ledger): there is no Friday server to
 * be authoritative, so "server time" means the `Date` header of a response
 * the app already fetched (Magister or the stateless web-api). That stops
 * clock-setting on the device, not a hostile network or a modified client.
 *
 * Rules (`trustedNow`):
 *  - Server time present → it is the authority. Device time is ignored, so a
 *    device jumped a week forward still gets today's missions. The result is
 *    still monotonic: a server time *behind* the high-water mark by more than
 *    the tolerance (stale/replayed response, or a genuine rollback) keeps the
 *    mark instead of rewinding.
 *  - No server time (offline) → trust the mark. A device time within the
 *    tolerance is treated as harmless skew (result stays at the mark, never
 *    backwards); a device time further back is a rollback and keeps the mark;
 *    a device time further *forward* is unverified and also keeps the mark
 *    (`forwardUntrusted: true`). Trade-off, deliberate: a user who is offline
 *    past midnight does not roll over until the next successful response
 *    re-anchors the clock — that is the price of "set clock ahead = no fresh
 *    missions" offline, and it beats letting one setting mint a week of caps.
 *  - First ever call (no mark yet) bootstraps from the device clock. A poisoned
 *    bootstrap (device set far ahead on first launch) therefore sticks until
 *    real time catches up or the mark is reset; wave 2 should bootstrap from
 *    a server response whenever one is available.
 *
 * Day/week/season keys use the Europe/Amsterdam calendar (via `Intl`, like
 * `ai-time.ts`), so the rollover moment is midnight Dutch time on every
 * device timezone. Note `quests.ts` still derives its keys from *local*
 * device time today; wave 2 switches quest rollover to these helpers (or
 * aligns quests to Amsterdam) — see the integration notes in the PR summary.
 *
 * Wave-2 persistence contract: store `highWaterMs` alongside the quest state
 * (per person, cleared on logout like other person data), feed `serverDateMs`
 * from `parseHttpDateMs(response.headers.get("date"))` on Magister/web-api
 * responses via the existing fetch seams. Snapshot persistence included.
 */

export const AMSTERDAM_TZ = "Europe/Amsterdam" as const;

/** Clock skew tolerated before a backwards jump counts as a rollback. */
export const ROLLBACK_TOLERANCE_MS = 5 * 60_000;

export interface TrustedNowInput {
  /** Device wall-clock now, ms since epoch (injectable for tests). */
  deviceNow: number;
  /** Latest server `Date` header seen, ms since epoch, if any. */
  serverDateMs?: number | null;
  /** Persisted high-water mark from the last `trustedNow` call, if any. */
  highWaterMs?: number | null;
  /** Rollback/skew tolerance override (defaults to ROLLBACK_TOLERANCE_MS). */
  toleranceMs?: number;
}

export type TrustedNowSource = "server" | "device" | "high-water";

export interface TrustedNowResult {
  /** Corrected trusted time, ms since epoch. Never moves backwards. */
  nowMs: number;
  /** New high-water mark to persist (== nowMs except on a held rollback). */
  highWaterMs: number;
  source: TrustedNowSource;
  /** Device/server time tried to move trusted time backwards past tolerance. */
  rolledBack: boolean;
  /** Offline device time jumped forward beyond tolerance and was not trusted. */
  forwardUntrusted: boolean;
}

const toMs = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;

/** Resolve trusted time. See the module header for the exact rules. */
export function trustedNow(input: TrustedNowInput): TrustedNowResult {
  const tolerance =
    typeof input.toleranceMs === "number" &&
    Number.isFinite(input.toleranceMs) &&
    input.toleranceMs >= 0
      ? Math.floor(input.toleranceMs)
      : ROLLBACK_TOLERANCE_MS;
  const hw = toMs(input.highWaterMs) ?? 0;
  const device = toMs(input.deviceNow);
  const server = toMs(input.serverDateMs);

  if (server !== null) {
    if (server < hw - tolerance)
      return {
        nowMs: hw,
        highWaterMs: hw,
        source: "high-water",
        rolledBack: true,
        forwardUntrusted: false,
      };
    const nowMs = Math.max(server, hw);
    return {
      nowMs,
      highWaterMs: nowMs,
      source: server >= hw ? "server" : "high-water",
      rolledBack: false,
      forwardUntrusted: false,
    };
  }

  if (device === null)
    return {
      nowMs: hw,
      highWaterMs: hw,
      source: "high-water",
      rolledBack: false,
      forwardUntrusted: false,
    };
  if (hw === 0)
    return {
      nowMs: device,
      highWaterMs: device,
      source: "device",
      rolledBack: false,
      forwardUntrusted: false,
    };
  if (device < hw - tolerance)
    return {
      nowMs: hw,
      highWaterMs: hw,
      source: "high-water",
      rolledBack: true,
      forwardUntrusted: false,
    };
  if (device <= hw + tolerance)
    return {
      nowMs: hw,
      highWaterMs: hw,
      source: "high-water",
      rolledBack: false,
      forwardUntrusted: false,
    };
  return {
    nowMs: hw,
    highWaterMs: hw,
    source: "high-water",
    rolledBack: false,
    forwardUntrusted: true,
  };
}

/** Parse an HTTP `Date` response header to ms, or null when unusable. */
export function parseHttpDateMs(
  headerValue: string | null | undefined,
): number | null {
  if (!headerValue) return null;
  const ms = Date.parse(headerValue);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

// ------------------------------------------------------- Amsterdam day keys

const dtf = new Intl.DateTimeFormat("en-GB", {
  timeZone: AMSTERDAM_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function amsterdamYmd(ms: number): { y: number; mo: number; d: number } {
  if (typeof ms !== "number" || !Number.isFinite(ms))
    throw new RangeError(`trusted-time: invalid timestamp ${ms}`);
  const parts = dtf.formatToParts(new Date(ms));
  const get = (type: string) => {
    const p = parts.find((x) => x.type === type);
    return p ? Number(p.value) : 0;
  };
  return { y: get("year"), mo: get("month"), d: get("day") };
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Amsterdam calendar day ("2026-11-10") for a trusted timestamp (ms). */
export function trustedDayKey(ms: number): string {
  const { y, mo, d } = amsterdamYmd(ms);
  return `${y}-${pad2(mo)}-${pad2(d)}`;
}

/**
 * ISO week key ("2026-W46", weeks start Monday) for a trusted timestamp.
 * Same Thursday rule as `quests.ts` `weekKey`, applied to the Amsterdam date.
 */
export function trustedWeekKey(ms: number): string {
  const { y, mo, d } = amsterdamYmd(ms);
  const t = new Date(Date.UTC(y, mo - 1, d));
  const dayNum = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dayNum);
  const year = t.getUTCFullYear();
  const week = Math.ceil(
    ((t.getTime() - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7,
  );
  return `${year}-W${pad2(week)}`;
}

/** School year "2026-2027" (Aug-Jul) for a trusted timestamp (ms). */
export function trustedSeasonKey(ms: number): string {
  const { y, mo } = amsterdamYmd(ms);
  const start = mo >= 8 ? y : y - 1;
  return `${start}-${start + 1}`;
}
