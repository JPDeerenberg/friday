import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchDashboardData,
  fetchUnreadCount,
  planDashboardFetch,
  type DashboardMessageClient,
  type DashboardWidgetClient,
} from "./dashboard-data.ts";
import {
  resetLayout,
  sanitizeLayout,
  toggleHidden,
  visibleNeeds,
  type DashboardLayout,
  type DashboardWidgetId,
} from "./dashboard-layout.ts";
import type {
  Assignment,
  CalendarEvent,
  Grade,
  MessagesFolder,
  Schoolyear,
} from "./types.ts";

const ALL_IDS: DashboardWidgetId[] = [
  "nextLesson",
  "gradesBanner",
  "tomorrow",
  "weekStats",
  "level",
  "quickGrades",
  "quests",
  "blackjack",
  "friends",
  "wrapped",
  "absenceStats",
];

function hideAllExcept(...keep: DashboardWidgetId[]): DashboardLayout {
  let layout = resetLayout();
  for (const id of ALL_IDS) {
    if (!keep.includes(id)) layout = toggleHidden(layout, id);
  }
  return layout;
}

const NOW = new Date(2026, 11, 15, 10, 0, 0);

function event(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    Id: 1,
    Start: "2026-12-16T08:30:00",
    Einde: "2026-12-16T09:20:00",
    LesuurVan: 1,
    LesuurTotMet: 1,
    DuurtHeleDag: false,
    Omschrijving: "Wiskunde",
    Lokatie: null,
    Status: 1,
    Type: 0,
    Subtype: null,
    IsOnlineDeelname: null,
    WeergaveType: null,
    Inhoud: null,
    InfoType: 0,
    Aantekening: null,
    Opmerking: null,
    Afgerond: false,
    HerhaalStatus: null,
    Vakken: [{ Id: 1, Naam: "Wiskunde" }],
    Docenten: null,
    Lokalen: null,
    OpdrachtId: null,
    HeeftBijlagen: false,
    Bijlagen: null,
    Links: null,
    Afwezigheid: null,
    self_url: null,
    merged_absence: null,
    ...overrides,
  };
}

function grade(overrides: Partial<Grade> = {}): Grade {
  return {
    CijferId: 1,
    CijferStr: "7.5",
    IsVoldoende: true,
    IngevoerdDoor: null,
    DatumIngevoerd: "2026-12-14",
    Weging: 1,
    Inhalen: false,
    Vrijstelling: false,
    TeltMee: true,
    CijferKolom: {
      Id: 10,
      KolomNaam: "Toets",
      KolomNummer: "1",
      KolomVolgNummer: "1",
      KolomKop: null,
      KolomOmschrijving: null,
      KolomSoort: 1,
      IsHerkansingKolom: false,
      IsDocentKolom: false,
      HeeftOnderliggendeKolommen: false,
      IsPTAKolom: false,
    },
    CijferKolomIdEloOpdracht: null,
    Docent: null,
    VakOntheffing: false,
    VakVrijstelling: false,
    CijferPeriode: null,
    Vak: null,
    description: null,
    test_date: null,
    extra_weight: null,
    ...overrides,
  };
}

function assignment(overrides: Partial<Assignment> = {}): Assignment {
  return {
    Id: 1,
    Links: [],
    Titel: "Huiswerk",
    Vak: "Wiskunde",
    InleverenVoor: "2026-12-17",
    IngeleverdOp: null,
    StatusLaatsteOpdrachtVersie: 0,
    LaatsteOpdrachtVersienummer: 0,
    Docenten: null,
    Omschrijving: null,
    Beoordeling: null,
    BeoordeeldOp: null,
    OpnieuwInleveren: false,
    Afgesloten: false,
    IsTeLaat: null,
    MagInleveren: true,
    Bijlagen: null,
    VersieNavigatieItems: null,
    ...overrides,
  };
}

function schoolyear(): Schoolyear {
  return {
    id: 42,
    begin: "2025-08-01T00:00:00",
    einde: "2026-07-31T00:00:00",
    studie: { id: 1, code: "V5", omschrijving: null },
    groep: null,
    lesperiode: { code: "P1" },
    profielen: [],
    persoonlijke_mentor: null,
    is_zitten_blijver: null,
    indicatie: null,
    opleiding_code: null,
    is_hoofd_aanmelding: null,
  };
}

