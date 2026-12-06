/**
 * Unit tests for the AI error taxonomy + retry policy (src/lib/ai-errors.ts).
 * Rust mirror: src-tauri/src/commands/ai.rs loop-policy tests.
 *
 * Phase 6 of fixes/friday-ai-upgrade-plan.md (items 6 + 8).
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/ai-errors.test.ts
 * or: pnpm test
 */
import test from "node:test";
import assert from "node:assert";
import RATE_CASES from "../../shared/ai-spec/rate-limit-cases.json" with { type: "json" };
import ERROR_CASES from "../../shared/ai-spec/error-cases.json" with { type: "json" };

import {
  MAX_CHAT_ATTEMPTS,
  RATE_LIMIT_DAILY_MESSAGE,
  RATE_LIMIT_WINDOW_MESSAGE,
  TOKEN_LIMIT_MESSAGE,
  normalizeProviderErrorText,
  parseRateLimit,
  classifyAiError,
  dedupeKey,
  parseToolArgs,
  retryDelayMs,
  scrubSecrets,
  withRetry,
} from "./ai-errors.ts";

class StatusError extends Error {
  status: number;
  retryAfterMs?: number;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

// ─── Taxonomy (plan item 8 table) ────────────────────────────────────────────

test("401/403 maps to invalid key with settings action", () => {
  const info = classifyAiError(new StatusError(401, "HTTP 401 — Unauthorized"));
  assert.strictEqual(info.kind, "invalid_key");
  assert.strictEqual(info.retryable, false);
  assert.strictEqual(info.action?.kind, "open-ai-settings");
  assert.match(info.message, /API-sleutel/);
});

test("desktop string errors classify the same way", () => {
  assert.strictEqual(
    classifyAiError("AI error: HTTP 429 Too Many Requests").kind,
    "rate_limited",
  );
  assert.strictEqual(
    classifyAiError("HTTP 404 model not found: gpt-9").kind,
    "model_not_found",
  );
  assert.strictEqual(
    classifyAiError("request failed with HTTP 503").kind,
    "server_busy",
  );
});

test("404 model maps to model_not_found", () => {
  const info = classifyAiError(new StatusError(404, "model_not_found"));
  assert.strictEqual(info.kind, "model_not_found");
  assert.strictEqual(info.action?.kind, "open-ai-settings");
});

test("429 is retryable without action", () => {
  const info = classifyAiError(new StatusError(429, "Te veel verzoeken"));
  assert.strictEqual(info.kind, "rate_limited");
  assert.strictEqual(info.retryable, true);
  assert.strictEqual(info.action, undefined);
});

test("context overflow maps to trim-and-retry", () => {
  const info = classifyAiError(
    new StatusError(
      400,
      "This model's maximum context length is 128000 tokens",
    ),
  );
  assert.strictEqual(info.kind, "context_too_long");
  assert.strictEqual(info.retryable, true);
});

test("502/503/504 map to server busy", () => {
  for (const s of [502, 503, 504]) {
    const info = classifyAiError(new StatusError(s, `HTTP ${s}`));
    assert.strictEqual(info.kind, "server_busy", `status ${s}`);
    assert.strictEqual(info.retryable, true);
  }
});

test("network failures map to offline with retry action", () => {
  const info = classifyAiError(new TypeError("Failed to fetch"));
  assert.strictEqual(info.kind, "offline");
  assert.strictEqual(info.retryable, true);
  assert.strictEqual(info.action?.kind, "retry");
  const zero = classifyAiError(
    new StatusError(0, "Geen verbinding met de server."),
  );
  assert.strictEqual(zero.kind, "offline");
});

test("abort maps to stopped, never retried", () => {
  const info = classifyAiError(new DOMException("Aborted", "AbortError"));
  assert.strictEqual(info.kind, "aborted");
  assert.strictEqual(info.retryable, false);
});

test("not configured maps to settings action", () => {
  const info = classifyAiError(
    new Error(
      "AI is niet geconfigureerd: vul een API-sleutel in bij Instellingen > AI Assistent.",
    ),
  );
  assert.strictEqual(info.kind, "not_configured");
  assert.strictEqual(info.action?.kind, "open-ai-settings");
});

test("shared error cases classify identically", () => {
  for (const c of ERROR_CASES.cases) {
    assert.strictEqual(
      classifyAiError(new Error(c.text)).kind,
      c.kind,
      `${c.name}: ${c.text}`,
    );
  }
});

test("array-shaped Google quota body normalizes and classifies as rate limit", () => {
  const raw =
    '[{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}]';
  const normalized = normalizeProviderErrorText(raw);
  assert.match(normalized, /You exceeded your current quota/);
  assert.match(normalized, /type=RESOURCE_EXHAUSTED/);
  const info = classifyAiError(raw);
  assert.strictEqual(info.kind, "rate_limited");
  assert.strictEqual(info.retryable, true);
});

test("413 request too large trims once and shows the friendly message", async () => {
  const info = classifyAiError(
    new Error("AI-fout (413): Request too large for model openai/gpt-oss-120b"),
  );
  assert.strictEqual(info.kind, "token_limit");
  assert.strictEqual(info.message, TOKEN_LIMIT_MESSAGE);
  assert.strictEqual(info.retryable, false);
  assert.ok(!String(info.detail).includes("Request too large"));
  // The tool loop does the one-shot trim; withRetry must not spin.
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        throw new StatusError(
          413,
          "AI-fout (413): Request too large for model",
        );
      },
      { sleep: async () => {} },
    ),
  );
  assert.strictEqual(calls, 1);
});

