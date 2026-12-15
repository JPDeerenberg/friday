/**
 * Demo mode (D6) acceptance tests.
 *
 * Proves that:
 *  - `?demo=1` installs memory-only localStorage and `demo-` IndexedDB names;
 *  - real storage keys/databases are never touched;
 *  - the fixture router parses through the real web Tier-B parsers;
 *  - grade fixtures cover every rarity (including shiny) and the reveal leaves
 *    cards to open;
 *  - the scripted AI answers without fetch;
 *  - reset clears the demo state.
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/demo/demo.test.ts
 */
import test from "node:test";
import assert from "node:assert";

import {
  DEMO_DB_PREFIX,
  demoSessionTokens,
  initDemoMode,
  isDemoMode,
  isDemoUrl,
  resetDemoState,
} from "../demo-mode.ts";
import { DemoBackend } from "../backend.ts";
import {
  DEMO_PERSON_ID,
  demoAiProxy,
  demoMagister,
  getDemoData,
} from "./fixtures.ts";
import { seedDemoData } from "./seed.ts";
import { RARITIES, buildCards } from "../cards.ts";
import { sanitizeState } from "../friends-state.ts";
import {
  webGetAbsences,
  webGetAssignmentDetail,
  webGetAssignmentVersion,
  webGetAssignments,
  webGetCalendarEvents,
  webGetGrades,
  webGetMessageDetail,
  webGetMessageFolders,
  webGetMessages,
  webGetSchoolyears,
} from "../web-tier-b.ts";
import { webRequest } from "../web-session.ts";
import { cacheGet } from "../cache.ts";
import { localDateKey } from "../local-date.ts";

type Call = { name: string };
const realStorageCalls: Call[] = [];
const realStorageData = new Map<string, string>();
const openedDbNames: string[] = [];
const deletedDbNames: string[] = [];

const realStorage: Storage = {
  get length() {
    return realStorageData.size;
  },
  clear() {
    realStorageCalls.push({ name: "clear" });
    realStorageData.clear();
  },
  getItem(key: string) {
    realStorageCalls.push({ name: "getItem" });
    return realStorageData.get(key) ?? null;
  },
  key(index: number) {
    realStorageCalls.push({ name: "key" });
    return [...realStorageData.keys()][index] ?? null;
  },
  removeItem(key: string) {
    realStorageCalls.push({ name: "removeItem" });
    realStorageData.delete(key);
  },
  setItem(key: string, value: string) {
    realStorageCalls.push({ name: "setItem" });
    realStorageData.set(key, value);
  },
};

const sessionData = new Map<string, string>();
const sessionStorage: Storage = {
  get length() {
    return sessionData.size;
  },
  clear: () => sessionData.clear(),
  getItem: (key: string) => sessionData.get(key) ?? null,
  key: (index: number) => [...sessionData.keys()][index] ?? null,
  removeItem: (key: string) => sessionData.delete(key),
  setItem: (key: string, value: string) => sessionData.set(key, value),
};

function fakeRequest(result: unknown = {}): IDBOpenDBRequest {
  return { result } as unknown as IDBOpenDBRequest;
}

/** Deletion requests complete on the next microtask in this stub. */
function fakeDeleteRequest(): IDBOpenDBRequest {
  const req = {} as IDBOpenDBRequest;
  Object.defineProperty(req, "onsuccess", {
    configurable: true,
    set(fn: () => void) {
      queueMicrotask(fn);
    },
  });
  return req;
}

const idbStub = {
  open(name: string) {
    openedDbNames.push(name);
    return fakeRequest({ objectStoreNames: { contains: () => true } });
  },
  deleteDatabase(name: string) {
    deletedDbNames.push(name);
    return fakeDeleteRequest();
  },
  databases: async () => [],
  cmp: () => 0,
} as unknown as IDBFactory;

const host = globalThis as unknown as {
  localStorage: Storage;
  sessionStorage: Storage;
  indexedDB: IDBFactory;
  location?: { href: string; search: string; hash: string };
  history?: { replaceState: () => void };
};

host.localStorage = realStorage;
host.sessionStorage = sessionStorage;
host.indexedDB = idbStub;
host.location = {
  href: "http://localhost:1420/?demo=1",
  search: "?demo=1",
  hash: "",
};

const fetchCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  fetchCalls.push(String(input));
  throw new Error("demo must not use the network");
}) as typeof fetch;

test("?demo=1 is recognised without a browser", () => {
  assert.equal(isDemoUrl("https://fridayapp.nl/?demo=1"), true);
  assert.equal(isDemoUrl("https://fridayapp.nl/#demo=1"), true);
  assert.equal(isDemoUrl("https://fridayapp.nl/welkom/"), false);
});

test("demo isolation uses memory localStorage and demo- IndexedDB names", () => {
  assert.equal(isDemoMode(), false);
  assert.equal(initDemoMode(host as unknown as Window), true);
  assert.equal(isDemoMode(), true);

  // Writes through the app's localStorage go to memory, never the real store.
  localStorage.setItem("user_settings", '{"demo":true}');
  assert.equal(localStorage.getItem("user_settings"), '{"demo":true}');
  assert.equal(realStorageData.has("user_settings"), false);
  assert.deepEqual(realStorageCalls, []);

  // IndexedDB names are prefixed.
  indexedDB.open("friday-cache", 1);
  assert.equal(openedDbNames.at(-1), `${DEMO_DB_PREFIX}friday-cache`);
});

