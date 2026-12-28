import test from "node:test";
import assert from "node:assert/strict";

const {
  ERROR_LOG_LIMIT,
  buildErrorLogReport,
  clearErrorLogEntries,
  copyErrorLogReport,
  getErrorLogEntries,
  installErrorLogCapture,
  recordErrorLog,
  recordSomtodayRequest,
  redactText,
  subscribeErrorLog,
} = await import("./error-log.ts");

function assertNoMarkers(text: string, markers: string[]): void {
  for (const marker of markers) {
    assert.ok(!text.includes(marker), `report leaked marker ${marker}`);
  }
}

test("redacts secrets, tokens, OAuth codes, e-mail, queries, URLs and HTML", () => {
  clearErrorLogEntries();
  const markers = [
    "MARKER_PASSWORD",
    "MARKER_TOKEN",
    "MARKER_CODE",
    "MARKER_STATE",
    "MARKER_VERIFIER",
    "MARKER_EMAIL",
    "MARKER_QUERY",
    "MARKER_USERINFO",
    "MARKER_AUTH",
    "MARKER_COOKIE",
    "MARKER_META",
    "MARKER_HTML",
    "MARKER_JWT",
    "MARKER_LONGTOKEN",
  ];
  const jwt =
    "eyJhbGciOiJIUzI1NiJ9.MARKER_JWT.abcdefghijklmnopqrstuvwxyz012345";

  recordErrorLog(
    "error",
    "somtoday",
    `login failed password=MARKER_PASSWORD token=MARKER_TOKEN code=MARKER_CODE state=MARKER_STATE code_verifier=MARKER_VERIFIER email=tester@example.com https://user:MARKER_USERINFO@example.com/rest/path?access_token=MARKER_QUERY&value=MARKER_QUERY Authorization: Bearer MARKER_AUTH Cookie: session=MARKER_COOKIE ${jwt} ${"MARKER_LONGTOKEN"}${"x".repeat(40)}`,
    {
      status: 401,
      ref: "ref-ok",
      op: "login",
      page: "/login?MARKER_QUERY=leak",
      path: "https://api.example.test/rest/path?access_token=MARKER_QUERY",
      source: "unit-test",
      password: "MARKER_META",
      durationMs: 42,
    },
  );
  recordErrorLog(
    "error",
    "http",
    "<html><body><p>MARKER_HTML</p></body></html>",
    { source: "unit-test" },
  );
  recordErrorLog(
    "error",
    "json",
    '{"accessToken":"MARKER_TOKEN","email":"second@example.com","code":"MARKER_CODE"}',
    { source: "unit-test" },
  );

  const report = buildErrorLogReport({
    version: "9.9.9",
    provider: "somtoday",
    pathname: "/login",
    userAgent: "TestBrowser/1.0",
    online: true,
    mode: "test",
    now: new Date(2026, 11, 16, 12, 0, 0),
  });
  assertNoMarkers(report, markers);
  assert.ok(!report.includes("tester@example.com"));
  assert.ok(!report.includes("second@example.com"));
  assert.ok(!report.includes("MARKER_QUERY"));
  assert.ok(!report.includes("access_token=MARKER_QUERY"));
  assert.ok(report.startsWith("Friday foutlog (web)"));
  assert.ok(report.includes("Versie: 9.9.9"));
  assert.ok(report.includes("Provider: somtoday"));
  assert.ok(report.includes("Pagina: /login"));
  assert.ok(report.includes("Browser: TestBrowser/1.0"));
  assert.ok(report.includes("Online: ja"));
  assert.ok(report.includes("Modus: test"));
  assert.ok(report.includes("Geen wachtwoorden/tokens meegestuurd."));
  assert.ok(report.includes("ERROR somtoday"));
  assert.ok(report.includes("status=401"));
  assert.ok(report.includes("ref=ref-ok"));
  assert.ok(report.includes("op=login"));
  assert.ok(report.includes("page=/login"));
  assert.ok(report.includes("path=/rest/path"));
  assert.ok(report.includes("html inhoud weggelaten"));
  assert.ok(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(report));

  // Direct redaction sanity checks.
  assert.ok(
    !redactText("Bearer abcdefghijklmnop").includes("abcdefghijklmnop"),
  );
  assert.ok(!redactText("wachtwoord: geheim123").includes("geheim123"));
  assert.ok(!redactText("https://a:b@host.test/x?y=1#z").includes("b@"));
  assert.ok(!redactText("<div>raw body</div>").includes("raw body"));
  assert.equal(
    redactText("GET /api/somtoday/probe/available -> 404"),
    "GET /api/somtoday/probe/available -> 404",
  );
});

