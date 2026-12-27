/**
 * Pure dashboard data fan-out helper.
 *
 * The dashboard only fetches datasets needed by the widgets that are actually
 * visible. Hidden widgets therefore never cause a network request. The actual
 * network calls are injected as a small client interface so tests can count
 * calls with a fake client (no Tauri, stores or DOM needed).
 *
 * Widgets with local/self-fetching data (quests, friends, absences, grade
 * widgets that call `loadCurrentYearGrades` themselves) are not part of this
 * dashboard-level fan-out; they only mount (and fetch) when visible.
 */
import type {
  Assignment,
  CalendarEvent,
  Grade,
  MessagesFolder,
  Schoolyear,
} from "./types.ts";
import type { DashboardNeed } from "./dashboard-layout.ts";
import { addDays, localDateKey } from "./local-date.ts";
import {
  computeWeekStats,
  getMonday,
  EMPTY_WEEK_STATS,
  type WeekStats,
} from "./weekStats.ts";

export interface DashboardWidgetClient {
  getCalendarEvents(
    personId: number,
    start: string,
    end: string,
  ): Promise<CalendarEvent[]>;
  getRecentGrades(personId: number, top: number): Promise<Grade[]>;
  getSchoolyears(
    personId: number,
    start?: string,
    end?: string,
  ): Promise<Schoolyear[]>;
  getGrades(
    personId: number,
    schoolyearId: number,
    einde: string,
  ): Promise<Grade[]>;
  getAssignments(
    personId: number,
    start: string,
    end: string,
  ): Promise<Assignment[]>;
}

export interface DashboardMessageClient {
  getMessageFolders(): Promise<MessagesFolder[]>;
}

export interface DashboardFetchPlan {
  events: boolean;
  grades: boolean;
  assignments: boolean;
}

export interface DashboardData {
  heroEvents: CalendarEvent[];
  latestGrades: Grade[];
  tomorrowEvents: CalendarEvent[];
  tomorrowAssignments: Assignment[];
  nextSchoolDayDate: string;
  weekStats: WeekStats;
}

export interface DashboardFetchOptions {
  /** Mirrors `userSettings.gradeReveal !== false`; defaults to true. */
  revealEnabled?: boolean;
}

/**
 * Which dashboard-level fetches a set of widget needs requires.
 *
 * `messages` is the header badge (not a widget) and is fetched separately via
 * `fetchUnreadCount`; `quests`, `friends` and `absences` are local stores or
 * self-fetching widget components.
 */
export function planDashboardFetch(
  needs: readonly DashboardNeed[],
): DashboardFetchPlan {
  const set = new Set(needs);
  return {
    events: set.has("events"),
    grades: set.has("grades"),
    assignments: set.has("assignments"),
  };
}

/**
 * Fetch the dashboard widget datasets for `needs`. One calendar request feeds
 * nextLesson, tomorrow, weekStats and friends; hidden widgets' datasets are
 * not requested at all.
 */
