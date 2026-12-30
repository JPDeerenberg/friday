package com.joris.friday

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Runs the shared notify-spec fixtures against the Kotlin grade-diff rules
 * (identity, school-hidden grades, 10-day TTL, reveal visibility). Calendar
 * fixtures are covered by CalendarChanges; this test guards the Kotlin/TS drift
 * that caused hidden grades returning to count as new.
 */
class NotifyFixtureTest {
    private fun fixtureDir(): File {
        var dir: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
        while (dir != null) {
            val candidate = File(dir, "shared/notify-spec")
            if (candidate.isDirectory) return candidate
            dir = dir.parentFile
        }
        error("shared/notify-spec not found from ${System.getProperty("user.dir")}")
    }

    private fun keys(arr: JSONArray?): List<String> {
        if (arr == null) return emptyList()
        val out = mutableListOf<String>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            out.add(NotifyCore.gradeKeyFromJson(o))
        }
        return out
    }

    private fun missingMap(obj: JSONObject?): Map<String, Long> {
        val out = LinkedHashMap<String, Long>()
        if (obj == null) return out
        val it = obj.keys()
        while (it.hasNext()) {
            val key = it.next()
            out[key] = obj.optLong(key, 0L)
        }
        return out
    }

    @Test
    fun sharedFixturesMatchKotlinGradeRules() {
        val files = fixtureDir().listFiles { f -> f.name.endsWith(".json") }?.sortedBy { it.name }
            ?: error("no fixture files")
        assertTrue(files.isNotEmpty())
        var checked = 0
        for (file in files) {
            val fixture = JSONObject(file.readText())
            val current = fixture.optJSONObject("current") ?: continue
            val previous = fixture.optJSONObject("previous")
            val expected = fixture.getJSONObject("expected")
            val currentGrades = current.optJSONArray("grades") ?: continue
            checked++
            val nowMs = fixture.getLong("nowMs")
            val prevGrades = previous?.optJSONArray("grades")
            val prevKeys = keys(prevGrades)
            val validMissing = NotifyCore.pruneMissingGrades(
                missingMap(previous?.optJSONObject("missingGrades")),
                nowMs,
            )
            val expectedMissing = missingMap(
                expected.getJSONObject("state").optJSONObject("missingGrades"),
            ).keys
            val currentKeys = keys(currentGrades)
            val nextMissing = NotifyCore.reconcileMissingGrades(
                prevKeys,
                validMissing,
                currentKeys,
                nowMs,
            )
            assertEquals("${file.name}: missing grades", expectedMissing, nextMissing.keys)

            val newKeys = if (prevGrades == null) {
                emptyList()
            } else {
                NotifyCore.detectNewGradeKeys(prevKeys, validMissing, currentKeys)
            }
            val expectedGradeEvent = expected.getJSONArray("events").let { arr ->
                (0 until arr.length()).map { arr.getJSONObject(it) }
                    .firstOrNull { it.optString("type") == "grade" }
            }
            if (expectedGradeEvent == null) {
                assertTrue("${file.name}: no grade should be new (got $newKeys)", newKeys.isEmpty())
            } else {
                val expectedId = expectedGradeEvent.optString("id")
                assertTrue(
                    "${file.name}: expected $expectedId in $newKeys",
                    newKeys.contains(expectedId),
                )
            }

            // Reveal visibility: hidden values must never leak.
            val options = fixture.optJSONObject("options") ?: JSONObject()
            val reveal = if (options.has("gradeReveal")) options.optBoolean("gradeReveal") else true
            val body = expectedGradeEvent?.optString("body") ?: ""
            val primary = currentGrades?.let { arr ->
                (0 until arr.length()).map { arr.optJSONObject(it) }.firstOrNull { g ->
                    g != null && NotifyCore.gradeKeyFromJson(g) in newKeys
                }
            }
            if (primary != null) {
                val value = primary.optString("CijferStr")
                val vak = primary.optJSONObject("Vak")
                val course = vak?.optString("Omschrijving") ?: ""
                val message = NotifyCore.gradeNotificationMessage(reveal, course, value)
                if (reveal && value.isNotEmpty()) {
                    assertFalse("${file.name}: hidden value leaked: $message", message.contains(value))
                }
                if (!reveal && value.isNotEmpty()) {
                    assertTrue("${file.name}: reveal off must show value: $message", message.contains(value))
                }
            }
        }
        assertTrue("expected to check grade fixtures", checked >= 10)
    }

    @Test
    fun sharedFixturesMatchKotlinCalendarDiff() {
        val files = fixtureDir().listFiles { f -> f.name.endsWith(".json") }?.sortedBy { it.name }
            ?: error("no fixture files")
        var checked = 0
        for (file in files) {
            val fixture = JSONObject(file.readText())
            val current = fixture.optJSONObject("current") ?: continue
            val curCal = current.optJSONArray("calendar") ?: continue
            val previous = fixture.optJSONObject("previous")
            val prevCal = previous?.optJSONArray("calendar") ?: continue
            val prevSync = previous.optLong("calendarSyncedAt", 0L)
            val nowMs = fixture.getLong("nowMs")
            val prevWindow = CalendarChanges.DayWindow(
                CalendarChanges.amsterdamDay(prevSync, 0),
                CalendarChanges.amsterdamDay(prevSync, 1),
            )
            val curWindow = CalendarChanges.DayWindow(
                CalendarChanges.amsterdamDay(nowMs, 0),
                CalendarChanges.amsterdamDay(nowMs, 1),
            )
            val changes = CalendarChanges.diff(
                prevCal,
                curCal,
                prevWindow.overlap(curWindow),
                CalendarChanges.utcIso(nowMs),
            )
            val expected = fixture.getJSONObject("expected")
            val expectedEvent = expected.getJSONArray("events").let { arr ->
                (0 until arr.length()).map { arr.getJSONObject(it) }
                    .firstOrNull { it.optString("type") == "calendar" }
            }
            checked++
            if (expectedEvent == null) {
                assertEquals("${file.name}: no calendar changes", 0, changes.length())
            } else {
                val expChanges = expectedEvent.optJSONArray("changes") ?: JSONArray()
                assertEquals("${file.name}: change count", expChanges.length(), changes.length())
                for (i in 0 until expChanges.length()) {
                    assertTrue(
                        "${file.name}: change $i differed: ${changes.getJSONObject(i)}",
                        expChanges.getJSONObject(i).similar(changes.getJSONObject(i)),
                    )
                }
                val (title, body) = CalendarChanges.notificationText(changes)
                assertEquals("${file.name}: title", expectedEvent.getString("title"), title)
                assertEquals("${file.name}: body", expectedEvent.getString("body"), body)
            }
        }
        assertTrue("expected to check calendar fixtures", checked >= 4)
    }
}
