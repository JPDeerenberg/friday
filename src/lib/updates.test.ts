import test from "node:test";
import assert from "node:assert";

// Minimal browser mocks (updates.ts guards window/localStorage access).
const storage = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value.toString();
    },
    clear: () => {
      store = {};
    },
    removeItem: (key: string) => {
      delete store[key];
    },
  };
})();

global.window = { localStorage: storage } as unknown as Window &
  typeof globalThis;
global.localStorage = storage as unknown as Storage;

const {
  normalizeVersion,
  compareVersions,
  isNewerVersion,
  parseRelease,
  checkForUpdates,
  shouldShowUpdate,
  snoozeUpdate,
  skipUpdateVersion,
  isUpdateDismissed,
  loadUpdateDismissal,
  saveUpdateDismissal,
  clearUpdateDismissal,
  updateNotificationsEnabled,
  releaseNotesPreview,
  primaryUpdateAction,
  devFakeUpdate,
  detectUpdatePlatform,
  UPDATE_DISMISSED_KEY,
  UPDATE_SNOOZE_MS,
  UPDATE_IDLE_MS,
} = await import("./updates.ts");

function result(overrides: Record<string, unknown> = {}) {
  return {
    current: "2.26.2",
    latest: "2.27.0",
    tag: "v2.27.0",
    htmlUrl: "https://github.com/JPDeerenberg/friday/releases/tag/v2.27.0",
    notes: "## Nieuw\n\n- Iets",
    publishedAt: "",
    updateAvailable: true,
    checkedAt: Date.now(),
    ...overrides,
  };
}

function available(overrides: Record<string, unknown> = {}) {
  return { status: "available" as const, result: result(overrides) };
}

test("normalizeVersion strips leading v and whitespace", () => {
  assert.strictEqual(normalizeVersion("v2.4.3"), "2.4.3");
  assert.strictEqual(normalizeVersion(" V1.2 "), "1.2");
  assert.strictEqual(normalizeVersion("2.4.3"), "2.4.3");
});

test("compareVersions orders numeric parts", () => {
  assert.strictEqual(compareVersions("2.4.3", "2.4.3"), 0);
  assert.strictEqual(compareVersions("2.4.2", "2.4.3"), -1);
  assert.strictEqual(compareVersions("2.4.4", "2.4.3"), 1);
  assert.strictEqual(compareVersions("2.10.0", "2.9.9"), 1);
  assert.strictEqual(compareVersions("v2.4.3", "2.4.3"), 0);
  assert.strictEqual(compareVersions("2.4", "2.4.0"), 0);
  assert.strictEqual(compareVersions("3.0.0", "2.99.99"), 1);
});

test("isNewerVersion only true when latest is strictly newer", () => {
  assert.strictEqual(isNewerVersion("v2.4.3", "2.4.2"), true);
  assert.strictEqual(isNewerVersion("v2.4.3", "2.4.3"), false);
  assert.strictEqual(isNewerVersion("v2.4.3", "2.4.4"), false);
  assert.strictEqual(isNewerVersion("", "2.4.4"), false);
  assert.strictEqual(isNewerVersion("v2.4.3", ""), false);
});

test("parseRelease falls back to releases page when html_url missing", () => {
  const r = parseRelease({ tag_name: "v2.4.3" }, "2.4.2");
  assert.strictEqual(r.latest, "2.4.3");
  assert.strictEqual(r.updateAvailable, true);
  assert.ok(r.htmlUrl.includes("JPDeerenberg/friday/releases"));
});

test("checkForUpdates returns fresh cache without fetching", async () => {
  storage.clear();
  const cached = {
    current: "2.4.4",
    latest: "2.4.3",
    tag: "v2.4.3",
    htmlUrl: "https://github.com/JPDeerenberg/friday/releases/tag/v2.4.3",
    notes: "",
    publishedAt: "",
    updateAvailable: false,
    checkedAt: Date.now(),
  };
  storage.setItem("friday-update-check", JSON.stringify(cached));
  let fetched = false;
  const result = await checkForUpdates({
    fetcher: (async () => {
      fetched = true;
      throw new Error("must not fetch");
    }) as unknown as typeof fetch,
  });
  assert.strictEqual(fetched, false);
  assert.deepStrictEqual(result, cached);
});