test("TPM/RPM long waits stop differently from TPD/RPD daily limits", () => {
  const window = classifyAiError(
    new StatusError(
      429,
      "Rate limit reached for tokens per minute (TPM): try again in 2m",
    ),
  );
  assert.strictEqual(window.kind, "rate_limited");
  assert.strictEqual(window.message, RATE_LIMIT_WINDOW_MESSAGE);
  assert.strictEqual(window.retryable, false);
  const daily = classifyAiError(
    new StatusError(
      429,
      "Rate limit reached for tokens per day (TPD): try again in 1h",
    ),
  );
  assert.strictEqual(daily.message, RATE_LIMIT_DAILY_MESSAGE);
  assert.strictEqual(daily.retryable, false);
  const short = classifyAiError(
    new StatusError(
      429,
      "Rate limit reached for requests per minute (RPM): try again in 12s",
    ),
  );
  assert.strictEqual(short.retryable, true);
});

test("friendly native rate-limit messages stay intact", () => {
  for (const message of [RATE_LIMIT_DAILY_MESSAGE, RATE_LIMIT_WINDOW_MESSAGE]) {
    const info = classifyAiError(new Error(message));
    assert.strictEqual(info.kind, "rate_limited");
    assert.strictEqual(info.message, message);
    assert.strictEqual(info.retryable, false);
  }
});

test("missing OpenCode session gets a Dutch next step, not a blind retry", () => {
  const info = classifyAiError(
    new Error(
      "AI-fout (400): MissingSessionID: Request is missing x-opencode-session",
    ),
  );
  assert.strictEqual(info.kind, "missing_session");
  assert.match(info.message, /sessie-ID/);
  assert.strictEqual(info.retryable, false);
});

test("unknown errors get a copy-detail action, no retry", () => {
  const info = classifyAiError(new Error("Something bizarre happened"));
  assert.strictEqual(info.kind, "unknown");
  assert.strictEqual(info.retryable, false);
  assert.strictEqual(info.action?.kind, "copy-detail");
});

test("400 without context wording is fatal with settings action", () => {
  const info = classifyAiError(new StatusError(400, "Bad request: neat freak"));
  assert.strictEqual(info.retryable, false);
  assert.strictEqual(info.action?.kind, "open-ai-settings");
});

test("empty assistant message maps to self-heal kind, Dutch, no blind retry", () => {
  const info = classifyAiError(
    new StatusError(
      400,
      "AI-fout (400): Assistant message must have either content or tool_calls, but not none. (type=invalid_request_assistant_message, code=3240)",
    ),
  );
  assert.strictEqual(info.kind, "invalid_assistant_message");
  assert.strictEqual(info.retryable, false);
  assert.match(info.message, /ruim het gesprek op/);
  const bare = classifyAiError("invalid_request_assistant_message: rejected");
  assert.strictEqual(bare.kind, "invalid_assistant_message");
});

test("invalid assistant message is never blind-retried", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        throw new StatusError(
          400,
          "Assistant message must have either content or tool_calls",
        );
      },
      { sleep: async () => {} },
    ),
  );
  assert.strictEqual(calls, 1);
});

