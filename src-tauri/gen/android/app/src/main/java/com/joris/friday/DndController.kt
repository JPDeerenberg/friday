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
    private const val LEGACY_REQUEST_CODE_COUNT = 400
    private const val LEGACY_DND_PREFS = "friday_dnd_prefs"
    private const val LEGACY_FLAG = "dnd_set_by_friday"
    private const val KEY_LEGACY_PREFS_MIGRATED = "dndLegacyPrefsMigrated"

    @Volatile
    private var legacyAlarmsScanned = false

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
        var prefs = SyncPrefs.read(context)
        prefs = migrateLegacyPrefs(context, prefs)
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
        val active = if (current != null) {
            applyOn(context, prefs, current.startMs)
        } else {
            applyOff(context, prefs)
        }
        val nextChange = DndSchedule.nextChangeAt(blocks, now)
        val nextOn = DndSchedule.nextOnAt(blocks, now)
        cancelLegacyAlarms(context)
        scheduleAlarm(context, nextChange)
        writeStatus(context, active, nextOn ?: 0L, nextChange ?: 0L)
        Log.d(
            TAG,
            "reconcile: blocks=${blocks.size} active=$active nextChange=${nextChange?.let(::formatTime) ?: "-"}",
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
        val enabled = prefs.optBoolean("notifyAutoDnd", false)
        val active = deriveActive(context, prefs, enabled)
        return JSONObject()
            .put("enabled", enabled)
            .put("active", active)
            .put("nextOnAt", prefs.optLong(KEY_NEXT_ON_AT, 0L))
            .put("nextChangeAt", prefs.optLong(KEY_NEXT_CHANGE_AT, 0L))
            .put("leadMinutes", prefs.optInt(KEY_LEAD_MINUTES, DEFAULT_LEAD_MINUTES))
            .put("includeOtherEvents", prefs.optBoolean(KEY_INCLUDE_OTHER, false))
            .toString()
    }

    /** Report active only when Friday really controls DND right now. */
    private fun deriveActive(context: Context, prefs: JSONObject, enabled: Boolean): Boolean {
        if (!enabled) return false
        if (!NotificationHelper.hasDndAccess(context)) return false
        val stored = prefs.optBoolean(KEY_CURRENTLY_ACTIVE, false)
        if (!stored) return false
        return try {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val rules = nm.automaticZenRules
                val storedId = prefs.optString(KEY_RULE_ID, "")
                val rule = rules[storedId] ?: rules.values.firstOrNull { it.name == RULE_NAME }
                rule != null && rule.isEnabled
            } else {
                nm.currentInterruptionFilter == NotificationManager.INTERRUPTION_FILTER_PRIORITY
            }
        } catch (e: Exception) {
            false
        }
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

    fun parseMagisterDate(dateStr: String): Long? = NotifyCore.parseMagisterDate(dateStr)

    // ── State application ────────────────────────────────────────────────

    private fun applyOn(context: Context, prefs: JSONObject, blockStartMs: Long): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return applyOnRule(context, prefs, blockStartMs)
        }
        if (!NotificationHelper.hasDndAccess(context)) return false
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return try {
            val current = nm.currentInterruptionFilter
            if (current == NotificationManager.INTERRUPTION_FILTER_ALL) {
                nm.setInterruptionFilter(NotificationManager.INTERRUPTION_FILTER_PRIORITY)
                SyncPrefs.merge(context, JSONObject().put(KEY_ACTIVE_LEGACY, true))
                true
            } else if (current == NotificationManager.INTERRUPTION_FILTER_PRIORITY) {
                // Already DND: only keep ownership if Friday turned it on.
                val owned = prefs.optBoolean(KEY_ACTIVE_LEGACY, false)
                if (!owned) Log.d(TAG, "DND already on by user — not claiming ownership")
                owned
            } else {
                false
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not enable DND (legacy)", e)
            false
        }
    }

    private fun applyOff(context: Context, prefs: JSONObject): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            applyOffRule(context, prefs)
            return false
        }
        if (!prefs.optBoolean(KEY_ACTIVE_LEGACY, false)) return false
        if (!NotificationHelper.hasDndAccess(context)) return false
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
        return false
    }

    private fun applyOnRule(context: Context, prefs: JSONObject, blockStartMs: Long): Boolean {
        if (!NotificationHelper.hasDndAccess(context)) {
            Log.w(TAG, "DND access not granted — cannot enable rule")
            return false
        }
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return try {
            val (id, rule) = ensureRule(context, nm, prefs) ?: return false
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
                    return false
                }
                rule.setEnabled(true)
                if (!nm.updateAutomaticZenRule(id, rule)) return false
            }
            setRuleState(nm, id, true)
            val patch = JSONObject().put(KEY_ACTIVE_BLOCK_START, blockStartMs)
            if (prefs.optLong(KEY_ACTIVE_BLOCK_START, 0L) != blockStartMs) {
                patch.put(KEY_USER_DISABLED_BLOCK, 0L)
            }
            SyncPrefs.merge(context, patch)
            true
        } catch (e: Exception) {
            Log.w(TAG, "Could not activate DND rule", e)
            false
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
            if (NotificationHelper.hasDndAccess(context)) {
                try {
                    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    val id = findRuleId(context, nm, prefs)
                    if (id != null) nm.removeAutomaticZenRule(id)
                } catch (e: Exception) {
                    Log.w(TAG, "Could not remove DND rule", e)
                }
            }
            SyncPrefs.merge(
                context,
                JSONObject()
                    .put(KEY_RULE_ID, "")
                    .put(KEY_ACTIVE_BLOCK_START, 0L)
                    .put(KEY_USER_DISABLED_BLOCK, 0L)
                    .put(KEY_CURRENTLY_ACTIVE, false),
            )
        } else {
            applyOff(context, prefs)
        }
    }

    /**
     * Old builds stored DND ownership in SharedPreferences. Migrate that flag
     * once (API 24-28) into SyncPrefs, clear the old prefs, and never read them
     * again. If the old build had DND on, the caller's applyOff/turnOff can now
     * switch it off once.
     */
    private fun migrateLegacyPrefs(context: Context, prefs: JSONObject): JSONObject {
        if (prefs.optBoolean(KEY_LEGACY_PREFS_MIGRATED, false)) return prefs
        val patch = JSONObject().put(KEY_LEGACY_PREFS_MIGRATED, true)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            try {
                val old = context.getSharedPreferences(LEGACY_DND_PREFS, Context.MODE_PRIVATE)
                val oldOwned = old.getBoolean(LEGACY_FLAG, false)
                if (oldOwned && !prefs.optBoolean(KEY_ACTIVE_LEGACY, false)) {
                    patch.put(KEY_ACTIVE_LEGACY, true)
                }
                old.edit().clear().apply()
            } catch (e: Exception) {
                Log.w(TAG, "Could not migrate legacy DND preferences", e)
            }
        }
        return SyncPrefs.merge(context, patch)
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
        if (legacyAlarmsScanned) return
        legacyAlarmsScanned = true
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
