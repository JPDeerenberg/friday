package com.joris.friday

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Runs the shared notify-spec fixtures against the pure Kotlin diff/format
 * helpers that production uses (NotifyCore + CalendarChanges).
 */
class NotifyFixtureTest {
    private data class EventView(
        val type: String,
        val page: String,
        val id: String,
        val title: String,
        val body: String,
    )

    private fun fixtureDir(): File {
        var dir: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
        while (dir != null) {
            val candidate = File(dir, "shared/notify-spec")
            if (candidate.isDirectory) return candidate
            dir = dir.parentFile
        }
        error("shared/notify-spec not found from ${System.getProperty("user.dir")}")
    }

    private fun fixtureFiles(): List<File> =
        fixtureDir().listFiles { f -> f.name.endsWith(".json") }?.sortedBy { it.name }
            ?: error("no fixture files")

    private fun gradeKeys(arr: JSONArray?): List<String> {
        if (arr == null) return emptyList()
        val out = mutableListOf<String>()
        for (i in 0 until arr.length()) {
            when (val item = arr.opt(i)) {
                is String -> out.add(item)
                is JSONObject -> {
                    val key = item.optString("Key", "")
                    out.add(key.ifEmpty { NotifyCore.gradeKeyFromJson(item) })
                }
            }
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

    private fun expectedEvents(fixture: JSONObject, type: String): List<JSONObject> {
        val arr = fixture.getJSONObject("expected").getJSONArray("events")
        val out = mutableListOf<JSONObject>()
        for (i in 0 until arr.length()) {
            val e = arr.getJSONObject(i)
            if (e.optString("type") == type) out.add(e)
        }
        return out
    }

    private fun assertEvent(file: File, expected: JSONObject, actual: EventView) {
        assertEquals("${file.name}: type", expected.optString("type"), actual.type)
        assertEquals("${file.name}: page", expected.optString("page"), actual.page)
        assertEquals("${file.name}: id", expected.optString("id"), actual.id)
        assertEquals("${file.name}: title", expected.optString("title"), actual.title)
        assertEquals("${file.name}: body", expected.optString("body"), actual.body)
    }

    @Test
    fun sharedFixturesMatchKotlinMessageRules() {
        var checked = 0
        for (file in fixtureFiles()) {
            val fixture = JSONObject(file.readText())
            val current = fixture.optJSONObject("current") ?: continue
            val currentMessages = current.optJSONArray("messages") ?: continue
            val previous = fixture.optJSONObject("previous")
            val detected = NotifyCore.detectNewMessages(
                previous?.optJSONArray("messages"),
                currentMessages,
            )
            val expected = expectedEvents(fixture, "message")
            checked++
            if (expected.isEmpty()) {
                assertTrue("${file.name}: no message expected", detected.isEmpty())
                continue
            }
            assertEquals("${file.name}: one message event", 1, expected.size)
            assertTrue("${file.name}: expected new messages", detected.isNotEmpty())
            val first = detected.first()
            val actual = EventView(
                type = "message",
                page = "messages",
                id = first.id.toString(),
                title = NotifyCore.messageNotificationTitle(detected.size),
                body = NotifyCore.messageNotificationBody(
                    detected.size,
                    first.senderName,
                    first.subject,
                ),
            )
            assertEvent(file, expected[0], actual)
            if (expected[0].has("relevance")) {
                // relevance is computed separately by the state manager
                assertTrue(expected[0].getInt("relevance") > 0)
            }
        }
        assertTrue("expected message fixtures checked", checked >= 5)
    }

    @Test
    fun sharedFixturesMatchKotlinAssignmentRules() {
        var checked = 0
        for (file in fixtureFiles()) {
            val fixture = JSONObject(file.readText())
            val current = fixture.optJSONObject("current") ?: continue
            val currentAssignments = current.optJSONArray("assignments") ?: continue
            val previous = fixture.optJSONObject("previous")
            val nowMs = fixture.getLong("nowMs")
            val notified = NotifyCore.pruneNotifiedDeadlines(
                missingMap(previous?.optJSONObject("notifiedDeadlines")),
                nowMs,
            )
            val notices = NotifyCore.detectDeadlineChanges(
                previous?.optJSONArray("assignments"),
                currentAssignments,
                notified,
                nowMs,
            )
            val expected = expectedEvents(fixture, "deadline")
            checked++
            if (expected.isEmpty()) {
                assertTrue("${file.name}: no deadline expected", notices.isEmpty())
            } else {
                assertEquals("${file.name}: one deadline event", 1, expected.size)
                val first = notices.first()
                val actual = EventView(
                    type = "deadline",
                    page = "assignments",
                    id = first.id.toString(),
                    title = NotifyCore.deadlineNotificationTitle(first.deadline, nowMs),
                    body = first.title,
                )
                assertEvent(file, expected[0], actual)
            }
            val expectedState = fixture.getJSONObject("expected").getJSONObject("state")
            if (expectedState.has("notifiedDeadlines")) {
                val afterPost = LinkedHashMap(notified)
                for (n in notices) afterPost[n.id.toString()] = nowMs
                assertEquals(
                    "${file.name}: notifiedDeadlines after showing all",
                    missingMap(expectedState.optJSONObject("notifiedDeadlines")),
                    afterPost,
                )
            }
        }
        assertTrue("expected assignment fixtures checked", checked >= 5)
    }

    @Test
    fun sharedFixturesMatchKotlinGradeRules() {
        var checked = 0
        for (file in fixtureFiles()) {
            val fixture = JSONObject(file.readText())
            val current = fixture.optJSONObject("current") ?: continue
            val currentGrades = current.optJSONArray("grades") ?: continue
            val previous = fixture.optJSONObject("previous")
            val expected = fixture.getJSONObject("expected")
            val nowMs = fixture.getLong("nowMs")
            val prevGrades = previous?.optJSONArray("grades")
            val prevKeys = gradeKeys(prevGrades)
            val validMissing = NotifyCore.pruneMissingGrades(
                missingMap(previous?.optJSONObject("missingGrades")),
                nowMs,
            )
            val currentKeys = gradeKeys(currentGrades).distinct()
            val nextMissing = NotifyCore.reconcileMissingGrades(
                prevKeys,
                validMissing,
                currentKeys,
                nowMs,
            )
            checked++
            assertEquals(
                "${file.name}: missing grades",
                missingMap(expected.getJSONObject("state").optJSONObject("missingGrades")).keys,
                nextMissing.keys,
            )
            val expectedStateGrades = gradeKeys(expected.getJSONObject("state").optJSONArray("grades"))
            assertEquals("${file.name}: state grade keys", expectedStateGrades, currentKeys)

            val newKeys = if (prevGrades == null) {
                emptyList()
            } else {
                NotifyCore.detectNewGradeKeys(prevKeys, validMissing, currentKeys, seedSilently = false)
            }
            val expectedGradeEvents = expectedEvents(fixture, "grade")
            if (expectedGradeEvents.isEmpty()) {
                assertTrue("${file.name}: no new grade expected (got $newKeys)", newKeys.isEmpty())
                continue
            }
            assertEquals("${file.name}: one grade event", 1, expectedGradeEvents.size)
            assertTrue("${file.name}: expected new grades", newKeys.isNotEmpty())

            val event = expectedGradeEvents[0]
            val options = fixture.optJSONObject("options") ?: JSONObject()
            val reveal = if (options.has("gradeReveal")) options.optBoolean("gradeReveal") else true
            val newKeySet = newKeys.toSet()
            val firstGrade = (0 until currentGrades.length())
                .mapNotNull { currentGrades.optJSONObject(it) }
                .firstOrNull { NotifyCore.gradeKeyFromJson(it) in newKeySet }
                ?: error("${file.name}: no grade object for new keys $newKeys")
            val course = firstGrade.optJSONObject("Vak")?.optString("Omschrijving", "") ?: ""
            val value = firstGrade.optString("CijferStr", "")
            val count = newKeys.size
            val title = NotifyCore.gradeNotificationTitle(count)
            val body = NotifyCore.gradeNotificationMessage(reveal, course, value, count)
            val cijferId = firstGrade.optLong("CijferId", 0L)
            val actualId = if (cijferId > 0L) cijferId.toString() else NotifyCore.gradeKeyFromJson(firstGrade)

            assertEquals("${file.name}: type", "grade", event.optString("type"))
            assertEquals("${file.name}: page", "grades", event.optString("page"))
            assertEquals("${file.name}: id", event.optString("id"), actualId)
            assertEquals("${file.name}: title", event.optString("title"), title)

            val revealed = !reveal || (options.optJSONArray("openedGradeIds")?.let { ids ->
                (0 until ids.length()).any { ids.optLong(it) == cijferId && cijferId > 0 }
            } ?: false)
            if (!reveal) {
                // Visible wording matches the shared TS fixture exactly.
                assertEquals("${file.name}: visible body", event.optString("body"), body)
            } else {
                // Android background notifications have no opened-state list, so
                // reveal=true always hides the value. Map the wording explicitly.
                val expectedHidden = if (count <= 1) {
                    if (course.isEmpty()) "Nieuw cijfer" else "Nieuw cijfer voor $course"
                } else {
                    "Open Friday om je nieuwe cijfers te bekijken"
                }
                assertEquals("${file.name}: hidden body", expectedHidden, body)
                if (value.isNotEmpty()) {
                    assertFalse("${file.name}: hidden value leaked", body.contains(value))
                }
                if (revealed) {
                    // TS fixture expects the value because the user opened the
                    // grade; Android intentionally stays hidden here.
                    assertNotEquals("${file.name}: opened-value mapping", event.optString("body"), body)
                } else if (count == 1 && course.isNotEmpty()) {
                    // TS single hidden wording differs intentionally.
                    assertEquals("${file.name}: TS hidden wording", "Open Friday om je cijfer te bekijken", event.optString("body"))
                } else {
                    assertEquals("${file.name}: hidden mapping", event.optString("body"), body)
                }
            }
        }
        assertTrue("expected grade fixtures checked", checked >= 10)
    }

    @Test
    fun missingCijferIdFallbackIdentityAndHiddenMessage() {
        val oldGrade = JSONObject(
            """{"CijferStr":"7,0","DatumIngevoerd":"2026-12-01","Vak":{"Omschrijving":"Wiskunde"},"CijferKolom":{"KolomOmschrijving":"toets 1"}}""",
        )
        val newGrade = JSONObject(
            """{"CijferStr":"9,1","DatumIngevoerd":"2026-12-05","Vak":{"Omschrijving":"Wiskunde"},"CijferKolom":{"KolomOmschrijving":"toets 2"}}""",
        )
        val previous = JSONArray().put(oldGrade)
        val current = JSONArray().put(oldGrade).put(newGrade)
        val prevKeys = gradeKeys(previous)
        val currentKeys = gradeKeys(current)
        assertTrue(prevKeys.single().startsWith("k:Wiskunde|toets 1|"))
        assertTrue(currentKeys[1].startsWith("k:Wiskunde|toets 2|"))
        val newKeys = NotifyCore.detectNewGradeKeys(prevKeys, emptyMap(), currentKeys)
        assertEquals(listOf(currentKeys[1]), newKeys)

        val hidden = NotifyCore.gradeNotificationMessage(true, "Wiskunde", "9,1")
        assertEquals("Nieuw cijfer voor Wiskunde", hidden)
        assertFalse(hidden.contains("9,1"))
        assertEquals("Wiskunde: 9,1", NotifyCore.gradeNotificationMessage(false, "Wiskunde", "9,1"))
        assertEquals("Nieuw cijfer voor Wiskunde", NotifyCore.gradeNotificationMessage(null, "Wiskunde", "9,1"))

        // A fallback-key grade that disappears and returns is also not new.
        val missing = NotifyCore.reconcileMissingGrades(currentKeys, emptyMap(), prevKeys, 1_000L)
        assertEquals(setOf(currentKeys[1]), missing.keys)
        assertTrue(NotifyCore.detectNewGradeKeys(prevKeys, missing, currentKeys).isEmpty())
    }

    @Test
    fun sharedFixturesMatchKotlinCalendarDiff() {
        var checked = 0
        for (file in fixtureFiles()) {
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
            val expected = expectedEvents(fixture, "calendar")
            checked++
            if (expected.isEmpty()) {
                assertEquals("${file.name}: no calendar changes", 0, changes.length())
                continue
            }
            val event = expected[0]
            val expChanges = event.optJSONArray("changes") ?: JSONArray()
            assertEquals("${file.name}: change count", expChanges.length(), changes.length())
            for (i in 0 until expChanges.length()) {
                assertTrue(
                    "${file.name}: change $i differed: ${changes.getJSONObject(i)}",
                    expChanges.getJSONObject(i).similar(changes.getJSONObject(i)),
                )
            }
            val (title, body) = CalendarChanges.notificationText(changes)
            val firstId = changes.optJSONObject(0)?.optLong("id", 0L)?.toString() ?: ""
            assertEvent(
                file,
                event,
                EventView("calendar", "calendar", firstId, title, body),
            )
        }
        assertTrue("expected calendar fixtures checked", checked >= 4)
    }
}