test("redaction preserves diagnostic hosts/paths/identifiers and still removes secret markers", () => {
  const safeDetails = [
    "external_redirect=accounts.google.com/o/oauth2/v2/auth after=post:accounts.google.com/oauth2/auth",
    "external_redirect=login.example.test/oauth2",
    "page=leerling.somtoday.nl/login has_user=true has_pass=true sso_providers=1 fields=username|password",
    "clientId=somtoday-leerling-native",
    "op=grades class=transient reason=upstream_http_status upstream=503",
    "GET /api/somtoday/probe/available -> 404",
    "SomtodayAppShellComponent",
  ];
  for (const detail of safeDetails) {
    assert.equal(redactText(detail), detail);
  }

  const secretCases: Array<[string, string]> = [
    ["password=MARKER_SECRET_PASSWORD", "MARKER_SECRET_PASSWORD"],
    ["wachtwoord: MARKER_SECRET_WACHTWOORD", "MARKER_SECRET_WACHTWOORD"],
    [
      "access_token=MARKER_SECRET_ACCESS&refresh_token=MARKER_SECRET_REFRESH",
      "MARKER_SECRET_ACCESS",
    ],
    [
      "access_token=MARKER_SECRET_ACCESS&refresh_token=MARKER_SECRET_REFRESH",
      "MARKER_SECRET_REFRESH",
    ],
    ["id_token=MARKER_SECRET_IDTOKEN", "MARKER_SECRET_IDTOKEN"],
    [
      "code=MARKER_SECRET_CODE&state=MARKER_SECRET_STATE&code_verifier=MARKER_SECRET_VERIFIER",
      "MARKER_SECRET_CODE",
    ],
    [
      "code=MARKER_SECRET_CODE&state=MARKER_SECRET_STATE&code_verifier=MARKER_SECRET_VERIFIER",
      "MARKER_SECRET_STATE",
    ],
    [
      "code=MARKER_SECRET_CODE&state=MARKER_SECRET_STATE&code_verifier=MARKER_SECRET_VERIFIER",
      "MARKER_SECRET_VERIFIER",
    ],
    ["Authorization: Bearer MARKER_SECRET_BEARER", "MARKER_SECRET_BEARER"],
    ["Cookie: session=MARKER_SECRET_COOKIE", "MARKER_SECRET_COOKIE"],
    ["email=MARKER_SECRET_EMAIL@example.test", "MARKER_SECRET_EMAIL"],
    [
      "https://user:MARKER_SECRET_USERINFO@host.test/rest?access_token=MARKER_SECRET_QUERY",
      "MARKER_SECRET_USERINFO",
    ],
    [
      "https://user:MARKER_SECRET_USERINFO@host.test/rest?access_token=MARKER_SECRET_QUERY",
      "MARKER_SECRET_QUERY",
    ],
    [
      "JWT eyJhbGciOiJIUzI1NiJ9.MARKER_SECRET_JWT.abcdefghijklmnopqrstuvwxyz012345",
      "MARKER_SECRET_JWT",
    ],
    [
      `unlabeled ${"MARKER_SECRET_OPAQUE"}${"x".repeat(40)}`,
      "MARKER_SECRET_OPAQUE",
    ],
    ["client_secret=MARKER_SECRET_CLIENTSECRET", "MARKER_SECRET_CLIENTSECRET"],
    ["api_key=MARKER_SECRET_APIKEY", "MARKER_SECRET_APIKEY"],
    ["pasted=MARKER_SECRET_PASTED", "MARKER_SECRET_PASTED"],
    ["<html><body>MARKER_SECRET_HTML</body></html>", "MARKER_SECRET_HTML"],
    [
      `payload=${"MARKER_SECRET_PAYLOAD_"}${"AbCdEf0123456789".repeat(3)}`,
      "MARKER_SECRET_PAYLOAD_",
    ],
  ];
  for (const [input, marker] of secretCases) {
    const output = redactText(input);
    assert.ok(
      !output.includes(marker),
      `redaction leaked ${marker}: ${output}`,
    );
  }

  clearErrorLogEntries();
  recordErrorLog(
    "error",
    "somtoday",
    "login failed external_redirect=accounts.google.com/o/oauth2/v2/auth password=MARKER_SECRET_REPORT token=MARKER_SECRET_REPORT_TOKEN",
    {
      source: "unit-test",
      error:
        "external_redirect=accounts.google.com/o/oauth2/v2/auth after=post:accounts.google.com/oauth2/auth",
    },
  );
  const report = buildErrorLogReport({
    provider: "somtoday",
    pathname: "/login",
    userAgent: "NodeTest",
    online: true,
    mode: "test",
  });
  assert.ok(
    report.includes("external_redirect=accounts.google.com/o/oauth2/v2/auth"),
  );
  assertNoMarkers(report, [
    "MARKER_SECRET_REPORT",
    "MARKER_SECRET_REPORT_TOKEN",
  ]);
});

