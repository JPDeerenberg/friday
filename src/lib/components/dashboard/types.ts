/**
 * Shared prop bag for the dashboard widget components. Every widget receives
 * the same shape from the Dashboard shell; each component destructures only
 * the data it renders.
 */
import type { Assignment, CalendarEvent, Grade } from "#lib/types.ts";
import type { WeekStats } from "#lib/weekStats.ts";

export interface DashboardWidgetProps {
  /** Stagger delay in ms (springIn entrance). */
  delay?: number;
  heroEvents?: CalendarEvent[];
  latestGrades?: Grade[];
  tomorrowEvents?: CalendarEvent[];
  tomorrowAssignments?: Assignment[];
  nextSchoolDayDate?: string;
  weekStats?: WeekStats;
  loadingEvents?: boolean;
  loadingTomorrow?: boolean;
  loadingWeekStats?: boolean;
}
