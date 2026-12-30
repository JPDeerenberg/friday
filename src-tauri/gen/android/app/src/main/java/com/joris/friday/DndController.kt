package com.joris.friday

import android.app.AlarmManager
import android.app.AutomaticZenRule
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.notification.Condition
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Locale

/**
 * Phase 3: one reconcile() decides whether Friday's DND should be on right now
 * and arms exactly one exact alarm for the next change (start or end of a
 * block). All DND state lives in SyncPrefs (notification_prefs.json), the same
 * cross-process file as the other notification settings.
 */
object DndController {
    private const val TAG = "FridayDnd"
    const val RULE_NAME = "Friday – lessen"
    private const val RULE_CONDITION = "friday://dnd/lessons"
    const val ACTION_DND_RECONCILE = "com.joris.friday.DND_RECONCILE"
    const val REQUEST_CODE = 71000
    private const val LEGACY_REQUEST_CODE_BASE = 70000
    private const val LEGACY_REQUEST_CODE_COUNT = 40

    const val KEY_LESSONS = "dndLessons"
    const val KEY_RULE_ID = "dndRuleId"
    const val KEY_ACTIVE_LEGACY = "dndActive"
    const val KEY_ACTIVE_BLOCK_START = "dndActiveBlockStart"
    const val KEY_USER_DISABLED_BLOCK = "dndUserDisabledBlockStart"
    const val KEY_NEXT_ON_AT = "dndNextOnAt"
    const val KEY_NEXT_CHANGE_AT = "dndNextChangeAt"
    const val KEY_CURRENTLY_ACTIVE = "dndCurrentlyActive"
    const val KEY_LEAD_MINUTES = "dndLeadMinutes"
    const val KEY_INCLUDE_OTHER = "dndIncludeOtherEvents"
    const val DEFAULT_LEAD_MINUTES = 2

    /** Cache the fetched calendar (7 days) for DND, then reconcile. */
    @JvmStatic
    fun updateLessons(context: Context, calendar: JSONArray) {
        cacheLessons(context, calendar)
        reconcile(context)
    }

    /** Store the fetched calendar (7 days) without reconciling yet. */
    @JvmStatic
    fun cacheLessons(context: Context, calendar: JSONArray) {
        SyncPrefs.merge(context, JSONObject().put(KEY_LESSONS, calendar.toString()))
    }