interface CallCounts {
  calendar: number;
  recentGrades: number;
  schoolyears: number;
  grades: number;
  assignments: number;
}

function makeClient(
  options: {
    events?: CalendarEvent[];
    recentGrades?: Grade[];
    schoolyears?: Schoolyear[];
    grades?: Grade[];
    assignments?: Assignment[];
  } = {},
): { client: DashboardWidgetClient; calls: CallCounts } {
  const calls: CallCounts = {
    calendar: 0,
    recentGrades: 0,
    schoolyears: 0,
    grades: 0,
    assignments: 0,
  };
  const client: DashboardWidgetClient = {
    async getCalendarEvents() {
      calls.calendar++;
      return options.events ?? [];
    },
    async getRecentGrades() {
      calls.recentGrades++;
      return options.recentGrades ?? [];
    },
    async getSchoolyears() {
      calls.schoolyears++;
      return options.schoolyears ?? [];
    },
    async getGrades() {
      calls.grades++;
      return options.grades ?? [];
    },
    async getAssignments() {
      calls.assignments++;
      return options.assignments ?? [];
    },
  };
  return { client, calls };
}

test("planDashboardFetch maps widget needs to dashboard-level fetches", () => {
  assert.deepEqual(planDashboardFetch([]), {
    events: false,
    grades: false,
    assignments: false,
  });
  assert.deepEqual(planDashboardFetch(["quests"]), {
    events: false,
    grades: false,
    assignments: false,
  });
  assert.deepEqual(planDashboardFetch(["events", "assignments", "events"]), {
    events: true,
    grades: false,
    assignments: true,
  });
  assert.deepEqual(planDashboardFetch(["grades", "events"]), {
    events: true,
    grades: true,
    assignments: false,
  });
});

test("hidden widgets make no network call", async () => {
  // Only Blackjack is visible: its data (quests) is a local store, so the
  // dashboard fan-out must not touch the network at all.
  const layout = hideAllExcept("blackjack");
  const needs = visibleNeeds(layout);
  assert.deepEqual(needs, ["quests"]);
  const { client, calls } = makeClient({
    events: [event()],
    recentGrades: [grade()],
    schoolyears: [schoolyear()],
    grades: [grade()],
    assignments: [assignment()],
  });
  const data = await fetchDashboardData(client, 7, needs, NOW);
  assert.deepEqual(calls, {
    calendar: 0,
    recentGrades: 0,
    schoolyears: 0,
    grades: 0,
    assignments: 0,
  });
  assert.deepEqual(data.heroEvents, []);
  assert.deepEqual(data.tomorrowEvents, []);
  assert.equal(data.nextSchoolDayDate, "2026-12-16");

  // Everything hidden: also zero calls.
  const empty = makeClient();
  await fetchDashboardData(empty.client, 7, visibleNeeds(hideAllExcept()), NOW);
  assert.deepEqual(empty.calls, {
    calendar: 0,
    recentGrades: 0,
    schoolyears: 0,
    grades: 0,
    assignments: 0,
  });
});

test("hidden grades widget does not fetch grades, hidden tomorrow does not fetch assignments", async () => {
  // Only the grades banner is visible: grades request only, no calendar or
  // assignments request.
  const gradesLayout = hideAllExcept("gradesBanner");
  const gradesClient = makeClient({ recentGrades: [grade()] });
  const gradesData = await fetchDashboardData(
    gradesClient.client,
    7,
    visibleNeeds(gradesLayout),
    NOW,
    { revealEnabled: false },
  );
  assert.deepEqual(gradesClient.calls, {
    calendar: 0,
    recentGrades: 1,
    schoolyears: 0,
    grades: 0,
    assignments: 0,
  });
  assert.equal(gradesData.latestGrades.length, 1);
  assert.deepEqual(gradesData.heroEvents, []);

  // Only nextLesson is visible: one calendar request (shared events), no
  // grades or assignments request.
  const onlyHero = hideAllExcept("nextLesson");
  const heroClient = makeClient({ events: [event()] });
  const heroData = await fetchDashboardData(
    heroClient.client,
    7,
    visibleNeeds(onlyHero),
    NOW,
  );
  assert.deepEqual(heroClient.calls, {
    calendar: 1,
    recentGrades: 0,
    schoolyears: 0,
    grades: 0,
    assignments: 0,
  });
  assert.equal(heroData.heroEvents.length, 1);
});

