import test from "node:test";
import assert from "node:assert/strict";

import { DemoBackend, WebBackend, WebApiError } from "./backend.ts";
import { __resetWebCircuitForTests } from "./web-circuit.ts";
import { demoSessionTokens } from "./demo-mode.ts";
import {
  MAGISTER_SCHOOL_QUERY_MIN,
  formatMagisterLoginError,
  formatMagisterSchoolError,
  magisterSchoolQueryReady,
  normalizeMagisterSchools,
} from "./magister-web.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("magister school response normalizes, trims and skips malformed/duplicate entries", () => {
  const schools = normalizeMagisterSchools({
    schools: [
      { id: " id-1 ", name: " School A " },
      { id: "id-1", name: "School A" },
      { id: "id-1", name: "School A (vestiging)" },
      { id: "", name: "No id" },
      { id: "id-2", name: null },
      "not-an-object",
    ],
  });
  assert.deepEqual(schools, [
    { id: "id-1", name: "School A" },
    { id: "id-1", name: "School A (vestiging)" },
  ]);
  assert.deepEqual(normalizeMagisterSchools(null), []);
  assert.deepEqual(normalizeMagisterSchools({ schools: "nope" }), []);
});

test("magister school query waits for three trimmed characters", () => {
  assert.equal(MAGISTER_SCHOOL_QUERY_MIN, 3);
  assert.equal(magisterSchoolQueryReady("  ab  "), false);
  assert.equal(magisterSchoolQueryReady("  abc  "), true);
  assert.equal(
    formatMagisterSchoolError(new Error("  Scholenlijst kapot  ")),
    "Scholenlijst kapot",
  );
  assert.equal(
    formatMagisterSchoolError(null),
    "Scholen ophalen mislukt. Probeer het opnieuw.",
  );
});

test("formatMagisterLoginError passes 400/401 server messages through verbatim", () => {
  assert.equal(
    formatMagisterLoginError(
      new WebApiError(
        400,
        "  De Magister-login is verlopen of al gebruikt.  ",
        "r1",
      ),
    ),
    "De Magister-login is verlopen of al gebruikt.",
  );
  assert.equal(
    formatMagisterLoginError(new WebApiError(401, "School niet gevonden.")),
    "School niet gevonden.",
  );
  assert.equal(
    formatMagisterLoginError(
      new WebApiError(401, "Je moet eerst je wachtwoord wijzigen."),
    ),
    "Je moet eerst je wachtwoord wijzigen.",
  );
  assert.equal(
    formatMagisterLoginError(
      new WebApiError(429, "Te veel inlogpogingen, probeer het later opnieuw."),
    ),
    "Te veel inlogpogingen. Wacht een minuut en probeer het opnieuw.",
  );
});

test("formatMagisterLoginError maps generic errors via the legacy regexes", () => {
  assert.equal(
    formatMagisterLoginError(new Error("HTTP 429 too many requests")),
    "Te veel inlogpogingen. Wacht een minuut en probeer het opnieuw.",
  );
  assert.equal(
    formatMagisterLoginError(new Error("School niet gevonden")),
    "Deze school is niet gevonden. Controleer de schoolnaam.",
  );
  assert.equal(
    formatMagisterLoginError(new Error("HTTP 404")),
    "Deze school is niet gevonden. Controleer de schoolnaam.",
  );
  assert.equal(
    formatMagisterLoginError(new Error("401 unauthorized")),
    "Gebruikersnaam of wachtwoord is niet juist.",
  );
  assert.equal(
    formatMagisterLoginError(new Error("Ongeldig wachtwoord")),
    "Gebruikersnaam of wachtwoord is niet juist.",
  );
  assert.equal(
    formatMagisterLoginError(new Error("Server niet bereikbaar")),
    "Magister of de server is even niet bereikbaar. Probeer het over een minuut opnieuw.",
  );
  assert.equal(
    formatMagisterLoginError(new Error("HTTP 503")),
    "Magister of de server is even niet bereikbaar. Probeer het over een minuut opnieuw.",
  );
  assert.equal(
    formatMagisterLoginError(new Error("iets anders")),
    "iets anders",
  );
  assert.equal(formatMagisterLoginError(null), "Inloggen mislukt.");
});

function magisterTokens(extra: Record<string, unknown> = {}) {
  return {
    tokens: {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: "2030-01-01T00:00:00Z",
      apiEndpoint: "https://school.magister.net/api",
      personId: 42,
      ...extra,
    },
    accountId: "42",
  };
}

