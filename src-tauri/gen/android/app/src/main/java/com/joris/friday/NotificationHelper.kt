package com.joris.friday

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

object NotificationHelper {

    // Notification types
    const val TYPE_TEST = 0
    const val TYPE_MESSAGE = 1
    const val TYPE_CALENDAR = 2
    const val TYPE_GRADE = 3
    const val TYPE_DEADLINE = 4

    // Channel IDs
    private const val CHANNEL_TEST = "friday_test"
    private const val CHANNEL_MESSAGES = "friday_messages"
    private const val CHANNEL_CALENDAR = "friday_calendar"
    private const val CHANNEL_GRADES = "friday_grades"
    private const val CHANNEL_DEADLINES = "friday_deadlines"
    /** Background-sync failure warnings (E1d). */
    private const val CHANNEL_SYNC = "friday_sync"

    // Fixed IDs for singleton notifications; per-item notifications use a
    // stable id derived from the item key so earlier items are not overwritten.
    private const val ID_TEST = 1001
    private const val ID_SYNC_FAILURE = 6001
    private const val ITEM_ID_BASE = 10_000
    private const val SUMMARY_ID_BASE = 9_001

    private const val GROUP_MESSAGES = "friday_group_messages"
    private const val GROUP_CALENDAR = "friday_group_calendar"
    private const val GROUP_GRADES = "friday_group_grades"
    private const val GROUP_DEADLINES = "friday_group_deadlines"

    // Key in the cross-process settings JSON (E1e) for the relevance threshold
    private const val PREF_RELEVANCE_THRESHOLD = "relevanceThreshold"
    private const val DEFAULT_RELEVANCE_THRESHOLD = 30

    /**
     * Post one notification for a specific item (stable id per key) so a later
     * item in the same category doesn't overwrite an earlier one. Returns true
     * when it was actually posted (false when filtered by relevance threshold).
     */
    @JvmStatic
    fun showItem(
        context: Context,
        type: Int,
        key: String,
        title: String,
        message: String,
        extra: String?,
    ): Boolean {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
        val threshold = getRelevanceThreshold(context)
        val relevanceScore = extra?.let { extractRelevanceScore(it) } ?: 50
        if (relevanceScore < threshold) {
            recordIgnoredNotification(context, type, title)
            return false
        }
        val notificationId = itemId(type, key)
        return post(
            context = context,
            type = type,
            notificationId = notificationId,
            title = title,
            message = message,
            extra = extra,
            group = groupFor(type),
            summary = false,
        )
    }

    /**
     * Group summary for a batch of item notifications. Android shows the
     * summary instead of a growing stack; tapping it opens the category page.
     */
    @JvmStatic
    fun showGroupSummary(
        context: Context,
        type: Int,
        title: String,
        message: String,
    ): Boolean {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
        val group = groupFor(type) ?: return false
        return post(
            context = context,
            type = type,
            notificationId = summaryId(type),
            title = title,
            message = message,
            extra = null,
            group = group,
            summary = true,
        )
    }

    @JvmStatic
    fun showNotification(context: Context, type: Int, title: String, message: String, extra: String?) {
        val key = extractItemId(extra) ?: "$title|$message"
        val threshold = getRelevanceThreshold(context)
        val relevanceScore = extra?.let { extractRelevanceScore(it) } ?: 50
        if (relevanceScore < threshold) {
            recordIgnoredNotification(context, type, title)
            return
        }
        val notificationId = if (type == TYPE_TEST) ID_TEST else itemId(type, key)
        post(
            context = context,
            type = type,
            notificationId = notificationId,
            title = title,
            message = message,
            extra = extra,
            group = if (type == TYPE_TEST) null else groupFor(type),
            summary = false,
        )
    }

    private fun post(
        context: Context,
        type: Int,
        notificationId: Int,
        title: String,
        message: String,
        extra: String?,
        group: String?,
        summary: Boolean,
    ): Boolean {
        val notificationManager =
            context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        createChannels(notificationManager)
        val info = channelInfo(type)
        val page = pageFor(type)
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
            page?.let { putExtra("target_page", it) }
            extra?.let { putExtra("extra_data", it) }
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            notificationId,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return try {
            val builder = NotificationCompat.Builder(context, info.channelId)
                .setSmallIcon(info.icon)
                .setContentTitle(title)
                .setContentText(message)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setContentIntent(pendingIntent)
                .setAutoCancel(!summary)
            if (summary) {
                builder.setGroupSummary(true)
                builder.setStyle(NotificationCompat.InboxStyle().setSummaryText(message))
            } else {
                builder.setStyle(NotificationCompat.BigTextStyle().bigText(message))
            }
            if (group != null) builder.setGroup(group)
            notificationManager.notify(notificationId, builder.build())
            true
        } catch (e: Exception) {
            e.printStackTrace()
            false
        }
    }