test("hero and tomorrow share one events fetch", async () => {
  const layout = hideAllExcept("nextLesson", "tomorrow");
  const needs = visibleNeeds(layout);
  assert.deepEqual(needs, ["events", "assignments"]);
  const { client, calls } = makeClient({
    events: [event({ Id: 2, Start: "2026-12-16T08:30:00" })],
    assignments: [assignment(), assignment({ Id: 2, Afgesloten: true })],
  });
  const data = await fetchDashboardData(client, 7, needs, NOW);
  assert.equal(calls.calendar, 1);
  assert.equal(calls.assignments, 1);
  assert.equal(calls.recentGrades, 0);
  assert.equal(calls.schoolyears, 0);
  assert.equal(calls.grades, 0);
  assert.equal(data.heroEvents.length, 1);
  assert.equal(data.tomorrowEvents.length, 1);
  assert.equal(data.nextSchoolDayDate, "2026-12-16");
  assert.equal(data.tomorrowAssignments.length, 1);
  assert.equal(data.tomorrowAssignments[0].Id, 1);
});

test("hidden tomorrow skips assignments while nextLesson still needs shared events", async () => {
  const layout = hideAllExcept("nextLesson");
  const { client, calls } = makeClient({ events: [event()] });
  await fetchDashboardData(client, 7, visibleNeeds(layout), NOW);
  assert.equal(calls.calendar, 1);
  assert.equal(calls.assignments, 0);
});

test("grades fallback still runs when the recent endpoint succeeds empty", async () => {
  const layout = hideAllExcept("gradesBanner");
  const { client, calls } = makeClient({
    recentGrades: [],
    schoolyears: [schoolyear()],
    grades: [grade(), grade({ CijferId: 2, CijferStr: null })],
  });
  const data = await fetchDashboardData(client, 7, visibleNeeds(layout), NOW, {
    revealEnabled: false,
  });
  assert.equal(calls.recentGrades, 1);
  assert.equal(calls.schoolyears, 1);
  assert.equal(calls.grades, 1);
  assert.equal(calls.calendar, 0);
  assert.equal(calls.assignments, 0);
  assert.equal(data.latestGrades.length, 1);
});

test("fetchUnreadCount sums unread folders", async () => {
  const folders: MessagesFolder[] = [
    {
      aantalOngelezen: 2,
      id: 1,
      bovenliggendeId: 0,
      naam: "Inbox",
      links: null,
    },
    {
      aantalOngelezen: 3,
      id: 2,
      bovenliggendeId: 1,
      naam: "Later",
      links: null,
    },
  ];
  const client: DashboardMessageClient = {
    async getMessageFolders() {
      return folders;
    },
  };
  assert.equal(await fetchUnreadCount(client), 5);
  const failing: DashboardMessageClient = {
    async getMessageFolders() {
      throw new Error("offline");
    },
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal(await fetchUnreadCount(failing), 0);
  } finally {
    console.error = originalError;
  }
});

test("loadSettings sanitizes stored dashboardLayout and defaults it", async () => {
  const store: Record<string, string> = {};
  const mockLocalStorage = {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = String(value);
    },
    clear: () => {
      for (const key of Object.keys(store)) delete store[key];
    },
    removeItem: (key: string) => {
      delete store[key];
    },
  };
  global.window = {} as unknown as Window & typeof globalThis;
  global.localStorage = mockLocalStorage as unknown as Storage;
  mockLocalStorage.clear();
  const { loadSettings, DEFAULT_SETTINGS } = await import("./stores.ts");
  assert.deepEqual(loadSettings().dashboardLayout, resetLayout());
  assert.deepEqual(DEFAULT_SETTINGS.dashboardLayout, resetLayout());

  const raw = {
    version: 1,
    order: ["wrapped", "ghost", "wrapped", "nextLesson"],
    hidden: ["level", "ghost"],
  };
  mockLocalStorage.setItem(
    "user_settings",
    JSON.stringify({ dashboardLayout: raw }),
  );
  assert.deepEqual(loadSettings().dashboardLayout, sanitizeLayout(raw));

  mockLocalStorage.setItem(
    "user_settings",
    JSON.stringify({ dashboardLayout: "kapot" }),
  );
  assert.deepEqual(loadSettings().dashboardLayout, resetLayout());
  mockLocalStorage.clear();
});