test("ring buffer keeps the newest entries up to the limit and truncates long text", () => {
  clearErrorLogEntries();
  for (let i = 0; i < ERROR_LOG_LIMIT + 25; i++) {
    recordErrorLog("info", "ring", `entry ${i}`);
  }
  const entries = getErrorLogEntries();
  assert.equal(entries.length, ERROR_LOG_LIMIT);
  assert.equal(entries[0]!.message, `entry ${ERROR_LOG_LIMIT + 24}`);
  assert.equal(
    entries[entries.length - 1]!.message,
    `entry ${ERROR_LOG_LIMIT + 25 - ERROR_LOG_LIMIT}`,
  );

  recordErrorLog("warn", "long", "long ".repeat(300), {
    error: "meta ".repeat(300),
    stack: "stack ".repeat(300),
  });
  const newest = getErrorLogEntries()[0]!;
  assert.ok(newest.message.length <= 801);
  assert.ok(newest.message.endsWith("…"));
  assert.ok((newest.meta?.error ?? "").length <= 501);
  assert.ok((newest.meta?.stack ?? "").length <= 501);

  const report = buildErrorLogReport({
    provider: "somtoday",
    pathname: "/settings",
    userAgent: "NodeTest",
    online: true,
    mode: "test",
  });
  const newestLine = report.indexOf(`entry ${ERROR_LOG_LIMIT + 24}`);
  const olderLine = report.indexOf("entry 30\n");
  assert.ok(newestLine > 0);
  assert.ok(olderLine === -1 || newestLine < olderLine);
  assert.ok(report.includes(`Regels: ${ERROR_LOG_LIMIT}`));
});

test("subscribe notifies on record/clear and returns an unsubscribe", () => {
  clearErrorLogEntries();
  const counts: number[] = [];
  const unsubscribe = subscribeErrorLog((entries) =>
    counts.push(entries.length),
  );
  assert.deepEqual(counts, [0]);
  recordErrorLog("warn", "sub", "one");
  assert.equal(counts.at(-1), 1);
  clearErrorLogEntries();
  assert.equal(counts.at(-1), 0);
  unsubscribe();
  recordErrorLog("error", "sub", "two");
  assert.equal(counts.at(-1), 0);
});

test("logger mirrors logWarn/logError into the buffer", async () => {
  clearErrorLogEntries();
  const { logWarn, logError } = await import("./logger.ts");
  logWarn("test", "waarschuwing", { status: 429, secret: "MARKER_LOGGER" });
  logError("test", "fout password=MARKER_LOGGER", { total: 3 });
  const entries = getErrorLogEntries();
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.level, "error");
  assert.equal(entries[0]!.scope, "test");
  assert.equal(entries[1]!.level, "warn");
  assert.equal(entries[1]!.meta?.status, 429);
  assert.ok(
    !getErrorLogEntries().some((e) => e.message.includes("MARKER_LOGGER")),
  );
});

