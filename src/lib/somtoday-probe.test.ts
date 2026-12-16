import test from "node:test";
import assert from "node:assert/strict";

import {
  fallbackLoginFailureReport,
  fallbackProbeFailureReport,
  mergeRefreshTestIntoReport,
  normalizeLoginTrace,
  normalizeProbeReport,
  normalizeRefreshTestResult,
  parseProbeReport,
  probeAnswerLabel,
  probeReportFilename,
  refreshTestStatus,
  serializeProbeReport,
} from "./somtoday-probe.ts";

function coreReport() {
  return {
    metadata: {
      generated_at: "2026-12-16T12:00:00Z",
      overall_available: true,
      error_class: null,
    },
    login: {
      events: [
        {
          kind: "get",
          host_path: "inloggen.somtoday.nl/oauth2/authorize",
          status: 302,
          note: null,
        },
      ],
      login_pages: [
        {
          field_names: ["username", "password"],
          has_username: true,
          has_password: true,
          sso_links_present: true,
          sso_provider_count: 1,
        },
      ],
      state: "verified",
      oauth_error_codes: [],
      token: {
        endpoint_host_path: "inloggen.somtoday.nl/oauth2/token",
        status: 200,
        claim_names: ["sub", "exp", "leerlingen"],
        expires_in: 3600,
        refresh_token_present: true,
        refresh_rotated: false,
        oauth_error_code: null,
      },
      refresh: null,
      success: true,
      error_class: null,
    },
    requests: [
      {
        domain: "account",
        method: "GET",
        path_template: "/rest/v1/account/me?additional=restricties",
        status: 200,
        ok: true,
        available: true,
        skipped_reason: null,
        count: 1,
        note: null,
        error_class: null,
        json_paths: [
          { path: "items[].naam", types: ["string"], null_count: 0, count: 1 },
        ],
        allowed_values: {},
        patterns: {},
        contains_verval: {},
      },
      {
        domain: "timetable_week",
        method: "GET",
        path_template:
          "/rest/v1/afspraakitems/{student}/jaar/{iso_year}/week/{iso_week}",
        status: 403,
        ok: false,
        available: false,
        skipped_reason: null,
        count: null,
        note: "week_offset=0",
        error_class: "api_not_available_http_403",
        json_paths: [],
        allowed_values: {},
        patterns: {},
        contains_verval: {},
      },
      {
        domain: "grade_overview_previous",
        method: "GET",
        path_template:
          "/rest/v1/geldendvoortgangsdossierresultaten/leerling/cijferoverzicht/{student}",
        status: null,
        ok: false,
        available: false,
        skipped_reason: "no_previous_placement",
        count: null,
        note: null,
        error_class: null,
        json_paths: [],
        allowed_values: {},
        patterns: {},
        contains_verval: {},
      },
    ],
    mapper_health: [
      {
        target: "timetable",
        received: 10,
        mapped: 9,
        dropped: 1,
        empty_target_fields: ["Lokatie"],
      },
    ],
    questions: {
      cancelled_lesson_shown: true,
      test_shown: false,
      letter_grade_shown: null,
      retake_shown: true,
    },
  };
}

test("filename uses the local calendar date, never a UTC slice", () => {
  const localNight = new Date(2026, 11, 16, 0, 30, 0);
  assert.equal(
    probeReportFilename(localNight),
    "somtoday-testrapport-2026-12-16.json",
  );
  assert.equal(
    probeReportFilename(new Date(2027, 0, 1, 23, 59, 0)),
    "somtoday-testrapport-2027-01-01.json",
  );
});

test("report parse/serialize accepts object JSON and rejects non-objects", () => {
  const value = serializeProbeReport(coreReport());
  assert.ok(value.includes('\n  "metadata"'));
  const parsed = parseProbeReport(value);
  assert.ok(parsed);
  assert.equal(parseProbeReport("not json"), null);
  assert.equal(parseProbeReport("[1,2]"), null);
  assert.equal(parseProbeReport(null), null);
  assert.throws(() => serializeProbeReport([]), /Ongeldig testrapport/);
});

