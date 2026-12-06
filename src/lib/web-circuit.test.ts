/**
 * Circuit breaker: 2 verbindingsfouten → 60 s open, mislukte probes
 * verdubbelen tot 5 min, succes reset, 401/429 tellen niet mee en de
 * health-probe sluit de breaker.
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/web-circuit.test.ts
 */
import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert";
import { get } from "svelte/store";

import {
  WEB_CIRCUIT_OPEN_MS,
  WEB_CIRCUIT_MAX_OPEN_MS,
  __resetWebCircuitForTests,
  __setWebCircuitForTests,
  createWebCircuit,
  isHealthProbeDue,
  noteWebServerFailure,
  probeServerHealth,
  recordWebFailure,
  recordWebProbeFailure,
  recordWebSuccess,
  serverEpoch,
  webCircuit,
} from "./web-circuit.ts";
import { WebApiError, WebBackend, assertServerOnline } from "./backend.ts";

const T0 = 1_000_000;

function tripCircuit(): void {
  noteWebServerFailure(new TypeError("Failed to fetch"));
  noteWebServerFailure(new TypeError("Failed to fetch"));
  assert.strictEqual(get(webCircuit).status, "open");
}

test("two consecutive failures open the breaker for 60 seconds", () => {
  let state = createWebCircuit();
  assert.strictEqual(state.status, "closed");

  state = recordWebFailure(state, new TypeError("Failed to fetch"), T0);
  assert.strictEqual(state.status, "closed");
  assert.strictEqual(state.failures, 1);

  state = recordWebFailure(state, new TypeError("Failed to fetch"), T0 + 500);
  assert.strictEqual(state.status, "open");
  assert.strictEqual(state.failures, 2);
  assert.strictEqual(state.openUntil, T0 + 500 + WEB_CIRCUIT_OPEN_MS);
  assert.strictEqual(state.nextProbeAt, state.openUntil);
  assert.strictEqual(isHealthProbeDue(state, T0 + 499), false);
  assert.strictEqual(isHealthProbeDue(state, state.nextProbeAt), true);
});

test("failed probes double the window up to five minutes, success resets", () => {
  let state = createWebCircuit();
  state = recordWebFailure(state, new Error("offline"), T0);
  state = recordWebFailure(state, new Error("offline"), T0);
  assert.strictEqual(state.openMs, WEB_CIRCUIT_OPEN_MS);

  state = recordWebProbeFailure(state, new Error("still down"), T0 + 60_000);
  assert.strictEqual(state.openMs, WEB_CIRCUIT_OPEN_MS * 2);
  state = recordWebProbeFailure(state, new Error("still down"), T0 + 180_000);
  assert.strictEqual(state.openMs, WEB_CIRCUIT_OPEN_MS * 4);
  state = recordWebProbeFailure(state, new Error("still down"), T0 + 420_000);
  assert.strictEqual(state.openMs, WEB_CIRCUIT_MAX_OPEN_MS);
  state = recordWebProbeFailure(state, new Error("still down"), T0 + 720_000);
  assert.strictEqual(state.openMs, WEB_CIRCUIT_MAX_OPEN_MS);

  state = recordWebSuccess(state, T0 + 1_020_000);
  assert.strictEqual(state.status, "closed");
  assert.strictEqual(state.failures, 0);
  assert.strictEqual(state.openUntil, 0);
  assert.strictEqual(state.lastError, null);
});

test("401 and 429 responses count as reachable, not as failures", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  const tokens = {
    accessToken: "a",
    refreshToken: "r",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    apiEndpoint: "https://school.magister.net",
    personId: 7,
  };
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "nope" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(() => be.magister(tokens, "GET", "x"));
    assert.strictEqual(get(webCircuit).status, "closed");

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "slow down" }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(() => be.magister(tokens, "GET", "x"));
    assert.strictEqual(get(webCircuit).status, "closed");
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("two 503 responses open the breaker; writes fail fast with Dutch 503", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  const tokens = {
    accessToken: "a",
    refreshToken: "r",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    apiEndpoint: "https://school.magister.net",
    personId: 7,
  };
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "down" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(() => be.magister(tokens, "GET", "x"));
    assert.strictEqual(get(webCircuit).status, "closed");
    await assert.rejects(() => be.magister(tokens, "GET", "x"));
    assert.strictEqual(get(webCircuit).status, "open");

    assert.throws(
      () => assertServerOnline(),
      (e: unknown) =>
        e instanceof WebApiError &&
        e.status === 503 &&
        /Server niet bereikbaar/.test(e.message),
    );
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("health probe closes the breaker and bumps serverEpoch", async () => {
  __resetWebCircuitForTests();
  tripCircuit();
  const epochBefore = get(serverEpoch);
  const original = globalThis.fetch;
  let called = 0;
  try {
    globalThis.fetch = (async () => {
      called++;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    // Not due yet: no request, state unchanged.
    assert.strictEqual(
      await probeServerHealth("https://api.test/api/health"),
      false,
    );
    assert.strictEqual(called, 0);
    assert.strictEqual(get(webCircuit).status, "open");

    // Force the probe time into the past, then probe successfully.
    const state = get(webCircuit);
    __setWebCircuitForTests({ ...state, nextProbeAt: Date.now() - 1 });
    assert.strictEqual(
      await probeServerHealth("https://api.test/api/health"),
      true,
    );
    assert.strictEqual(called, 1);
    assert.strictEqual(get(webCircuit).status, "closed");
    assert.strictEqual(get(serverEpoch), epochBefore + 1);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("a failed health probe keeps the breaker open and doubles the delay", async () => {
  __resetWebCircuitForTests();
  tripCircuit();
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response("sleeping", { status: 503 })) as typeof fetch;
    const state = get(webCircuit);
    __setWebCircuitForTests({ ...state, nextProbeAt: Date.now() - 1 });
    assert.strictEqual(
      await probeServerHealth("https://api.test/api/health"),
      false,
    );
    assert.strictEqual(get(webCircuit).status, "open");
    assert.ok(get(webCircuit).openMs > WEB_CIRCUIT_OPEN_MS);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});