    /** Extract a Magister item id from the extra JSON when present. */
    internal fun extractItemId(extra: String?): String? {
        if (extra.isNullOrBlank()) return null
        return try {
            val json = org.json.JSONObject(extra)
            val candidate = listOf("id", "gradeId", "eventId", "assignmentId", "messageId")
                .map { json.optString(it, "") }
                .firstOrNull { it.isNotEmpty() }
            candidate
        } catch (e: Exception) {
            null
        }
    }

    /**
     * Extract relevance score from the extra JSON string.
     * Expected format: {"relevanceScore": 75, ...}
     * Returns default 50 if not present.
     */
    private fun extractRelevanceScore(extra: String): Int {
        return try {
            val json = org.json.JSONObject(extra)
            json.optInt("relevanceScore", 50)
        } catch (e: Exception) {
            50
        }
    }

    /**
     * Record that a notification was ignored (below threshold) for future AI learning.
     */
    private fun recordIgnoredNotification(context: Context, type: Int, title: String) {
        val prefs = context.getSharedPreferences("friday_prefs", Context.MODE_PRIVATE)
        val key = "ignored_${type}_${title.hashCode()}"
        val currentCount = prefs.getInt(key, 0)
        prefs.edit().putInt(key, currentCount + 1).apply()
    }

    /**
     * Get the current relevance threshold from the cross-process settings JSON (E1e).
     */
    @JvmStatic
    fun getRelevanceThreshold(context: Context): Int {
        return SyncPrefs.int(context, PREF_RELEVANCE_THRESHOLD, DEFAULT_RELEVANCE_THRESHOLD)
    }

    /**
     * Set the relevance threshold (called from Rust via JNI).
     */
    @JvmStatic
    fun setRelevanceThreshold(context: Context, threshold: Int) {
        val clamped = threshold.coerceIn(0, 100)
        SyncPrefs.merge(context, org.json.JSONObject().put(PREF_RELEVANCE_THRESHOLD, clamped))
        SyncPrefs.mirror(context, "relevance_threshold", clamped)
    }

    /**
     * One warning when background sync keeps failing (E1d). Rate limiting
     * (max once per 12 h) is enforced by the caller through
     * `SyncHealthStore.lastNotifyAt`.
     */
    @JvmStatic
    fun showSyncFailureNotification(context: Context) {
        val notificationManager =
            context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        createChannels(notificationManager)

        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            ID_SYNC_FAILURE,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        try {
            val message = "Friday kan niet synchroniseren: open de app"
            val builder = NotificationCompat.Builder(context, CHANNEL_SYNC)
                .setSmallIcon(com.joris.friday.R.drawable.ic_notification)
                .setContentTitle("Synchronisatie mislukt")
                .setContentText(message)
                .setStyle(NotificationCompat.BigTextStyle().bigText(message))
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
            notificationManager.notify(ID_SYNC_FAILURE, builder.build())
        } catch (e: Exception) {
            e.printStackTrace()
        }
    }

    /** Remove the sync-failure warning after a successful run. */
    @JvmStatic
    fun cancelSyncFailureNotification(context: Context) {
        val notificationManager =
            context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        notificationManager.cancel(ID_SYNC_FAILURE)
    }