test("normalizes core report summary without exposing raw values", () => {
  const view = normalizeProbeReport(coreReport());
  assert.equal(view.overall, "ja");
  assert.equal(view.errorClass, null);

  assert.deepEqual(view.loginTrace.fieldsFound, [
    "username",
    "password",
    "sso_links",
  ]);
  assert.deepEqual(view.loginTrace.fieldNames, ["username", "password"]);
  assert.deepEqual(view.loginTrace.claimNames, ["sub", "exp", "leerlingen"]);
  assert.equal(view.loginTrace.expiresIn, 3600);
  assert.equal(view.loginTrace.refreshTokenPresent, true);
  assert.equal(view.loginTrace.rotated, false);
  assert.deepEqual(view.loginTrace.errors, []);
  assert.ok(
    view.loginTrace.trace.some((line) =>
      line.includes("inloggen.somtoday.nl/oauth2/authorize"),
    ),
  );
  assert.ok(view.loginTrace.trace.includes("state: verified"));

  assert.equal(view.requests.length, 3);
  assert.deepEqual(view.requests[0], {
    domain: "account",
    path: "/rest/v1/account/me?additional=restricties",
    status: "200",
    count: 1,
    available: true,
    skipped: false,
    skipReason: "",
    note: "",
  });
  assert.equal(view.requests[1].available, false);
  assert.equal(view.requests[1].status, "403");
  assert.equal(
    view.requests[1].note,
    "week_offset=0 · api_not_available_http_403",
  );
  assert.equal(view.requests[2].skipped, true);
  assert.equal(view.requests[2].skipReason, "no_previous_placement");

  assert.deepEqual(view.mapperHealth, [
    {
      domain: "timetable",
      received: 10,
      mapped: 9,
      dropped: 1,
      emptyFields: ["Lokatie"],
    },
  ]);
  assert.deepEqual(view.questions, [
    { question: "Geannuleerde les zichtbaar", answer: "ja" },
    { question: "Toets zichtbaar", answer: "nee" },
    { question: "Lettercijfer zichtbaar", answer: "onbekend" },
    { question: "Herkansing zichtbaar", answer: "ja" },
  ]);
  assert.equal(probeAnswerLabel("ja"), "Ja");
  assert.equal(probeAnswerLabel("nee"), "Nee");
  assert.equal(probeAnswerLabel("onbekend"), "Onbekend");
});

test("login failure report keeps error class, trace and no requests", () => {
  const report = {
    metadata: {
      generated_at: "2026-12-16T12:00:00Z",
      overall_available: false,
      error_class: "wrong_credentials",
    },
    login: {
      events: [
        {
          kind: "post",
          host_path: "inloggen.somtoday.nl/login/submit",
          status: 200,
          note: "form_submit",
        },
      ],
      login_pages: [
        {
          field_names: [
            "usernameFieldPanel:usernameFieldPanel_body:usernameField",
          ],
          has_username: true,
          has_password: true,
          sso_links_present: false,
          sso_provider_count: 0,
        },
      ],
      oauth_error_codes: ["access_denied"],
      success: false,
      error_class: "wrong_credentials",
    },
    requests: [],
    mapper_health: [],
    questions: {
      cancelled_lesson_shown: null,
      test_shown: null,
      letter_grade_shown: null,
      retake_shown: null,
    },
  };
  const view = normalizeProbeReport(report);
  assert.equal(view.overall, "nee");
  assert.equal(view.errorClass, "wrong_credentials");
  assert.equal(view.loginTrace.errorClass, "wrong_credentials");
  assert.deepEqual(view.loginTrace.errors, ["access_denied"]);
  assert.deepEqual(view.loginTrace.fieldsFound, ["username", "password"]);
  assert.equal(view.requests.length, 0);
});

test("login trace tolerates generic camelCase shape and deduplicates names", () => {
  const view = normalizeLoginTrace({
    fieldsFound: ["username", "username"],
    fieldNames: ["field_a"],
    claimNames: ["sub"],
    expiresIn: "1800",
    refreshTokenPresent: true,
    rotated: true,
    errorCodes: ["invalid_grant"],
    trace: ["GET inloggen.somtoday.nl/oauth2/authorize -> 302"],
  });
  assert.deepEqual(view.fieldsFound, ["username"]);
  assert.equal(view.expiresIn, 1800);
  assert.equal(view.refreshTokenPresent, true);
  assert.equal(view.rotated, true);
  assert.deepEqual(view.errors, ["invalid_grant"]);
  assert.deepEqual(view.trace, [
    "GET inloggen.somtoday.nl/oauth2/authorize -> 302",
  ]);
});

test("refresh result normalization whitelists non-secret fields", () => {
  const result = normalizeRefreshTestResult({
    ok: true,
    refreshTokenPresent: true,
    rotated: true,
    detail: "  klaar  ",
    accessToken: "secret-access-marker",
    refreshToken: "secret-refresh-marker",
    loginTrace: { refresh: { refresh_rotated: true } },
  });
  assert.equal(result.ok, true);
  assert.equal(result.refreshTokenPresent, true);
  assert.equal(result.rotated, true);
  assert.equal(result.detail, "klaar");
  assert.deepEqual(result.loginTrace, { refresh: { refresh_rotated: true } });
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes("secret-access-marker"));
  assert.ok(!serialized.includes("secret-refresh-marker"));
});