test("checkForUpdates with force hits network and caches", async () => {
  storage.clear();
  const fakeFetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: "v2.4.3",
      html_url: "https://github.com/JPDeerenberg/friday/releases/tag/v2.4.3",
      body: "notes",
      published_at: "2026-09-08T19:05:12Z",
    }),
  })) as unknown as typeof fetch;
  const result = await checkForUpdates({
    force: true,
    currentVersion: "2.4.2",
    fetcher: fakeFetch,
  });
  assert.strictEqual(result.updateAvailable, true);
  assert.strictEqual(result.latest, "2.4.3");
  const stored = JSON.parse(storage.getItem("friday-update-check")!);
  assert.strictEqual(stored.latest, "2.4.3");
});

test("checkForUpdates throws Dutch error on rate limit", async () => {
  storage.clear();
  const fakeFetch = (async () => ({
    ok: false,
    status: 403,
  })) as unknown as typeof fetch;
  await assert.rejects(
    checkForUpdates({
      force: true,
      currentVersion: "2.4.4",
      fetcher: fakeFetch,
    }),
    /GitHub-limiet/,
  );
});

test("checkForUpdates sends If-None-Match with cached ETag and handles 304", async () => {
  storage.clear();
  const firstFetch = (async () => ({
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === "etag" ? 'W/"abc"' : null),
    },
    json: async () => ({
      tag_name: "v2.27.0",
      html_url: "https://github.com/JPDeerenberg/friday/releases/tag/v2.27.0",
      body: "notes",
      published_at: "2026-12-15T10:00:00Z",
    }),
  })) as unknown as typeof fetch;
  const first = await checkForUpdates({
    force: true,
    currentVersion: "2.26.2",
    fetcher: firstFetch,
  });
  assert.strictEqual(first.etag, 'W/"abc"');
  assert.strictEqual(
    JSON.parse(storage.getItem("friday-update-check")!).etag,
    'W/"abc"',
  );

  let sentHeaders: Record<string, string> | undefined;
  const conditionalFetch = (async (_url: string, init?: RequestInit) => {
    sentHeaders = init?.headers as Record<string, string>;
    return { ok: false, status: 304, headers: { get: () => null } };
  }) as unknown as typeof fetch;
  const second = await checkForUpdates({
    force: true,
    currentVersion: "2.26.2",
    fetcher: conditionalFetch,
  });
  assert.strictEqual(sentHeaders?.["If-None-Match"], 'W/"abc"');
  assert.strictEqual(second.latest, "2.27.0");
  assert.strictEqual(second.updateAvailable, true);
  assert.ok(second.checkedAt >= first.checkedAt);
});

test("shouldShowUpdate: only for available updates with notifications enabled", () => {
  const ctx = { idleMs: UPDATE_IDLE_MS, page: "dashboard" };
  assert.strictEqual(
    shouldShowUpdate({ status: available(), context: ctx }),
    true,
  );
  assert.strictEqual(
    shouldShowUpdate({
      status: {
        status: "up-to-date",
        result: result({ updateAvailable: false }),
      },
      context: ctx,
    }),
    false,
  );
  assert.strictEqual(
    shouldShowUpdate({ status: { status: "idle" }, context: ctx }),
    false,
  );
  assert.strictEqual(
    shouldShowUpdate({
      status: available({ updateAvailable: false }),
      context: ctx,
    }),
    false,
  );
  assert.strictEqual(
    shouldShowUpdate({
      status: available(),
      settings: { updateNotifications: false },
      context: ctx,
    }),
    false,
  );
  assert.strictEqual(
    shouldShowUpdate({
      status: available(),
      settings: { updateNotifications: true },
      context: ctx,
    }),
    true,
  );
  assert.strictEqual(updateNotificationsEnabled(undefined), true);
  assert.strictEqual(updateNotificationsEnabled({}), true);
  assert.strictEqual(
    updateNotificationsEnabled({ updateNotifications: false }),
    false,
  );
});

