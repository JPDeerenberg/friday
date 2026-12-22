import test from "node:test";
import assert from "node:assert/strict";

import { WebBackend, WebApiError } from "./backend.ts";
import { __resetWebCircuitForTests } from "./web-circuit.ts";
import {
  MAGISTER_SCHOOL_QUERY_MIN,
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