test("merge refresh test updates login trace copy without mutating source", () => {
  const source = coreReport();
  const merged = mergeRefreshTestIntoReport(source, {
    ok: true,
    refreshTokenPresent: true,
    rotated: true,
    loginTrace: {
      events: [
        {
          kind: "token_request",
          host_path: "inloggen.somtoday.nl/oauth2/token",
          status: 200,
        },
      ],
      refresh: {
        endpoint_host_path: "inloggen.somtoday.nl/oauth2/token",
        status: 200,
        claim_names: ["sub"],
        expires_in: 3600,
        refresh_token_present: true,
        refresh_rotated: true,
        oauth_error_code: null,
      },
      success: true,
    },
  });
  assert.equal("refreshTest" in source, false);
  assert.deepEqual(merged["refreshTest"], {
    ok: true,
    refreshTokenPresent: true,
    rotated: true,
    loginTrace: {
      events: [
        {
          kind: "token_request",
          host_path: "inloggen.somtoday.nl/oauth2/token",
          status: 200,
        },
      ],
      refresh: {
        endpoint_host_path: "inloggen.somtoday.nl/oauth2/token",
        status: 200,
        claim_names: ["sub"],
        expires_in: 3600,
        refresh_token_present: true,
        refresh_rotated: true,
        oauth_error_code: null,
      },
      success: true,
    },
  });
  const mergedLogin = merged["login"] as Record<string, unknown>;
  assert.deepEqual(mergedLogin["refresh"], {
    endpoint_host_path: "inloggen.somtoday.nl/oauth2/token",
    status: 200,
    claim_names: ["sub"],
    expires_in: 3600,
    refresh_token_present: true,
    refresh_rotated: true,
    oauth_error_code: null,
  });
  const view = normalizeProbeReport(merged);
  assert.equal(view.loginTrace.rotated, true);
});

test("merge refresh test without a trace fills login trace booleans", () => {
  const source = coreReport();
  const merged = mergeRefreshTestIntoReport(source, {
    ok: false,
    refreshTokenPresent: true,
    rotated: false,
    detail: "Somtoday is even niet bereikbaar.",
  });
  const login = merged["login"] as Record<string, unknown>;
  const refresh = login["refresh"] as Record<string, unknown>;
  assert.equal(
    refresh["endpoint_host_path"],
    "inloggen.somtoday.nl/oauth2/token",
  );
  assert.equal(refresh["refresh_token_present"], true);
  assert.equal(refresh["refresh_rotated"], false);
  assert.equal(normalizeProbeReport(merged).loginTrace.rotated, false);
});

test("refresh/fallback helpers produce safe Dutch text", () => {
  assert.equal(
    refreshTestStatus({ ok: true, refreshTokenPresent: true, rotated: true }),
    "Verversen gelukt: het refresh-token is gewisseld.",
  );
  assert.equal(
    refreshTestStatus({ ok: true, refreshTokenPresent: true, rotated: false }),
    "Verversen gelukt: het refresh-token is niet gewisseld.",
  );
  assert.equal(
    refreshTestStatus({ ok: false, refreshTokenPresent: true, rotated: false }),
    "Verversen mislukt.",
  );
  assert.equal(
    refreshTestStatus({
      ok: false,
      refreshTokenPresent: true,
      rotated: false,
      detail: "Sessie verlopen, log opnieuw in.",
    }),
    "Verversen mislukt: Sessie verlopen, log opnieuw in.",
  );
  assert.equal(
    refreshTestStatus({
      ok: false,
      refreshTokenPresent: false,
      rotated: false,
    }),
    "Verversen mislukt: er is geen refresh-token.",
  );

  const loginFallback = fallbackLoginFailureReport("  ongeldige code  ");
  assert.equal(loginFallback["kind"], "login_failure");
  assert.equal(loginFallback["errorClass"], "login_failed");
  assert.equal(
    (loginFallback["loginTrace"] as Record<string, unknown>)["error"],
    "ongeldige code",
  );
  assert.equal(fallbackLoginFailureReport("").errorClass, "login_failed");

  const probeFallback = fallbackProbeFailureReport("netwerk");
  assert.equal(probeFallback["kind"], "probe_failure");
  assert.equal(probeFallback["errorClass"], "probe_failed");
  assert.equal(probeFallback["detail"], "netwerk");
});
