package com.joris.friday

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Calendar
import java.util.TimeZone

/**
 * JVM tests for the pure DND schedule maths (Phase 3.1).
 * Run: cd src-tauri/gen/android && ./gradlew :app:testArmDebugUnitTest
 */
class DndScheduleTest {
    private val min = 60_000L

    private fun at(year: Int, month: Int, day: Int, hour: Int, minute: Int = 0): Long {
        val cal = Calendar.getInstance(TimeZone.getTimeZone("Europe/Amsterdam"))
        cal.clear()
        cal.set(year, month - 1, day, hour, minute, 0)
        return cal.timeInMillis
    }

    private fun lesson(start: Long, end: Long, lessonHour: Boolean = true) = DndEvent(
        startMs = start,
        endMs = end,
        hasLessonHour = lessonHour,
    )

    @Test
    fun leadTimeShiftsStartEarlier() {
        val start = at(2026, 12, 7, 8, 30)
        val end = at(2026, 12, 7, 9, 20)
        val blocks = DndSchedule.computeSchedule(listOf(lesson(start, end)), at(2026, 12, 7, 7), 2, false)
        assertEquals(1, blocks.size)
        assertEquals(start - 2 * min, blocks[0].startMs)
        assertEquals(end, blocks[0].endMs)
        val blocks5 = DndSchedule.computeSchedule(listOf(lesson(start, end)), at(2026, 12, 7, 7), 5, false)
        assertEquals(start - 5 * min, blocks5[0].startMs)
        val blocks0 = DndSchedule.computeSchedule(listOf(lesson(start, end)), at(2026, 12, 7, 7), 0, false)
        assertEquals(start, blocks0[0].startMs)
    }

    @Test
    fun shortGapsStayOneBlock() {
        val aStart = at(2026, 12, 7, 8, 30)
        val aEnd = at(2026, 12, 7, 9, 20)
        val bStart = at(2026, 12, 7, 9, 25) // 5 min gap
        val bEnd = at(2026, 12, 7, 10, 15)
        val blocks = DndSchedule.computeSchedule(
            listOf(lesson(aStart, aEnd), lesson(bStart, bEnd)),
            at(2026, 12, 7, 7),
            2,
            false,
        )
        assertEquals(1, blocks.size)
        assertEquals(aStart - 2 * min, blocks[0].startMs)
        assertEquals(bEnd, blocks[0].endMs)
    }

    @Test
    fun gapLargerThanMaxFiveOrLeadSplits() {
        val aStart = at(2026, 12, 7, 8, 30)
        val aEnd = at(2026, 12, 7, 9, 20)
        val bStart = at(2026, 12, 7, 9, 30) // 10 min gap
        val bEnd = at(2026, 12, 7, 10, 20)
        val lead2 = DndSchedule.computeSchedule(
            listOf(lesson(aStart, aEnd), lesson(bStart, bEnd)),
            at(2026, 12, 7, 7),
            2,
            false,
        )
        assertEquals(2, lead2.size)
        val lead10 = DndSchedule.computeSchedule(
            listOf(lesson(aStart, aEnd), lesson(bStart, bEnd)),
            at(2026, 12, 7, 7),
            10,
            false,
        )
        assertEquals(1, lead10.size)
        assertEquals(aStart - 10 * min, lead10[0].startMs)
        assertEquals(bEnd, lead10[0].endMs)
    }

    @Test
    fun syncInShortGapKeepsBlockActive() {
        val aStart = at(2026, 12, 7, 8, 30)
        val aEnd = at(2026, 12, 7, 9, 20)
        val bStart = at(2026, 12, 7, 9, 25) // 5 min gap <= max(5, lead 2)
        val bEnd = at(2026, 12, 7, 10, 15)
        val events = listOf(lesson(aStart, aEnd), lesson(bStart, bEnd))
        val nowInGap = at(2026, 12, 7, 9, 22)
        val blocks = DndSchedule.computeSchedule(events, nowInGap, 2, false)
        assertEquals(1, blocks.size)
        assertEquals(aStart - 2 * min, blocks[0].startMs)
        assertEquals(bEnd, blocks[0].endMs)
        assertTrue(DndSchedule.isActive(blocks, nowInGap))
        assertTrue(DndSchedule.activeBlock(blocks, nowInGap) != null)
        assertEquals(bEnd, DndSchedule.nextChangeAt(blocks, nowInGap))
    }

