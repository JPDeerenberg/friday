package com.joris.friday

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * JVM tests for the cross-process settings codec (E1e): merge semantics,
 * night-sleep window and per-type notification defaults.
 *
 * Run: cd src-tauri/gen/android && ./gradlew :app:testArm64ReleaseUnitTest
 */
class SyncPrefsCodecTest {

    @Test
    fun mergeKeepsUntouchedKeysAndStampsUpdatedAt() {
        val current = mapOf<String, Any?>(
            "notifyMessages" to true,
            "syncIntervalMinutes" to 15L,
            "disableSyncAtNight" to false,
            "relevanceThreshold" to 30,
            "updatedAt" to 1L,
        )
        val patch = mapOf<String, Any?>(
            "notifyMessages" to false,
            "syncAlarmScheduledAt" to 42L,
        )

        val merged = SyncPrefsCodec.merge(current, patch, nowMs = 99L)

        assertEquals(false, merged["notifyMessages"])
        assertEquals(15L, merged["syncIntervalMinutes"])
        assertEquals(false, merged["disableSyncAtNight"])
        assertEquals(30, merged["relevanceThreshold"])
        assertEquals(42L, merged["syncAlarmScheduledAt"])
        assertEquals(99L, merged["updatedAt"])
    }

    @Test
    fun mergeNeverErasesAKeyWithNull() {
        val current = mapOf<String, Any?>("disableSyncAtNight" to true)
        val patch = mapOf<String, Any?>("disableSyncAtNight" to null)

        val merged = SyncPrefsCodec.merge(current, patch, nowMs = 5L)

        assertEquals(true, merged["disableSyncAtNight"])
    }

    @Test
    fun mergeDoesNotMutateItsInputs() {
        val current = mapOf<String, Any?>("a" to 1)
        val patch = mapOf<String, Any?>("b" to 2)
        SyncPrefsCodec.merge(current, patch, nowMs = 3L)
        assertEquals(mapOf<String, Any?>("a" to 1), current)
        assertEquals(mapOf<String, Any?>("b" to 2), patch)
    }

    @Test
    fun nightSleepWindowOutsideMidnight() {
        // 22:00-07:00 wraps; start is inclusive, end exclusive.
        assertTrue(SyncPrefsCodec.isNightSleepActive(true, 22, 7, 22))
        assertTrue(SyncPrefsCodec.isNightSleepActive(true, 22, 7, 0))
        assertTrue(SyncPrefsCodec.isNightSleepActive(true, 22, 7, 6))
        assertFalse(SyncPrefsCodec.isNightSleepActive(true, 22, 7, 7))
        assertFalse(SyncPrefsCodec.isNightSleepActive(true, 22, 7, 21))
    }

    @Test
    fun nightSleepWindowInsideOneDay() {
        // 13:00-15:00: start included, end excluded.
        assertFalse(SyncPrefsCodec.isNightSleepActive(true, 13, 15, 12))
        assertTrue(SyncPrefsCodec.isNightSleepActive(true, 13, 15, 13))
        assertTrue(SyncPrefsCodec.isNightSleepActive(true, 13, 15, 14))
        assertFalse(SyncPrefsCodec.isNightSleepActive(true, 13, 15, 15))
    }

    @Test
    fun disabledNightSleepIsNeverActive() {
        assertFalse(SyncPrefsCodec.isNightSleepActive(false, 0, 23, 12))
    }

    @Test
    fun notificationDefaultsMatchTheOldBehaviour() {
        val empty = emptyMap<String, Any?>()
        assertTrue(SyncPrefsCodec.isNotificationEnabled(empty, "messages"))
        assertTrue(SyncPrefsCodec.isNotificationEnabled(empty, "grades"))
        assertTrue(SyncPrefsCodec.isNotificationEnabled(empty, "deadlines"))
        assertTrue(SyncPrefsCodec.isNotificationEnabled(empty, "calendar"))
        assertFalse(SyncPrefsCodec.isNotificationEnabled(empty, "autoDnd"))
        assertTrue(SyncPrefsCodec.isNotificationEnabled(empty, "unknown"))
    }

    @Test
    fun notificationTogglesAreReadFromTheMergedMap() {
        val prefs = mapOf<String, Any?>(
            "notifyMessages" to false,
            "notifyGrades" to true,
            "notifyDeadlines" to false,
            "notifyCalendar" to false,
            "notifyAutoDnd" to true,
        )
        assertFalse(SyncPrefsCodec.isNotificationEnabled(prefs, "messages"))
        assertTrue(SyncPrefsCodec.isNotificationEnabled(prefs, "grades"))
        assertFalse(SyncPrefsCodec.isNotificationEnabled(prefs, "deadlines"))
        assertFalse(SyncPrefsCodec.isNotificationEnabled(prefs, "calendar"))
        assertTrue(SyncPrefsCodec.isNotificationEnabled(prefs, "autoDnd"))
    }
}
