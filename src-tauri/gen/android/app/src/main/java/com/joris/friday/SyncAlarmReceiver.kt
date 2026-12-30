package com.joris.friday

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * BroadcastReceiver that drives the precise background-sync alarm chain.
 *
 * WorkManager's PeriodicWorkRequest interval is only a *minimum* — under Doze,
 * App Standby Buckets and OEM battery managers the OS may defer periodic work by
 * hours. To get syncs at (close to) the user-configured interval we instead arm a
 * self-rescheduling AlarmManager chain:
 *
 *   1. When an alarm fires, this receiver enqueues a OneTimeWorkRequest<SyncWorker>
 *      via WorkManager, keeping WorkManager's retry/constraint guarantees for the
 *      actual sync execution.
 *   2. It immediately re-arms the next alarm at `now + intervalMinutes` using
 *      AlarmManager.setExactAndAllowWhileIdle() (same pattern as DndScheduler),
 *      which fires reliably even in Doze mode.
 *
 * The chain is armed from MainActivity (on create and on interval change) and
 * re-armed on reboot via BootReceiver. A slow hourly WorkManager periodic job is
 * kept only as a battery-friendly backstop in case this exact-alarm chain is ever
 * cancelled.
 */
class SyncAlarmReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_SYNC_ALARM) {
            Log.w(TAG, "Unknown action: ${intent.action}")
            return
        }

        Log.d(TAG, "Sync alarm fired — enqueuing sync worker")
        // Diagnose the "sync takes 3-5 h" cadence problem: compare when the
        // alarm was armed for against when it actually fired (Doze may defer
        // even setExactAndAllowWhileIdle). Read fresh from the shared settings
        // file, then pass drift_ms into the worker so it lands in
        // friday-sync.log (E1a).
        val scheduledAt = SyncPrefs.long(context, JSON_SYNC_ALARM_SCHEDULED_AT, 0L)
        val now = System.currentTimeMillis()
        val driftMs = if (scheduledAt > 0L) now - scheduledAt else 0L
        if (scheduledAt > 0L) {
            Log.i(
                TAG,
                "Sync alarm fire: scheduled=${formatTime(scheduledAt)} actual=${formatTime(now)} drift_ms=$driftMs",
            )
        } else {
            Log.i(TAG, "Sync alarm fire: actual=${formatTime(now)} (no scheduled time recorded)")
        }

        // Re-arm the chain first: this run must report the alarm that was
        // actually armed for the next cadence, not the one that just fired.
        // A settings/alarm hiccup must not stop this run or the receiver.
        val nextAlarmAtMs = try {
            scheduleNext(context)
        } catch (e: Exception) {
            Log.e(TAG, "Could not re-arm the sync alarm chain", e)
            0L
        }

        // 1. Enqueue a one-shot sync via WorkManager so the actual execution still
        // gets retry/constraint guarantees and runs off the main thread.
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val builder = OneTimeWorkRequestBuilder<SyncWorker>()
            .setConstraints(constraints)
            .setBackoffCriteria(
                BackoffPolicy.EXPONENTIAL,
                SyncWorker.BACKOFF_SECONDS,
                TimeUnit.SECONDS,
            )
            .setInputData(SyncWorker.remoteInput(context, "alarm", nextAlarmAtMs, driftMs))
        // API 31+: expedited work gets a short Doze-exempt window via JobScheduler.
        // Below 31 expedited work needs a foreground service + getForegroundInfo(),
        // which this multiprocess worker does not provide, so leave it normal.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
        }
        WorkManager.getInstance(context).enqueue(builder.build())
    }

    companion object {
        const val TAG = "FridaySyncAlarm"
        const val ACTION_SYNC_ALARM = "com.joris.friday.SYNC_ALARM"
        const val REQUEST_CODE = 50001
        /** Legacy SharedPreferences key (mirror only; the JSON key is below). */
        const val PREF_SYNC_ALARM_SCHEDULED_AT = "sync_alarm_scheduled_at"
        /** `notification_prefs.json` key for the armed alarm time (E1e). */
        const val JSON_SYNC_ALARM_SCHEDULED_AT = "syncAlarmScheduledAt"

        /**
         * Arm (or re-arm) the next sync alarm at `now + intervalMinutes`, reading
         * the configured interval fresh from the shared settings JSON.
         *
         * Returns the armed `triggerAtMs` so the caller can pass the real
         * `next_alarm` to the worker (E1a) and show it in the health card.
         *
         * On Android 12+ we first check canScheduleExactAlarms() and fall back to
         * setAndAllowWhileIdle() (inexact) if exact-alarm access is not granted —
         * we do not prompt for SCHEDULE_EXACT_ALARM beyond what's declared.
         */
        @JvmStatic
        fun scheduleNext(context: Context): Long {
            val intervalMinutes = intervalMinutes(context)
            val triggerAtMs = System.currentTimeMillis() + intervalMinutes * 60_000L
            return armAt(context, triggerAtMs, intervalMinutes)
        }

        /**
         * Keep an already-armed future alarm as-is (rewriting it repairs a
         * cancelled alarm and upgrades inexact to exact) instead of pushing it
         * further away. Only arms a fresh `now + interval` when none is pending.
         */
        @JvmStatic
        fun ensureArmed(context: Context): Long {
            val scheduledAt = SyncPrefs.long(context, JSON_SYNC_ALARM_SCHEDULED_AT, 0L)
            val intervalMinutes = intervalMinutes(context)
            return if (scheduledAt > System.currentTimeMillis()) {
                armAt(context, scheduledAt, intervalMinutes)
            } else {
                armAt(context, System.currentTimeMillis() + intervalMinutes * 60_000L, intervalMinutes)
            }
        }

        private fun intervalMinutes(context: Context): Long = SyncPrefs.long(
            context,
            MainActivity.JSON_SYNC_INTERVAL,
            MainActivity.MIN_SYNC_INTERVAL_MINUTES,
        ).coerceAtLeast(MainActivity.MIN_SYNC_INTERVAL_MINUTES)

        private fun armAt(context: Context, triggerAtMs: Long, intervalMinutes: Long): Long {
            val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val pendingIntent = createPendingIntent(context)

            val canScheduleExact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
                alarmManager.canScheduleExactAlarms()

            if (canScheduleExact) {
                try {
                    alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pendingIntent)
                } catch (e: SecurityException) {
                    // Permission revoked between the check and this call — fall back to inexact.
                    Log.w(TAG, "SecurityException scheduling exact sync alarm, falling back to inexact", e)
                    alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pendingIntent)
                }
            } else {
                Log.w(TAG, "Cannot schedule exact alarms — using inexact setAndAllowWhileIdle")
                alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pendingIntent)
            }

            Log.d(TAG, "Sync alarm armed for ${formatTime(triggerAtMs)} (interval $intervalMinutes min)")
            SyncPrefs.merge(
                context,
                JSONObject()
                    .put(JSON_SYNC_ALARM_SCHEDULED_AT, triggerAtMs)
                    .put(MainActivity.JSON_SYNC_INTERVAL, intervalMinutes),
            )
            SyncPrefs.mirror(context, PREF_SYNC_ALARM_SCHEDULED_AT, triggerAtMs)
            return triggerAtMs
        }

        /**
         * Cancel the pending sync alarm (used when the chain is being reset).
         */
        @JvmStatic
        fun cancel(context: Context) {
            val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val pendingIntent = createPendingIntent(context)
            alarmManager.cancel(pendingIntent)
            pendingIntent.cancel()
        }

        private fun createPendingIntent(context: Context): PendingIntent {
            val intent = Intent(context, SyncAlarmReceiver::class.java).apply {
                action = ACTION_SYNC_ALARM
            }
            return PendingIntent.getBroadcast(
                context,
                REQUEST_CODE,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        private fun formatTime(ms: Long): String {
            return SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(ms))
        }
    }
}