test("details never leak secrets", () => {
  const info = classifyAiError(
    new Error("oops sk-abcdef123456789 and Bearer xyz-secret-here"),
  );
  assert.ok(!String(info.detail).includes("sk-abcdef"));
  assert.ok(!String(info.detail).includes("xyz-secret"));
});

// ─── Retry policy (plan item 6) ─────────────────────────────────────────────

test("429 then success calls twice", async () => {
  let calls = 0;
  const out = await withRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw new StatusError(429, "Te veel verzoeken");
      return "ok";
    },
    { sleep: async () => {} },
  );
  assert.strictEqual(out, "ok");
  assert.strictEqual(calls, 2);
});

test("401 is never retried", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        throw new StatusError(401, "HTTP 401");
      },
      { sleep: async () => {} },
    ),
  );
  assert.strictEqual(calls, 1);
});

test("gives up after 1 try + 2 retries", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        throw new StatusError(503, "HTTP 503");
      },
      { sleep: async () => {} },
    ),
  );
  assert.strictEqual(calls, MAX_CHAT_ATTEMPTS);
});

test("Retry-After is honoured over the computed backoff", async () => {
  const seen: number[] = [];
  await assert.rejects(
    withRetry(
      async () => {
        throw new StatusError(429, "slow down", 5000);
      },
      { sleep: async (ms) => void seen.push(ms) },
    ),
  );
  assert.deepStrictEqual(seen, [5000, 5000, 5000]);
});

test("backoff grows exponentially within the cap", () => {
  const d0 = retryDelayMs(0);
  const d1 = retryDelayMs(1);
  assert.ok(d0 >= 500 && d0 < 750, `d0=${d0}`);
  assert.ok(d1 >= 1000 && d1 < 1250, `d1=${d1}`);
  assert.ok(retryDelayMs(99) <= 8000 + 250);
});

test("shared rate-limit cases parse kind, numbers and wait", () => {
  for (const c of RATE_CASES.cases) {
    const got = parseRateLimit(c.text);
    assert.ok(got, c.name);
    assert.strictEqual(got.kind, c.expected.kind, `${c.name}: kind`);
    if ("limit" in c.expected)
      assert.strictEqual(got.limit, c.expected.limit, `${c.name}: limit`);
    if ("used" in c.expected)
      assert.strictEqual(got.used, c.expected.used, `${c.name}: used`);
    if ("requested" in c.expected)
      assert.strictEqual(
        got.requested,
        c.expected.requested,
        `${c.name}: requested`,
      );
    assert.strictEqual(got.waitMs, c.expected.waitMs, `${c.name}: waitMs`);
  }
});

test("abort during backoff stops without another attempt", async () => {
  const ctrl = new AbortController();
  let calls = 0;
  const pending = withRetry(
    async () => {
      calls += 1;
      throw new StatusError(503, "HTTP 503");
    },
    { signal: ctrl.signal },
  );
  setTimeout(() => ctrl.abort(), 50);
  await assert.rejects(pending, /Abort/);
  assert.strictEqual(calls, 1);
});

// ─── Args + dedupe helpers ──────────────────────────────────────────────────

test("parseToolArgs accepts objects, parses strings, rejects junk", () => {
  assert.deepStrictEqual(parseToolArgs({ a: 1 }), { ok: true, args: { a: 1 } });
  assert.deepStrictEqual(parseToolArgs('{"a":1}'), {
    ok: true,
    args: { a: 1 },
  });
  const bad = parseToolArgs("{oops");
  assert.strictEqual(bad.ok, false);
  if (!bad.ok)
    assert.match(bad.message, /Ongeldige argumenten.*probeer opnieuw/);
  const arr = parseToolArgs([1, 2]);
  assert.strictEqual(arr.ok, false);
});

test("dedupeKey ignores key order", () => {
  assert.strictEqual(
    dedupeKey("t", { a: 1, b: 2 }),
    dedupeKey("t", { b: 2, a: 1 }),
  );
  assert.notStrictEqual(dedupeKey("t", { a: 1 }), dedupeKey("t", { a: 2 }));
  assert.notStrictEqual(dedupeKey("t1", { a: 1 }), dedupeKey("t2", { a: 1 }));
});
