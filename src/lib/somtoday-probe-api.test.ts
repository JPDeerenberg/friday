import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";

import { WebApiError, WebBackend, type SessionTokens } from "./backend.ts";
import { __resetWebCircuitForTests } from "./web-circuit.ts";
import {
  clearWebSession,
  loadWebSession,
  saveWebSession,
} from "./web-session.ts";
import {
  extractWebProbeFailure,
  runSomtodayWebRefreshTest,
} from "./somtoday-probe-api.ts";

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

function storedSession(overrides: Partial<SessionTokens> = {}): SessionTokens {
  return {
    accessToken: "access-old",
    refreshToken: "refresh-old",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    apiEndpoint: "https://api.somtoday.nl",
    apiBaseUrl: "https://api.somtoday.nl",
    clientId: "somtoday-leerling-native",
    provider: "somtoday",
    personId: 987654321,
    tenantUuid: "tenant-1",
    schoolName: "Fixture College",
    studentId: "987654321",
    ...overrides,
  };
}

test("probe availability is a single GET and fails closed", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  const calls: string[] = [];
  try {
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return jsonResponse({ error: "niet gevonden" }, 404);
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    assert.equal(await be.somtodayProbeAvailable(), false);
    assert.deepEqual(calls, ["https://api.test/api/somtoday/probe/available"]);

    calls.length = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return jsonResponse({ enabled: true, version: "2.27.0" });
    }) as typeof fetch;
    assert.equal(await be.somtodayProbeAvailable(), true);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("probe login sends one POST with probe flag and carries failure report", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  try {
    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return jsonResponse(
        {
          error: "Onjuiste gebruikersnaam of wachtwoord.",
          ref: "ref-probe-login",
          loginTrace: { success: false, error_class: "wrong_credentials" },
          report: {
            metadata: {
              generated_at: "2026-12-16T12:00:00Z",
              overall_available: false,
              error_class: "wrong_credentials",
            },
            login: { success: false, error_class: "wrong_credentials" },
            requests: [],
            mapper_health: [],
            questions: {},
          },
        },
        401,
      );
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.somtodayLoginProbe("school-uuid", "user", "secret-password"),
      (e: unknown) => {
        assert.ok(e instanceof WebApiError);
        assert.equal(e.status, 401);
        assert.equal(e.ref, "ref-probe-login");
        assert.equal(e.message, "Onjuiste gebruikersnaam of wachtwoord.");
        assert.ok(!e.message.includes("secret-password"));
        const failure = extractWebProbeFailure(e);
        assert.ok(failure.report);
        assert.equal(
          (failure.report as Record<string, Record<string, unknown>>)
            .metadata?.["error_class"],
          "wrong_credentials",
        );
        assert.deepEqual(failure.loginTrace, {
          success: false,
          error_class: "wrong_credentials",
        });
        return true;
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.test/api/somtoday/login");
    assert.deepEqual(calls[0]!.body, {
      schoolUuid: "school-uuid",
      username: "user",
      password: "secret-password",
      probe: true,
    });
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("probe login success returns tokens and loginTrace", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      jsonResponse({
        ...somtodayTokens(),
        loginTrace: { success: true, token: { expires_in: 3600 } },
      })) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    const result = await be.somtodayLoginProbe("school-uuid", "user", "pw");
    assert.equal(result.tokens.provider, "somtoday");
    assert.equal(result.tokens.studentId, "987654321");
    assert.deepEqual(result.loginTrace, {
      success: true,
      token: { expires_in: 3600 },
    });
    const serialized = JSON.stringify(result.loginTrace);
    assert.ok(!serialized.includes("access-1"));
    assert.ok(!serialized.includes("refresh-1"));
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("probe run sends one camelCase POST and never retries", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  try {
    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return jsonResponse({
        metadata: {
          generated_at: "2026-12-16T12:00:00Z",
          overall_available: true,
          error_class: null,
        },
        login: { success: true },
        requests: [],
        mapper_health: [],
        questions: {},
      });
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    const report = await be.somtodayProbeRun(storedSession(), {
      success: true,
    });
    assert.equal(
      (report["metadata"] as Record<string, unknown>)["overall_available"],
      true,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.test/api/somtoday/probe/run");
    assert.deepEqual(calls[0]!.body, {
      accessToken: "access-old",
      apiBaseUrl: "https://api.somtoday.nl",
      studentId: "987654321",
      loginTrace: { success: true },
    });

    calls.length = 0;
    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return jsonResponse({ error: "Testmodus mislukt.", ref: "r502" }, 502);
    }) as typeof fetch;
    await assert.rejects(
      () => be.somtodayProbeRun(storedSession()),
      (e: unknown) =>
        e instanceof WebApiError && e.status === 502 && e.ref === "r502",
    );
    assert.equal(calls.length, 1);
    assert.equal("loginTrace" in calls[0]!.body, false);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("web refresh test probes health once, rotates and persists tokens", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  await clearWebSession();
  const calls: string[] = [];
  try {
    await saveWebSession(storedSession());
    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const href = String(url);
      calls.push(href);
      if (href.endsWith("/health")) {
        return new Response("ok", {
          status: 200,
          headers: { Date: new Date().toUTCString() },
        });
      }
      if (href.endsWith("/somtoday/refresh")) {
        assert.equal(init?.method, "POST");
        return jsonResponse(somtodayTokens({ refreshToken: "refresh-new" }));
      }
      throw new Error(`unexpected ${href}`);
    }) as typeof fetch;
    const outcome = await runSomtodayWebRefreshTest();
    assert.deepEqual(outcome.result, {
      ok: true,
      refreshTokenPresent: true,
      rotated: true,
    });
    assert.equal(outcome.tokens?.refreshToken, "refresh-new");
    assert.equal(
      calls.filter((url) => url.endsWith("/somtoday/refresh")).length,
      1,
    );
    const stored = await loadWebSession();
    assert.equal(stored?.refreshToken, "refresh-new");
    assert.equal(stored?.provider, "somtoday");
  } finally {
    globalThis.fetch = original;
    await clearWebSession();
    __resetWebCircuitForTests();
  }
});

test("web refresh test clears session on 401 and keeps it on transient 503", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  await clearWebSession();
  try {
    await saveWebSession(storedSession());
    let refreshPosts = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response("ok", { status: 200 });
      if (href.endsWith("/somtoday/refresh")) {
        refreshPosts++;
        return jsonResponse(
          { error: "Sessie verlopen, log opnieuw in.", ref: "r401" },
          401,
        );
      }
      throw new Error(`unexpected ${href}`);
    }) as typeof fetch;
    const rejected = await runSomtodayWebRefreshTest();
    assert.equal(rejected.result.ok, false);
    assert.equal(rejected.result.refreshTokenPresent, true);
    assert.equal(rejected.result.rotated, false);
    assert.equal(rejected.result.detail, "Sessie verlopen, log opnieuw in.");
    assert.equal(rejected.tokens, null);
    assert.equal(refreshPosts, 1);
    assert.equal(await loadWebSession(), null);

    await saveWebSession(storedSession());
    refreshPosts = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith("/health")) return new Response("ok", { status: 200 });
      if (href.endsWith("/somtoday/refresh")) {
        refreshPosts++;
        return jsonResponse({ error: "Verversen mislukt.", ref: "r503" }, 503);
      }
      throw new Error(`unexpected ${href}`);
    }) as typeof fetch;
    const transient = await runSomtodayWebRefreshTest();
    assert.equal(transient.result.ok, false);
    assert.equal(transient.result.refreshTokenPresent, true);
    assert.equal(transient.result.rotated, false);
    assert.ok(transient.tokens);
    assert.equal(refreshPosts, 1);
    const stillStored = await loadWebSession();
    assert.equal(stillStored?.refreshToken, "refresh-old");
  } finally {
    globalThis.fetch = original;
    await clearWebSession();
    __resetWebCircuitForTests();
  }
});

test("extractWebProbeFailure ignores non-probe errors safely", () => {
  assert.deepEqual(extractWebProbeFailure(new Error("secret-marker")), {
    report: null,
    loginTrace: undefined,
  });
  const error = new WebApiError(400, "SSO", "r", undefined, {
    probeReport: { metadata: { error_class: "sso_required" } },
    loginTrace: { success: false },
  });
  const failure = extractWebProbeFailure(error);
  assert.equal(
    (failure.report as Record<string, Record<string, unknown>>).metadata?.[
      "error_class"
    ],
    "sso_required",
  );
  assert.deepEqual(failure.loginTrace, { success: false });
});
