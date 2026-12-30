package com.joris.friday

import android.app.NotificationManager
import android.content.Context
import androidx.core.app.NotificationCompat
import androidx.work.BackoffPolicy
import androidx.work.Data
import androidx.work.WorkerParameters
import androidx.work.multiprocess.RemoteCoroutineWorker
import androidx.work.multiprocess.RemoteListenableWorker
import androidx.work.multiprocess.RemoteWorkerService
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Retry rules for the background sync (E1d).
 *
 * WorkManager's retry path is used with exponential backoff from 30 s, but a
 * failing run is only retried three times in a row. After that the worker
 * returns success and lets the exact-alarm chain (every `intervalMinutes`,
 * ≤ 15 min in practice) try again — retrying forever turned one broken token
 * store into 1,790 retries and 31 hours without a sync. A single warning
 * notification per 12 h keeps the failure visible instead of silent.
 *
 * Pure object (no Android types) so it is unit-testable on the JVM.
 */
internal object SyncRetryPolicy {
    const val MAX_CONSECUTIVE_FAILURES = 3
    const val NOTIFY_COOLDOWN_MS = 12 * 60 * 60 * 1000L

    /** Failures that a retry can actually fix (transient store/network trouble). */
    fun isRetryableError(result: String): Boolean =
        result == "ERROR" ||
            result.startsWith("AUTH_ERROR") ||
            result == "ERROR: STORE_UNAVAILABLE"

    /** A dead session never recovers on retry; only a fresh login helps. */
    fun isTerminalSessionError(result: String): Boolean =
        result.startsWith("AUTH_REJECTED") ||
            result == "ERROR: NO_TOKENS" ||
            result == "ERROR: NO_PERSON_ID"

    /** Stable, secret-free label for `sync_health.json`. */
    fun failureCode(result: String, allSectionsFailed: Boolean = false): String = when {
        allSectionsFailed -> "sections_failed"
        result == "ERROR: STORE_UNAVAILABLE" -> "store_unavailable"
        result.startsWith("AUTH_REJECTED") -> "auth_rejected"
        result == "ERROR: NO_TOKENS" -> "no_tokens"
        result == "ERROR: NO_PERSON_ID" -> "no_person"
        result.startsWith("AUTH_ERROR") -> "auth_error"
        else -> "error"
    }

    fun shouldRetry(consecutiveFailures: Int): Boolean =
        consecutiveFailures < MAX_CONSECUTIVE_FAILURES

    fun shouldNotify(
        consecutiveFailures: Int,
        lastNotifyAtMs: Long,
        nowMs: Long,
    ): Boolean =
        consecutiveFailures >= MAX_CONSECUTIVE_FAILURES &&
            (lastNotifyAtMs <= 0L || nowMs - lastNotifyAtMs >= NOTIFY_COOLDOWN_MS)
}

