import test from "node:test";
import assert from "node:assert/strict";

import {
  SOMTODAY_AUTHORIZE_URL,
  SOMTODAY_NATIVE_CLIENT_ID,
  SOMTODAY_SSO_ATTEMPT_KEY,
  SOMTODAY_SSO_TTL_MS,
  SOMTODAY_WEB_CLAIMS,
  SOMTODAY_WEB_CLIENT_ID,
  SOMTODAY_WEB_REDIRECT_URI,
  buildSomtodayWebSsoUrl,
  clearSomtodaySsoAttempt,
  createSomtodaySsoStart,
  createSomtodaySsoVerifier,
  filterSomtodaySchools,
  formatSomtodayWebError,
  loadSomtodaySsoAttempt,
  normalizeSomtodaySchools,
  parseSomtodaySessionTokens,
  parseSomtodaySsoCallback,
  saveSomtodaySsoAttempt,
  somtodaySsoCodeChallenge,
  studentIdToPersonId,
} from "./somtoday-web.ts";

test("school response normalizes, trims and skips malformed/duplicate schools", () => {
  const schools = normalizeSomtodaySchools({
    schools: [
      { uuid: " u-1 ", naam: " School A ", plaats: " Amsterdam " },
      { uuid: "u-1", naam: "Duplicate", plaats: "X" },
      { uuid: "", naam: "No uuid", plaats: "Y" },
      { uuid: "u-2", naam: "School Z", plaats: null },
      "not-an-object",
    ],
  });
  assert.deepEqual(schools, [
    { uuid: "u-1", naam: "School A", plaats: "Amsterdam" },
    { uuid: "u-2", naam: "School Z", plaats: "" },
  ]);
  assert.deepEqual(normalizeSomtodaySchools(null), []);
  assert.deepEqual(normalizeSomtodaySchools({ schools: "nope" }), []);
});

test("school search filters case-insensitively on name and place", () => {
  const schools = [
    {
      uuid: "1",
      naam: "Accent Praktijkonderwijs",
      plaats: "Capelle aan den IJssel",
    },
    { uuid: "2", naam: "Scholengroep Penta", plaats: "Spijkenisse" },
    { uuid: "3", naam: "Gymnasium Rotterdam", plaats: "Rotterdam" },
  ];
  assert.equal(filterSomtodaySchools(schools, "").length, 3);
  assert.deepEqual(
    filterSomtodaySchools(schools, "  PENTA ").map((s) => s.uuid),
    ["2"],
  );
  assert.deepEqual(
    filterSomtodaySchools(schools, "ROTTERDAM").map((s) => s.uuid),
    ["3"],
  );
  assert.deepEqual(
    filterSomtodaySchools(schools, "IJSSEL").map((s) => s.uuid),
    ["1"],
  );
  assert.deepEqual(
    filterSomtodaySchools(schools, "gymnasium rotterdam").map((s) => s.uuid),
    ["3"],
  );
  assert.deepEqual(filterSomtodaySchools(schools, "bestaatniet"), []);
});

test("login response maps only browser token fields and provider", () => {
  const tokens = parseSomtodaySessionTokens({
    tokens: {
      accessToken: " access-marker ",
      refreshToken: "refresh-marker",
      expiresAt: "2030-01-02T03:04:05+00:00",
      apiBaseUrl: "https://api.somtoday.nl",
      clientId: SOMTODAY_NATIVE_CLIENT_ID,
      tenantUuid: "tenant-1",
      schoolName: "Fixture College",
      studentId: "987654321",
    },
    schoolName: "Fixture College",
    studentId: "987654321",
    idToken: "secret-id-marker",
    password: "secret-password-marker",
  });
  assert.ok(tokens);
  assert.equal(tokens!.provider, "somtoday");
  assert.equal(tokens!.accessToken, "access-marker");
  assert.equal(tokens!.refreshToken, "refresh-marker");
  assert.equal(tokens!.apiEndpoint, "https://api.somtoday.nl");
  assert.equal(tokens!.apiBaseUrl, "https://api.somtoday.nl");
  assert.equal(tokens!.clientId, SOMTODAY_NATIVE_CLIENT_ID);
  assert.equal(tokens!.tenantUuid, "tenant-1");
  assert.equal(tokens!.schoolName, "Fixture College");
  assert.equal(tokens!.studentId, "987654321");
  assert.equal(tokens!.personId, 987654321);
  const serialized = JSON.stringify(tokens);
  assert.ok(!serialized.includes("secret-id-marker"));
  assert.ok(!serialized.includes("secret-password-marker"));
  assert.ok(!serialized.includes("idToken"));
  assert.ok(!("id_token" in (tokens as unknown as Record<string, unknown>)));
});