    @Test
    fun overlappingEventsMerge() {
        val aStart = at(2026, 12, 7, 8, 30)
        val aEnd = at(2026, 12, 7, 10, 0)
        val bStart = at(2026, 12, 7, 9, 30)
        val bEnd = at(2026, 12, 7, 10, 30)
        val blocks = DndSchedule.computeSchedule(
            listOf(lesson(aStart, aEnd), lesson(bStart, bEnd)),
            at(2026, 12, 7, 7),
            2,
            false,
        )
        assertEquals(1, blocks.size)
        assertEquals(aStart - 2 * min, blocks[0].startMs)
        assertEquals(bEnd, blocks[0].endMs)
    }

    @Test
    fun cancelledAllDayAndFridaySyncAreIgnored() {
        val start = at(2026, 12, 7, 8, 30)
        val end = at(2026, 12, 7, 9, 20)
        val events = listOf(
            lesson(start, end).copy(cancelled = true),
            lesson(start, end).copy(allDay = true),
            lesson(start, end).copy(fridaySync = true),
            DndEvent(start, end, hasLessonHour = false), // other appointment, default off
        )
        assertTrue(
            DndSchedule.computeSchedule(events, at(2026, 12, 7, 7), 2, false).isEmpty(),
        )
    }

    @Test
    fun otherAppointmentsOnlyWhenEnabled() {
        val start = at(2026, 12, 7, 10, 0)
        val end = at(2026, 12, 7, 11, 0)
        val events = listOf(DndEvent(start, end, hasLessonHour = false))
        assertTrue(DndSchedule.computeSchedule(events, at(2026, 12, 7, 7), 2, false).isEmpty())
        val blocks = DndSchedule.computeSchedule(events, at(2026, 12, 7, 7), 2, true)
        assertEquals(1, blocks.size)
        assertEquals(start - 2 * min, blocks[0].startMs)
    }

    @Test
    fun nextDayIsScheduledAndPastEventsDropped() {
        val todayStart = at(2026, 12, 7, 8, 30)
        val todayEnd = at(2026, 12, 7, 9, 20)
        val tomorrowStart = at(2026, 12, 8, 8, 30)
        val tomorrowEnd = at(2026, 12, 8, 9, 20)
        val now = at(2026, 12, 7, 12, 0)
        val blocks = DndSchedule.computeSchedule(
            listOf(lesson(todayStart, todayEnd), lesson(tomorrowStart, tomorrowEnd)),
            now,
            2,
            false,
        )
        assertEquals(1, blocks.size)
        assertEquals(tomorrowStart - 2 * min, blocks[0].startMs)
        assertEquals(tomorrowStart - 2 * min, DndSchedule.nextChangeAt(blocks, now))
        assertEquals(tomorrowStart - 2 * min, DndSchedule.nextOnAt(blocks, now))
    }

    @Test
    fun activeBlockAndBoundaries() {
        val start = at(2026, 12, 7, 8, 30)
        val end = at(2026, 12, 7, 9, 20)
        val blocks = DndSchedule.computeSchedule(listOf(lesson(start, end)), at(2026, 12, 7, 7), 2, false)
        val blockStart = start - 2 * min
        assertTrue(DndSchedule.isActive(blocks, blockStart))
        assertTrue(DndSchedule.isActive(blocks, end - 1))
        // End is exclusive: at end DND goes off.
        assertEquals(false, DndSchedule.isActive(blocks, end))
        assertNull(DndSchedule.activeBlock(blocks, end))
        assertEquals(end, DndSchedule.nextChangeAt(blocks, blockStart + min))
        assertNull(DndSchedule.nextChangeAt(blocks, end))
    }