class SyncWorker(appContext: Context, workerParams: WorkerParameters) :
    RemoteCoroutineWorker(appContext, workerParams) {

    private val TAG = "FridaySyncWorker"

    // Declare the native method. `trigger` is one of alarm|periodic|manual,
    // `nextAlarmAtMs` is the armed time of the next alarm (0 when unknown) and
    // `driftMs` is how late the alarm that started this run actually fired
    // (0 for manual/periodic). All three are surfaced in the Rust info-level
    // run line for cadence diagnosis (E1a).
    private external fun runSync(
        dataDir: String,
        trigger: String,
        nextAlarmAtMs: Long,
        driftMs: Long,
    ): String

    // Initialize ndk-context so the Rust keyring store can access the app context.
    // Must be called before any native call that reads/writes secrets. Safe to call
    // multiple times (guarded inside Rust).
    private external fun initNdkContext(context: Context)

    // IMPORTANT: this must NOT run from the constructor / an init block.
    //
    // WorkManager's in-process scheduler (GreedyScheduler) instantiates this worker
    // in whichever process called WorkManager.enqueue() — that includes the *UI*
    // process when it was started headless by SyncAlarmReceiver (exact alarm every
    // sync interval), with no Activity and therefore no Tao yet. Initializing
    // ndk-context there makes Tao's own initialize_android_context() call (when the
    // user then opens the app, reusing that already-running process) hit
    // `assert!(previous.is_none())` and abort the app. The second launch works
    // because it gets a fresh process. doRemoteWork() only ever runs in the
    // ":sync" process (RemoteWorkerService), where Tao never exists.
    private fun ensureNativeReady() {
        System.loadLibrary("friday_lib")
        initNdkContext(applicationContext)
    }

    override suspend fun doRemoteWork(): Result {
        try {
            return doRemoteWorkInternal()
        } finally {
            try {
                SyncAlarmReceiver.ensureArmed(applicationContext)
            } catch (e: Exception) {
                Log.w(TAG, "Could not ensure the sync alarm chain", e)
            }
            try {
                DndController.reconcile(applicationContext)
            } catch (e: Exception) {
                Log.w(TAG, "Could not reconcile DND after sync", e)
            }
        }
    }

    private suspend fun doRemoteWorkInternal(): Result {
        try {
            ensureNativeReady()
        } catch (e: Throwable) {
            Log.e(TAG, "Failed to load friday_lib / init ndk-context", e)
            return Result.retry()
        }
        // Tauri saves tokens.json to the PARENT of filesDir (app_data_dir)
        val dataDir = applicationContext.filesDir.parentFile?.absolutePath 
            ?: applicationContext.filesDir.absolutePath
        Log.d(TAG, "Starting background sync... dataDir=$dataDir")

        // Settings come from notification_prefs.json, read fresh on every run
        // (E1e). SharedPreferences is cached per process and must not be used
        // here: the :sync process would keep stale toggles from its start.
        if (SyncPrefs.boolean(applicationContext, "syncPausedStorage", false)) {
            Log.w(TAG, "Sync skipped: storage full or low")
            return Result.success()
        }

        // Check if night sleep is active
        val currentHour = java.util.Calendar.getInstance().get(java.util.Calendar.HOUR_OF_DAY)
        if (SyncPrefs.isNightSleepActive(applicationContext, currentHour)) {
            Log.w(TAG, "Sync skipped: night sleep is active")
            return Result.success()
        }

        // Guard actual sync execution so two runs (e.g. periodic + manual "sync now")
        // never execute the fetch-then-diff sequence concurrently. WorkManager can run
        // workers concurrently; serializing here is the primary defense against the
        // read-modify-write race, with the SyncStateManager locking as a safety net.
        syncLock.lock()
        try {
            return doSyncInternal(dataDir)
        } finally {
            syncLock.unlock()
        }
    }

    private fun doSyncInternal(dataDir: String): Result {
        val trigger = inputData.getString(KEY_TRIGGER) ?: "manual"
        val nextAlarmAtMs = inputData.getLong(KEY_NEXT_ALARM, 0L)
        val driftMs = inputData.getLong(KEY_DRIFT_MS, 0L)

        // Record the attempt before touching the native side so a crash inside
        // runSync still shows up in the health card (E1f).
        SyncHealthStore.markAttempt(applicationContext)

        val resultString = try {
            runSync(dataDir, trigger, nextAlarmAtMs, driftMs)
        } catch (e: Exception) {
            Log.e(TAG, "Native runSync crashed", e)
            "ERROR"
        }

        // Never log raw payload data: it can contain grade values.
        val statusLabel = when {
            resultString.startsWith("{") || resultString.startsWith("[") -> "payload"
            resultString.startsWith("ERROR: NO_TOKENS") -> "NO_TOKENS"
            resultString.startsWith("ERROR: NO_PERSON_ID") -> "NO_PERSON_ID"
            resultString.startsWith("ERROR: STORE_UNAVAILABLE") -> "STORE_UNAVAILABLE"
            resultString.startsWith("AUTH_REJECTED") -> "AUTH_REJECTED"
            resultString.startsWith("AUTH_ERROR") -> "AUTH_ERROR"
            resultString.startsWith("ERROR") -> "ERROR"
            else -> "other"
        }
        Log.d(TAG, "Sync result: $statusLabel (${resultString.length} chars)")

        // Process the sync result and detect changes
        // Only transient failures retry: a dead session (logged out /
        // refresh rejected / corrupt state) will never succeed on retry —
        // retrying it every tick just burns battery. The alarm chain keeps
        // firing anyway, so the next tick after a fresh login syncs again.
        if (SyncRetryPolicy.isTerminalSessionError(resultString)) {
            Log.w(
                TAG,
                "Sync not possible (no valid session), not retrying: " +
                    SyncRetryPolicy.failureCode(resultString),
            )
            recordFailure(resultString)
            return Result.success()
        }
        if (SyncRetryPolicy.isRetryableError(resultString)) {
            val failures = recordFailure(resultString)
            Log.w(
                TAG,
                "Sync failed with error: ${SyncRetryPolicy.failureCode(resultString)} " +
                    "($failures consecutive). Retrying later...",
            )
            return retryResult(failures)
        }

        if (processSyncResult(resultString)) {
            // Every section failed (e.g. a rate-limit cascade). Keep the
            // existing WorkManager retry path — do not treat it as success,
            // so the next attempt happens promptly without a new scheduler.
            val failures = recordFailure(resultString, allSectionsFailed = true)
            Log.w(TAG, "All sync sections failed ($failures consecutive), retrying later")
            return retryResult(failures)
        }

        recordSuccess()
        return Result.success()
    }

    /** Persist the failure and return the new consecutive-failure count. */
    private fun recordFailure(resultString: String, allSectionsFailed: Boolean = false): Int {
        return SyncHealthStore.markFailure(
            applicationContext,
            SyncRetryPolicy.failureCode(resultString, allSectionsFailed),
        )
    }

    /** A real successful run: reset the streak and clear the warning. */
    private fun recordSuccess() {
        SyncHealthStore.markSuccess(applicationContext)
        NotificationHelper.cancelSyncFailureNotification(applicationContext)
    }

    /**
     * Retry with WorkManager backoff while the streak is below the limit; after
     * that return success and let the exact-alarm chain take over (E1d). The
     * user gets one warning per 12 h so the failure is not silent.
     */
    private fun retryResult(consecutiveFailures: Int): Result {
        val now = System.currentTimeMillis()
        if (SyncRetryPolicy.shouldNotify(
                consecutiveFailures,
                SyncHealthStore.lastNotifyAt(applicationContext),
                now,
            )
        ) {
            Log.w(TAG, "Showing sync failure notification ($consecutiveFailures consecutive failures)")
            NotificationHelper.showSyncFailureNotification(applicationContext)
            SyncHealthStore.markNotified(applicationContext)
        }
        return if (SyncRetryPolicy.shouldRetry(consecutiveFailures)) {
            Result.retry()
        } else {
            Log.w(TAG, "Giving up on WorkManager retries after $consecutiveFailures failures; the alarm chain will try again")
            Result.success()
        }
    }
    
    /**
     * Returns true when every section failed (caller should retry), false when
     * at least one section succeeded and the result was processed.
     */
    private fun processSyncResult(resultString: String): Boolean {
        // Skip if no tokens or critical error (unreachable for the early-
        // returned cases above, but kept as a safety net).
        if (resultString == "NO_TOKENS" || resultString == "ERROR" ||
            resultString.startsWith("ERROR:") || resultString.startsWith("AUTH_") ||
            resultString.startsWith("INVALID") || resultString == "NO_PERSON_ID") {
            return false
        }
        
        try {
            val syncData = JSONObject(resultString)

            // Sections listed in "failed" were omitted by the Rust side. A
            // failed section is passed through as null: no notifications, and
            // its previous baseline is preserved by SyncStateManager.
            val failedArray = syncData.optJSONArray("failed")
            val failed = mutableSetOf<String>()
            if (failedArray != null) {
                for (i in 0 until failedArray.length()) {
                    failed.add(failedArray.optString(i))
                }
            }
            val knownSections = listOf("calendar", "grades", "messages", "assignments")
            if (knownSections.all { it in failed }) {
                Log.w(TAG, "Sync result reports all sections failed (${resultString.length} chars)")
                return true
            }

            // Extract data arrays (null when that section failed)
            val messages = if ("messages" in failed) null else syncData.optJSONArray("messages")
            val grades = if ("grades" in failed) null else syncData.optJSONArray("grades")
            val assignments = if ("assignments" in failed) null else syncData.optJSONArray("assignments")
            val calendar = if ("calendar" in failed) null else syncData.optJSONArray("calendar")
            
            // Detect changes using SyncStateManager (does not save the
            // baseline yet: seen state is committed after posting).
            val changes = SyncStateManager.detectChanges(
                applicationContext,
                messages,
                grades,
                assignments,
                calendar
            )
            
            // Send notifications for detected changes, then save seen state
            // and record only the deadline notifications actually shown.
            val shownDeadlines = sendChangeNotifications(changes)
            SyncStateManager.commitChanges(
                applicationContext,
                changes.newState,
                shownDeadlines,
            )
            
            // Cache the fetched calendar (7 days) for DND. A failed calendar is
            // null (not an empty array), so it must not clear the cached blocks.
            if (calendar != null) {
                DndController.cacheLessons(applicationContext, calendar)
            } else {
                Log.w(TAG, "Calendar section failed — keeping cached DND lessons")
            }

            // Home-screen widget (Phase 8): repaint from snapshot.json. This
            // existing sync path is the widget's ONLY refresh trigger —
            // updatePeriodMillis="0", no new scheduler/alarm (AGENTS.md §6).
            // WidgetUpdater.refresh() never throws, so this cannot break the
            // notification/DND handling above.
            WidgetUpdater.refresh(applicationContext)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to process sync result (${resultString.length} chars)", e)
            e.printStackTrace()
        }
        return false
    }
    
    private fun sendChangeNotifications(changes: SyncStateManager.SyncChanges): Set<Long> {
        val context = applicationContext
        val shownDeadlines = mutableSetOf<Long>()

        // Cross-process settings file, read fresh (E1e).
        if (SyncPrefs.boolean(context, "disableAllNotifications", false)) {
            Log.d("FridaySyncWorker", "All notifications are disabled")
            return shownDeadlines
        }
        val reveal = SyncPrefs.boolean(context, "gradeReveal", true)

        // New Messages: one notification per message + group summary.
        if (changes.newMessages.isNotEmpty() &&
            SyncStateManager.isNotificationEnabled(context, "messages")) {
            for (msg in changes.newMessages) {
                val extra = JSONObject()
                    .put("messageId", msg.id.toString())
                    .put("sender", msg.senderName)
                    .toString()
                NotificationHelper.showItem(
                    context,
                    NotificationHelper.TYPE_MESSAGE,
                    "msg:${msg.id}",
                    "Nieuw bericht",
                    "${msg.senderName}: ${msg.subject}",
                    extra,
                )
            }
            if (changes.newMessages.size > 1) {
                val first = changes.newMessages.first()
                NotificationHelper.showGroupSummary(
                    context,
                    NotificationHelper.TYPE_MESSAGE,
                    "${changes.newMessages.size} nieuwe berichten",
                    "Van: ${first.senderName} en ${changes.newMessages.size - 1} andere(n)",
                )
            }
        }
        
        // New Grades: fail-closed reveal (only explicit gradeReveal=false shows values).
        if (changes.newGrades.isNotEmpty() &&
            SyncStateManager.isNotificationEnabled(context, "grades")) {
            for (grade in changes.newGrades) {
                val extra = JSONObject()
                    .put("gradeId", grade.key)
                    .toString()
                NotificationHelper.showItem(
                    context,
                    NotificationHelper.TYPE_GRADE,
                    "grade:${grade.key}",
                    "Nieuw cijfer",
                    NotifyCore.gradeNotificationMessage(reveal, grade.courseName, grade.grade),
                    extra,
                )
            }
            if (changes.newGrades.size > 1) {
                val first = changes.newGrades.first()
                NotificationHelper.showGroupSummary(
                    context,
                    NotificationHelper.TYPE_GRADE,
                    "${changes.newGrades.size} nieuwe cijfers",
                    NotifyCore.gradeNotificationMessage(
                        reveal,
                        first.courseName,
                        first.grade,
                        count = changes.newGrades.size,
                    ),
                )
            }
        }
        
        // Deadline Reminders: show every item, record only the ones posted.
        if (changes.upcomingDeadlines.isNotEmpty() &&
            SyncStateManager.isNotificationEnabled(context, "deadlines")) {
            for (deadline in changes.upcomingDeadlines) {
                val timeLeft = formatTimeUntil(deadline.deadline)
                val extra = JSONObject()
                    .put("assignmentId", deadline.id.toString())
                    .toString()
                val shown = NotificationHelper.showItem(
                    context,
                    NotificationHelper.TYPE_DEADLINE,
                    "deadline:${deadline.id}",
                    "Deadline over $timeLeft",
                    deadline.title,
                    extra,
                )
                if (shown) shownDeadlines.add(deadline.id)
            }
            if (changes.upcomingDeadlines.size > 1) {
                val first = changes.upcomingDeadlines.first()
                NotificationHelper.showGroupSummary(
                    context,
                    NotificationHelper.TYPE_DEADLINE,
                    "${changes.upcomingDeadlines.size} deadlines",
                    "Eerstvolgende: ${first.title}",
                )
            }
        }
        
        // Calendar Changes: one per changed event + group summary.
        if (changes.calendarChanges.isNotEmpty() &&
            SyncStateManager.isNotificationEnabled(context, "calendar")) {
            PendingCalendarChanges.add(context, changes.calendarChangeEntries)
            val entries = changes.calendarChangeEntries
            for (i in 0 until entries.length()) {
                val entry = entries.optJSONObject(i) ?: continue
                val id = entry.optLong("id", 0L)
                val extra = JSONObject().put("eventId", id.toString()).toString()
                NotificationHelper.showItem(
                    context,
                    NotificationHelper.TYPE_CALENDAR,
                    "calendar:$id",
                    "Agenda gewijzigd",
                    CalendarChanges.describeChange(entry),
                    extra,
                )
            }
            if (entries.length() > 1) {
                val (title, message) = CalendarChanges.notificationText(entries)
                NotificationHelper.showGroupSummary(
                    context,
                    NotificationHelper.TYPE_CALENDAR,
                    title,
                    message,
                )
            }
        }
        return shownDeadlines
    }
    
    private fun formatTimeUntil(deadline: String): String {
        try {
            val deadlineFormat = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", java.util.Locale.US)
            val deadlineTime = deadlineFormat.parse(deadline)?.time ?: return "binnenkort"
            val now = System.currentTimeMillis()
            val diffMs = deadlineTime - now
            val diffHours = diffMs / (1000 * 60 * 60)
            
            return when {
                diffHours < 1 -> "minder dan 1 uur"
                diffHours < 24 -> "${diffHours.toInt()} uur"
                else -> "${(diffHours / 24).toInt()} dag(en)"
            }
        } catch (e: Exception) {
            return "binnenkort"
        }
    }

    companion object {
        private val syncLock = java.util.concurrent.locks.ReentrantLock()
        const val KEY_TRIGGER = "sync_trigger"
        const val KEY_NEXT_ALARM = "sync_next_alarm_at"
        const val KEY_DRIFT_MS = "sync_alarm_drift_ms"

        /** WorkManager backoff start; the exact-alarm chain caps the cadence at ≤15 min. */
        const val BACKOFF_SECONDS = 30L

        @JvmStatic
        fun showNotification(context: Context, title: String, message: String) {
            NotificationHelper.showTestNotification(context, title, message)
        }
        
        @JvmStatic
        fun showNotificationWithType(context: Context, type: Int, title: String, message: String, extra: String?) {
            NotificationHelper.showNotification(context, type, title, message, extra)
        }

        // Route both foreground-enqueued and system-scheduled work through the
        // RemoteWorkerService so native keyring access never runs in Tao's process.
        //
        // `nextAlarmAtMs` is passed explicitly by SyncAlarmReceiver right after
        // it re-arms the chain (E1a). Manual/periodic runs have no new alarm to
        // report, so they read the armed time fresh from the settings file in
        // this (UI) process instead of a stale in-process cache.
        @JvmStatic
        fun remoteInput(
            context: Context,
            trigger: String = "manual",
            nextAlarmAtMs: Long = SyncPrefs.long(context, "syncAlarmScheduledAt", 0L),
            driftMs: Long = 0L,
        ): Data = Data.Builder()
            .putString(RemoteListenableWorker.ARGUMENT_PACKAGE_NAME, context.packageName)
            .putString(RemoteListenableWorker.ARGUMENT_CLASS_NAME, RemoteWorkerService::class.java.name)
            .putString(KEY_TRIGGER, trigger)
            .putLong(KEY_NEXT_ALARM, nextAlarmAtMs)
            .putLong(KEY_DRIFT_MS, driftMs)
            .build()
    }
}
