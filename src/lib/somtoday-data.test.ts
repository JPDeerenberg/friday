/**
 * Stage 6B data wiring tests:
 * - Somtoday op dispatch through api.ts (web transport, camelCase body)
 * - 401 refresh-and-retry-once; rejected refresh clears session/provider
 * - markMessagesAsRead silent no-op; writes reject read-only
 * - non-ported reads return safe defaults without Magister calls
 * - offline wrappers bypass storage for Somtoday
 * - full logout wipe clears storage + session and resets provider
 */
import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { get } from "svelte/store";

import * as api from "./api.ts";
import { WebApiError, type SessionTokens } from "./backend.ts";
import { __resetWebCircuitForTests } from "./web-circuit.ts";
import { activeProvider, setActiveProvider } from "./provider.ts";
import {
  clearWebSession,
  loadWebSession,
  saveWebSession,
} from "./web-session.ts";
import {
  saveFile,
  setOfflineEnabled,
  withOfflineMeta,
  withOfflineRangeMeta,
} from "./offline.ts";
import { wipeSomtodayProbeWeb } from "./somtoday-probe-api.ts";

type Json = Record<string, unknown>;

const originalFetch = globalThis.fetch;
const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage",
);
const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "window",
);
const originalTauriDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "__TAURI__",
);
const originalTauriInternalsDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "__TAURI_INTERNALS__",
);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installWebWindow(): void {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {},
  });
  delete (globalThis as Record<string, unknown>).__TAURI__;
  delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
}

function installDesktopWindow(invoke: (...args: unknown[]) => unknown): void {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: globalThis,
  });
  (globalThis as Record<string, unknown>).__TAURI__ = {};
  (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };
}

function restoreGlobals(): void {
  globalThis.fetch = originalFetch;
  const restore = (
    key: string,
    descriptor: PropertyDescriptor | undefined,
  ): void => {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  };
  restore("localStorage", originalLocalStorageDescriptor);
  restore("window", originalWindowDescriptor);
  restore("__TAURI__", originalTauriDescriptor);
  restore("__TAURI_INTERNALS__", originalTauriInternalsDescriptor);
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(String(key)) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(String(key));
  }
  setItem(key: string, value: string): void {
    this.map.set(String(key), String(value));
  }
}