test("fixtures parse through the real Tier-B parsers (zero fetch)", async () => {
  const beforeFetch = fetchCalls.length;
  const tokens = demoSessionTokens();
  const be = new DemoBackend();

  const now = new Date();
  const start = new Date(now);
  start.setDate(start.getDate() - 7);
  const end = new Date(now);
  end.setDate(end.getDate() + 21);

  const events = await webGetCalendarEvents(
    be,
    tokens,
    DEMO_PERSON_ID,
    localDateKey(start),
    localDateKey(end),
  );
  assert.ok(events.length >= 20, "two weeks of timetable");
  assert.ok(
    events.some((e) => e.Status === 4),
    "cancelled lesson",
  );
  assert.ok(
    events.some((e) => e.InfoType === 1 && /woordjes/i.test(e.Inhoud ?? "")),
    "French homework",
  );

  const absences = await webGetAbsences(
    be,
    tokens,
    DEMO_PERSON_ID,
    localDateKey(start),
    localDateKey(end),
  );
  assert.ok(absences.length >= 2);

  const years = await webGetSchoolyears(
    be,
    tokens,
    DEMO_PERSON_ID,
    "2013-01-01",
    localDateKey(now),
  );
  assert.equal(years.length, 1);
  assert.equal(years[0].id, 4242);
  const grades = await webGetGrades(
    be,
    tokens,
    DEMO_PERSON_ID,
    4242,
    years[0].einde.slice(0, 10),
  );
  assert.ok(grades.length >= 12);

  const cards = [
    ...buildCards(grades, { threshold: 5.5, includeLetters: true }).values(),
  ];
  const rarities = new Set(cards.map((c) => c.rarity));
  for (const rarity of RARITIES) assert.ok(rarities.has(rarity), rarity);
  assert.ok(
    cards.some((c) => c.shiny),
    "at least one shiny card",
  );

  const folders = await webGetMessageFolders(be, tokens);
  assert.ok(folders.length >= 3);
  const inbox = folders[0];
  const messages = await webGetMessages(
    be,
    tokens,
    inbox.links?.berichten?.href ?? "",
    50,
    0,
  );
  assert.ok(messages.length >= 5);
  const detail = await webGetMessageDetail(
    be,
    tokens,
    messages[0].links?.self?.href ?? "",
  );
  assert.ok(/fictief/i.test(detail.inhoud ?? ""));
  // Plain-node tests use the DOMPurify stub, which marks its output so we can
  // assert the same sanitize boundary runs as on the real web build.
  assert.ok(
    (detail.inhoud ?? "").startsWith("stub-sanitized:"),
    "message HTML went through the sanitizer",
  );

  const assignments = await webGetAssignments(
    be,
    tokens,
    DEMO_PERSON_ID,
    "2013-01-01",
    localDateKey(new Date(now.getTime() + 365 * 86400000)),
  );
  assert.ok(assignments.length >= 5);
  const assignment = await webGetAssignmentDetail(
    be,
    tokens,
    assignments[0].Links[0].Href,
  );
  assert.equal(assignment.Id, assignments[0].Id);
  const version = await webGetAssignmentVersion(
    be,
    tokens,
    assignments[0].VersieNavigatieItems?.[0]?.Links?.[0]?.Href ?? "",
  );
  assert.ok(version.OpdrachtId === assignments[0].Id);

  assert.equal(fetchCalls.length, beforeFetch, "no network calls");
});

test("webRequest + cache stay in demo memory (no real IDB writes)", async () => {
  const beforeFetch = fetchCalls.length;
  const beforeOpen = openedDbNames.length;
  const account = await webRequest<{ Persoon?: { Roepnaam?: string } }>(
    "GET",
    "account?noCache=0",
  );
  assert.equal(account.Persoon?.Roepnaam, "Noa");
  assert.equal(fetchCalls.length, beforeFetch);

  let fetched = 0;
  const value = await cacheGet("demo-key", async () => {
    fetched += 1;
    return "fresh";
  });
  assert.equal(value, "fresh");
  assert.equal(fetched, 1);
  assert.equal(openedDbNames.length, beforeOpen, "cache did not open IDB");
});

test("seed fills demo stores and reset clears them", async () => {
  seedDemoData();
  assert.ok(localStorage.getItem("friday_quests_v1"));
  const friends = sanitizeState(
    JSON.parse(localStorage.getItem("friday_friends_v1") ?? "null"),
  );
  assert.ok(friends, "seeded friends pass the store's validation");
  assert.equal(friends.friends.length, 3);
  assert.deepEqual(
    friends.friends.map((f) => f.name),
    ["Saar de Vries", "Milan Bakker", "Yara Özdemir"],
  );
  assert.ok(localStorage.getItem("friday_grade_reveal_v2"));

  const data = getDemoData();
  assert.equal(data.grades.length, 15);

  await resetDemoState(host);
  assert.equal(localStorage.getItem("friday_quests_v1"), null);
  assert.equal(realStorageData.size, 0, "real localStorage untouched");
  assert.ok(
    deletedDbNames.some(
      (name) => name === `${DEMO_DB_PREFIX}friday-ai-schedule`,
    ),
    "demo plan database deleted",
  );
});

test("scripted AI answers without a provider or network", () => {
  const beforeFetch = fetchCalls.length;
  const out = demoAiProxy("chat", {
    messages: [{ role: "user", content: "Wat is mijn gemiddelde?" }],
  }) as { content: string };
  assert.ok(/demo|cijfer|Wiskunde/i.test(out.content));
  assert.equal(fetchCalls.length, beforeFetch);
});

// Restore global fetch even if an assertion above fails early.
test.after(() => {
  globalThis.fetch = realFetch;
});
