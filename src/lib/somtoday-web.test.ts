import test from "node:test";
import assert from "node:assert/strict";

import {
  SOMTODAY_NATIVE_CLIENT_ID,
  filterSomtodaySchools,
  formatSomtodayWebError,
  normalizeSomtodaySchools,
  parseSomtodaySessionTokens,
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