function somtodaySession(
  overrides: Partial<SessionTokens> = {},
): SessionTokens {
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

async function useSomtodayWebSession(
  overrides: Partial<SessionTokens> = {},
): Promise<void> {
  installWebWindow();
  __resetWebCircuitForTests();
  setActiveProvider("somtoday");
  await saveWebSession(somtodaySession(overrides));
}

async function cleanupSession(): Promise<void> {
  await clearWebSession();
  setActiveProvider("magister");
  __resetWebCircuitForTests();
}

test("somtoday data ops dispatch through /somtoday/call with mapped args and sanitized output", async () => {
  await useSomtodayWebSession();
  const calls: Array<{ url: string; body: Json }> = [];
  const emptyAccount: Json = {
    UuId: "account-uuid",
    Persoon: {
      Id: 987654321,
      Roepnaam: "Test",
      Tussenvoegsel: null,
      Achternaam: "Leerling",
      OfficieleVoornamen: null,
      Voorletters: "T",
      OfficieleTussenvoegsels: null,
      OfficieleAchternaam: null,
      Geboortedatum: "2010-01-01",
      GeboorteAchternaam: null,
      GeboortenaamTussenvoegsel: null,
      GebruikGeboortenaam: false,
    },
    Groep: [],
  };
  try {
    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Json;
      calls.push({ url: String(url), body });
      switch (body["op"]) {
        case "account":
          return jsonResponse(emptyAccount);
        case "schoolyears":
          return jsonResponse([{ id: 42 }]);
        case "grades":
          return jsonResponse([{ CijferId: 1, CijferStr: "8.0" }]);
        case "recent_grades":
          return jsonResponse([{ CijferId: 2, CijferStr: "7.0" }]);
        case "calendar":
          return jsonResponse([{ Id: 3, Inhoud: "<b>les</b>" }]);
        case "absences":
          return jsonResponse([{ Id: 4, Omschrijving: "<i>ziek</i>" }]);
        case "message_folders":
          return jsonResponse([{ id: 1, naam: "Postvak IN" }]);
        case "messages":
          return jsonResponse([{ id: 5, inhoud: "<script>x</script>ok" }]);
        case "message":
          return jsonResponse({ id: 6, inhoud: "<b>detail</b>" });
        default:
          throw new Error(`unexpected op ${String(body["op"])}`);
      }
    }) as typeof fetch;

    const account = await api.getAccount();
    assert.equal(account.UuId, "account-uuid");

    const years = await api.getSchoolyears(
      987654321,
      "2025-08-01",
      "2026-07-31",
    );
    assert.equal(years.length, 1);

    const grades = await api.getGrades(987654321, 42, "2026-07-31");
    assert.equal(grades[0]!.CijferId, 1);

    const recent = await api.getRecentGrades(987654321, 5);
    assert.equal(recent[0]!.CijferId, 2);

    const events = await api.getCalendarEvents(
      987654321,
      "2026-12-14",
      "2026-12-20",
    );
    assert.equal(events[0]!.Inhoud, "stub-sanitized:<b>les</b>");

    const absences = await api.getAbsences(
      987654321,
      "2025-08-01",
      "2026-07-31",
    );
    assert.equal(absences[0]!.Omschrijving, "stub-sanitized:<i>ziek</i>");

    const folders = await api.getMessageFolders();
    assert.equal(folders[0]!.naam, "Postvak IN");

    const messages = await api.getMessages(
      "somtoday:berichten/1",
      25,
      0,
      "examen",
    );
    assert.equal(messages[0]!.inhoud, "stub-sanitized:<script>x</script>ok");

    const detail = await api.getMessageDetail("somtoday:berichten/5");
    assert.equal(detail.inhoud, "stub-sanitized:<b>detail</b>");

    assert.equal(await api.getPersonId(), 987654321);
    assert.equal(await api.getProfilePicture(987654321), null);
    assert.deepEqual(await api.getBulkGradeExtraInfo(1, 2, [3]), {});
    assert.deepEqual(await api.getGradeExtraInfo(1, 2, 3), {
      Weging: null,
      WerkInformatieOmschrijving: null,
      KolomOmschrijving: null,
      WerkinformatieDatumIngevoerd: null,
    });
    assert.deepEqual(await api.getMessageAttachments("bijlagen"), []);

    assert.equal(calls.length, 9);
    for (const call of calls) {
      assert.equal(call.url, "/api/somtoday/call");
      assert.equal(call.body["accessToken"], "access-old");
      assert.equal(call.body["apiBaseUrl"], "https://api.somtoday.nl");
      assert.equal(call.body["studentId"], "987654321");
    }
    const byOp = (op: string) =>
      calls.filter((c) => c.body["op"] === op).map((c) => c.body["args"]);
    assert.deepEqual(byOp("account"), [{}]);
    assert.deepEqual(byOp("schoolyears"), [
      { start: "2025-08-01", end: "2026-07-31" },
    ]);
    assert.deepEqual(byOp("grades"), [
      { schoolyearId: 42, peildatum: "2026-07-31" },
    ]);
    assert.deepEqual(byOp("recent_grades"), [{ top: 5 }]);
    assert.deepEqual(byOp("calendar"), [
      { start: "2026-12-14", end: "2026-12-20" },
    ]);
    assert.deepEqual(byOp("absences"), [
      { van: "2025-08-01", tot: "2026-07-31" },
    ]);
    assert.deepEqual(byOp("message_folders"), [{}]);
    assert.deepEqual(byOp("messages"), [
      {
        link: "somtoday:berichten/1",
        top: 25,
        skip: 0,
        query: "examen",
      },
    ]);
    assert.deepEqual(byOp("message"), [{ selfLink: "somtoday:berichten/5" }]);
  } finally {
    await cleanupSession();
    restoreGlobals();
  }
});

