import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifySyncError,
  nextBackoffDelayMs,
  SYNC_RETRY_BASE_MS,
  SYNC_RETRY_MAX_MS,
} from "./sync-health.ts";

describe("S-6 calm Dutch sync errors", () => {
  it("maps raw network/provider/Rust errors to Dutch and never leaks raw text", () => {
    const raw = new Error(
      "TypeError: error sending request for url (https://api.magister.net/foo): connection refused",
    );
    const info = classifySyncError(raw);
    assert.equal(info.kind, "offline");
    assert.equal(info.retryable, true);
    assert.match(info.message, /Geen verbinding/);
    assert.equal(info.message.includes("TypeError"), false);
    assert.equal(info.message.includes("magister.net"), false);
  });

  it("classifies auth, rate limit, server starting, password and size errors", () => {
    const auth = classifySyncError({ status: 401, message: "Unauthorized" });
    assert.equal(auth.kind, "auth");
    assert.equal(auth.retryable, false);
    assert.match(auth.message, /sessie is verlopen/i);

    const rate = classifySyncError({
      status: 429,
      message: "Too Many Requests",
    });
    assert.equal(rate.kind, "rate_limited");
    assert.equal(rate.retryable, true);
    assert.match(rate.message, /even druk/);

    const starting = classifySyncError(
      new Error("De server wordt opgestart, even geduld…"),
    );
    assert.equal(starting.kind, "server_starting");
    assert.equal(starting.retryable, true);

    const wrongPassword = classifySyncError(
      new Error(
        "Sync-wachtwoord onjuist of het versleutelde document is onvolledig. Er is niets overschreven.",
      ),
    );
    assert.equal(wrongPassword.kind, "encrypted");
    assert.equal(wrongPassword.retryable, false);
    assert.match(wrongPassword.message, /Sync-wachtwoord onjuist/);

    const tooLarge = classifySyncError(
      new Error(
        "Sync-data is te groot (170 blokken, 200000 tekens; budget 192000). Grootste onderdelen: chats:chats.state (90000 tekens). Zet AI-gesprekken of notities uit.",
      ),
    );
    assert.equal(tooLarge.kind, "too_large");
    assert.equal(tooLarge.retryable, false);
    assert.match(tooLarge.message, /te groot/);
    assert.match(tooLarge.message, /chats.state/);

    const unknown = classifySyncError(new Error("some raw Rust error"));
    assert.equal(unknown.kind, "other");
    assert.equal(unknown.retryable, true);
    assert.equal(unknown.message.includes("Rust"), false);
  });
});

describe("S-6 backoff with jitter", () => {
  it("grows exponentially and caps at max", () => {
    assert.equal(
      nextBackoffDelayMs(1, { random: () => 0.5 }),
      SYNC_RETRY_BASE_MS,
    );
    assert.equal(
      nextBackoffDelayMs(2, { random: () => 0.5 }),
      SYNC_RETRY_BASE_MS * 2,
    );
    assert.equal(
      nextBackoffDelayMs(3, { random: () => 0.5, baseMs: 1000, maxMs: 60_000 }),
      4000,
    );
    assert.equal(
      nextBackoffDelayMs(20, {
        random: () => 0.5,
        baseMs: 1000,
        maxMs: 60_000,
      }),
      60_000,
    );
    assert.equal(
      nextBackoffDelayMs(1, { random: () => 0.5, baseMs: 1000, maxMs: 500 }),
      500,
    );
    assert.equal(nextBackoffDelayMs(1, { jitter: 0, baseMs: 1000 }), 1000);
    assert.ok(SYNC_RETRY_MAX_MS > SYNC_RETRY_BASE_MS);
  });

  it("applies bounded ±20% jitter deterministically", () => {
    const low = nextBackoffDelayMs(1, {
      baseMs: 10_000,
      jitter: 0.2,
      random: () => 0,
    });
    const mid = nextBackoffDelayMs(1, {
      baseMs: 10_000,
      jitter: 0.2,
      random: () => 0.5,
    });
    const high = nextBackoffDelayMs(1, {
      baseMs: 10_000,
      jitter: 0.2,
      random: () => 1,
    });
    assert.equal(mid, 10_000);
    assert.ok(low >= 8_000 && low <= 10_000);
    assert.ok(high >= 10_000 && high <= 12_000);
    assert.notEqual(low, high);
    // Never negative or above the cap.
    for (let n = 1; n <= 8; n++) {
      for (const r of [0, 0.1, 0.5, 0.9, 1]) {
        const delay = nextBackoffDelayMs(n, {
          baseMs: 30_000,
          maxMs: 120_000,
          random: () => r,
        });
        assert.ok(delay >= 0 && delay <= 120_000);
      }
    }
  });
});