    @Test
    fun dstChangeDoesNotBreakInstants() {
        // Europe/Amsterdam springs forward on 29 March 2026 (02:00 -> 03:00).
        val start = at(2026, 3, 29, 9, 0)
        val end = at(2026, 3, 29, 10, 0)
        val blocks = DndSchedule.computeSchedule(listOf(lesson(start, end)), at(2026, 3, 29, 7), 2, false)
        assertEquals(1, blocks.size)
        assertEquals(60 * min, blocks[0].endMs - start)
        assertEquals(start - 2 * min, blocks[0].startMs)
        // Previous evening and next morning stay separate blocks.
        val prevStart = at(2026, 3, 28, 15, 0)
        val prevEnd = at(2026, 3, 28, 16, 0)
        val nextStart = at(2026, 3, 30, 8, 30)
        val nextEnd = at(2026, 3, 30, 9, 20)
        val all = DndSchedule.computeSchedule(
            listOf(
                lesson(prevStart, prevEnd),
                lesson(start, end),
                lesson(nextStart, nextEnd),
            ),
            at(2026, 3, 28, 12),
            2,
            false,
        )
        assertEquals(3, all.size)
    }

    @Test
    fun parseEventsReadsMagisterShapeAndFiltersRules() {
        val json = """
            [
              {"Start":"2026-12-07T08:30:00+01:00","Einde":"2026-12-07T09:20:00+01:00","Status":0,"LesuurVan":1,"Omschrijving":"wisk"},
              {"Start":"2026-12-07T09:30:00+01:00","Einde":"2026-12-07T10:20:00+01:00","Status":4,"LesuurVan":2,"Omschrijving":"uitval"},
              {"Start":"2026-12-07T10:30:00+01:00","Einde":"2026-12-07T11:20:00+01:00","Status":5,"LesuurVan":3,"Omschrijving":"uitval2"},
              {"Start":"2026-12-07T11:30:00+01:00","Einde":"2026-12-07T12:20:00+01:00","Status":0,"LesuurVan":null,"Omschrijving":"toets"},
              {"Start":"2026-12-08T00:00:00+01:00","Einde":"2026-12-09T00:00:00+01:00","Status":0,"LesuurVan":1,"DuurtHeleDag":true,"Omschrijving":"dag"},
              {"Start":"2026-12-08T08:30:00+01:00","Einde":"2026-12-08T09:20:00+01:00","Status":0,"LesuurVan":1,"Omschrijving":"Friday Sync"},
              {"Start":"2026-12-08T09:30:00+01:00","Einde":"2026-12-08T10:20:00+01:00","Status":0,"LesuurVan":1,"Omschrijving":"geschiedenis"}
            ]
        """.trimIndent()
        val events = DndController.parseEvents(json)
        assertEquals(7, events.size)
        assertTrue(events[1].cancelled)
        assertTrue(events[2].cancelled)
        assertTrue(events[4].allDay)
        assertTrue(events[5].fridaySync)
        val now = at(2026, 12, 7, 7)
        val lessonBlocks = DndSchedule.computeSchedule(events, now, 2, false)
        // Only the 08:30 lesson today and 09:30 history tomorrow (the toets has no LesuurVan).
        assertEquals(2, lessonBlocks.size)
        assertEquals(9 * 60 + 28, ((lessonBlocks[1].startMs - at(2026, 12, 8, 0)) / min).toInt())
        val withOther = DndSchedule.computeSchedule(events, now, 2, true)
        // Include the 11:30 toets as its own block, still excluding cancelled/all-day/sync.
        assertEquals(3, withOther.size)
    }

    @Test
    fun parseMagisterDateHandlesOffsetsAndNaiveLocal() {
        val original = TimeZone.getDefault()
        try {
            TimeZone.setDefault(TimeZone.getTimeZone("Europe/Amsterdam"))
            // 2026-12-07T08:30:00Z is 09:30 CET in Amsterdam.
            val utc = DndController.parseMagisterDate("2026-12-07T08:30:00Z")
            val local = DndController.parseMagisterDate("2026-12-07T09:30:00")
            assertEquals(utc, local)
            val withOffset = DndController.parseMagisterDate("2026-12-07T09:30:00+01:00")
            assertEquals(utc, withOffset)
            val fractional = DndController.parseMagisterDate("2026-12-07T08:30:00.0000000Z")
            assertEquals(utc, fractional)
            // Explicit UTC default must not change the instant of offset dates.
            TimeZone.setDefault(TimeZone.getTimeZone("UTC"))
            assertEquals(utc, DndController.parseMagisterDate("2026-12-07T08:30:00Z"))
            assertEquals(utc, DndController.parseMagisterDate("2026-12-07T09:30:00+01:00"))
        } finally {
            TimeZone.setDefault(original)
        }
    }
}
