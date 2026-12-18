import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";

import { WebApiError, WebBackend, SERVER_STARTING_MESSAGE } from "./backend.ts";
import { __resetWebCircuitForTests, getWebCircuit } from "./web-circuit.ts";
import {
  clearWebSession,
  loadWebSession,
  restoreWebSession,
  saveWebSession,
  webRequest,
} from "./web-session.ts";
import { sessionProvider } from "./provider.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function somtodayTokens(overrides: Record<string, unknown> = {}) {
  return {
    tokens: {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      apiBaseUrl: "https://api.somtoday.nl",
      clientId: "somtoday-leerling-native",
      tenantUuid: "tenant-1",
      schoolName: "Fixture College",
      studentId: "987654321",
      ...overrides,
    },
    schoolName: "Fixture College",
    studentId: "987654321",
  };
}

function somtodaySession(expired = false) {
  return {
    accessToken: "access-old",
    refreshToken: "refresh-old",
    expiresAt: new Date(
      Date.now() + (expired ? -60_000 : 3_600_000),
    ).toISOString(),
    apiEndpoint: "https://api.somtoday.nl",
    apiBaseUrl: "https://api.somtoday.nl",
    clientId: "somtoday-leerling-native",
    provider: "somtoday" as const,
    personId: 987654321,
    tenantUuid: "tenant-1",
    schoolName: "Fixture College",
    studentId: "987654321",
  };
}

test("web session stores and loads the provider with its metadata", async () => {
  await clearWebSession();
  try {
    const tokens = somtodaySession();
    await saveWebSession(tokens);
    const loaded = await loadWebSession();
    assert.deepEqual(loaded, tokens);
    assert.equal(sessionProvider(loaded), "somtoday");
    assert.equal(loaded!.schoolName, "Fixture College");
    assert.equal(loaded!.studentId, "987654321");
    assert.equal(loaded!.tenantUuid, "tenant-1");
  } finally {
    await clearWebSession();
  }
});

test("legacy web session without provider still defaults to magister", async () => {
  await clearWebSession();
  try {
    await saveWebSession({
      accessToken: "magister-a",
      refreshToken: "magister-r",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      apiEndpoint: "https://school.magister.net",
      personId: 7,
    });
    const loaded = await loadWebSession();
    assert.ok(loaded);
    assert.equal(sessionProvider(loaded), "magister");
  } finally {
    await clearWebSession();
  }
});