test("refresh keeps browser-held metadata when fields are omitted/null", () => {
  const previous = {
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: "2000-01-01T00:00:00+00:00",
    apiEndpoint: "https://api.somtoday.nl",
    apiBaseUrl: "https://api.somtoday.nl",
    clientId: "somtoday-leerling-native",
    provider: "somtoday" as const,
    personId: 12345,
    tenantUuid: "tenant-1",
    schoolName: "Fixture College",
    studentId: "12345",
  };
  const fresh = parseSomtodaySessionTokens(
    {
      tokens: {
        accessToken: "new-access",
        expiresAt: "2030-01-02T03:04:05+00:00",
        clientId: null,
        tenantUuid: null,
        schoolName: null,
        studentId: null,
      },
      schoolName: null,
      studentId: null,
    },
    previous,
  );
  assert.ok(fresh);
  assert.equal(fresh!.provider, "somtoday");
  assert.equal(fresh!.accessToken, "new-access");
  // Core keeps the previous refresh token when the response omits it.
  assert.equal(fresh!.refreshToken, "old-refresh");
  assert.equal(fresh!.apiBaseUrl, "https://api.somtoday.nl");
  assert.equal(fresh!.apiEndpoint, "https://api.somtoday.nl");
  assert.equal(fresh!.clientId, "somtoday-leerling-native");
  assert.equal(fresh!.tenantUuid, "tenant-1");
  assert.equal(fresh!.schoolName, "Fixture College");
  assert.equal(fresh!.studentId, "12345");
  assert.equal(fresh!.personId, 12345);
});

test("non-numeric student ids stay strings and keep the previous personId", () => {
  assert.equal(studentIdToPersonId("12345"), 12345);
  assert.equal(studentIdToPersonId("12a"), null);
  assert.equal(studentIdToPersonId(""), null);
  assert.equal(studentIdToPersonId(null), null);
  const tokens = parseSomtodaySessionTokens(
    {
      tokens: {
        accessToken: "a",
        refreshToken: "r",
        expiresAt: "2030-01-02T03:04:05+00:00",
        apiBaseUrl: "https://api.somtoday.nl",
        studentId: "abc-123",
      },
    },
    {
      accessToken: "old",
      refreshToken: "old-r",
      expiresAt: "2000-01-01T00:00:00+00:00",
      apiEndpoint: "https://api.somtoday.nl",
      personId: 777,
    },
  );
  assert.ok(tokens);
  assert.equal(tokens!.studentId, "abc-123");
  assert.equal(tokens!.personId, 777);
  assert.equal(parseSomtodaySessionTokens({ tokens: {} }), null);
  assert.equal(parseSomtodaySessionTokens(null), null);
});

test("SSO error text is surfaced verbatim with em dash", () => {
  const sso =
    "Deze school logt in via single sign-on — gebruik de desktop-app.";
  assert.equal(formatSomtodayWebError(new Error(sso)), sso);
  assert.equal(formatSomtodayWebError({ message: `  ${sso}  ` }), sso);
  assert.equal(
    formatSomtodayWebError(null),
    "Somtoday-login is mislukt. Probeer het opnieuw.",
  );
});

test("web SSO start builds PKCE authorize URL with fragment response mode", async () => {
  assert.equal(createSomtodaySsoVerifier().length, 64);
  assert.equal(
    await somtodaySsoCodeChallenge(
      "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    ),
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  );
  const start = await createSomtodaySsoStart(
    " school-uuid ",
    "Fixture College",
    1_000,
  );
  assert.equal(start.attempt.schoolUuid, "school-uuid");
  assert.equal(start.attempt.schoolName, "Fixture College");
  assert.equal(start.attempt.createdAt, 1_000);
  assert.ok(start.attempt.verifier.length >= 43);
  assert.ok(start.attempt.state.length >= 24);
  const url = new URL(start.url);
  assert.equal(`${url.origin}${url.pathname}`, SOMTODAY_AUTHORIZE_URL);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), SOMTODAY_WEB_CLIENT_ID);
  assert.equal(url.searchParams.get("redirect_uri"), SOMTODAY_WEB_REDIRECT_URI);
  assert.equal(url.searchParams.get("scope"), "openid");
  assert.equal(
    url.searchParams.get("code_challenge"),
    await somtodaySsoCodeChallenge(start.attempt.verifier),
  );
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("state"), start.attempt.state);
  assert.equal(url.searchParams.get("response_mode"), "fragment");
  assert.equal(url.searchParams.get("tenant_uuid"), "school-uuid");
  assert.equal(url.searchParams.get("claims"), SOMTODAY_WEB_CLAIMS);

  const supplied = buildSomtodayWebSsoUrl({
    schoolUuid: "u",
    state: "s",
    codeChallenge: "c",
    authorizeUrl: "https://example.test/authorize?existing=1",
  });
  const suppliedUrl = new URL(supplied);
  assert.equal(suppliedUrl.searchParams.get("existing"), "1");
  assert.equal(suppliedUrl.searchParams.get("tenant_uuid"), "u");
});

