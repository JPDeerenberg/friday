package com.joris.friday

import org.json.JSONObject

/**
 * Pure notification diff rules shared by the Android background sync and JVM
 * tests. Mirrors the TypeScript notify-diff engine for the parts Android uses
 * (grade identity, school-hidden grades, fail-closed grade reveal).
 */
object NotifyCore {
    const val HIDDEN_GRADE_TTL_MS = 10L * 24 * 60 * 60 * 1000L
    const val DEADLINE_TTL_MS = 7L * 24 * 60 * 60 * 1000L

    /**
     * Stable grade identity. CijferId when present; otherwise the recent-grades
     * endpoint can omit it, so fall back to subject + column + datum ingevoerd.
     */
    fun gradeKey(
        cijferId: Long,
        subject: String,
        column: String,
        datumIngevoerd: String,
    ): String {
        if (cijferId > 0L) return cijferId.toString()
        return "k:${subject.trim()}|${column.trim()}|${datumIngevoerd.trim()}"
    }

    /** Identity of a Magister grade payload; handles omitted CijferId. */
    fun gradeKeyFromJson(grade: JSONObject): String {
        val id = grade.optLong("CijferId", 0L)
        val vak = grade.optJSONObject("Vak")
        val subject = if (vak != null) {
            vak.optString("Omschrijving", vak.optString("Afkorting", ""))
        } else {
            grade.optString("vakNaam", "")
        }
        val kolom = grade.optJSONObject("CijferKolom")
        val column = if (kolom != null) {
            kolom.optString("KolomOmschrijving", "").ifEmpty { kolom.optString("KolomNaam", "") }
        } else {
            grade.optString("omschrijving", "")
        }
        val datum = grade.optString("DatumIngevoerd", "")
        return gradeKey(id, subject, column, datum)
    }

    fun pruneMissingGrades(missing: Map<String, Long>, nowMs: Long): Map<String, Long> {
        val out = LinkedHashMap<String, Long>()
        for ((key, since) in missing) {
            if (nowMs - since <= HIDDEN_GRADE_TTL_MS) out[key] = since
        }
        return out
    }

    /**
     * Track grades that disappeared from a successful fetch for 10 days so a
     * school-hidden grade returning later is never announced as new.
     */
    fun reconcileMissingGrades(
        previousKeys: List<String>,
        previousMissing: Map<String, Long>,
        currentKeys: List<String>,
        nowMs: Long,
    ): Map<String, Long> {
        val current = currentKeys.toSet()
        val next = LinkedHashMap<String, Long>()
        for ((key, since) in previousMissing) {
            if (key in current) continue
            if (nowMs - since > HIDDEN_GRADE_TTL_MS) continue
            next[key] = since
        }
        for (key in previousKeys) {
            if (key in current) continue
            if (key !in next) next[key] = nowMs
        }
        return next
    }

    /**
     * Keys that are in the current fetch but were neither seen nor hidden
     * before. Callers must skip this on a first run (previous grades section
     * absent/null); an existing but empty baseline still detects new grades.
     */
    fun detectNewGradeKeys(
        previousKeys: List<String>,
        validMissing: Map<String, Long>,
        currentKeys: List<String>,
        seedSilently: Boolean = false,
    ): List<String> {
        if (seedSilently) return emptyList()
        val seen = HashSet<String>(previousKeys.size + validMissing.size)
        seen.addAll(previousKeys)
        seen.addAll(validMissing.keys)
        return currentKeys.filter { it !in seen }
    }

    /** Fail closed: only explicit `false` (reveal off) may show the grade value. */
    fun shouldShowGradeValue(gradeReveal: Boolean?): Boolean = gradeReveal == false

    fun gradeNotificationMessage(
        gradeReveal: Boolean?,
        courseName: String,
        gradeValue: String,
        count: Int = 1,
    ): String {
        val course = courseName.trim()
        return if (shouldShowGradeValue(gradeReveal)) {
            if (count <= 1) {
                if (course.isEmpty()) gradeValue else "$course: $gradeValue"
            } else {
                if (course.isEmpty()) "Laatste: $gradeValue" else "Laatste: $course ($gradeValue)"
            }
        } else {
            if (count <= 1) {
                if (course.isEmpty()) "Nieuw cijfer" else "Nieuw cijfer voor $course"
            } else {
                "Open Friday om je nieuwe cijfers te bekijken"
            }
        }
    }

    fun pruneNotifiedDeadlines(map: Map<String, Long>, nowMs: Long): Map<String, Long> {
        val out = LinkedHashMap<String, Long>()
        for ((key, ts) in map) {
            if (nowMs - ts < DEADLINE_TTL_MS) out[key] = ts
        }
        return out
    }
}