test("shouldShowUpdate: blocking contexts hide the dialog", () => {
  const base = {
    status: available(),
    context: { idleMs: UPDATE_IDLE_MS, page: "dashboard" },
  };
  for (const key of [
    "demo",
    "offline",
    "onboarding",
    "login",
    "gradeReveal",
    "packOpening",
    "gameActive",
    "whatsNewOpen",
  ]) {
    assert.strictEqual(
      shouldShowUpdate({
        ...base,
        context: { ...base.context, [key]: true },
      }),
      false,
      `${key} must hide the dialog`,
    );
  }
  assert.strictEqual(
    shouldShowUpdate({
      ...base,
      context: { ...base.context, page: "grades" },
    }),
    false,
  );
  assert.strictEqual(
    shouldShowUpdate({
      ...base,
      context: { idleMs: UPDATE_IDLE_MS - 1, page: "dashboard" },
    }),
    false,
  );
  assert.strictEqual(
    shouldShowUpdate({
      ...base,
      context: { ...base.context, page: undefined },
    }),
    true,
  );
});

test("shouldShowUpdate: web only shows with waiting worker or dev preview", () => {
  const base = {
    status: available(),
    context: {
      idleMs: UPDATE_IDLE_MS,
      page: "dashboard",
      platform: "web" as const,
    },
  };
  assert.strictEqual(shouldShowUpdate(base), false);
  assert.strictEqual(
    shouldShowUpdate({
      ...base,
      context: { ...base.context, waitingWorker: true },
    }),
    true,
  );
  assert.strictEqual(
    shouldShowUpdate({
      ...base,
      context: { ...base.context, devPreview: true },
    }),
    true,
  );
});

test("shouldShowUpdate rejects stale result when running version already updated", () => {
  assert.strictEqual(
    shouldShowUpdate({
      status: available(),
      context: {
        idleMs: UPDATE_IDLE_MS,
        page: "dashboard",
        currentVersion: "2.27.0",
      },
    }),
    false,
  );
});

test("snooze hides this version for 24h, then shows again", () => {
  storage.clear();
  const now = 1_700_000_000_000;
  const d = snoozeUpdate("v2.27.0", now, storage);
  assert.deepStrictEqual(d, {
    version: "2.27.0",
    until: now + UPDATE_SNOOZE_MS,
  });
  assert.deepStrictEqual(loadUpdateDismissal(storage), d);
  assert.strictEqual(isUpdateDismissed("2.27.0", d, now + 1), true);
  assert.strictEqual(
    isUpdateDismissed("2.27.0", d, now + UPDATE_SNOOZE_MS - 1),
    true,
  );
  assert.strictEqual(
    isUpdateDismissed("2.27.0", d, now + UPDATE_SNOOZE_MS),
    false,
  );
  assert.strictEqual(isUpdateDismissed("2.28.0", d, now + 1), false);
  assert.strictEqual(
    shouldShowUpdate({
      status: available(),
      dismissed: d,
      context: { idleMs: UPDATE_IDLE_MS, page: "dashboard" },
      now: now + 1000,
    }),
    false,
  );
  assert.strictEqual(
    shouldShowUpdate({
      status: available(),
      dismissed: d,
      context: { idleMs: UPDATE_IDLE_MS, page: "dashboard" },
      now: now + UPDATE_SNOOZE_MS + 1,
    }),
    true,
  );
});

test("skip hides this version indefinitely but not a newer one", () => {
  storage.clear();
  const d = skipUpdateVersion("2.27.0", storage);
  assert.deepStrictEqual(d, { version: "2.27.0", until: null });
  assert.strictEqual(isUpdateDismissed("2.27.0", d, Date.now()), true);
  assert.strictEqual(isUpdateDismissed("2.27.1", d, Date.now()), false);
  assert.strictEqual(
    shouldShowUpdate({
      status: available(),
      dismissed: d,
      context: { idleMs: UPDATE_IDLE_MS, page: "dashboard" },
    }),
    false,
  );
  assert.strictEqual(
    shouldShowUpdate({
      status: available({ latest: "2.27.1", tag: "v2.27.1" }),
      dismissed: d,
      context: { idleMs: UPDATE_IDLE_MS, page: "dashboard" },
    }),
    true,
  );
});

