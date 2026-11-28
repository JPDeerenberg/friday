/**
 * Absence counters for the home screen.
 *
 * The classification mirrors `src/routes/afwezigheid/Afwezigheid.svelte`:
 * type 2 / code L = te laat, type 3 / code S or Z = ziek, type 8 = huiswerk
 * vergeten, type 7 = boeken vergeten, and `!Geoorloofd` = ongeoorloofd.
 *
 * Pure and free of `#lib` runtime imports so it stays importable from plain
 * Node tests.
 */
import type { Absence } from "./types.ts";

export interface AbsenceStats {
  /** Every unique absence record in the period. */
  total: number;
  /** Type 8 — homework not done. */
  homeworkForgotten: number;
  /** Type 2 or code L. */
  late: number;
  /** Type 3 or code S / Z. */
  sick: number;
  /** Any record that is not excused, regardless of its type. */
  unexcused: number;
  /** Type 7 — forgotten books. */
  forgottenBooks: number;
}

/**
 * Count the absences once per category. A record matching both a type and its
 * code (say type 2 and code L) still counts as one "te laat", and the same
 * record may count in multiple categories (te laat + ongeoorloofd) while its
 * total stays one.
 *
 * Magister can hand the same registration to us twice (for example when a fetch
 * overlaps), so records with the same positive `Id` are folded together. A
 * missing/zero id is kept as a separate record because it cannot be matched
 * safely.
 */
export function summarizeAbsences(
  absences: ReadonlyArray<Absence>,
): AbsenceStats {
  const stats: AbsenceStats = {
    total: 0,
    homeworkForgotten: 0,
    late: 0,
    sick: 0,
    unexcused: 0,
    forgottenBooks: 0,
  };
  const seen = new Set<number>();
  for (const absence of absences) {
    if (absence.Id > 0) {
      if (seen.has(absence.Id)) continue;
      seen.add(absence.Id);
    }
    stats.total += 1;
    if (absence.Verantwoordingtype === 2 || absence.Code === "L")
      stats.late += 1;
    if (
      absence.Verantwoordingtype === 3 ||
      absence.Code === "S" ||
      absence.Code === "Z"
    )
      stats.sick += 1;
    if (absence.Verantwoordingtype === 8) stats.homeworkForgotten += 1;
    if (absence.Verantwoordingtype === 7) stats.forgottenBooks += 1;
    if (!absence.Geoorloofd) stats.unexcused += 1;
  }
  return stats;
}