test("somtoday login sends one camelCase POST and maps server errors", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  const calls: Array<{ url: string; body?: unknown }> = [];
  try {
    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(url),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return jsonResponse(
        {
          error:
            "Deze school logt in via single sign-on — gebruik de desktop-app.",
          ref: "ref-sso",
        },
        400,
      );
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.somtodayLogin("school-uuid", "user", "secret-password"),
      (e: unknown) => {
        assert.ok(e instanceof WebApiError);
        assert.equal(e.status, 400);
        assert.equal(
          e.message,
          "Deze school logt in via single sign-on — gebruik de desktop-app.",
        );
        assert.equal(e.ref, "ref-sso");
        assert.ok(!e.withRef().includes("secret-password"));
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.test/api/somtoday/login");
    assert.deepEqual(calls[0]!.body, {
      schoolUuid: "school-uuid",
      username: "user",
      password: "secret-password",
    });
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("somtoday login never retries network failure, 429 or 503", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  try {
    let count = 0;
    globalThis.fetch = (async () => {
      count++;
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.somtodayLogin("u", "user", "pw"),
      (e: unknown) => e instanceof WebApiError && e.status === 0,
    );
    assert.equal(count, 1);

    count = 0;
    globalThis.fetch = (async () => {
      count++;
      return jsonResponse(
        {
          error: "Somtoday is druk, probeer het over een minuut opnieuw.",
          ref: "r429",
        },
        429,
      );
    }) as typeof fetch;
    await assert.rejects(
      () => be.somtodayLogin("u", "user", "pw"),
      (e: unknown) =>
        e instanceof WebApiError &&
        e.status === 429 &&
        e.ref === "r429" &&
        e.message.includes("Somtoday is druk"),
    );
    assert.equal(count, 1);

    count = 0;
    globalThis.fetch = (async () => {
      count++;
      return jsonResponse(
        { error: "Verversen tijdelijk niet mogelijk", ref: "r503" },
        503,
      );
    }) as typeof fetch;
    await assert.rejects(
      () => be.somtodayLogin("u", "user", "pw"),
      (e: unknown) =>
        e instanceof WebApiError && e.status === 503 && e.ref === "r503",
    );
    assert.equal(count, 1);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("somtoday login success maps provider, metadata and numeric personId", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      jsonResponse(somtodayTokens())) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    const result = await be.somtodayLogin("u", "user", "pw");
    assert.equal(result.tokens.provider, "somtoday");
    assert.equal(result.tokens.accessToken, "access-1");
    assert.equal(result.tokens.refreshToken, "refresh-1");
    assert.equal(result.tokens.apiBaseUrl, "https://api.somtoday.nl");
    assert.equal(result.tokens.apiEndpoint, "https://api.somtoday.nl");
    assert.equal(result.tokens.schoolName, "Fixture College");
    assert.equal(result.tokens.studentId, "987654321");
    assert.equal(result.tokens.personId, 987654321);
    assert.equal(result.accountId, "987654321");
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("somtoday sso exchange probes health then sends one code/verifier POST", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  const urls: string[] = [];
  const bodies: unknown[] = [];
  try {
    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const value = String(url);
      urls.push(value);
      if (value.endsWith("/health")) return new Response("ok", { status: 200 });
      bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
      return jsonResponse(
        somtodayTokens({
          clientId: "somtoday-leerling-web",
        }),
      );
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    const result = await be.somtodaySsoExchange(
      "auth-code-marker",
      "v".repeat(64),
    );
    assert.deepEqual(urls, [
      "https://api.test/api/health",
      "https://api.test/api/somtoday/sso/exchange",
    ]);
    assert.deepEqual(bodies, [
      { code: "auth-code-marker", codeVerifier: "v".repeat(64) },
    ]);
    assert.equal(result.tokens.clientId, "somtoday-leerling-web");
    assert.equal(result.tokens.provider, "somtoday");
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("somtoday sso exchange never retries a rejected code and skips POST when health fails", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  try {
    let exchangeCalls = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/health"))
        return new Response("ok", { status: 200 });
      exchangeCalls += 1;
      return jsonResponse(
        {
          error: "De Somtoday-login is verlopen of al gebruikt.",
          ref: "r-sso",
        },
        400,
      );
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.somtodaySsoExchange("used-code", "v".repeat(64)),
      (e: unknown) =>
        e instanceof WebApiError &&
        e.status === 400 &&
        e.ref === "r-sso" &&
        e.message.includes("verlopen"),
    );
    assert.equal(exchangeCalls, 1);

    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/health"))
        return new Response("down", { status: 503 });
      exchangeCalls += 1;
      return jsonResponse({}, 200);
    }) as typeof fetch;
    await assert.rejects(
      () => be.somtodaySsoExchange("fresh-code", "v".repeat(64)),
      (e: unknown) => e instanceof WebApiError && e.status === 503,
    );
    assert.equal(exchangeCalls, 1);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("somtoday call surfaces an upstream 502 as non-retryable instead of a cold start", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: "Somtoday is niet bereikbaar of had een tijdelijke storing.",
          ref: "ref-upstream",
          detail:
            "op=grades class=transient reason=upstream_http_status upstream=503",
        }),
        {
          status: 502,
          headers: {
            "Content-Type": "application/json",
            "x-friday-upstream": "somtoday",
          },
        },
      )) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.somtodayCall(somtodaySession(), "grades", {}),
      (e: unknown) =>
        e instanceof WebApiError &&
        e.status === 502 &&
        e.ref === "ref-upstream" &&
        e.nonRetryable === true &&
        e.message.includes("Somtoday is niet bereikbaar"),
    );
    assert.equal(getWebCircuit().failures, 0);
    assert.equal(getWebCircuit().status, "closed");
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("somtoday refresh probes health first and never calls refresh when probe fails", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  const urls: string[] = [];
  try {
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response("down", { status: 503 });
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.refresh(somtodaySession(true)),
      (e: unknown) =>
        e instanceof WebApiError &&
        e.status === 503 &&
        e.message === SERVER_STARTING_MESSAGE,
    );
    assert.deepEqual(urls, ["https://api.test/api/health"]);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("somtoday refresh does one POST, preserves metadata and is not retried on 503", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  try {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      if (String(url).endsWith("/health"))
        return new Response("ok", { status: 200 });
      return jsonResponse({ error: "upstream stuk", ref: "rr" }, 503);
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.refresh(somtodaySession(true)),
      (e: unknown) =>
        e instanceof WebApiError &&
        e.status === 503 &&
        e.ref === "rr" &&
        e.nonRetryable === true,
    );
    assert.equal(urls.filter((u) => u.endsWith("/health")).length, 1);
    assert.equal(urls.filter((u) => u.endsWith("/somtoday/refresh")).length, 1);

    urls.length = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      if (String(url).endsWith("/health"))
        return new Response("ok", { status: 200 });
      return jsonResponse(
        {
          tokens: {
            accessToken: "access-new",
            refreshToken: "refresh-new",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            apiBaseUrl: null,
            clientId: null,
            tenantUuid: null,
            schoolName: null,
            studentId: null,
          },
          schoolName: null,
          studentId: null,
        },
        200,
      );
    }) as typeof fetch;
    const fresh = await be.refresh(somtodaySession(true));
    assert.equal(fresh.provider, "somtoday");
    assert.equal(fresh.accessToken, "access-new");
    assert.equal(fresh.refreshToken, "refresh-new");
    assert.equal(fresh.schoolName, "Fixture College");
    assert.equal(fresh.studentId, "987654321");
    assert.equal(fresh.tenantUuid, "tenant-1");
    assert.equal(fresh.personId, 987654321);
    assert.equal(fresh.apiBaseUrl, "https://api.somtoday.nl");
    assert.equal(fresh.clientId, "somtoday-leerling-native");
    // Health GET must precede the single refresh POST.
    assert.ok(urls[0]!.endsWith("/health"));
    assert.ok(urls[1]!.endsWith("/somtoday/refresh"));
    assert.equal(urls.length, 2);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("restore preserves Somtoday tokens when refresh fails transiently", async () => {
  __resetWebCircuitForTests();
  await clearWebSession();
  const original = globalThis.fetch;
  try {
    const stored = somtodaySession(true);
    await saveWebSession(stored);
    let refreshCalls = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/health"))
        return new Response("ok", { status: 200 });
      refreshCalls++;
      return new Response("proxy", { status: 503 });
    }) as typeof fetch;
    const status = await restoreWebSession();
    assert.equal(status, "unavailable");
    assert.equal(refreshCalls, 1, "nonRetryable 503 must not replay refresh");
    const kept = await loadWebSession();
    assert.ok(kept, "tokens must be kept on transient failure");
    assert.equal(kept!.refreshToken, "refresh-old");
    assert.equal(sessionProvider(kept), "somtoday");
    assert.equal(kept!.schoolName, "Fixture College");
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
    await clearWebSession();
  }
});

test("restore clears a genuinely rejected Somtoday refresh (401 only)", async () => {
  __resetWebCircuitForTests();
  await clearWebSession();
  const original = globalThis.fetch;
  try {
    await saveWebSession(somtodaySession(true));
    let refreshCalls = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/health"))
        return new Response("ok", { status: 200 });
      refreshCalls++;
      return jsonResponse(
        { error: "Sessie verlopen, log opnieuw in.", ref: "r401" },
        401,
      );
    }) as typeof fetch;
    const status = await restoreWebSession();
    assert.equal(status, "logged_out");
    assert.equal(refreshCalls, 1);
    assert.equal(await loadWebSession(), null);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
    await clearWebSession();
  }
});

