/**
 * Seeds the in-memory demo stores before the app modules read them.
 *
 * `hooks.client.ts` installs demo isolation first (memory localStorage and
 * `demo-` IndexedDB names), then calls this. The normal stores therefore load
 * believable demo state without knowing about demo mode. IndexedDB plan data is
 * seeded only when empty, so a reload inside the demo keeps what the visitor
 * changed; `resetDemo()` deletes it again.
 */
import {
  buildCards,
  countCompleteSets,
  earnedAchievementIds,
  emptyTally,
  tallyAfterOpening,
} from "../cards.ts";
import {
  dailyQuests,
  dayKey,
  emptyQuestState,
  questSeason,
  weekKey,
  weeklyQuests,
  type QuestState,
} from "../quests.ts";
import type { FriendsState } from "../friends-state.ts";
import {
  defaultWindowStart,
  type ScheduleSnapshot,
  type SharedLesson,
} from "../friends-share.ts";
import type { AiScheduleItem } from "../ai-schedule-types.ts";
import {
  DEMO_UNOPENED_GRADE_IDS,
  getDemoData,
  type DemoData,
} from "./fixtures.ts";

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localIso = (d: Date) =>
  `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

function thisMonday(now = new Date()): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - day);
  return d;
}

function lesson(
  day: number,
  fromHour: number,
  fromMin: number,
  toHour: number,
  toMin: number,
  subject: string,
  teacher: string,
  room: string,
): SharedLesson {
  return {
    day,
    start: fromHour * 60 + fromMin,
    end: toHour * 60 + toMin,
    subject,
    teacher,
    room,
  };
}

function scheduleA(): SharedLesson[] {
  const out: SharedLesson[] = [];
  for (let week = 0; week < 2; week++) {
    const base = week * 7;
    out.push(
      lesson(base + 0, 8, 30, 9, 20, "Wiskunde B", "M. de Wit", "B2.14"),
      lesson(base + 0, 9, 25, 10, 15, "Nederlands", "R. Jansen", "A1.06"),
      lesson(base + 0, 10, 30, 11, 20, "Engels", "E. Visser", "A1.08"),
      lesson(base + 0, 11, 25, 12, 15, "Frans", "C. Dubois", "A2.03"),
      lesson(base + 1, 8, 30, 9, 20, "Natuurkunde", "T. Bos", "P0.11"),
      lesson(base + 1, 9, 25, 10, 15, "Scheikunde", "N. Smit", "P0.09"),
      lesson(base + 1, 10, 30, 11, 20, "Wiskunde B", "M. de Wit", "B2.14"),
      lesson(base + 2, 8, 30, 9, 20, "Engels", "E. Visser", "A1.08"),
      lesson(base + 2, 9, 25, 10, 15, "Aardrijkskunde", "L. Meijer", "A2.12"),
      lesson(base + 3, 10, 30, 11, 20, "Biologie", "S. de Groot", "B1.02"),
      lesson(base + 4, 8, 30, 9, 20, "Economie", "D. Mulder", "B1.07"),
    );
  }
  return out;
}

function scheduleB(): SharedLesson[] {
  const out: SharedLesson[] = [];
  for (let week = 0; week < 2; week++) {
    const base = week * 7;
    out.push(
      lesson(base + 0, 8, 30, 9, 20, "Nederlands", "R. Jansen", "A1.06"),
      lesson(base + 0, 9, 25, 10, 15, "Wiskunde B", "M. de Wit", "B2.14"),
      lesson(base + 0, 11, 25, 12, 15, "Engels", "E. Visser", "A1.08"),
      lesson(base + 1, 8, 30, 9, 20, "Biologie", "S. de Groot", "B1.02"),
      lesson(base + 1, 10, 30, 11, 20, "Frans", "C. Dubois", "A2.03"),
      lesson(base + 2, 9, 25, 10, 15, "Scheikunde", "N. Smit", "P0.09"),
      lesson(base + 2, 11, 25, 12, 15, "Aardrijkskunde", "L. Meijer", "A2.12"),
      lesson(base + 3, 8, 30, 9, 20, "Economie", "D. Mulder", "B1.07"),
      lesson(base + 3, 13, 0, 13, 50, "Natuurkunde", "T. Bos", "P0.11"),
      lesson(base + 4, 10, 30, 11, 20, "Wiskunde B", "M. de Wit", "B2.14"),
    );
  }
  return out;
}

function scheduleC(): SharedLesson[] {
  const out: SharedLesson[] = [];
  for (let week = 0; week < 2; week++) {
    const base = week * 7;
    out.push(
      lesson(base + 0, 10, 30, 11, 20, "Kunst", "F. van Leeuwen", "K0.04"),
      lesson(base + 0, 13, 0, 13, 50, "Nederlands", "R. Jansen", "A1.06"),
      lesson(base + 1, 8, 30, 9, 20, "Wiskunde B", "M. de Wit", "B2.14"),
      lesson(base + 1, 11, 25, 12, 15, "Biologie", "S. de Groot", "B1.02"),
      lesson(base + 2, 8, 30, 9, 20, "Frans", "C. Dubois", "A2.03"),
      lesson(base + 2, 10, 30, 11, 20, "Engels", "E. Visser", "A1.08"),
      lesson(base + 3, 9, 25, 10, 15, "Geschiedenis", "J. Bakker", "A2.11"),
      lesson(base + 4, 8, 30, 9, 20, "Economie", "D. Mulder", "B1.07"),
      lesson(base + 4, 11, 25, 12, 15, "Aardrijkskunde", "L. Meijer", "A2.12"),
    );
  }
  return out;
}

function snapshot(
  id: string,
  name: string,
  daysAgo: number,
  lessons: SharedLesson[],
): ScheduleSnapshot {
  return {
    id,
    name,
    // friends-store stores createdAt in Unix minutes (see buildSnapshot).
    createdAt: Math.floor((Date.now() - daysAgo * 86400000) / 60000),
    windowStart: defaultWindowStart(),
    days: 14,
    lessons,
  };
}

function buildFriends(): FriendsState {
  const now = Date.now();
  const saar = "a1b2c3d4";
  const milan = "b2c3d4e5";
  const yara = "c3d4e5f6";
  return {
    version: 1,
    myId: "e5f6a7b8",
    myName: "Noa",
    // No previous share: the page offers "Deel mijn rooster" instead of
    // claiming the (fictional) timetable changed.
    lastShared: null,
    friends: [
      {
        id: saar,
        name: "Saar de Vries",
        nickname: "",
        snapshot: snapshot(saar, "Saar de Vries", 1, scheduleA()),
        importedAt: now - 86400000,
        enabled: true,
      },
      {
        id: milan,
        name: "Milan Bakker",
        nickname: "",
        snapshot: snapshot(milan, "Milan Bakker", 2, scheduleB()),
        importedAt: now - 2 * 86400000,
        enabled: true,
      },
      {
        id: yara,
        name: "Yara Özdemir",
        nickname: "",
        snapshot: snapshot(yara, "Yara Özdemir", 3, scheduleC()),
        importedAt: now - 3 * 86400000,
        enabled: true,
      },
    ],
  };
}

function buildGradeReveal(data: DemoData) {
  const cards = [
    ...buildCards(data.grades, {
      threshold: 5.5,
      includeLetters: true,
    }).values(),
  ];
  const opened = new Set(
    data.grades
      .map((g) => g.CijferId)
      .filter((id) => !DEMO_UNOPENED_GRADE_IDS.includes(id)),
  );
  let tally = emptyTally();
  for (const card of cards) {
    if (opened.has(card.id)) tally = tallyAfterOpening(tally, card);
  }
  const completeSets = countCompleteSets(cards, opened);
  const unlocked = Object.fromEntries(
    earnedAchievementIds(tally, { completeSets }).map((id) => [
      id,
      Date.now() - 86400000,
    ]),
  );
  return {
    opened: [...opened],
    unlocked,
    showcase: [...opened].slice(0, 3),
    tally,
  };
}

function buildQuests(): QuestState {
  const now = new Date();
  const state = emptyQuestState(now);
  const day = dayKey(now);
  const week = weekKey(now);
  const daily = dailyQuests(day);
  const weekly = weeklyQuests(week);
  const activeWeeks: string[] = [];
  for (let i = 0; i < 4; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() - i * 7);
    activeWeeks.unshift(weekKey(d));
  }
  return {
    ...state,
    season: questSeason(now),
    xp: 1240,
    day,
    dayXp: 3,
    dailyProgress: daily[1] ? { [daily[1].id]: 1 } : {},
    dailyDone: daily[0] ? [daily[0].id] : [],
    week,
    weekXp: 0,
    weeklyProgress: weekly[0] ? { [weekly[0].id]: 3 } : {},
    weeklyDone: [],
    activeWeeks,
    seen: {},
    cardXpSeeded: true,
    cardXpCredited: 0,
  };
}

function putJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // In-memory storage is always available, but never fail the demo on this.
  }
}

/** Raw IndexedDB seed for Friday's Plan (uses the prefixed demo DB). */
function seedPlanItems(): void {
  const now = new Date();
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const at = (dayOffset: number, hour: number, minute = 0) =>
    new Date(
      day0.getFullYear(),
      day0.getMonth(),
      day0.getDate() + dayOffset,
      hour,
      minute,
      0,
      0,
    );
  const items: AiScheduleItem[] = [
    {
      id: "demo-plan-1",
      title: "Wiskunde 4.3 maken",
      description: "Formules herleiden; morgen inleveren.",
      item_type: "assignment_work",
      start: localIso(at(0, 16)),
      end: localIso(at(0, 16, 45)),
      status: "planned",
      urgency: 5,
      related_assignment_id: 6101,
      related_calendar_event_id: null,
      related_subject: "Wiskunde B",
      estimated_minutes: 45,
      duration_source: "subject_average",
      source: "ai_chat",
      created_at: localIso(now),
      updated_at: localIso(now),
      completed_at: null,
    },
    {
      id: "demo-plan-2",
      title: "Frans woordjes unit 3",
      description: "Bladzijde 48-51, twintig minuten hardop.",
      item_type: "study_block",
      start: localIso(at(0, 19, 30)),
      end: localIso(at(0, 20, 15)),
      status: "planned",
      urgency: 4,
      related_assignment_id: null,
      related_calendar_event_id: null,
      related_subject: "Frans",
      estimated_minutes: 45,
      duration_source: "ai_estimated",
      source: "ai_chat",
      created_at: localIso(now),
      updated_at: localIso(now),
      completed_at: null,
    },
    {
      id: "demo-plan-3",
      title: "Boekverslag Nederlands",
      description: "Eerste versie schrijven in Google Docs.",
      item_type: "assignment_work",
      start: localIso(at(1, 16)),
      end: localIso(at(1, 17)),
      status: "planned",
      urgency: 3,
      related_assignment_id: 6102,
      related_calendar_event_id: null,
      related_subject: "Nederlands",
      estimated_minutes: 60,
      duration_source: "subject_average",
      source: "ai_chat",
      created_at: localIso(now),
      updated_at: localIso(now),
      completed_at: null,
    },
  ];

  try {
    const request = indexedDB.open("friday-ai-schedule", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("items"))
        db.createObjectStore("items", { keyPath: "id" });
    };
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction("items", "readwrite");
        const store = tx.objectStore("items");
        const count = store.count();
        count.onsuccess = () => {
          if (count.result > 0) {
            db.close();
            return;
          }
          for (const item of items) store.put(item);
          tx.oncomplete = () => db.close();
          tx.onerror = () => db.close();
        };
      } catch {
        db.close();
      }
    };
  } catch {
    // Plan seeding is a nice-to-have; the page still works without it.
  }
}

/**
 * Write demo state into the (already isolated) memory localStorage and demo
 * IndexedDB. Never touches real storage because demo isolation is installed
 * before this runs.
 */
export function seedDemoData(): void {
  const data = getDemoData();
  putJson("user_settings", {
    startPage: "dashboard",
    gradeReveal: true,
    lettersGetCards: true,
    cardIntensity: "vol",
    cardSound: false,
    offlineStorage: false,
    notifyEnabled: false,
    restoreHiddenGrades: false,
    showMinpunten: true,
    showWeekend: true,
    // Week grid on every screen: a visitor landing on a weekend still sees
    // the (fictional) timetable instead of an empty Sunday.
    weekView: "on",
    saveAiChats: true,
  });
  putJson("friday_quests_v1", buildQuests());
  putJson("friday_friends_v1", buildFriends());
  putJson("friday_grade_reveal_v2", buildGradeReveal(data));
  putJson("friday_casino_v1", {
    version: 1,
    stats: {
      hands: 12,
      wins: 6,
      losses: 4,
      pushes: 2,
      blackjacks: 1,
      net: 40,
      bestWin: 30,
      streak: 2,
      bestStreak: 3,
    },
  });
  try {
    localStorage.setItem("friday_onboarding_done", "1");
  } catch {
    // ignore
  }
  seedPlanItems();
}
