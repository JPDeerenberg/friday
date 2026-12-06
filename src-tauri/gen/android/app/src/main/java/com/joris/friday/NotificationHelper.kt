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
    
    // Notification IDs
    private const val ID_TEST = 1001
    private const val ID_MESSAGE = 2001
    private const val ID_CALENDAR = 3001
    private const val ID_GRADE = 4001
    private const val ID_DEADLINE = 5001
    private const val ID_SYNC_FAILURE = 6001
    
    // Key in the cross-process settings JSON (E1e) for the relevance threshold
    private const val PREF_RELEVANCE_THRESHOLD = "relevanceThreshold"
    private const val DEFAULT_RELEVANCE_THRESHOLD = 30

    @JvmStatic
    fun showNotification(context: Context, type: Int, title: String, message: String, extra: String?) {
        // Check relevance threshold before showing notification
        val threshold = getRelevanceThreshold(context)
        val relevanceScore = extra?.let { extractRelevanceScore(it) } ?: 50
        
        if (relevanceScore < threshold) {
            // Notification is below threshold, record as ignored and skip
            recordIgnoredNotification(context, type, title)
            return
        }
        
        val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        
        // Create channels based on type
        createChannels(notificationManager)
        
        // Determine channel, icon, and ID based on type
        val (channelId, icon, notificationId, action) = when (type) {
            TYPE_MESSAGE -> ChannelInfo(CHANNEL_MESSAGES, com.joris.friday.R.drawable.ic_notification, ID_MESSAGE, "messages")
            TYPE_CALENDAR -> ChannelInfo(CHANNEL_CALENDAR, com.joris.friday.R.drawable.ic_notification, ID_CALENDAR, "calendar")
            TYPE_GRADE -> ChannelInfo(CHANNEL_GRADES, com.joris.friday.R.drawable.ic_notification, ID_GRADE, "grades")
            TYPE_DEADLINE -> ChannelInfo(CHANNEL_DEADLINES, com.joris.friday.R.drawable.ic_notification, ID_DEADLINE, "assignments")
            else -> ChannelInfo(CHANNEL_TEST, com.joris.friday.R.drawable.ic_notification, ID_TEST, null)
        }
        
        // Create intent with proper flags to open app
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            // Pass the target page as extra data
            action?.let { putExtra("target_page", it) }
            extra?.let { putExtra("extra_data", it) }
        }
        
        val pendingIntent = PendingIntent.getActivity(
            context,
            notificationId,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        
        try {
            val builder = NotificationCompat.Builder(context, channelId)
                .setSmallIcon(icon)
                .setContentTitle(title)
                .setContentText(message)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
            
            notificationManager.notify(notificationId, builder.build())
        } catch (e: Exception) {
            e.printStackTrace()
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
            // Test channel
            val testChannel = NotificationChannel(
                CHANNEL_TEST,
                "Test Notificaties",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "Test notificaties voor debugging"
            }
            
            // Messages channel
            val messagesChannel = NotificationChannel(
                CHANNEL_MESSAGES,
                "Berichten",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Meldingen voor nieuwe berichten"
            }
            
            // Calendar channel
            val calendarChannel = NotificationChannel(
                CHANNEL_CALENDAR,
                "Agenda",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "Meldingen voor agenda wijzigingen"
            }
            
            // Grades channel
            val gradesChannel = NotificationChannel(
                CHANNEL_GRADES,
                "Cijfers",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Meldingen voor nieuwe cijfers"
            }
            
            // Deadlines channel
            val deadlinesChannel = NotificationChannel(
                CHANNEL_DEADLINES,
                "Deadlines",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Meldingen voor opdrachten en deadlines"
            }

            // Sync failure channel (E1d).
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
    
    // Convenience methods for each type
    @JvmStatic
    fun showTestNotification(context: Context, title: String, message: String) {
        showNotification(context, TYPE_TEST, title, message, null)
    }
    
    @JvmStatic
    fun showMessageNotification(context: Context, title: String, message: String, sender: String?) {
        val extra = sender?.let { """{"sender":"$it"}""" }
        showNotification(context, TYPE_MESSAGE, title, message, extra)
    }
    
    @JvmStatic
    fun showCalendarNotification(context: Context, title: String, message: String, eventId: String?) {
        val extra = eventId?.let { """{"eventId":"$it"}""" }
        showNotification(context, TYPE_CALENDAR, title, message, extra)
    }
    
    @JvmStatic
    fun showGradeNotification(context: Context, title: String, message: String, gradeId: String?) {
        val extra = gradeId?.let { """{"gradeId":"$it"}""" }
        showNotification(context, TYPE_GRADE, title, message, extra)
    }
    
    @JvmStatic
    fun showDeadlineNotification(context: Context, title: String, message: String, assignmentId: String?) {
        val extra = assignmentId?.let { """{"assignmentId":"$it"}""" }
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
     * Update the system DND status
     * @param enabled true to enable DND (Priority only), false to disable DND (All)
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
     * This deliberately does not touch DndScheduler's ownership flag.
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
    
    private data class ChannelInfo(
        val channelId: String,
        val icon: Int,
        val notificationId: Int,
        val action: String?
    )
}