test("concurrent Somtoday requests refresh once and persist before using the new token", async () => {
  __resetWebCircuitForTests();
  await clearWebSession();
  const original = globalThis.fetch;
  try {
    await saveWebSession(somtodaySession(true));
    let currentRefresh = "refresh-old";
    let refreshCalls = 0;
    let rejected = 0;
    let persistedBeforeUse = false;
    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const u = String(url);
      if (u.endsWith("/health")) return new Response("ok", { status: 200 });
      if (u.endsWith("/somtoday/refresh")) {
        refreshCalls++;
        const body = JSON.parse(String(init?.body ?? "{}"));
        await new Promise((r) => setTimeout(r, 20));
        if (body.refreshToken !== currentRefresh) {
          rejected++;
          return jsonResponse(
            { error: "Sessie verlopen, log opnieuw in." },
            401,
          );
        }
        currentRefresh = "refresh-new";
        return jsonResponse(
          somtodayTokens({
            accessToken: "access-new",
            refreshToken: currentRefresh,
            apiBaseUrl: null,
            clientId: null,
            tenantUuid: null,
            schoolName: null,
            studentId: null,
          }),
        );
      }
      if (u.includes("/magister/")) {
        const stored = await loadWebSession();
        if (stored?.refreshToken === "refresh-new") persistedBeforeUse = true;
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth !== "Bearer access-new")
          return jsonResponse({ error: "stale token" }, 401);
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected fetch ${u}`);
    }) as typeof fetch;

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        webRequest<{ ok: boolean }>("GET", `thing/${i}`),
      ),
    );
    assert.ok(results.every((r) => r.ok));
    assert.equal(refreshCalls, 1, "single-use refresh must be spent once");
    assert.equal(rejected, 0);
    assert.equal(persistedBeforeUse, true, "rotated token saved before use");
    assert.equal(getWebCircuit().status, "closed");
    const stored = await loadWebSession();
    assert.ok(stored);
    assert.equal(stored!.refreshToken, "refresh-new");
    assert.equal(stored!.accessToken, "access-new");
    assert.equal(stored!.provider, "somtoday");
    assert.equal(stored!.schoolName, "Fixture College");
    assert.equal(stored!.studentId, "987654321");
    assert.equal(stored!.tenantUuid, "tenant-1");
    assert.equal(stored!.personId, 987654321);
    assert.equal(stored!.apiBaseUrl, "https://api.somtoday.nl");
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
    await clearWebSession();
  }
});

test("somtoday call posts camelCase body, returns raw op value and preserves 401", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  const calls: Array<{
    url: string;
    method: string;
    body: Record<string, unknown>;
  }> = [];
  try {
    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(url),
        method: String(init?.method ?? "GET"),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      if (calls.length === 1) return jsonResponse({ UuId: "account-uuid" });
      return jsonResponse({ error: "Sessie verlopen", ref: "call-401" }, 401);
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    const tokens = somtodaySession();
    const account = await be.somtodayCall<{ UuId: string }>(
      tokens,
      "account",
      {},
    );
    assert.equal(account.UuId, "account-uuid");
    assert.equal(calls[0]!.url, "https://api.test/api/somtoday/call");
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(calls[0]!.body, {
      op: "account",
      args: {},
      accessToken: "access-old",
      apiBaseUrl: "https://api.somtoday.nl",
      studentId: "987654321",
    });

    await assert.rejects(
      () =>
        be.somtodayCall(tokens, "grades", {
          schoolyearId: 42,
          peildatum: "2026-12-16",
        }),
      (e: unknown) =>
        e instanceof WebApiError && e.status === 401 && e.ref === "call-401",
    );
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1]!.body, {
      op: "grades",
      args: { schoolyearId: 42, peildatum: "2026-12-16" },
      accessToken: "access-old",
      apiBaseUrl: "https://api.somtoday.nl",
      studentId: "987654321",
    });
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("somtoday call never retries inside the backend method", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  try {
    let count = 0;
    globalThis.fetch = (async () => {
      count++;
      return jsonResponse({ error: "upstream stuk", ref: "r503" }, 503);
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.somtodayCall(somtodaySession(), "account", {}),
      (e: unknown) =>
        e instanceof WebApiError &&
        e.status === 503 &&
        e.message === SERVER_STARTING_MESSAGE,
    );
    assert.equal(count, 1);

    count = 0;
    globalThis.fetch = (async () => {
      count++;
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    await assert.rejects(
      () => be.somtodayCall(somtodaySession(), "account", {}),
      (e: unknown) => e instanceof WebApiError && e.status === 0,
    );
    assert.equal(count, 1);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("web session syncs the active provider on save, load and clear", async () => {
  __resetWebCircuitForTests();
  await clearWebSession();
  const { get } = await import("svelte/store");
  const { activeProvider, setActiveProvider } = await import("./provider.ts");
  try {
    setActiveProvider("somtoday");
    await saveWebSession(somtodaySession());
    assert.equal(get(activeProvider), "somtoday");
    setActiveProvider("magister");
    const loaded = await loadWebSession();
    assert.ok(loaded);
    assert.equal(get(activeProvider), "somtoday");
    await clearWebSession();
    assert.equal(get(activeProvider), "magister");
  } finally {
    setActiveProvider("magister");
    __resetWebCircuitForTests();
    await clearWebSession();
  }
});
