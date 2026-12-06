package com.joris.friday

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * JVM tests for the sync retry/notification rules (E1d).
 *
 * Run: cd src-tauri/gen/android && ./gradlew :app:testArm64ReleaseUnitTest
 * (or `:app:testDebugUnitTest`; pure Kotlin, no Android device needed).
 */
class SyncRetryPolicyTest {

    @Test
    fun retriesUntilTheThirdConsecutiveFailure() {
        assertTrue(SyncRetryPolicy.shouldRetry(0))
        assertTrue(SyncRetryPolicy.shouldRetry(1))
        assertTrue(SyncRetryPolicy.shouldRetry(2))
        assertFalse(SyncRetryPolicy.shouldRetry(3))
        assertFalse(SyncRetryPolicy.shouldRetry(4))
    }

    @Test
    fun onlyTransientErrorsAreRetryable() {
        assertTrue(SyncRetryPolicy.isRetryableError("ERROR"))
        assertTrue(SyncRetryPolicy.isRetryableError("ERROR: STORE_UNAVAILABLE"))
        assertTrue(SyncRetryPolicy.isRetryableError("AUTH_ERROR: network down"))
        assertFalse(SyncRetryPolicy.isRetryableError("AUTH_REJECTED: invalid_grant"))
        assertFalse(SyncRetryPolicy.isRetryableError("ERROR: NO_TOKENS"))
        assertFalse(SyncRetryPolicy.isRetryableError("ERROR: NO_PERSON_ID"))
        assertFalse(SyncRetryPolicy.isRetryableError("""{"failed":[]}"""))
    }

    @Test
    fun deadSessionIsTerminal() {
        assertTrue(SyncRetryPolicy.isTerminalSessionError("AUTH_REJECTED: invalid_grant"))
        assertTrue(SyncRetryPolicy.isTerminalSessionError("ERROR: NO_TOKENS"))
        assertTrue(SyncRetryPolicy.isTerminalSessionError("ERROR: NO_PERSON_ID"))
        assertFalse(SyncRetryPolicy.isTerminalSessionError("ERROR: STORE_UNAVAILABLE"))
        assertFalse(SyncRetryPolicy.isTerminalSessionError("AUTH_ERROR: timeout"))
    }

    @Test
    fun oneWarningPerTwelveHours() {
        val now = 1_000_000_000_000L
        val twelveHours = SyncRetryPolicy.NOTIFY_COOLDOWN_MS

        // Below the failure threshold: never warn.
        assertFalse(SyncRetryPolicy.shouldNotify(2, 0L, now))
        // Threshold reached, never warned before.
        assertTrue(SyncRetryPolicy.shouldNotify(3, 0L, now))
        // Warned 11 h 59 min ago: still in the cooldown.
        assertFalse(SyncRetryPolicy.shouldNotify(3, now - twelveHours + 60_000L, now))
        // Exactly 12 h ago: warn again.
        assertTrue(SyncRetryPolicy.shouldNotify(3, now - twelveHours, now))
        assertTrue(SyncRetryPolicy.shouldNotify(5, now - twelveHours - 1L, now))
    }

    @Test
    fun failureCodesAreStableAndSecretFree() {
        assertEquals("store_unavailable", SyncRetryPolicy.failureCode("ERROR: STORE_UNAVAILABLE"))
        assertEquals("auth_rejected", SyncRetryPolicy.failureCode("AUTH_REJECTED: invalid_grant"))
        assertEquals("no_tokens", SyncRetryPolicy.failureCode("ERROR: NO_TOKENS"))
        assertEquals("no_person", SyncRetryPolicy.failureCode("ERROR: NO_PERSON_ID"))
        assertEquals("auth_error", SyncRetryPolicy.failureCode("AUTH_ERROR: timeout"))
        assertEquals("error", SyncRetryPolicy.failureCode("ERROR"))
        assertEquals("sections_failed", SyncRetryPolicy.failureCode("""{"failed":[]}""", allSectionsFailed = true))
        // A JSON payload body must never leak into the health file.
        assertEquals("error", SyncRetryPolicy.failureCode("""{"calendar":[]}"""))
    }
}
