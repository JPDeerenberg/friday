package com.joris.friday

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NotifyCoreTest {
    @Test
    fun gradeKeyUsesIdWhenPresentAndFallbackOtherwise() {
        assertEquals("42", NotifyCore.gradeKey(42, "Wiskunde", "toets", "2026-12-01"))
        assertEquals(
            "k:Wiskunde|toets 2|2026-12-01",
            NotifyCore.gradeKey(0, "Wiskunde", "toets 2", "2026-12-01"),
        )
    }

    @Test
    fun hiddenGradeReturningIsNotNew() {
        val previousKeys = listOf("1")
        val missing = mapOf("1" to 1_000L)
        val next = NotifyCore.reconcileMissingGrades(
            previousKeys = previousKeys,
            previousMissing = missing,
            currentKeys = listOf("1", "2"),
            nowMs = 2_000L,
        )
        assertEquals(emptyMap<String, Long>(), next)
        val newKeys = NotifyCore.detectNewGradeKeys(previousKeys, missing, listOf("1", "2"))
        assertEquals(listOf("2"), newKeys)
    }

    @Test
    fun missingGradeIsTrackedForTenDaysThenExpires() {
        val day = 24 * 60 * 60 * 1000L
        val now = 100 * day
        val next = NotifyCore.reconcileMissingGrades(
            previousKeys = listOf("1"),
            previousMissing = emptyMap(),
            currentKeys = emptyList(),
            nowMs = now,
        )
        assertEquals(mapOf("1" to now), next)
        val kept = NotifyCore.reconcileMissingGrades(
            previousKeys = emptyList(),
            previousMissing = next,
            currentKeys = emptyList(),
            nowMs = now + 9 * day,
        )
        assertEquals(1, kept.size)
        val expired = NotifyCore.reconcileMissingGrades(
            previousKeys = emptyList(),
            previousMissing = next,
            currentKeys = emptyList(),
            nowMs = now + 11 * day,
        )
        assertTrue(expired.isEmpty())
        val pruned = NotifyCore.pruneMissingGrades(next, now + 11 * day)
        assertTrue(pruned.isEmpty())
    }

    @Test
    fun existingEmptyBaselineDetectsNewGrades() {
        assertEquals(
            listOf("1"),
            NotifyCore.detectNewGradeKeys(emptyList(), emptyMap(), listOf("1")),
        )
    }

    @Test
    fun migrationSeedSilentlySuppressesOnlyTheGradeBaseline() {
        // v1 -> v2 migration: new grade keys are seeded silently, but the same
        // function still detects genuinely new grades once seeded.
        assertTrue(
            NotifyCore.detectNewGradeKeys(
                previousKeys = emptyList(),
                validMissing = emptyMap(),
                currentKeys = listOf("1", "2"),
                seedSilently = true,
            ).isEmpty(),
        )
        assertEquals(
            listOf("1", "2"),
            NotifyCore.detectNewGradeKeys(
                previousKeys = emptyList(),
                validMissing = emptyMap(),
                currentKeys = listOf("1", "2"),
                seedSilently = false,
            ),
        )
    }

    @Test
    fun revealFailsClosedAndOnlyExplicitFalseShowsValue() {
        assertFalse(NotifyCore.shouldShowGradeValue(true))
        assertFalse(NotifyCore.shouldShowGradeValue(null))
        assertTrue(NotifyCore.shouldShowGradeValue(false))

        val hidden = NotifyCore.gradeNotificationMessage(true, "Wiskunde", "9,1")
        assertFalse(hidden.contains("9,1"))
        assertTrue(hidden.contains("Wiskunde"))
        assertEquals(
            "Nieuw cijfer",
            NotifyCore.gradeNotificationMessage(null, "", "9,1"),
        )
        assertEquals(
            "Wiskunde: 9,1",
            NotifyCore.gradeNotificationMessage(false, "Wiskunde", "9,1"),
        )
    }

    @Test
    fun deadlineNotificationTtlIsSevenDays() {
        val day = 24 * 60 * 60 * 1000L
        val now = 10 * day
        val map = mapOf("1" to now - 6 * day, "2" to now - 8 * day)
        val pruned = NotifyCore.pruneNotifiedDeadlines(map, now)
        assertEquals(setOf("1"), pruned.keys)
    }
}