test("dismissal persistence survives corrupt JSON and round-trips", () => {
  storage.clear();
  assert.strictEqual(loadUpdateDismissal(storage), null);
  storage.setItem(UPDATE_DISMISSED_KEY, "{nope");
  assert.strictEqual(loadUpdateDismissal(storage), null);
  storage.setItem(UPDATE_DISMISSED_KEY, JSON.stringify({ version: "2.27.0" }));
  assert.strictEqual(loadUpdateDismissal(storage), null);
  const saved = saveUpdateDismissal(
    { version: "v2.27.0", until: 12345 },
    storage,
  );
  assert.deepStrictEqual(saved, { version: "2.27.0", until: 12345 });
  assert.strictEqual(
    JSON.parse(storage.getItem(UPDATE_DISMISSED_KEY)!).version,
    "2.27.0",
  );
  clearUpdateDismissal(storage);
  assert.strictEqual(storage.getItem(UPDATE_DISMISSED_KEY), null);
});

test("releaseNotesPreview keeps the first ~10 lines and adds an ellipsis", () => {
  const notes = Array.from({ length: 15 }, (_, i) => `regel ${i + 1}`).join(
    "\n",
  );
  const preview = releaseNotesPreview(notes, 10);
  const lines = preview.split("\n");
  assert.strictEqual(lines.length, 11);
  assert.strictEqual(lines[0], "regel 1");
  assert.strictEqual(lines[9], "regel 10");
  assert.strictEqual(lines[10], "…");
  assert.strictEqual(releaseNotesPreview("kort\n\n"), "kort");
  assert.strictEqual(releaseNotesPreview(""), "");
});

test("primaryUpdateAction picks the right flow per platform", () => {
  const info = result();
  const android = primaryUpdateAction("android", info);
  assert.strictEqual(android?.kind, "open-release");
  assert.strictEqual(android?.label, "Nu bijwerken");
  assert.ok(android?.url?.includes("releases"));
  assert.ok(android?.hint?.includes("F-Droid"));
  for (const platform of ["windows", "linux", "macos", "ios"] as const) {
    const action = primaryUpdateAction(platform, info);
    assert.strictEqual(action?.kind, "open-release");
    assert.strictEqual(action?.label, "Nu bijwerken");
    assert.ok(action?.url?.includes("releases"));
  }
  assert.strictEqual(primaryUpdateAction("web", info), null);
  const webReload = primaryUpdateAction("web", info, { waitingWorker: true });
  assert.strictEqual(webReload?.kind, "reload-web");
  assert.strictEqual(webReload?.label, "Vernieuwen");
  assert.strictEqual(webReload?.url, null);
  const devPreview = primaryUpdateAction("web", {
    ...info,
    devPreview: true,
  });
  assert.strictEqual(devPreview?.kind, "reload-web");
  assert.strictEqual(devPreview?.url, null);
});

test("devFakeUpdate only works in dev and parses ?fake-update=9.9.9", () => {
  const fake = devFakeUpdate("http://localhost:1420/?fake-update=9.9.9", {
    isDev: true,
    currentVersion: "2.26.2",
    now: 42,
  });
  assert.ok(fake);
  assert.strictEqual(fake?.latest, "9.9.9");
  assert.strictEqual(fake?.tag, "v9.9.9");
  assert.strictEqual(fake?.devPreview, true);
  assert.strictEqual(fake?.updateAvailable, true);
  assert.strictEqual(fake?.checkedAt, 42);
  assert.strictEqual(
    devFakeUpdate("http://localhost:1420/?fake-update=9.9.9", {
      isDev: false,
    }),
    null,
  );
  assert.strictEqual(
    devFakeUpdate("http://localhost:1420/?fake-update=abc", { isDev: true }),
    null,
  );
  assert.strictEqual(
    devFakeUpdate("http://localhost:1420/", { isDev: true }),
    null,
  );
});

test("detectUpdatePlatform distinguishes web and desktop builds", () => {
  assert.strictEqual(
    detectUpdatePlatform({ navigator: { userAgent: "Mozilla/5.0" } }),
    "web",
  );
  assert.strictEqual(
    detectUpdatePlatform({
      __TAURI__: {},
      navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0)" },
    }),
    "windows",
  );
  assert.strictEqual(
    detectUpdatePlatform({
      __TAURI__: {},
      navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14)" },
    }),
    "android",
  );
  assert.strictEqual(
    detectUpdatePlatform({
      __TAURI__: {},
      navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
    }),
    "linux",
  );
});