test("somtoday web op retries once after a stale-token 401 and persists rotated tokens", async () => {
  await useSomtodayWebSession();
  const urls: string[] = [];
  let callCount = 0;
  try {
    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const u = String(url);
      urls.push(u);
      if (u.endsWith("/health")) return new Response("ok", { status: 200 });
      if (u.endsWith("/somtoday/refresh")) {
        return jsonResponse({
          tokens: {
            accessToken: "access-new",
            refreshToken: "refresh-new",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            apiBaseUrl: "https://api.somtoday.nl",
            clientId: "somtoday-leerling-native",
            tenantUuid: null,
            schoolName: null,
            studentId: null,
          },
          schoolName: null,
          studentId: null,
        });
      }
      if (u.endsWith("/somtoday/call")) {
        callCount++;
        const body = JSON.parse(String(init?.body ?? "{}")) as Json;
        if (body["accessToken"] === "access-old")
          return jsonResponse({ error: "Sessie verlopen", ref: "r401" }, 401);
        assert.equal(body["accessToken"], "access-new");
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected fetch ${u}`);
    }) as typeof fetch;

    const out = await api.somtodayCall<{ ok: boolean }>("account", {});
    assert.equal(out.ok, true);
    assert.equal(callCount, 2);
    assert.equal(urls.filter((u) => u.endsWith("/somtoday/refresh")).length, 1);
    assert.equal(urls.filter((u) => u.endsWith("/health")).length, 1);
    const stored = await loadWebSession();
    assert.equal(stored?.accessToken, "access-new");
    assert.equal(stored?.refreshToken, "refresh-new");
    assert.equal(get(activeProvider), "somtoday");
  } finally {
    await cleanupSession();
    restoreGlobals();
  }
});

test("somtoday web op refreshes an expired token before calling and clears on rejected refresh", async () => {
  await useSomtodayWebSession({
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  const urls: string[] = [];
  try {
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      urls.push(u);
      if (u.endsWith("/health")) return new Response("ok", { status: 200 });
      if (u.endsWith("/somtoday/refresh")) {
        return jsonResponse({
          tokens: {
            accessToken: "access-expired-refreshed",
            refreshToken: "refresh-new",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            apiBaseUrl: "https://api.somtoday.nl",
          },
        });
      }
      if (u.endsWith("/somtoday/call"))
        return jsonResponse({ UuId: "acc", Persoon: {}, Groep: [] });
      throw new Error(`unexpected fetch ${u}`);
    }) as typeof fetch;
    const account = await api.getAccount();
    assert.equal(account.UuId, "acc");
    assert.equal(urls[0], "/api/health");
    assert.ok(urls[1]!.endsWith("/somtoday/refresh"));
    assert.ok(urls[2]!.endsWith("/somtoday/call"));

    await clearWebSession();
    await saveWebSession(somtodaySession());
    setActiveProvider("somtoday");
    urls.length = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      urls.push(u);
      if (u.endsWith("/health")) return new Response("ok", { status: 200 });
      if (u.endsWith("/somtoday/refresh"))
        return jsonResponse({ error: "Sessie verlopen", ref: "rej" }, 401);
      return jsonResponse({ error: "Sessie verlopen", ref: "c401" }, 401);
    }) as typeof fetch;
    await assert.rejects(
      () => api.somtodayCall("account", {}),
      (e: unknown) =>
        e instanceof WebApiError && e.status === 401 && e.ref === "rej",
    );
    assert.equal(await loadWebSession(), null);
    assert.equal(get(activeProvider), "magister");
  } finally {
    await cleanupSession();
    restoreGlobals();
  }
});

test("markMessagesAsRead is a silent no-op for Somtoday in web and desktop", async () => {
  installWebWindow();
  setActiveProvider("somtoday");
  let webCalls = 0;
  try {
    globalThis.fetch = (async () => {
      webCalls++;
      throw new Error("must not fetch");
    }) as typeof fetch;
    assert.equal(await api.markMessagesAsRead([1, 2], true), undefined);
    assert.equal(webCalls, 0);

    const invokes: unknown[] = [];
    installDesktopWindow((...args: unknown[]) => {
      invokes.push(args);
      return Promise.resolve(undefined);
    });
    assert.equal(await api.markMessagesAsRead([1, 2], false), undefined);
    assert.equal(invokes.length, 0);
  } finally {
    setActiveProvider("magister");
    restoreGlobals();
  }
});

test("all Somtoday writes reject with the safe Dutch read-only error without network or invoke", async () => {
  installWebWindow();
  setActiveProvider("somtoday");
  let calls = 0;
  const readonly = (e: unknown) =>
    e instanceof Error &&
    e.message === "Deze Somtoday-koppeling is alleen-lezen.";
  try {
    globalThis.fetch = (async () => {
      calls++;
      throw new Error("must not fetch");
    }) as typeof fetch;
    const attempts: Array<() => Promise<unknown>> = [
      () =>
        api.createCalendarEvent({
          personId: 1,
          start: "2026-12-16T08:00:00",
          einde: "2026-12-16T09:00:00",
          duurtHeleDag: false,
          omschrijving: "x",
        }),
      () => api.updateCalendarEvent("url", "{}"),
      () => api.deleteCalendarEvent("url"),
      () =>
        api.toggleCalendarEventDone({
          Id: 1,
          Afgerond: false,
        } as never),
      () => api.uploadMessageAttachment({ name: "x" } as never),
      () =>
        api.sendMessage({
          recipients: [1],
          copyRecipients: [],
          blindCopyRecipients: [],
          subject: "x",
          htmlContent: "x",
          hasPriority: false,
          isConcept: false,
          attachments: [],
        }),
      () => api.moveMessagesToFolder([1], 2),
      () => api.deleteMessages([1], false),
      () => api.handInAssignment("url", 1, "{}"),
      () => api.uploadAssignmentAttachment("path"),
      () => api.subscribeActivityElement(1, 2, 3, "url"),
      () => api.unsubscribeActivityElement("url"),
    ];
    for (const attempt of attempts) {
      await assert.rejects(attempt, readonly);
    }
    assert.equal(calls, 0);

    const invokes: unknown[] = [];
    installDesktopWindow((...args: unknown[]) => {
      invokes.push(args);
      return Promise.resolve(undefined);
    });
    await assert.rejects(
      () =>
        api.sendMessage({
          recipients: [],
          copyRecipients: [],
          blindCopyRecipients: [],
          subject: "x",
          htmlContent: "x",
          hasPriority: false,
          isConcept: false,
          attachments: [],
        }),
      readonly,
    );
    assert.equal(invokes.length, 0);
  } finally {
    setActiveProvider("magister");
    restoreGlobals();
  }
});

test("non-ported Somtoday reads return safe defaults or unsupported errors without calls", async () => {
  await useSomtodayWebSession();
  let calls = 0;
  try {
    globalThis.fetch = (async () => {
      calls++;
      throw new Error("must not fetch");
    }) as typeof fetch;

    assert.deepEqual(
      await api.getAssignments(1, "2026-12-01", "2026-12-31"),
      [],
    );
    assert.deepEqual(await api.getLeermiddelen(1), []);
    assert.deepEqual(await api.getActivities(1), []);
    assert.deepEqual(await api.getActivityElements(1, 2), []);
    assert.deepEqual(await api.getBronnen("pad"), []);
    assert.deepEqual(await api.getExternalBronSources(1), []);
    assert.deepEqual(await api.getStudiewijzers(1), []);
    assert.deepEqual(await api.getProfileAddresses(1), []);
    assert.deepEqual(await api.getProfileAnswers(1), []);
    assert.deepEqual(await api.getProfileInfo(1), {
      Id: 1,
      EmailAdres: null,
      EmailAdresPrive: null,
      Mobiel: null,
      EloBerichtenDoorsturen: false,
    });
    assert.equal((await api.getCareerInfo(1)).Studie, null);
    assert.equal(
      (await api.getProfileAuthorization(1)).OudersMogenGegevensZien,
      false,
    );
    assert.deepEqual(await api.searchContacts("test"), []);
    assert.deepEqual(await api.getMessageAttachments("x"), []);
    assert.equal(await api.prefetchAttachment("x", 10), "failed");
    assert.equal((await api.getSyncHealth()).supported, false);
    assert.equal(await api.getSyncInterval(), 900);
    const shown = await api.triggerTestNotification();
    assert.equal(shown.shown, false);
    assert.equal(shown.reason, "unsupported");

    const unsupported = (e: unknown) =>
      e instanceof Error && /niet beschikbaar voor Somtoday/.test(e.message);
    await assert.rejects(() => api.getAssignmentDetail("url"), unsupported);
    await assert.rejects(() => api.getAssignmentVersion("url"), unsupported);
    await assert.rejects(
      () => api.fetchAssignmentVersionRaw("url"),
      unsupported,
    );
    await assert.rejects(() => api.getCalendarEvent(1, 2), unsupported);
    await assert.rejects(() => api.getLeermiddelLaunchUrl("x"), unsupported);
    await assert.rejects(
      () => api.getStudiewijzerDetail(1, 2, false),
      unsupported,
    );
    await assert.rejects(
      () => api.getStudiewijzerOnderdeelDetail(1, 2, 3, false),
      unsupported,
    );
    await assert.rejects(
      () => api.downloadFile("url", "file.pdf"),
      unsupported,
    );
    await assert.rejects(
      () => api.exportAllData(),
      (e: unknown) =>
        e instanceof Error && /Exporteren is niet beschikbaar/.test(e.message),
    );
    await assert.rejects(
      () => api.getMcpServerStatus(),
      (e: unknown) =>
        e instanceof Error && /MCP is niet beschikbaar/.test(e.message),
    );

    assert.equal(calls, 0);
  } finally {
    await cleanupSession();
    restoreGlobals();
  }
});

test("offline wrappers bypass storage for Somtoday and never write files", async () => {
  await useSomtodayWebSession();
  setOfflineEnabled(true);
  const dbsBefore = await indexedDB.databases();
  try {
    const live = await withOfflineMeta("somtoday-key", async () => ({
      ok: true,
    }));
    assert.deepEqual(live, {
      data: { ok: true },
      stale: false,
      savedAt: null,
      error: null,
    });

    const range = await withOfflineRangeMeta<{ Id: number; Start: string }>({
      kind: "calendar",
      pid: 1,
      start: "2026-12-14",
      end: "2026-12-20",
      fetcher: async () => [{ Id: 1, Start: "2026-12-14T08:00:00" }],
      idOf: (e) => e.Id,
      dateOf: (e) => e.Start,
    });
    assert.equal(range.data.length, 1);

    assert.equal(
      await saveFile("https://x.test/f.pdf", new Blob(["x"]), "f.pdf"),
      false,
    );
    // No friday-offline database was opened/created by any bypassed write.
    assert.deepEqual(await indexedDB.databases(), dbsBefore);
  } finally {
    setActiveProvider("magister");
    setOfflineEnabled(false);
    await cleanupSession();
    restoreGlobals();
  }
});

test("logout performs a full local wipe, clears web session and resets provider", async () => {
  const storage = new MemoryStorage();
  const originalSessionStorageDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "sessionStorage",
  );
  const sessionStorage = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    writable: true,
    value: sessionStorage,
  });
  await useSomtodayWebSession();
  storage.setItem("user_settings", JSON.stringify({ themeColor: "pink" }));
  storage.setItem("friday_todos_v1", "[]");
  storage.setItem("friday_trusted_highwater_v1", "123");
  storage.setItem("unrelated_key", "keep");
  sessionStorage.setItem(
    "friday-somtoday-sso-attempt",
    JSON.stringify({ state: "marker-state" }),
  );
  sessionStorage.setItem("unrelated_session", "keep");
  let fetchCalls = 0;
  try {
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error("Somtoday has no server logout/revoke call");
    }) as typeof fetch;
    await api.logout();
    assert.equal(fetchCalls, 0);
    assert.equal(await loadWebSession(), null);
    assert.equal(get(activeProvider), "magister");
    assert.equal(storage.getItem("user_settings"), null);
    assert.equal(storage.getItem("friday_todos_v1"), null);
    assert.equal(storage.getItem("friday_trusted_highwater_v1"), null);
    assert.equal(storage.getItem("unrelated_key"), "keep");
    assert.equal(sessionStorage.getItem("friday-somtoday-sso-attempt"), null);
    assert.equal(sessionStorage.getItem("unrelated_session"), "keep");
  } finally {
    await cleanupSession();
    restoreGlobals();
    if (originalSessionStorageDescriptor) {
      Object.defineProperty(
        globalThis,
        "sessionStorage",
        originalSessionStorageDescriptor,
      );
    } else {
      delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
    }
  }
});

test("desktop Somtoday ops invoke somtoday_call and read student id from the session summary", async () => {
  const invokes: Array<{ cmd: string; args: unknown }> = [];
  installDesktopWindow((cmd: unknown, args: unknown) => {
    invokes.push({ cmd: String(cmd), args });
    if (cmd === "somtoday_session_summary") {
      return Promise.resolve({
        authenticated: true,
        studentId: "555",
        schoolName: "Fixture College",
        tenantUuid: null,
      });
    }
    if (cmd === "somtoday_call") {
      const call = args as { op: string; args: Record<string, unknown> };
      if (call.op === "account") {
        return Promise.resolve({
          UuId: "desk",
          Persoon: { Id: 555 },
          Groep: [],
        });
      }
      if (call.op === "recent_grades")
        return Promise.resolve([{ CijferId: 7, CijferStr: "9.0" }]);
    }
    return Promise.reject(new Error(`unexpected invoke ${String(cmd)}`));
  });
  setActiveProvider("somtoday");
  api.__clearSomtodayPersonIdCache();
  try {
    const account = await api.getAccount();
    assert.equal(account.UuId, "desk");
    assert.equal(await api.getPersonId(), 555);
    assert.equal(await api.getPersonId(), 555);
    const grades = await api.getRecentGrades(555, 5);
    assert.equal(grades[0]!.CijferId, 7);
    assert.deepEqual(
      invokes.filter((i) => i.cmd === "somtoday_call").map((i) => i.args),
      [
        { op: "account", args: {} },
        { op: "recent_grades", args: { top: 5 } },
      ],
    );
    assert.equal(
      invokes.filter((i) => i.cmd === "somtoday_session_summary").length,
      1,
    );
  } finally {
    setActiveProvider("magister");
    api.__clearSomtodayPersonIdCache();
    restoreGlobals();
  }
});

test("probe Alles wissen uses the shared full wipe path", async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });
  await useSomtodayWebSession();
  storage.setItem("user_settings", "{}");
  storage.setItem("friday_grade_reveal_v2", "{}");
  try {
    await wipeSomtodayProbeWeb();
    assert.equal(await loadWebSession(), null);
    assert.equal(get(activeProvider), "magister");
    assert.equal(storage.getItem("user_settings"), null);
    assert.equal(storage.getItem("friday_grade_reveal_v2"), null);
  } finally {
    await cleanupSession();
    restoreGlobals();
  }
});

test("desktop logout calls both best-effort logout commands and still wipes", async () => {
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });
  storage.setItem("user_settings", "{}");
  storage.setItem("friday_widget_snapshot_v1", "x");
  const invokes: Array<{ cmd: string; args: unknown }> = [];
  installDesktopWindow((cmd: unknown, args: unknown) => {
    invokes.push({ cmd: String(cmd), args });
    if (cmd === "logout_somtoday") return Promise.reject("disabled");
    return Promise.resolve(undefined);
  });
  setActiveProvider("somtoday");
  try {
    await api.logout();
    assert.equal(invokes.filter((i) => i.cmd === "logout").length, 1);
    assert.equal(invokes.filter((i) => i.cmd === "logout_somtoday").length, 1);
    assert.equal(
      invokes.some((i) => i.cmd === "write_desktop_notify_prefs"),
      false,
    );
    assert.equal(get(activeProvider), "magister");
    assert.equal(storage.getItem("user_settings"), null);
    assert.equal(storage.getItem("friday_widget_snapshot_v1"), null);
  } finally {
    setActiveProvider("magister");
    restoreGlobals();
  }
});