test("recordSomtodayRequest records method/path only and expected metadata", () => {
  clearErrorLogEntries();
  recordSomtodayRequest({
    method: "post",
    path: "https://fridayapp.nl/api/somtoday/call?token=MARKER_QUERY",
    status: 500,
    ok: false,
    durationMs: 123,
    error: "Serverfout bij inloggen",
    ref: "ref-500",
    op: "grades",
    source: "apiFetch",
  });
  recordSomtodayRequest({
    method: "GET",
    path: "/api/somtoday/schools",
    status: 200,
    ok: true,
    durationMs: 15,
    source: "apiFetch",
  });
  const entries = getErrorLogEntries();
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.level, "info");
  assert.equal(entries[0]!.meta?.path, "/api/somtoday/schools");
  assert.equal(entries[0]!.meta?.status, 200);
  assert.equal(entries[1]!.level, "error");
  assert.equal(entries[1]!.meta?.path, "/api/somtoday/call");
  assert.equal(entries[1]!.meta?.method, "POST");
  assert.equal(entries[1]!.meta?.status, 500);
  assert.equal(entries[1]!.meta?.ref, "ref-500");
  assert.equal(entries[1]!.meta?.op, "grades");
  assert.equal(entries[1]!.meta?.durationMs, 123);
  const report = buildErrorLogReport({ provider: "somtoday", pathname: "/" });
  assert.ok(!report.includes("MARKER_QUERY"));
  assert.ok(report.includes("POST /api/somtoday/call"));
  assert.ok(report.includes("status=500"));
  assert.ok(report.includes("ref=ref-500"));
});

test("WebBackend apiFetch choke point logs Somtoday success and failure with ref without consuming the response", async () => {
  clearErrorLogEntries();
  const { WebBackend, WebApiError } = await import("./backend.ts");
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes("/somtoday/schools")) {
        return new Response(JSON.stringify({ schools: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/somtoday/probe/available")) {
        return new Response(null, { status: 404 });
      }
      return new Response(
        JSON.stringify({
          error: "Inloggen mislukt",
          ref: "ref-login",
          detail: "external_redirect=login.example.test/oauth2",
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as typeof fetch;
    const backend = new WebBackend("https://api.test/api");
    const schools = await backend.somtodaySchools();
    assert.deepEqual(schools, []);

    await assert.rejects(
      () =>
        backend.somtodayLogin(
          "school-uuid",
          "user@example.com",
          "MARKER_SECRET_PASSWORD",
        ),
      (e: unknown) => {
        assert.ok(e instanceof WebApiError);
        assert.equal(e.status, 400);
        assert.equal(e.ref, "ref-login");
        assert.equal(e.message, "Inloggen mislukt");
        return true;
      },
    );

    assert.equal(await backend.somtodayProbeAvailable(), false);

    const entries = getErrorLogEntries();
    assert.equal(
      entries.some((e) =>
        (e.meta?.path ?? e.message).includes("/somtoday/probe/available"),
      ),
      false,
    );
    const success = entries.find((e) =>
      e.message.includes("GET /api/somtoday/schools"),
    );
    const failure = entries.find((e) =>
      e.message.includes("POST /api/somtoday/login"),
    );
    assert.ok(success);
    assert.equal(success!.level, "info");
    assert.equal(success!.meta?.status, 200);
    assert.ok(failure);
    assert.equal(failure!.level, "warn");
    assert.equal(failure!.meta?.status, 400);
    assert.equal(failure!.meta?.ref, "ref-login");
    assert.ok(failure!.message.includes("Inloggen mislukt"));
    assert.ok(
      failure!.meta?.error?.includes(
        "external_redirect=login.example.test/oauth2",
      ),
    );

    const report = buildErrorLogReport({
      provider: "somtoday",
      pathname: "/login",
    });
    assert.ok(!report.includes("MARKER_SECRET_PASSWORD"));
    assert.ok(!report.includes("user@example.com"));
    assert.ok(!report.includes("school-uuid"));
    assert.ok(report.includes("ref=ref-login"));
  } finally {
    globalThis.fetch = original;
  }
});

test("copyErrorLogReport uses clipboard when available and falls back without throwing", async () => {
  clearErrorLogEntries();
  recordErrorLog("error", "copy", "test entry", { status: 500 });
  const originalNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  try {
    let written = "";
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            written = text;
          },
        },
      },
    });
    const okResult = await copyErrorLogReport();
    assert.equal(okResult.ok, true);
    assert.ok(written.includes("Friday foutlog (web)"));
    assert.equal(okResult.text, written);

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async () => {
            throw new Error("clipboard blocked");
          },
        },
      },
    });
    const failedResult = await copyErrorLogReport();
    assert.equal(failedResult.ok, false);
    assert.ok(failedResult.text.includes("Friday foutlog (web)"));
    assert.ok(
      failedResult.text.includes("Geen wachtwoorden/tokens meegestuurd."),
    );

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {},
    });
    const missingResult = await copyErrorLogReport();
    assert.equal(missingResult.ok, false);
    assert.ok(missingResult.text.includes("Friday foutlog (web)"));
  } finally {
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      // Restore an undefined-free navigator if the platform had none.
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});