test("web SSO callback parser accepts fragment URLs and enforces host/state", () => {
  const full =
    "https://leerling.somtoday.nl/oauth/callback#code=auth-code-marker&state=state-marker";
  assert.deepEqual(parseSomtodaySsoCallback(full, "state-marker"), {
    code: "auth-code-marker",
    state: "state-marker",
  });
  assert.deepEqual(
    parseSomtodaySsoCallback("  #code=auth-code-marker&state=state-marker\n"),
    { code: "auth-code-marker", state: "state-marker" },
  );
  assert.deepEqual(
    parseSomtodaySsoCallback(
      "leerling.somtoday.nl/oauth/callback?code=query-code&state=query-state",
    ),
    { code: "query-code", state: "query-state" },
  );
  assert.throws(
    () =>
      parseSomtodaySsoCallback(
        "https://evil.example/oauth/callback#code=auth-code-marker&state=state-marker",
      ),
    /geen Somtoday-loginlink/,
  );
  assert.throws(
    () =>
      parseSomtodaySsoCallback(
        "https://leerling.somtoday.nl/other#code=auth-code-marker&state=state-marker",
      ),
    /geen Somtoday-loginlink/,
  );
  assert.throws(
    () =>
      parseSomtodaySsoCallback(
        "https://leerling.somtoday.nl/oauth/callback#state=state-marker",
      ),
    /geen inlogcode/,
  );
  assert.throws(
    () =>
      parseSomtodaySsoCallback(
        "https://leerling.somtoday.nl/oauth/callback#code=auth-code-marker",
      ),
    /geen controlecode/,
  );
  assert.throws(
    () =>
      parseSomtodaySsoCallback(
        "https://leerling.somtoday.nl/oauth/callback#error=access_denied&state=state-marker",
      ),
    /geweigerd \(access_denied\)/,
  );
  try {
    parseSomtodaySsoCallback(full, "other-state");
    assert.fail("state mismatch must throw");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    assert.match(message, /hoort niet bij de huidige inlogpoging/);
    assert.ok(!message.includes("auth-code-marker"));
    assert.ok(!message.includes("state-marker"));
  }
});

test("web SSO callback parser rejects non-https links and never echoes OAuth details", () => {
  assert.throws(
    () =>
      parseSomtodaySsoCallback(
        "http://leerling.somtoday.nl/oauth/callback#code=auth-code-marker&state=state-marker",
      ),
    /geen Somtoday-loginlink/,
  );
  assert.throws(
    () =>
      parseSomtodaySsoCallback(
        "javascript:alert(1)//leerling.somtoday.nl/oauth/callback#code=auth-code-marker&state=state-marker",
      ),
    /geen Somtoday-loginlink/,
  );
  assert.deepEqual(
    parseSomtodaySsoCallback(
      "https://leerling.somtoday.nl/oauth/callback/#code=auth-code-marker&state=state-marker",
      "state-marker",
    ),
    { code: "auth-code-marker", state: "state-marker" },
  );
  try {
    parseSomtodaySsoCallback(
      "https://leerling.somtoday.nl/oauth/callback#error=access_denied&error_description=MARKER_SECRET_DESCRIPTION&state=state-marker",
    );
    assert.fail("OAuth error must throw");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    assert.match(message, /geweigerd \(access_denied\)/);
    assert.ok(!message.includes("MARKER_SECRET_DESCRIPTION"));
  }
});

test("web SSO attempt is session-stored with expiry and cleared on demand", () => {
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "sessionStorage",
  );
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  });
  try {
    const attempt = {
      schoolUuid: "u-1",
      schoolName: "Fixture College",
      verifier: "v".repeat(64),
      state: "state-marker",
      createdAt: 10_000,
    };
    saveSomtodaySsoAttempt(attempt);
    assert.deepEqual(loadSomtodaySsoAttempt(10_000), attempt);
    assert.ok(store.has(SOMTODAY_SSO_ATTEMPT_KEY));
    assert.equal(
      loadSomtodaySsoAttempt(10_000 + SOMTODAY_SSO_TTL_MS + 1),
      null,
    );
    assert.equal(store.has(SOMTODAY_SSO_ATTEMPT_KEY), false);
    saveSomtodaySsoAttempt(attempt);
    clearSomtodaySsoAttempt();
    assert.equal(loadSomtodaySsoAttempt(10_000), null);
  } finally {
    if (original) Object.defineProperty(globalThis, "sessionStorage", original);
    else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  }
});
