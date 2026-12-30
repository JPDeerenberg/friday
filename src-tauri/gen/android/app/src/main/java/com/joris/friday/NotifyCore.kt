package com.joris.friday

import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Locale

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
    // ── Messages ─────────────────────────────────────────────────────────────

    data class NotifyMessage(
        val id: Long,
        val subject: String,
        val senderName: String,
        val timestamp: String,
    )

    fun extractSenderName(message: JSONObject): String {
        val van = message.optJSONObject("van")
        if (van != null) {
            val lastName = van.optString("achternaam", "")
            val firstName = van.optString("voornaam", "")
            return if (lastName.isNotEmpty()) {
                if (firstName.isNotEmpty()) "$firstName $lastName" else lastName
            } else {
                van.optString("naam", "Onbekend")
            }
        }
        val afzender = message.optJSONObject("afzender")
        if (afzender != null) return afzender.optString("naam", "Onbekend")
        return message.optString("afzenderNaam", "Onbekend")
    }

    fun detectNewMessages(previous: JSONArray?, current: JSONArray): List<NotifyMessage> {
        if (current.length() == 0 || previous == null) return emptyList()
        val previousIds = HashSet<Long>()
        for (i in 0 until previous.length()) {
            val id = previous.optJSONObject(i)?.optLong("id", 0L) ?: 0L
            if (id > 0L) previousIds.add(id)
        }
        val out = mutableListOf<NotifyMessage>()
        for (i in 0 until current.length()) {
            val msg = current.optJSONObject(i) ?: continue
            val id = msg.optLong("id", 0L)
            if (id > 0L && id !in previousIds) {
                out.add(
                    NotifyMessage(
                        id = id,
                        subject = msg.optString("onderwerp", ""),
                        senderName = extractSenderName(msg),
                        timestamp = msg.optString("verzondenOp", msg.optString("datum", "")),
                    ),
                )
            }
        }
        return out
    }

    fun messageNotificationTitle(count: Int): String =
        if (count <= 1) "Nieuw bericht" else "$count nieuwe berichten"

    fun messageNotificationBody(count: Int, firstSender: String, firstSubject: String): String =
        if (count <= 1) {
            "$firstSender: $firstSubject"
        } else {
            "Van: $firstSender en ${count - 1} andere(n)"
        }

    // ── Assignments / deadlines ──────────────────────────────────────────────

    data class DeadlineNotice(val id: Long, val title: String, val deadline: String)

    fun detectDeadlineChanges(
        previous: JSONArray?,
        current: JSONArray,
        notified: Map<String, Long>,
        nowMs: Long,
    ): List<DeadlineNotice> {
        if (current.length() == 0 || previous == null) return emptyList()
        val oneDayMs = 24L * 60 * 60 * 1000
        val previousIds = HashSet<Long>()
        for (i in 0 until previous.length()) {
            val id = previous.optJSONObject(i)?.optLong("Id", 0L) ?: 0L
            if (id > 0L) previousIds.add(id)
        }
        val out = mutableListOf<DeadlineNotice>()
        for (i in 0 until current.length()) {
            val assignment = current.optJSONObject(i) ?: continue
            val id = assignment.optLong("Id", 0L)
            val deadline = assignment.optString("InleverenVoor", "")
            val title = assignment.optString("Titel", "Opdracht")
            if (id > 0L && id !in previousIds) {
                out.add(DeadlineNotice(id, "Nieuwe opdracht: $title", deadline))
                continue
            }
            if (id > 0L && deadline.isNotEmpty()) {
                val deadlineMs = parseMagisterDate(deadline) ?: continue
                if (deadlineMs > nowMs && deadlineMs <= nowMs + oneDayMs) {
                    if (!notified.containsKey(id.toString())) {
                        out.add(DeadlineNotice(id, "Deadline nabij: $title", deadline))
                    }
                }
            }
        }
        return out
    }

    fun formatTimeUntil(deadline: String, nowMs: Long): String {
        val deadlineMs = parseMagisterDate(deadline) ?: return "binnenkort"
        val diffHours = ((deadlineMs - nowMs) / (60L * 60L * 1000L)).toInt()
        return when {
            diffHours < 1 -> "minder dan 1 uur"
            diffHours < 24 -> "$diffHours uur"
            else -> "${diffHours / 24} dag(en)"
        }
    }

    fun deadlineNotificationTitle(deadline: String, nowMs: Long): String =
        "Deadline over ${formatTimeUntil(deadline, nowMs)}"

    // ── Dates ────────────────────────────────────────────────────────────────

    fun parseMagisterDate(value: String): Long? {
        val trimmed = value.trim()
        if (trimmed.isEmpty()) return null
        return try {
            var s = trimmed.replace(Regex("\\.\\d+"), "")
            s = s.replace(Regex("Z$"), "+00:00")
            s = s.replace(Regex("([+-]\\d{2}):(\\d{2})$"), "$1$2")
            val hasZone = Regex("[+-]\\d{4}$").containsMatchIn(s)
            val fmt = SimpleDateFormat(
                if (hasZone) "yyyy-MM-dd'T'HH:mm:ssZ" else "yyyy-MM-dd'T'HH:mm:ss",
                Locale.US,
            )
            fmt.parse(s)?.time
        } catch (e: Exception) {
            null
        }
    }

    fun gradeNotificationTitle(count: Int): String =
        if (count <= 1) "Nieuw cijfer" else "$count nieuwe cijfers"

}