test("installErrorLogCapture is idempotent, preserves console calls and avoids recursion", () => {
  clearErrorLogEntries();
  const handlers: Record<string, Array<(event: unknown) => void>> = {};
  const fakeWindow = {
    location: { pathname: "/dashboard" },
    addEventListener(type: string, listener: (event: unknown) => void) {
      (handlers[type] ??= []).push(listener);
    },
  };
  const calls: string[] = [];
  const fakeConsole = {
    error: (...args: unknown[]) => {
      calls.push(`error:${args.join(" ")}`);
      return "original-error";
    },
    warn: (...args: unknown[]) => {
      calls.push(`warn:${args.join(" ")}`);
      return "original-warn";
    },
  };

  installErrorLogCapture({ window: fakeWindow, console: fakeConsole });
  installErrorLogCapture({ window: fakeWindow, console: fakeConsole });

  assert.equal(handlers["error"]?.length, 1);
  assert.equal(handlers["unhandledrejection"]?.length, 1);

  const result = fakeConsole.error(
    "boom",
    new Error("password=MARKER_CAPTURE token=MARKER_CAPTURE_TOKEN"),
  );
  assert.equal(result, "original-error");
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.startsWith("error:boom Error: password="));

  // Second wrapper (warn) still works, and idempotent install did not double
  // wrap either console method.
  assert.equal(fakeConsole.warn("waarschuwing"), "original-warn");
  assert.equal(calls.length, 2);
  const consoleEntries = getErrorLogEntries().filter(
    (entry) => entry.scope === "console.error",
  );
  assert.equal(consoleEntries.length, 1);
  const warnEntries = getErrorLogEntries().filter(
    (entry) => entry.scope === "console.warn",
  );
  assert.equal(warnEntries.length, 1);

  handlers["unhandledrejection"]?.[0]?.({
    reason: new Error("rejected token=MARKER_REJECTION"),
  });
  handlers["error"]?.[0]?.({
    error: new Error("window failure email=tester@example.com"),
    message: "x",
  });
  const entries = getErrorLogEntries();
  assert.ok(entries.some((entry) => entry.scope === "unhandledrejection"));
  assert.ok(entries.some((entry) => entry.scope === "window.error"));
  assert.equal(
    entries.find((entry) => entry.scope === "window.error")?.meta?.path,
    "/dashboard",
  );
  const report = buildErrorLogReport({
    provider: "somtoday",
    pathname: "/dashboard",
  });
  assertNoMarkers(report, [
    "MARKER_CAPTURE",
    "MARKER_CAPTURE_TOKEN",
    "MARKER_REJECTION",
    "tester@example.com",
  ]);
});
