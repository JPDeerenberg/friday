import test from "node:test";
import assert from "node:assert/strict";

import {
  formatSomtodayError,
  normalizeSomtodayStatus,
  normalizeSomtodaySummary,
} from "./somtoday-api.ts";

test("summary normalization exposes only non-secret metadata", () => {
  const summary = normalizeSomtodaySummary({
    schoolName: "Fixture College",
    studentId: "987654321",
    tenantUuid: "tenant-1",
    authenticated: true,
    accessToken: "secret-access-marker",
    refreshToken: "secret-refresh-marker",
    idToken: "secret-id-marker",
  });
  assert.deepEqual(summary, {
    schoolName: "Fixture College",
    studentId: "987654321",
    tenantUuid: "tenant-1",
    authenticated: true,
  });
  const serialized = JSON.stringify(summary);
  assert.ok(!serialized.includes("secret-"));
});

test("summary normalization accepts snake_case and invalid payloads", () => {
  assert.deepEqual(
    normalizeSomtodaySummary({
      school_name: "  School  ",
      student_id: " 42 ",
      tenant_uuid: "t",
      authenticated: true,
    }),
    {
      schoolName: "School",
      studentId: "42",
      tenantUuid: "t",
      authenticated: true,
    },
  );
  assert.deepEqual(normalizeSomtodaySummary(null), {
    schoolName: null,
    studentId: null,
    tenantUuid: null,
    authenticated: false,
  });
  assert.deepEqual(
    normalizeSomtodaySummary({
      schoolName: "",
      studentId: 123,
      authenticated: "true",
    }),
    {
      schoolName: null,
      studentId: null,
      tenantUuid: null,
      authenticated: false,
    },
  );
});

test("restore status normalization mirrors Magister tri-state", () => {
  assert.equal(normalizeSomtodayStatus("restored"), "restored");
  assert.equal(normalizeSomtodayStatus("LOGGED_OUT"), "logged_out");
  assert.equal(normalizeSomtodayStatus('"unavailable"'), "unavailable");
  assert.equal(normalizeSomtodayStatus({ Restored: null }), "restored");
  assert.equal(normalizeSomtodayStatus({ LoggedOut: null }), "logged_out");
  assert.equal(
    normalizeSomtodayStatus({ status: "unavailable" }),
    "unavailable",
  );
  assert.equal(normalizeSomtodayStatus("bogus"), "unavailable");
  assert.equal(normalizeSomtodayStatus(undefined), "unavailable");
});

test("error formatting gives a Dutch fallback and preserves safe messages", () => {
  assert.equal(
    formatSomtodayError("Somtoday is niet ingeschakeld in deze build."),
    "Somtoday is niet ingeschakeld in deze build.",
  );
  assert.equal(
    formatSomtodayError(new Error("Geen geldige Somtoday-callback gevonden.")),
    "Geen geldige Somtoday-callback gevonden.",
  );
  assert.equal(
    formatSomtodayError(""),
    "Somtoday-login is mislukt. Probeer het opnieuw.",
  );
  assert.equal(
    formatSomtodayError(null),
    "Somtoday-login is mislukt. Probeer het opnieuw.",
  );
});
