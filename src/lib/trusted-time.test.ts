import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parseHttpDateMs,
  ROLLBACK_TOLERANCE_MS,
  trustedDayKey,
  trustedNow,
  trustedSeasonKey,
  trustedWeekKey,
} from "./trusted-time.ts";

// Monday 2026-11-09 10:00 Amsterdam = 09:00 UTC (CET).
const T0 = Date.UTC(2026, 10, 9, 9, 0, 0);
const DAY = 86_400_000;

describe("trustedNow", () => {
  it("bootstraps from the device clock when nothing is known yet", () => {
    const r = trustedNow({ deviceNow: T0, highWaterMs: null });
    assert.equal(r.nowMs, T0);
    assert.equal(r.highWaterMs, T0);
    assert.equal(r.source, "device");
  });

  it("server date wins over a forward-jumped device clock: no fresh period", () => {
    const boot = trustedNow({ deviceNow: T0, highWaterMs: null });
    const cheated = trustedNow({
      deviceNow: T0 + 7 * DAY, // device set a week ahead
      serverDateMs: T0 + 60_000,
      highWaterMs: boot.highWaterMs,
    });
    assert.equal(trustedDayKey(cheated.nowMs), trustedDayKey(T0));
    assert.equal(trustedWeekKey(cheated.nowMs), trustedWeekKey(T0));
    assert.equal(cheated.highWaterMs, T0 + 60_000);
    assert.equal(cheated.source, "server");
  });

  it("offline (no server), a forward jump does not advance trusted time", () => {
    const boot = trustedNow({ deviceNow: T0, highWaterMs: null });
    const jump = trustedNow({
      deviceNow: T0 + 7 * DAY,
      highWaterMs: boot.highWaterMs,
    });
    assert.equal(jump.nowMs, T0);
    assert.equal(jump.highWaterMs, T0);
    assert.equal(jump.forwardUntrusted, true);
    assert.equal(trustedDayKey(jump.nowMs), trustedDayKey(T0));
  });

  it("rollback (device back) keeps the high-water mark", () => {
    const boot = trustedNow({ deviceNow: T0, highWaterMs: null });
    const back = trustedNow({
      deviceNow: T0 - 3 * DAY,
      highWaterMs: boot.highWaterMs,
    });
    assert.equal(back.nowMs, T0);
    assert.equal(back.rolledBack, true);
    assert.equal(back.source, "high-water");
    // Small skew inside the tolerance is not a rollback attack.
    const skew = trustedNow({
      deviceNow: T0 - ROLLBACK_TOLERANCE_MS / 2,
      highWaterMs: boot.highWaterMs,
    });
    assert.equal(skew.nowMs, T0); // monotonic: never goes backwards
    assert.equal(skew.rolledBack, false);
  });

  it("a stale/replayed server date cannot rewind trusted time either", () => {
    const boot = trustedNow({ deviceNow: T0, highWaterMs: null });
    const replay = trustedNow({
      deviceNow: T0,
      serverDateMs: T0 - DAY,
      highWaterMs: boot.highWaterMs,
    });
    assert.equal(replay.nowMs, T0);
    assert.equal(replay.rolledBack, true);
  });

  it("legitimate server advancement advances the day", () => {
    const boot = trustedNow({ deviceNow: T0, highWaterMs: null });
    const next = trustedNow({
      deviceNow: T0 + DAY,
      serverDateMs: T0 + DAY,
      highWaterMs: boot.highWaterMs,
    });
    assert.notEqual(trustedDayKey(next.nowMs), trustedDayKey(T0));
    assert.equal(next.highWaterMs, T0 + DAY);
  });
});

describe("Amsterdam day/week/season keys", () => {
  it("uses the Europe/Amsterdam calendar day, not UTC or device-local", () => {
    // 2026-11-09 23:30 UTC is already 2026-11-10 00:30 in Amsterdam (CET).
    assert.equal(trustedDayKey(Date.UTC(2026, 10, 9, 23, 30)), "2026-11-10");
    // 2026-07-01 22:30 UTC is 2026-07-02 00:30 CEST.
    assert.equal(trustedDayKey(Date.UTC(2026, 6, 1, 22, 30)), "2026-07-02");
  });

  it("computes ISO weeks (Monday start) on the Amsterdam date", () => {
    assert.equal(trustedWeekKey(Date.UTC(2026, 10, 9, 9)), "2026-W46");
    assert.equal(trustedWeekKey(Date.UTC(2026, 10, 15, 9)), "2026-W46");
    assert.equal(trustedWeekKey(Date.UTC(2026, 10, 16, 9)), "2026-W47");
    assert.equal(trustedWeekKey(Date.UTC(2027, 0, 1, 9)), "2026-W53");
  });

  it("computes the Aug-Jul school season on the Amsterdam date", () => {
    assert.equal(trustedSeasonKey(Date.UTC(2026, 7, 1, 10)), "2026-2027");
    assert.equal(trustedSeasonKey(Date.UTC(2026, 6, 31, 10)), "2025-2026");
  });
});

describe("parseHttpDateMs", () => {
  it("parses response Date headers and rejects junk", () => {
    assert.equal(
      parseHttpDateMs("Mon, 09 Nov 2026 09:00:00 GMT"),
      Date.UTC(2026, 10, 9, 9, 0, 0),
    );
    assert.equal(parseHttpDateMs(null), null);
    assert.equal(parseHttpDateMs(undefined), null);
    assert.equal(parseHttpDateMs("not a date"), null);
  });
});