    private fun createChannels(notificationManager: NotificationManager) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val testChannel = NotificationChannel(
                CHANNEL_TEST,
                "Test Notificaties",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "Test notificaties voor debugging"
            }
            val messagesChannel = NotificationChannel(
                CHANNEL_MESSAGES,
                "Berichten",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Meldingen voor nieuwe berichten"
            }
            val calendarChannel = NotificationChannel(
                CHANNEL_CALENDAR,
                "Agenda",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "Meldingen voor agenda wijzigingen"
            }
            val gradesChannel = NotificationChannel(
                CHANNEL_GRADES,
                "Cijfers",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Meldingen voor nieuwe cijfers"
            }
            val deadlinesChannel = NotificationChannel(
                CHANNEL_DEADLINES,
                "Deadlines",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Meldingen voor opdrachten en deadlines"
            }
            val syncChannel = NotificationChannel(
                CHANNEL_SYNC,
                "Synchronisatie",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "Waarschuwing als achtergrondsynchronisatie blijft mislukken"
            }
            notificationManager.createNotificationChannels(
                listOf(
                    testChannel,
                    messagesChannel,
                    calendarChannel,
                    gradesChannel,
                    deadlinesChannel,
                    syncChannel,
                )
            )
        }
    }

    private data class ChannelInfo(val channelId: String, val icon: Int)

    private fun channelInfo(type: Int): ChannelInfo = when (type) {
        TYPE_MESSAGE -> ChannelInfo(CHANNEL_MESSAGES, com.joris.friday.R.drawable.ic_notification)
        TYPE_CALENDAR -> ChannelInfo(CHANNEL_CALENDAR, com.joris.friday.R.drawable.ic_notification)
        TYPE_GRADE -> ChannelInfo(CHANNEL_GRADES, com.joris.friday.R.drawable.ic_notification)
        TYPE_DEADLINE -> ChannelInfo(CHANNEL_DEADLINES, com.joris.friday.R.drawable.ic_notification)
        else -> ChannelInfo(CHANNEL_TEST, com.joris.friday.R.drawable.ic_notification)
    }

    private fun groupFor(type: Int): String? = when (type) {
        TYPE_MESSAGE -> GROUP_MESSAGES
        TYPE_CALENDAR -> GROUP_CALENDAR
        TYPE_GRADE -> GROUP_GRADES
        TYPE_DEADLINE -> GROUP_DEADLINES
        else -> null
    }

    private fun summaryId(type: Int): Int = SUMMARY_ID_BASE + type.coerceIn(0, 9)

    private fun pageFor(type: Int): String? = when (type) {
        TYPE_MESSAGE -> "messages"
        TYPE_CALENDAR -> "calendar"
        TYPE_GRADE -> "grades"
        TYPE_DEADLINE -> "assignments"
        else -> null
    }

    internal fun itemId(type: Int, key: String): Int {
        val hash = (type.toString() + ":" + key).hashCode().toLong() and 0x7fffffffL
        return ITEM_ID_BASE + (hash % 800_000_000L).toInt()
    }

    // Convenience methods for each type
    @JvmStatic
    fun showTestNotification(context: Context, title: String, message: String) {
        showNotification(context, TYPE_TEST, title, message, null)
    }

    @JvmStatic
    fun showMessageNotification(context: Context, title: String, message: String, sender: String?) {
        val extra = sender?.let { org.json.JSONObject().put("sender", it).toString() }
        showNotification(context, TYPE_MESSAGE, title, message, extra)
    }

    @JvmStatic
    fun showCalendarNotification(context: Context, title: String, message: String, eventId: String?) {
        val extra = eventId?.let { org.json.JSONObject().put("eventId", it).toString() }
        showNotification(context, TYPE_CALENDAR, title, message, extra)
    }

    @JvmStatic
    fun showGradeNotification(context: Context, title: String, message: String, gradeId: String?) {
        val extra = gradeId?.let { org.json.JSONObject().put("gradeId", it).toString() }
        showNotification(context, TYPE_GRADE, title, message, extra)
    }

    @JvmStatic
    fun showDeadlineNotification(context: Context, title: String, message: String, assignmentId: String?) {
        val extra = assignmentId?.let { org.json.JSONObject().put("assignmentId", it).toString() }
        showNotification(context, TYPE_DEADLINE, title, message, extra)
    }

    /**
     * Check if the app has permission to modify DND policy
     */
    @JvmStatic
    fun hasDndAccess(context: Context): Boolean {
        val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            notificationManager.isNotificationPolicyAccessGranted
        } else {
            true
        }
    }

    /**
     * Legacy (API 24–28) global interruption filter setter. Kept for the test
     * button; DndController uses its own automatic rule on API 29+.
     */
    @JvmStatic
    fun updateDndStatus(context: Context, enabled: Boolean) {
        val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            if (notificationManager.isNotificationPolicyAccessGranted) {
                val currentFilter = notificationManager.currentInterruptionFilter
                val targetFilter = if (enabled) {
                    NotificationManager.INTERRUPTION_FILTER_PRIORITY
                } else {
                    NotificationManager.INTERRUPTION_FILTER_ALL
                }
                if (currentFilter != targetFilter) {
                    try {
                        notificationManager.setInterruptionFilter(targetFilter)
                        android.util.Log.d("FridayDnd", "DND status updated to: ${if (enabled) "PRIORITY" else "ALL"}")
                    } catch (e: Exception) {
                        android.util.Log.e("FridayDnd", "Failed to set interruption filter", e)
                    }
                }
            } else {
                android.util.Log.w("FridayDnd", "Cannot update DND: Permission not granted")
            }
        }
    }

    /**
     * Temporarily enable DND so the user can verify that Friday can control it.
     * This deliberately does not touch DndController's ownership flag.
     */
    @JvmStatic
    fun testDnd(context: Context, durationMs: Long) {
        if (!hasDndAccess(context)) {
            android.util.Log.w("FridayDnd", "Cannot test DND: Permission not granted")
            return
        }
        updateDndStatus(context, true)
        Handler(Looper.getMainLooper()).postDelayed({
            updateDndStatus(context, false)
        }, durationMs)
    }
}