    /** Read settings + cached lessons, apply the state for now, arm one alarm. */
    @JvmStatic
    @Synchronized
    fun reconcile(context: Context) {
        val prefs = SyncPrefs.read(context)
        if (!prefs.optBoolean("notifyAutoDnd", false)) {
            turnOff(context, prefs)
            cancelLegacyAlarms(context)
            cancelReconcileAlarm(context)
            writeStatus(context, false, 0L, 0L)
            return
        }

        val lead = prefs.optInt(KEY_LEAD_MINUTES, DEFAULT_LEAD_MINUTES)
        val includeOther = prefs.optBoolean(KEY_INCLUDE_OTHER, false)
        val events = parseEvents(prefs.optString(KEY_LESSONS, "[]"))
        val now = System.currentTimeMillis()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && NotificationHelper.hasDndAccess(context)) {
            try {
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                ensureRule(context, nm, prefs)
            } catch (e: Exception) {
                Log.w(TAG, "Could not ensure DND rule exists", e)
            }
        }
        val blocks = DndSchedule.computeSchedule(events, now, lead, includeOther)
        val current = DndSchedule.activeBlock(blocks, now)
        if (current != null) {
            applyOn(context, prefs, current.startMs)
        } else {
            applyOff(context, prefs)
        }
        val nextChange = DndSchedule.nextChangeAt(blocks, now)
        val nextOn = DndSchedule.nextOnAt(blocks, now)
        cancelLegacyAlarms(context)
        scheduleAlarm(context, nextChange)
        writeStatus(context, current != null, nextOn ?: 0L, nextChange ?: 0L)
        Log.d(
            TAG,
            "reconcile: blocks=${blocks.size} active=${current != null} nextChange=${nextChange?.let(::formatTime) ?: "-"}",
        )
    }

    /**
     * Settings "Test DND": on API 29+ toggle Friday's own automatic rule
     * (never the legacy global filter) and restore the real schedule state
     * after `durationMs`; on API 24-28 use the legacy interruption filter.
     */
    @JvmStatic
    fun testDnd(context: Context, durationMs: Long) {
        if (!NotificationHelper.hasDndAccess(context)) {
            Log.w(TAG, "Cannot test DND: permission not granted")
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                val prefs = SyncPrefs.read(context)
                val (id, rule) = ensureRule(context, nm, prefs) ?: return
                if (!rule.isEnabled) {
                    rule.setEnabled(true)
                    nm.updateAutomaticZenRule(id, rule)
                }
                setRuleState(nm, id, true)
                Handler(Looper.getMainLooper()).postDelayed({
                    try {
                        reconcile(context)
                    } catch (e: Exception) {
                        Log.w(TAG, "Could not restore DND after test", e)
                    }
                }, durationMs)
            } catch (e: Exception) {
                Log.w(TAG, "Could not run own-rule DND test", e)
            }
            return
        }
        NotificationHelper.updateDndStatus(context, true)
        Handler(Looper.getMainLooper()).postDelayed({
            NotificationHelper.updateDndStatus(context, false)
        }, durationMs)
    }

    /** Current snapshot for the Settings UI. */
    @JvmStatic
    fun statusJson(context: Context): String {
        val prefs = SyncPrefs.read(context)
        return JSONObject()
            .put("enabled", prefs.optBoolean("notifyAutoDnd", false))
            .put("active", prefs.optBoolean(KEY_CURRENTLY_ACTIVE, false))
            .put("nextOnAt", prefs.optLong(KEY_NEXT_ON_AT, 0L))
            .put("nextChangeAt", prefs.optLong(KEY_NEXT_CHANGE_AT, 0L))
            .put("leadMinutes", prefs.optInt(KEY_LEAD_MINUTES, DEFAULT_LEAD_MINUTES))
            .put("includeOtherEvents", prefs.optBoolean(KEY_INCLUDE_OTHER, false))
            .toString()
    }

    /** Parse cached Magister calendar JSON into pure DND events (JVM-testable). */
    fun parseEvents(rawJson: String): List<DndEvent> {
        val out = mutableListOf<DndEvent>()
        try {
            val arr = JSONArray(rawJson)
            for (i in 0 until arr.length()) {
                val e = arr.optJSONObject(i) ?: continue
                val startMs = parseMagisterDate(e.optString("Start", "")) ?: continue
                val endMs = parseMagisterDate(e.optString("Einde", "")) ?: continue
                if (endMs <= startMs) continue
                val status = e.optInt("Status", 0)
                val oms = e.optString("Omschrijving", "")
                val allDay = e.optBoolean("DuurtHeleDag", false) ||
                    (endMs - startMs) >= 20 * 60 * 60 * 1000L
                val hasLessonHour = e.has("LesuurVan") && !e.isNull("LesuurVan") &&
                    e.optInt("LesuurVan", 0) > 0
                out.add(
                    DndEvent(
                        startMs = startMs,
                        endMs = endMs,
                        cancelled = status == 4 || status == 5,
                        hasLessonHour = hasLessonHour,
                        allDay = allDay,
                        fridaySync = oms.equals("Friday Sync", ignoreCase = true),
                    ),
                )
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not parse cached lessons", e)
        }
        return out
    }

    fun parseMagisterDate(dateStr: String): Long? {
        if (dateStr.isBlank()) return null
        try {
            var s = dateStr.replace(Regex("\\.\\d+"), "")
            s = s.replace("Z", "+0000")
            val colonIdx = s.lastIndexOf(":")
            if (colonIdx > s.length - 4 && (s.contains("+") || s.contains("-")) && s.indexOf('T') > -1) {
                s = s.substring(0, colonIdx) + s.substring(colonIdx + 1)
            }
            val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssZ", Locale.US)
            return format.parse(s)?.time
        } catch (e: Exception) {
            try {
                val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US)
                return format.parse(dateStr)?.time
            } catch (ex: Exception) {
                return null
            }
        }
    }

    // ── State application ────────────────────────────────────────────────

    private fun applyOn(context: Context, prefs: JSONObject, blockStartMs: Long) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            applyOnRule(context, prefs, blockStartMs)
            return
        }
        if (!NotificationHelper.hasDndAccess(context)) return
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        try {
            val current = nm.currentInterruptionFilter
            if (current == NotificationManager.INTERRUPTION_FILTER_ALL) {
                nm.setInterruptionFilter(NotificationManager.INTERRUPTION_FILTER_PRIORITY)
                SyncPrefs.merge(context, JSONObject().put(KEY_ACTIVE_LEGACY, true))
            } else if (current == NotificationManager.INTERRUPTION_FILTER_PRIORITY) {
                // Already DND: only keep ownership if Friday turned it on.
                if (!prefs.optBoolean(KEY_ACTIVE_LEGACY, false)) {
                    Log.d(TAG, "DND already on by user — not claiming ownership")
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not enable DND (legacy)", e)
        }
    }

    private fun applyOff(context: Context, prefs: JSONObject) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            applyOffRule(context, prefs)
            return
        }
        if (!prefs.optBoolean(KEY_ACTIVE_LEGACY, false)) return
        if (!NotificationHelper.hasDndAccess(context)) return
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        try {
            if (nm.currentInterruptionFilter == NotificationManager.INTERRUPTION_FILTER_PRIORITY) {
                nm.setInterruptionFilter(NotificationManager.INTERRUPTION_FILTER_ALL)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not disable DND (legacy)", e)
        } finally {
            SyncPrefs.merge(context, JSONObject().put(KEY_ACTIVE_LEGACY, false))
        }
    }

    private fun applyOnRule(context: Context, prefs: JSONObject, blockStartMs: Long) {
        if (!NotificationHelper.hasDndAccess(context)) {
            Log.w(TAG, "DND access not granted — cannot enable rule")
            return
        }
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        try {
            val (id, rule) = ensureRule(context, nm, prefs) ?: return
            if (!rule.isEnabled) {
                val disabledFor = prefs.optLong(KEY_USER_DISABLED_BLOCK, 0L)
                val activeStart = prefs.optLong(KEY_ACTIVE_BLOCK_START, 0L)
                if (disabledFor == blockStartMs || activeStart == blockStartMs) {
                    // The user switched our rule off during this block: leave it
                    // off until the next block.
                    if (disabledFor != blockStartMs) {
                        SyncPrefs.merge(
                            context,
                            JSONObject().put(KEY_USER_DISABLED_BLOCK, blockStartMs),
                        )
                    }
                    return
                }
                rule.setEnabled(true)
                nm.updateAutomaticZenRule(id, rule)
            }
            setRuleState(nm, id, true)
            val patch = JSONObject().put(KEY_ACTIVE_BLOCK_START, blockStartMs)
            if (prefs.optLong(KEY_ACTIVE_BLOCK_START, 0L) != blockStartMs) {
                patch.put(KEY_USER_DISABLED_BLOCK, 0L)
            }
            SyncPrefs.merge(context, patch)
        } catch (e: Exception) {
            Log.w(TAG, "Could not activate DND rule", e)
        }
    }

    private fun applyOffRule(context: Context, prefs: JSONObject) {
        if (!NotificationHelper.hasDndAccess(context)) return
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        try {
            val id = findRuleId(context, nm, prefs) ?: return
            setRuleState(nm, id, false)
        } catch (e: Exception) {
            Log.w(TAG, "Could not deactivate DND rule", e)
        }
    }

    private fun turnOff(context: Context, prefs: JSONObject) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            applyOffRule(context, prefs)
            SyncPrefs.merge(
                context,
                JSONObject()
                    .put(KEY_ACTIVE_BLOCK_START, 0L)
                    .put(KEY_USER_DISABLED_BLOCK, 0L),
            )
        } else {
            applyOff(context, prefs)
        }
    }

    private fun ensureRule(
        context: Context,
        nm: NotificationManager,
        prefs: JSONObject,
    ): Pair<String, AutomaticZenRule>? {
        val rules = nm.automaticZenRules
        val storedId = prefs.optString(KEY_RULE_ID, "")
        rules[storedId]?.let { return storedId to it }
        val byName = rules.entries.firstOrNull { it.value.name == RULE_NAME }
        if (byName != null) {
            SyncPrefs.merge(context, JSONObject().put(KEY_RULE_ID, byName.key))
            return byName.key to byName.value
        }
        val config = ComponentName(context.packageName, DndRuleActivity::class.java.name)
        val rule = AutomaticZenRule(
            RULE_NAME,
            null,
            config,
            Uri.parse(RULE_CONDITION),
            null,
            NotificationManager.INTERRUPTION_FILTER_PRIORITY,
            true,
        )
        val id = nm.addAutomaticZenRule(rule)
        if (id.isNullOrEmpty()) return null
        SyncPrefs.merge(context, JSONObject().put(KEY_RULE_ID, id))
        val created = nm.automaticZenRules[id] ?: rule
        return id to created
    }

    private fun findRuleId(
        context: Context,
        nm: NotificationManager,
        prefs: JSONObject,
    ): String? {
        val rules = nm.automaticZenRules
        val storedId = prefs.optString(KEY_RULE_ID, "")
        if (rules.containsKey(storedId)) return storedId
        val byName = rules.entries.firstOrNull { it.value.name == RULE_NAME }
        if (byName != null) {
            SyncPrefs.merge(context, JSONObject().put(KEY_RULE_ID, byName.key))
            return byName.key
        }
        return null
    }

    private fun setRuleState(nm: NotificationManager, id: String, enabled: Boolean) {
        val condition = Condition(
            Uri.parse(RULE_CONDITION),
            RULE_NAME,
            if (enabled) Condition.STATE_TRUE else Condition.STATE_FALSE,
        )
        nm.setAutomaticZenRuleState(id, condition)
    }

    private fun writeStatus(context: Context, active: Boolean, nextOnAt: Long, nextChangeAt: Long) {
        SyncPrefs.merge(
            context,
            JSONObject()
                .put(KEY_CURRENTLY_ACTIVE, active)
                .put(KEY_NEXT_ON_AT, nextOnAt)
                .put(KEY_NEXT_CHANGE_AT, nextChangeAt),
        )
    }

    // ── Alarm ────────────────────────────────────────────────────────────

    private fun scheduleAlarm(context: Context, triggerAtMs: Long?) {
        val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val pi = pendingIntent(context, PendingIntent.FLAG_UPDATE_CURRENT) ?: return
        if (triggerAtMs == null || triggerAtMs <= System.currentTimeMillis()) {
            alarmManager.cancel(pi)
            pi.cancel()
            return
        }
        val canExact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
            alarmManager.canScheduleExactAlarms()
        if (canExact) {
            try {
                alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi)
            } catch (e: SecurityException) {
                Log.w(TAG, "Exact DND alarm denied, falling back to inexact", e)
                alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi)
            }
        } else {
            alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi)
        }
    }

    private fun cancelReconcileAlarm(context: Context) {
        val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val pi = pendingIntent(context, PendingIntent.FLAG_NO_CREATE) ?: return
        alarmManager.cancel(pi)
        pi.cancel()
    }

    /** Cancel alarms armed by older builds (ON/OFF/SAFETY per block). */
    private fun cancelLegacyAlarms(context: Context) {
        val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        for (code in LEGACY_REQUEST_CODE_BASE until LEGACY_REQUEST_CODE_BASE + LEGACY_REQUEST_CODE_COUNT) {
            for (action in listOf(
                "com.joris.friday.DND_ON",
                "com.joris.friday.DND_OFF",
                "com.joris.friday.DND_SAFETY_OFF",
            )) {
                val intent = Intent(context, DndReceiver::class.java).apply { this.action = action }
                val pi = PendingIntent.getBroadcast(
                    context,
                    code,
                    intent,
                    PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
                )
                if (pi != null) {
                    alarmManager.cancel(pi)
                    pi.cancel()
                }
            }
        }
    }

    private fun pendingIntent(context: Context, flags: Int): PendingIntent? {
        val intent = Intent(context, DndReceiver::class.java).apply {
            action = ACTION_DND_RECONCILE
        }
        return PendingIntent.getBroadcast(
            context,
            REQUEST_CODE,
            intent,
            flags or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun formatTime(ms: Long): String =
        SimpleDateFormat("HH:mm", Locale.getDefault()).format(java.util.Date(ms))
}