test("magister sso exchange probes health then sends one code/verifier/nonce POST", async () => {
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
      return jsonResponse(magisterTokens({ schoolName: "Fixture School" }));
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    const result = await be.magisterSsoExchange(
      "code-1",
      "v".repeat(64),
      "n-1",
    );
    assert.deepEqual(urls, [
      "https://api.test/api/health",
      "https://api.test/api/auth/sso/exchange",
    ]);
    assert.deepEqual(bodies, [
      { code: "code-1", codeVerifier: "v".repeat(64), nonce: "n-1" },
    ]);
    assert.equal(result.accountId, "42");
    assert.equal(result.tokens.accessToken, "access-1");
    assert.equal(
      (result.tokens as unknown as Record<string, unknown>)["schoolName"],
      "Fixture School",
    );
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("magister sso exchange maps 404 even when the body has another message", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/health"))
        return new Response("ok", { status: 200 });
      return jsonResponse({ error: "Route niet gevonden" }, 404);
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.magisterSsoExchange("code", "v".repeat(64), "nonce"),
      (e: unknown) =>
        e instanceof WebApiError &&
        e.status === 404 &&
        e.message === "De server is nog niet bijgewerkt.",
    );
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("magister sso exchange skips the POST when the health probe fails", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  let exchangeCalls = 0;
  try {
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/health"))
        return new Response("down", { status: 503 });
      exchangeCalls += 1;
      return jsonResponse(magisterTokens(), 200);
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.magisterSsoExchange("code", "v".repeat(64), "nonce"),
      (e: unknown) => e instanceof WebApiError && e.status === 503,
    );
    assert.equal(exchangeCalls, 0);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("magister sso exchange rejects an invalid success shape with 502", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/health"))
        return new Response("ok", { status: 200 });
      return jsonResponse({ tokens: { accessToken: "a" }, accountId: "1" });
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.magisterSsoExchange("code", "v".repeat(64), "nonce"),
      (e: unknown) =>
        e instanceof WebApiError &&
        e.status === 502 &&
        e.message === "Onverwacht antwoord van de server. Probeer het opnieuw.",
    );
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("demo backend magister sso exchange never touches fetch", async () => {
  const original = globalThis.fetch;
  let fetchCalls = 0;
  try {
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("fetch should not be called");
    }) as typeof fetch;
    const be = new DemoBackend();
    const result = await be.magisterSsoExchange("code", "verifier", "nonce");
    assert.equal(fetchCalls, 0);
    assert.equal(result.accountId, "demo-account");
    const demo = demoSessionTokens();
    assert.equal(result.tokens.accessToken, demo.accessToken);
    assert.equal(result.tokens.refreshToken, demo.refreshToken);
    assert.equal(result.tokens.apiEndpoint, demo.apiEndpoint);
    assert.equal(result.tokens.personId, demo.personId);
  } finally {
    globalThis.fetch = original;
  }
});

test("web backend searches schools and sends a picked tenantId on login", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  const urls: string[] = [];
  const bodies: unknown[] = [];
  try {
    globalThis.fetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/auth/schools")) {
        return jsonResponse({
          schools: [
            { id: "id-1", name: "Stedelijk Gymnasium" },
            { id: "", name: "Broken" },
          ],
        });
      }
      bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
      return jsonResponse({
        tokens: {
          accessToken: "a",
          refreshToken: "r",
          expiresAt: "2030-01-01T00:00:00Z",
          apiEndpoint: "https://school.magister.net/api",
          personId: 7,
        },
        accountId: "7",
      });
    }) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    assert.deepEqual(await be.magisterSchools("  Stedelijk Gym  "), [
      { id: "id-1", name: "Stedelijk Gymnasium" },
    ]);
    assert.equal(
      urls[0],
      "https://api.test/api/auth/schools?q=Stedelijk%20Gym",
    );
    assert.deepEqual(await be.magisterSchools("ab"), []);
    assert.equal(urls.length, 1);

    await be.login("Stedelijk Gymnasium", "user", "pw", "id-1");
    await be.login("Stedelijk Gymnasium", "user", "pw");
    assert.deepEqual(bodies, [
      {
        school: "Stedelijk Gymnasium",
        username: "user",
        password: "pw",
        tenantId: "id-1",
      },
      { school: "Stedelijk Gymnasium", username: "user", password: "pw" },
    ]);
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});

test("web backend maps school search errors to the server Dutch message", async () => {
  __resetWebCircuitForTests();
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      jsonResponse(
        {
          error: "Magister is druk, probeer het over een minuut opnieuw.",
          ref: "r1",
        },
        429,
      )) as typeof fetch;
    const be = new WebBackend("https://api.test/api");
    await assert.rejects(
      () => be.magisterSchools("abc"),
      (e: unknown) =>
        e instanceof WebApiError &&
        e.status === 429 &&
        e.ref === "r1" &&
        e.message.includes("druk"),
    );
  } finally {
    globalThis.fetch = original;
    __resetWebCircuitForTests();
  }
});