export async function fetchDashboardData(
  client: DashboardWidgetClient,
  pid: number,
  needs: readonly DashboardNeed[],
  now: Date = new Date(),
  options: DashboardFetchOptions = {},
): Promise<DashboardData> {
  const today = localDateKey(now);
  const tomorrowStr = localDateKey(addDays(now, 1));
  const nextWeek = localDateKey(addDays(now, 7));
  // Single 21-day window (last Monday … next Sunday) that covers today,
  // tomorrow … today+7 and the week-stats range in every case.
  const thisMonday = getMonday(now);
  const lastMonday = addDays(thisMonday, -7);
  const nextSunday = addDays(thisMonday, 13);
  const rangeStart = localDateKey(lastMonday);
  const rangeEnd = localDateKey(nextSunday);

  const plan = planDashboardFetch(needs);
  const result: DashboardData = {
    heroEvents: [],
    latestGrades: [],
    tomorrowEvents: [],
    tomorrowAssignments: [],
    nextSchoolDayDate: tomorrowStr,
    weekStats: {
      lastWeek: { ...EMPTY_WEEK_STATS.lastWeek },
      thisWeek: { ...EMPTY_WEEK_STATS.thisWeek },
      nextWeek: { ...EMPTY_WEEK_STATS.nextWeek },
    },
  };

  const tasks: Promise<void>[] = [];

  if (plan.events) {
    tasks.push(
      (async () => {
        try {
          const events = await client.getCalendarEvents(
            pid,
            rangeStart,
            rangeEnd,
          );
          const allEvents = events
            .filter((e) => e.Status !== 4 && e.Status !== 5)
            .sort((a, b) => a.Start.localeCompare(b.Start));
          // The "next lesson" card looks at the whole 3-week window, so it can
          // move on to tomorrow by itself once today's lessons are over.
          result.heroEvents = allEvents;
          result.weekStats = computeWeekStats(allEvents, now);
          // Next school day: first date >= tomorrow with events.
          const eventsByDate: Record<string, CalendarEvent[]> = {};
          for (const event of allEvents) {
            const date = event.Start.substring(0, 10);
            if (date < tomorrowStr) continue;
            if (!eventsByDate[date]) eventsByDate[date] = [];
            eventsByDate[date].push(event);
          }
          const sortedDates = Object.keys(eventsByDate).sort();
          if (sortedDates.length > 0) {
            result.nextSchoolDayDate = sortedDates[0];
            result.tomorrowEvents = eventsByDate[result.nextSchoolDayDate];
          } else {
            result.nextSchoolDayDate = tomorrowStr;
            result.tomorrowEvents = [];
          }
        } catch (e) {
          console.error("Dashboard: Calendar fetch failed", e);
        }
      })(),
    );
  }

  if (plan.grades) {
    tasks.push(
      (async () => {
        // Grades — fallback only when the recent endpoint SUCCEEDS with an
        // empty list (fresh account). Never on error (esp. rate-limit):
        // retrying via schoolyears+grades would amplify the storm.
        //
        // Pending-count parity with the Cijfers page: with reveal on, the full
        // current-year list is the count source (same split as the packs).
        const fetchCurrentYearGrades = async (): Promise<Grade[] | null> => {
          const schoolyears = await client.getSchoolyears(
            pid,
            "2020-01-01",
            today,
          );
          if (schoolyears.length === 0) return null;
          const currentYear =
            schoolyears.find((y) => {
              if (!y.begin || !y.einde) return false;
              return new Date(y.begin) <= now && new Date(y.einde) >= now;
            }) || schoolyears[schoolyears.length - 1];
          if (!currentYear?.id) return null;
          return client.getGrades(pid, currentYear.id, currentYear.einde);
        };
        let recentGrades: Grade[] | null = null;
        let recentOk = false;
        let fromFullYear = false;
        try {
          const recent = await client.getRecentGrades(pid, 5);
          recentOk = true;
          if (recent && recent.length > 0) {
            recentGrades = recent.filter((g) => g.CijferStr);
          }
        } catch (e) {
          console.warn(
            "Dashboard: getRecentGrades failed, skipping fallback",
            e,
          );
          return;
        }
        // Fallback only on success-with-empty (not on error). No slice(0, 5):
        // the full list is the pending-count source (see above), and the
        // widget snapshot picks/sorts newest itself.
        if (recentOk && (!recentGrades || recentGrades.length === 0)) {
          try {
            const fetchedGrades = await fetchCurrentYearGrades();
            if (fetchedGrades) {
              recentGrades = fetchedGrades
                .filter((g) => g.CijferStr && g.CijferKolom?.KolomSoort === 1)
                .sort((a, b) =>
                  (b.DatumIngevoerd ?? "").localeCompare(
                    a.DatumIngevoerd ?? "",
                  ),
                );
              fromFullYear = true;
            }
          } catch (e) {
            console.error("Dashboard: Grades fallback fetch failed", e);
          }
        }
        // Reveal on: swap the top-5 sample for the full current-year list the
        // Cijfers page/pack counts from. Best-effort — on failure the recent
        // list still yields a (lower-bound) count.
        if (
          !fromFullYear &&
          recentGrades &&
          recentGrades.length > 0 &&
          options.revealEnabled !== false
        ) {
          try {
            const fetchedGrades = await fetchCurrentYearGrades();
            if (fetchedGrades && fetchedGrades.length > 0) {
              recentGrades = fetchedGrades.filter((g) => g.CijferStr);
            }
          } catch (e) {
            console.warn(
              "Dashboard: full grades for pending count failed, keeping recent list",
              e,
            );
          }
        }
        if (recentGrades) result.latestGrades = recentGrades;
      })(),
    );
  }

  if (plan.assignments) {
    tasks.push(
      (async () => {
        try {
          const assignments = await client.getAssignments(pid, today, nextWeek);
          result.tomorrowAssignments = assignments.filter(
            (a) => !a.Afgesloten && !a.IngeleverdOp,
          );
        } catch (e) {
          console.error("Dashboard: Assignments fetch failed", e);
        }
      })(),
    );
  }

  if (tasks.length > 0) await Promise.allSettled(tasks);
  return result;
}

/** Unread-message badge for the dashboard header (not a widget). */
export async function fetchUnreadCount(
  client: DashboardMessageClient,
): Promise<number> {
  try {
    const folders = await client.getMessageFolders();
    return folders.reduce((sum, f) => sum + (f.aantalOngelezen ?? 0), 0);
  } catch (e) {
    console.error("Dashboard: Messages fetch failed", e);
    return 0;
  }
}
