/**
 * Stage 5 drift guard: expected Somtoday mapper outputs are checked against the
 * exact Friday `types.ts` target shapes with `satisfies`.
 *
 * Regenerate expected files from `crates/somtoday-core` after an intentional
 * mapper change:
 *   SOMTODAY_UPDATE_FIXTURES=1 cargo test --test map_fixtures
 *
 * If a mapper field name/type drifts from `types.ts`, `pnpm check` fails here.
 * Fixtures are synthetic (fictional school/student values, `.example` e-mails).
 */
import type {
  Absence,
  Account,
  AccountPerson,
  Assignment,
  CalendarEvent,
  Grade,
  Message,
  MessagesFolder,
  Schoolyear,
} from "./types.ts";

import calendar from "../../shared/somtoday-fixtures/expected/calendar.json";
import calendarWithAbsences from "../../shared/somtoday-fixtures/expected/calendar_with_absences.json";
import calendarWithHomework from "../../shared/somtoday-fixtures/expected/calendar_with_homework.json";
import absences from "../../shared/somtoday-fixtures/expected/absences.json";
import grades from "../../shared/somtoday-fixtures/expected/grades.json";
import recentGrades from "../../shared/somtoday-fixtures/expected/recent_grades.json";
import gradesExam from "../../shared/somtoday-fixtures/expected/grades_exam.json";
import averages from "../../shared/somtoday-fixtures/expected/averages.json";
import assignments from "../../shared/somtoday-fixtures/expected/assignments.json";
import messages from "../../shared/somtoday-fixtures/expected/messages.json";
import messageDetail from "../../shared/somtoday-fixtures/expected/message_detail.json";
import messageFolders from "../../shared/somtoday-fixtures/expected/message_folders.json";
import schoolyears from "../../shared/somtoday-fixtures/expected/schoolyears.json";
import account from "../../shared/somtoday-fixtures/expected/account.json";
import student from "../../shared/somtoday-fixtures/expected/student.json";
import placements from "../../shared/somtoday-fixtures/expected/placements.json";

/** Documented non-types.ts shapes returned by `map_placements` / `map_school` / `map_holidays`. */
export interface SomtodayPlacementFixture {
  Id: number;
  UUID: string;
  huidig: boolean;
  leerjaar: number | null;
  stamgroepnaam: string | null;
  opleidingsnaam: string | null;
  schooljaar: string | null;
  vestiging: string | null;
  vanafDatum: string | null;
  totDatum: string | null;
}

export const expectedCalendar = calendar satisfies CalendarEvent[];
export const expectedCalendarWithAbsences =
  calendarWithAbsences satisfies CalendarEvent[];
export const expectedCalendarWithHomework =
  calendarWithHomework satisfies CalendarEvent[];
export const expectedAbsences = absences satisfies Absence[];
export const expectedGrades = grades satisfies Grade[];
export const expectedRecentGrades = recentGrades satisfies Grade[];
export const expectedExamGrades = gradesExam satisfies Grade[];
export const expectedAverages = averages satisfies Grade[];
export const expectedAssignments = assignments satisfies Assignment[];
export const expectedMessages = messages satisfies Message[];
export const expectedMessageDetail = messageDetail satisfies Message;
export const expectedMessageFolders = messageFolders satisfies MessagesFolder[];
export const expectedSchoolyears = schoolyears satisfies Schoolyear[];
export const expectedAccount = account satisfies Account;
export const expectedStudent = student satisfies AccountPerson;
export const expectedPlacements =
  placements satisfies SomtodayPlacementFixture[];
