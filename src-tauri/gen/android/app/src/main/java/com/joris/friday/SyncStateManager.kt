package com.joris.friday

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

// ── Cross-process settings (E1e) ────────────────────────────────────────────
//
// The UI process and the :sync process (WorkManager) both read background-sync
// settings. SharedPreferences is cached per process (MODE_PRIVATE), so a value
// written in the UI process is not reliably visible in :sync — that mismatch is
// exactly how the sync worker kept a stale notification toggle / night-sleep
// window. `notification_prefs.json` in filesDir is the single source now: every
// read goes to disk, every write is a merge + atomic rename. SharedPreferences
// is still written as a mirror for older builds / diagnostics, never read by
// the sync path.

/**
 * Pure encoding rules for [SyncPrefs]. Deliberately free of Android/org.json
 * types so the merge and night-sleep window logic is unit-testable on the JVM.
 */
internal object SyncPrefsCodec {
    /** Merge `patch` over `current` (null values never erase a key) and stamp `updatedAt`. */
    fun merge(
        current: Map<String, Any?>,
        patch: Map<String, Any?>,
        nowMs: Long,
    ): Map<String, Any?> {
        val merged = LinkedHashMap<String, Any?>(current.size + patch.size + 1)
        merged.putAll(current)
        for ((key, value) in patch) {
            if (value == null) continue
            merged[key] = value
        }
        merged["updatedAt"] = nowMs
        return merged
    }

    /** True when `hourOfDay` falls inside the configured night-sleep window. */
    fun isNightSleepActive(
        enabled: Boolean,
        startHour: Int,
        endHour: Int,
        hourOfDay: Int,
    ): Boolean {
        if (!enabled) return false
        val start = startHour.coerceIn(0, 23)
        val end = endHour.coerceIn(0, 23)
        return if (start <= end) {
            hourOfDay >= start && hourOfDay < end
        } else {
            hourOfDay >= start || hourOfDay < end
        }
    }

    /** Per-type notification toggle, read from a decoded prefs map. */
    fun isNotificationEnabled(prefs: Map<String, Any?>, type: String): Boolean =
        when (type) {
            "messages" -> prefs["notifyMessages"] as? Boolean ?: true
            "grades" -> prefs["notifyGrades"] as? Boolean ?: true
            "deadlines" -> prefs["notifyDeadlines"] as? Boolean ?: true
            "calendar" -> prefs["notifyCalendar"] as? Boolean ?: true
            "autoDnd" -> prefs["notifyAutoDnd"] as? Boolean ?: false
            else -> true
        }
}

/**
 * Fresh, merged view of `notification_prefs.json` (E1e). No in-memory cache:
 * the :sync process must see a toggle written by the UI process immediately.
 */
internal object SyncPrefs {
    const val FILE_NAME = "notification_prefs.json"
    private const val LEGACY_PREFS = "friday_prefs"
    private const val TAG = "FridaySyncPrefs"

    /** Seed keys copied once from the legacy SharedPreferences file. */
    private val SEED_BOOLEAN_KEYS = listOf(
        "notifyMessages" to true,
        "notifyGrades" to true,
        "notifyDeadlines" to true,
        "notifyCalendar" to true,
        "notifyAutoDnd" to false,
        "disableAllNotifications" to false,
        "disableSyncAtNight" to false,
        "syncPausedStorage" to false,
    )

    /**
     * Read the JSON file fresh. When the file does not exist yet it is seeded
     * once from `friday_prefs`; from then on the JSON wins (E1e). A file written
     * by an older build only has the five notify booleans, so keys that are
     * still missing are filled from the legacy prefs once — existing JSON
     * values always win.
     */
    @Synchronized
    fun read(context: Context): JSONObject {
        val file = File(context.filesDir, FILE_NAME)
        if (file.exists()) {
            val json = try {
                JSONObject(file.readText())
            } catch (e: Exception) {
                // Corrupt file: keep it (don't clobber evidence) and fall back to
                // the legacy values in memory. The next write repairs the file.
                Log.w(TAG, "$FILE_NAME is unreadable, using legacy values", e)
                return seedFromLegacyPrefs(context)
            }
            if (fillMissingFromLegacy(context, json)) {
                writeJsonAtomically(file, json.toString())
            }
            return json
        }
        val seed = seedFromLegacyPrefs(context)
        writeJsonAtomically(file, seed.toString())
        return seed
    }

    /** Add legacy values for seed keys the JSON does not have. Returns true when it added any. */
    private fun fillMissingFromLegacy(context: Context, json: JSONObject): Boolean {
        val legacy = seedFromLegacyPrefs(context)
        var changed = false
        val keys = legacy.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (json.has(key)) continue
            json.put(key, legacy.get(key))
            changed = true
        }
        return changed
    }

    /** Merge a patch into the JSON file (read → merge → fsync → rename). */
    @Synchronized
    fun merge(context: Context, patch: JSONObject): JSONObject {
        val file = File(context.filesDir, FILE_NAME)
        val mergedMap = SyncPrefsCodec.merge(
            read(context).toPlainMap(),
            patch.toPlainMap(),
            System.currentTimeMillis(),
        )
        val merged = JSONObject()
        for ((key, value) in mergedMap) {
            if (value != null) merged.put(key, value)
        }
        writeJsonAtomically(file, merged.toString())
        return merged
    }

    fun boolean(context: Context, key: String, default: Boolean): Boolean =
        read(context).optBoolean(key, default)

    fun long(context: Context, key: String, default: Long): Long =
        read(context).optLong(key, default)

    fun int(context: Context, key: String, default: Int): Int =
        read(context).optInt(key, default)

    fun isNightSleepActive(context: Context, hourOfDay: Int): Boolean {
        val prefs = read(context)
        return SyncPrefsCodec.isNightSleepActive(
            prefs.optBoolean("disableSyncAtNight", false),
            prefs.optInt("disableSyncAtNightStart", 22),
            prefs.optInt("disableSyncAtNightEnd", 7),
            hourOfDay,
        )
    }

    /** Mirror a value into the legacy SharedPreferences file (for old builds). */
    fun mirror(context: Context, key: String, value: Any) {
        val editor = context.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE).edit()
        when (value) {
            is Boolean -> editor.putBoolean(key, value)
            is Int -> editor.putInt(key, value)
            is Long -> editor.putLong(key, value)
            else -> return
        }
        editor.apply()
    }

    private fun seedFromLegacyPrefs(context: Context): JSONObject {
        val prefs = context.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE)
        return JSONObject().apply {
            for ((key, default) in SEED_BOOLEAN_KEYS) {
                put(key, prefs.getBoolean(key, default))
            }
            put("disableSyncAtNightStart", prefs.getInt("disableSyncAtNightStart", 22))
            put("disableSyncAtNightEnd", prefs.getInt("disableSyncAtNightEnd", 7))
            put("syncIntervalMinutes", prefs.getLong("sync_interval_minutes", 15L))
            put("syncAlarmScheduledAt", prefs.getLong("sync_alarm_scheduled_at", 0L))
            put("relevanceThreshold", prefs.getInt("relevance_threshold", 30))
            put("updatedAt", System.currentTimeMillis())
        }
    }
}

/** Shared, merge-on-write store for `sync_health.json` (E1f). */
internal object SyncHealthStore {
    const val FILE_NAME = "sync_health.json"
    private const val TAG = "FridaySyncHealth"

    @Synchronized
    fun read(context: Context): JSONObject {
        val file = File(context.filesDir, FILE_NAME)
        if (!file.exists()) return JSONObject()
        return try {
            JSONObject(file.readText())
        } catch (e: Exception) {
            Log.w(TAG, "$FILE_NAME is unreadable, starting fresh", e)
            JSONObject()
        }
    }

    @Synchronized
    fun update(context: Context, block: (JSONObject) -> Unit): JSONObject {
        val file = File(context.filesDir, FILE_NAME)
        val state = read(context)
        block(state)
        writeJsonAtomically(file, state.toString())
        return state
    }

    /** Record that a sync attempt is starting (does not touch the failure streak). */
    fun markAttempt(context: Context) {
        update(context) { it.put("lastAttemptAt", System.currentTimeMillis()) }
    }

    /** A real sync succeeded: reset the streak and clear the failure text. */
    fun markSuccess(context: Context) {
        update(context) {
            it.put("lastSuccessAt", System.currentTimeMillis())
            it.put("lastAttemptAt", System.currentTimeMillis())
            it.put("consecutiveFailures", 0)
            it.put("lastError", JSONObject.NULL)
        }
    }

    /** Record a failed attempt and return the new consecutive-failure count. */
    fun markFailure(context: Context, code: String): Int {
        var failures = 0
        update(context) {
            failures = it.optInt("consecutiveFailures", 0) + 1
            it.put("consecutiveFailures", failures)
            it.put("lastError", code)
            it.put("lastAttemptAt", System.currentTimeMillis())
        }
        return failures
    }

    fun lastNotifyAt(context: Context): Long = read(context).optLong("lastNotifyAt", 0L)

    fun markNotified(context: Context) {
        update(context) { it.put("lastNotifyAt", System.currentTimeMillis()) }
    }
}

/** Decode a JSON object into a flat map; `JSONObject.NULL` becomes `null`. */
private fun JSONObject.toPlainMap(): Map<String, Any?> {
    val map = LinkedHashMap<String, Any?>()
    val keys = keys()
    while (keys.hasNext()) {
        val key = keys.next()
        val value = opt(key)
        map[key] = if (value == JSONObject.NULL) null else value
    }
    return map
}

/**
 * Write via a PID/thread-unique temp file + atomic rename so a concurrent
 * reader in the other process never sees a torn write. The unique suffix
 * prevents two processes writing the same target from sharing one temp file.
 * Write failures are logged, never thrown: callers are background receivers
 * where a thrown IOException would only kill the process.
 */
internal fun writeJsonAtomically(file: File, content: String) {
    val tmp = File(
        file.parentFile,
        "${file.name}.${android.os.Process.myPid()}.${Thread.currentThread().id}.tmp",
    )
    try {
        FileOutputStream(tmp).use { out ->
            out.write(content.toByteArray())
            out.fd.sync()
        }
        if (!tmp.renameTo(file)) {
            // Fallback if rename fails for any reason (should not happen on the same dir)
            file.writeText(content)
        }
    } catch (e: Exception) {
        Log.e("FridaySyncPrefs", "Could not write ${file.name}", e)
    } finally {
        if (tmp.exists()) tmp.delete()
    }
}

/**
 * Manages sync state to detect changes between sync runs.
 * Stores the last known state of messages, grades, and assignments.
 */
object SyncStateManager {
    
    private const val STATE_FILE = "sync_state.json"
    /** Legacy separate deadline file; migrated into sync_state.json on first read. */
    private const val NOTIFIED_DEADLINES_FILE = "notified_deadlines.json"
    /** State schema version. 2 adds grade identity fallback keys + missingGrades. */
    private const val STATE_VERSION = 2
    
    private var cachedState: JSONObject? = null
    
    data class SyncChanges(
        val newMessages: List<MessageInfo>,
        val newGrades: List<GradeInfo>,
        val upcomingDeadlines: List<DeadlineInfo>,
        val calendarChanges: List<CalendarChangeInfo>,
        val relevanceScore: Int = 50, // default medium relevance
        /** Detailed agenda changes (see CalendarChanges) for the popup. */
        val calendarChangeEntries: JSONArray = JSONArray(),
        /** Next baseline; saved by commitChanges() after notifications are posted. */
        val newState: JSONObject = JSONObject(),
    )
    
    data class MessageInfo(
        val id: Long,
        val subject: String,
        val senderName: String,
        val timestamp: String
    )
    
    data class GradeInfo(
        val id: Long,
        val key: String,
        val description: String,
        val grade: String,
        val courseName: String
    )
    
    data class DeadlineInfo(
        val id: Long,
        val title: String,
        val deadline: String
    )
    
    data class CalendarChangeInfo(
        val id: Long,
        val title: String,
        val startTime: String
    )
    
    /**
     * Load the previous sync state from file
     */
    @Synchronized
    fun loadState(context: Context): JSONObject? {
        cachedState?.let { return it }
        
        val file = File(context.filesDir, STATE_FILE)
        if (!file.exists()) return null
        
        return try {
            val content = file.readText()
            val state = JSONObject(content)
            cachedState = state
            state
        } catch (e: Exception) {
            e.printStackTrace()
            null
        }
    }
    
    /**
     * Save the current sync state to file
     */
    @Synchronized
    fun saveState(context: Context, state: JSONObject) {
        try {
            val file = File(context.filesDir, STATE_FILE)
            writeJsonAtomically(file, state.toString())
            cachedState = state
        } catch (e: Exception) {
            e.printStackTrace()
        }
    }

    // ── State helpers ─────────────────────────────────────────────────────────

    private fun jsonMap(json: JSONObject?): Map<String, Long> {
        val out = LinkedHashMap<String, Long>()
        if (json == null) return out
        val keys = json.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val ts = json.optLong(key, 0L)
            if (ts > 0L) out[key] = ts
        }
        return out
    }

    private fun mapToJson(map: Map<String, Long>): JSONObject {
        val out = JSONObject()
        for ((key, value) in map) out.put(key, value)
        return out
    }

    private fun loadLegacyNotifiedDeadlines(context: Context): JSONObject {
        return try {
            val file = File(context.filesDir, NOTIFIED_DEADLINES_FILE)
            if (file.exists()) JSONObject(file.readText()) else JSONObject()
        } catch (e: Exception) {
            JSONObject()
        }
    }

    /** Grades in state are identity keys (strings) since version 2; accept v1 raw objects too. */
    private fun gradeKeysFromState(grades: JSONArray?): List<String> {
        if (grades == null) return emptyList()
        val out = LinkedHashSet<String>()
        for (i in 0 until grades.length()) {
            when (val item = grades.opt(i)) {
                is String -> if (item.isNotEmpty()) out.add(item)
                is JSONObject -> out.add(gradeKeyFor(item))
            }
        }
        return out.toList()
    }

    private fun gradeKeyFor(grade: JSONObject): String = NotifyCore.gradeKeyFromJson(grade)

    // ── detectChanges ─────────────────────────────────────────────────────────

    /**
     * Detect changes between current data and previous state. Does NOT persist
     * the new baseline: the caller posts notifications and then calls
     * commitChanges() so a failed post never loses a change as "seen".
     */
    @Synchronized
    fun detectChanges(
        context: Context,
        currentMessages: JSONArray?,
        currentGrades: JSONArray?,
        currentAssignments: JSONArray?,
        currentCalendar: JSONArray?
    ): SyncChanges {
        val previousState = loadState(context) ?: JSONObject()
        val hasPreviousState = previousState.length() > 0
        val previousVersion = previousState.optInt("version", 1)
        // Version bump seeds one baseline silently so existing grades without
        // CijferId don't all show up as "new" after the upgrade.
        val seedSilently = hasPreviousState && previousVersion < STATE_VERSION
        val now = System.currentTimeMillis()

        val prevMessages = previousState.optJSONArray("messages")
        val prevGrades = previousState.optJSONArray("grades")
        val prevAssignments = previousState.optJSONArray("assignments")
        val prevCalendar = previousState.optJSONArray("calendar")

        Log.d("SyncStateManager", "detectChanges: hasPreviousState=$hasPreviousState version=$previousVersion currentMessages=${currentMessages?.length() ?: "failed"}")

        // A null section means that fetch failed (rate-limited / network).
        val newMessages = if (currentMessages == null) emptyList() else detectNewMessages(prevMessages, currentMessages)

        val prevGradeKeys = gradeKeysFromState(prevGrades)
        val currentGradeKeys = if (currentGrades == null) emptyList() else {
            (0 until currentGrades.length()).mapNotNull { i ->
                currentGrades.optJSONObject(i)?.let { gradeKeyFor(it) }
            }.distinct()
        }
        val previousMissing = jsonMap(previousState.optJSONObject("missingGrades"))
        val validMissing = NotifyCore.pruneMissingGrades(previousMissing, now)
        var nextMissing: Map<String, Long> = emptyMap()
        var newGrades: List<GradeInfo> = emptyList()
        if (currentGrades != null) {
            nextMissing = NotifyCore.reconcileMissingGrades(prevGradeKeys, validMissing, currentGradeKeys, now)
            if (prevGrades != null) {
                val newKeys = NotifyCore.detectNewGradeKeys(prevGradeKeys, validMissing, currentGradeKeys)
                if (newKeys.isNotEmpty()) {
                    val byKey = HashMap<String, GradeInfo>()
                    for (i in 0 until currentGrades.length()) {
                        val grade = currentGrades.optJSONObject(i) ?: continue
                        val key = gradeKeyFor(grade)
                        if (key in newKeys && key !in byKey) {
                            val id = grade.optLong("CijferId", 0L)
                            byKey[key] = GradeInfo(
                                id = id,
                                key = key,
                                description = grade.optJSONObject("CijferKolom")?.optString("KolomOmschrijving") ?: grade.optString("omschrijving", ""),
                                grade = grade.optString("CijferStr", ""),
                                courseName = extractCourseName(grade),
                            )
                        }
                    }
                    newGrades = newKeys.mapNotNull { byKey[it] }
                }
            }
        }

        val legacyNotified = if (previousState.has("notifiedDeadlines")) {
            JSONObject()
        } else {
            loadLegacyNotifiedDeadlines(context)
        }
        val prevNotifiedJson = previousState.optJSONObject("notifiedDeadlines") ?: legacyNotified
        val notifiedPruned = NotifyCore.pruneNotifiedDeadlines(jsonMap(prevNotifiedJson), now)

        val upcomingDeadlines = if (currentAssignments == null) emptyList() else {
            detectAssignmentChanges(prevAssignments, currentAssignments, notifiedPruned, now)
        }

        val calendarChangeEntries = detectCalendarChanges(
            prevCalendar,
            currentCalendar,
            previousState.optLong("calendarSyncedAt", 0L)
        )
        val calendarChanges = (0 until calendarChangeEntries.length()).mapNotNull { i ->
            calendarChangeEntries.optJSONObject(i)?.let { c ->
                CalendarChangeInfo(
                    id = c.optLong("id"),
                    title = c.optString("title", ""),
                    startTime = c.optString("start", "")
                )
            }
        }

        val finalMessages = if (seedSilently) emptyList() else newMessages
        val finalGrades = if (seedSilently) emptyList() else newGrades
        val finalDeadlines = if (seedSilently) emptyList() else upcomingDeadlines
        val finalCalendarEntries = if (seedSilently) JSONArray() else calendarChangeEntries
        val finalCalendarChanges = if (seedSilently) emptyList() else calendarChanges

        val relevanceScore = calculateOverallRelevanceScore(
            finalMessages.size,
            finalGrades.size,
            finalDeadlines.size,
            finalCalendarChanges.size
        )

        // Build next baseline. Start from previous state so failed sections keep
        // their old baseline; successful sections are overwritten.
        val newState = JSONObject().apply {
            val prevKeys = previousState.keys()
            while (prevKeys.hasNext()) {
                val key = prevKeys.next()
                try {
                    put(key, previousState.get(key))
                } catch (e: Exception) {
                    Log.w("SyncStateManager", "detectChanges: could not copy '$key' from previous state", e)
                }
            }
            put("version", STATE_VERSION)
            if (currentMessages != null) put("messages", currentMessages)
            if (currentGrades != null) {
                put("grades", JSONArray(currentGradeKeys))
                if (nextMissing.isNotEmpty()) put("missingGrades", mapToJson(nextMissing)) else remove("missingGrades")
            } else if (prevGrades != null) {
                // Never keep raw grade values from a v1 state (hidden values
                // must not live in state); keep only identity keys.
                put("grades", JSONArray(prevGradeKeys))
            }
            if (currentAssignments != null) put("assignments", currentAssignments)
            if (currentCalendar != null) {
                put("calendar", currentCalendar)
                // When this baseline was fetched: it defines which days it covers,
                // and can be older than "lastSync" if a calendar fetch failed.
                put("calendarSyncedAt", now)
            }
            put("notifiedDeadlines", mapToJson(notifiedPruned))
            put("lastSync", now)
        }

        return SyncChanges(
            newMessages = finalMessages,
            newGrades = finalGrades,
            upcomingDeadlines = finalDeadlines,
            calendarChanges = finalCalendarChanges,
            relevanceScore = relevanceScore,
            calendarChangeEntries = finalCalendarEntries,
            newState = newState,
        )
    }

    /** Save the baseline after notifications were posted; record only shown deadlines. */
    @Synchronized
    fun commitChanges(context: Context, newState: JSONObject, shownDeadlineIds: Collection<Long>) {
        if (shownDeadlineIds.isNotEmpty()) {
            val notified = newState.optJSONObject("notifiedDeadlines") ?: JSONObject()
            val now = System.currentTimeMillis()
            for (id in shownDeadlineIds) {
                if (id > 0L) notified.put(id.toString(), now)
            }
            newState.put("notifiedDeadlines", notified)
        }
        saveState(context, newState)
    }
    
    private fun detectNewMessages(previous: JSONArray?, current: JSONArray): List<MessageInfo> {
        if (current.length() == 0) return emptyList()
        if (previous == null) {
            Log.d("SyncStateManager", "detectNewMessages: first sync, no previous state - skipping notifications")
            return emptyList()
        }
        val previousIds = mutableSetOf<Long>()
        for (i in 0 until previous.length()) {
            previous.getJSONObject(i).optLong("id").takeIf { id -> id > 0 }?.let { id -> previousIds.add(id) }
        }
        val newMessages = mutableListOf<MessageInfo>()
        for (i in 0 until current.length()) {
            val msg = current.getJSONObject(i)
            val id = msg.optLong("id")
            if (id > 0 && id !in previousIds) {
                newMessages.add(MessageInfo(
                    id = id,
                    subject = msg.optString("onderwerp", ""),
                    senderName = extractSenderName(msg),
                    timestamp = msg.optString("verzondenOp", msg.optString("datum", ""))
                ))
            }
        }
        return newMessages
    }
    
    private fun extractSenderName(message: JSONObject): String {
        val van = message.optJSONObject("van")
        if (van != null) {
            return van.optString("achternaam", "").let { lastName ->
                val firstName = van.optString("voornaam", "")
                if (lastName.isNotEmpty()) {
                    if (firstName.isNotEmpty()) "$firstName $lastName" else lastName
                } else {
                    van.optString("naam", "Onbekend")
                }
            }
        }
        val afzender = message.optJSONObject("afzender")
        if (afzender != null) {
            return afzender.optString("naam", "Onbekend")
        }
        return message.optString("afzenderNaam", "Onbekend")
    }
    
    private fun extractCourseName(grade: JSONObject): String {
        val vak = grade.optJSONObject("Vak")
        if (vak != null) {
            return vak.optString("Omschrijving", vak.optString("Afkorting", ""))
        }
        return grade.optString("vakNaam", "")
    }
    
    /**
     * Detect assignment changes.
     *
     * Two cases produce notifications:
     *  1. A truly *new* assignment ID (not seen before) → fire once.
     *  2. An existing assignment whose deadline is within the next 24 h
     *     AND we have not already sent a deadline notification for it.
     *     The notification is remembered in notified_deadlines.json for 7 days
     *     so it won't re-fire on every subsequent sync.
     */
    private fun detectAssignmentChanges(
        previous: JSONArray?,
        current: JSONArray,
        notified: Map<String, Long>,
        now: Long,
    ): List<DeadlineInfo> {
        if (current.length() == 0) return emptyList()
        if (previous == null) return emptyList()

        val changes = mutableListOf<DeadlineInfo>()
        val oneDayMs = 24 * 60 * 60 * 1000L
        val previousIds = mutableSetOf<Long>()
        for (i in 0 until previous.length()) {
            previous.getJSONObject(i).optLong("Id").takeIf { id -> id > 0 }?.let { id -> previousIds.add(id) }
        }

        for (i in 0 until current.length()) {
            val assignment = current.getJSONObject(i)
            val id = assignment.optLong("Id")
            val deadline = assignment.optString("InleverenVoor", "")

            // 1. Detect NEW assignments (never seen before)
            if (id > 0 && id !in previousIds) {
                changes.add(DeadlineInfo(
                    id = id,
                    title = "Nieuwe opdracht: " + assignment.optString("Titel", "Opdracht"),
                    deadline = deadline
                ))
                continue // Don't add twice
            }

            // 2. Detect UPCOMING deadlines (within 24h) that we haven't notified about yet.
            if (id > 0 && deadline.isNotEmpty()) {
                try {
                    val deadlineMs = parseMagisterDate(deadline) ?: continue
                    if (deadlineMs > now && deadlineMs <= now + oneDayMs) {
                        val key = id.toString()
                        if (!notified.containsKey(key)) {
                            changes.add(DeadlineInfo(
                                id = id,
                                title = "Deadline nabij: " + assignment.optString("Titel", "Opdracht"),
                                deadline = deadline
                            ))
                        }
                    }
                } catch (e: Exception) {
                    // Skip malformed dates
                }
            }
        }
        return changes
    }
    
    /**
     * Agenda changes since the previous sync: cancelled, moved, other room or
     * teacher, new and removed appointments. The background sync only fetches
     * today and tomorrow, so only the days both syncs covered are compared —
     * otherwise every midnight the newly included day would look "new".
     */
    private fun detectCalendarChanges(
        previous: JSONArray?,
        current: JSONArray?,
        previousSyncMs: Long
    ): JSONArray {
        // First sync, failed fetch, or unknown previous window: no notification.
        if (previous == null || current == null || previousSyncMs <= 0L) return JSONArray()
        val now = System.currentTimeMillis()
        val prevWindow = CalendarChanges.DayWindow(
            CalendarChanges.amsterdamDay(previousSyncMs, 0),
            CalendarChanges.amsterdamDay(previousSyncMs, 1)
        )
        val curWindow = CalendarChanges.DayWindow(
            CalendarChanges.amsterdamDay(now, 0),
            CalendarChanges.amsterdamDay(now, 1)
        )
        return CalendarChanges.diff(
            previous,
            current,
            prevWindow.overlap(curWindow),
            CalendarChanges.utcIso(now)
        )
    }

    /**
     * Check if any lesson is currently active in the provided calendar data.
     * A lesson is active if now is between start and einde, and it's not cancelled.
     */
    fun isAnyLessonActive(currentCalendar: JSONArray): Boolean {
        val now = System.currentTimeMillis()
        
        for (i in 0 until currentCalendar.length()) {
            try {
                val event = currentCalendar.getJSONObject(i)
                val startTime = event.optString("Start", "")
                val endTime = event.optString("Einde", "")
                val status = event.optInt("Status", 0)
                
                // Check if it's a scheduled event (usually type 16, but we'll check status)
                // status 4 and 5 are cancelled.
                if (status == 4 || status == 5) continue
                
                if (startTime.isNotEmpty() && endTime.isNotEmpty()) {
                    val startMs = parseMagisterDate(startTime) ?: continue
                    val endMs = parseMagisterDate(endTime) ?: continue
                    
                    if (now in startMs..endMs) {
                        return true
                    }
                }
            } catch (e: Exception) {
                // Skip malformed dates or objects
            }
        }
        return false
    }

    /**
     * Calculate an overall relevance score based on the number of detected changes.
     * Higher counts yield higher scores, capped at 100.
     */
    private fun calculateOverallRelevanceScore(
        newMessagesCount: Int,
        newGradesCount: Int,
        upcomingDeadlinesCount: Int,
        calendarChangesCount: Int
    ): Int {
        var score = 0
        // Each new message adds 10 points (max 40)
        score += minOf(newMessagesCount * 10, 40)
        // Each new grade adds 15 points (max 60)
        score += minOf(newGradesCount * 15, 60)
        // Each upcoming deadline adds 20 points (max 80)
        score += minOf(upcomingDeadlinesCount * 20, 80)
        // Each calendar change adds 5 points (max 20)
        score += minOf(calendarChangesCount * 5, 20)
        // Cap at 100
        return minOf(score, 100)
    }

    private fun parseMagisterDate(dateStr: String): Long? {
        try {
            var s = dateStr.replace(Regex("\\.\\d+"), "")
            s = s.replace("Z", "+0000")
            val colonIdx = s.lastIndexOf(":")
            if (colonIdx > s.length - 4 && (s.contains("+") || s.contains("-")) && s.indexOf('T') > -1) {
                s = s.substring(0, colonIdx) + s.substring(colonIdx + 1)
            }
            val format = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssZ", java.util.Locale.US)
            return format.parse(s)?.time
        } catch (e: Exception) {
            try {
                val format = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", java.util.Locale.US)
                return format.parse(dateStr)?.time
            } catch (ex: Exception) {
                return null
            }
        }
    }
    
    /**
     * Clear the cached state (force full re-check on next sync)
     */
    @Synchronized
    fun clearState(context: Context) {
        cachedState = null
        File(context.filesDir, STATE_FILE).delete()
        File(context.filesDir, NOTIFIED_DEADLINES_FILE).delete()
    }
    
    /**
     * Check if notification type is enabled in preferences.
     * Reads `notification_prefs.json` fresh on every call (E1e): no cached
     * SharedPreferences and no "initialized" branch, because the :sync process
     * may have started before the user toggled a setting in the UI process.
     */
    fun isNotificationEnabled(context: Context, type: String): Boolean {
        try {
            return SyncPrefsCodec.isNotificationEnabled(
                SyncPrefs.read(context).toPlainMap(),
                type,
            )
        } catch (e: Exception) {
            Log.w("SyncStateManager", "Could not read notification prefs, using defaults", e)
            return type != "autoDnd"
        }
    }
    
    /**
     * Set notification preference (also called from frontend)
     */
    fun setNotificationEnabled(context: Context, type: String, enabled: Boolean) {
        val key = "notify${type.replaceFirstChar { it.uppercase() }}"
        SyncPrefs.merge(context, JSONObject().put(key, enabled))
        SyncPrefs.mirror(context, key, enabled)
        if (type == "autoDnd") DndController.reconcile(context)
    }
    
    /**
     * Write preferences from frontend to a file for Android to read.
     * Merges into the existing JSON so fields owned by other writers
     * (sync interval, night sleep, pause flag, ...) are preserved.
     */
    @JvmStatic
    fun writePreferencesFromFrontend(context: Context, prefs: JSONObject) {
        try {
            SyncPrefs.merge(context, prefs)
        } catch (e: Exception) {
            Log.e("SyncStateManager", "Failed to write notification_prefs.json", e)
        }
    }

    /**
     * Called from Rust JNI to sync notification preferences directly.
     * signature: (Landroid/content/Context;ZZZZZ)V
     */
    @JvmStatic
    fun syncPreferencesFromFrontend(
        context: Context,
        notifyMessages: Boolean,
        notifyGrades: Boolean,
        notifyDeadlines: Boolean,
        notifyCalendar: Boolean,
        notifyAutoDnd: Boolean
    ) {
        val patch = JSONObject().apply {
            put("notifyMessages", notifyMessages)
            put("notifyGrades", notifyGrades)
            put("notifyDeadlines", notifyDeadlines)
            put("notifyCalendar", notifyCalendar)
            put("notifyAutoDnd", notifyAutoDnd)
        }
        writePreferencesFromFrontend(context, patch)

        // Mirror into the legacy SharedPreferences file for older builds / getters.
        context.getSharedPreferences("friday_prefs", Context.MODE_PRIVATE)
            .edit()
            .putBoolean("notifyMessages", notifyMessages)
            .putBoolean("notifyGrades", notifyGrades)
            .putBoolean("notifyDeadlines", notifyDeadlines)
            .putBoolean("notifyCalendar", notifyCalendar)
            .putBoolean("notifyAutoDnd", notifyAutoDnd)
            .apply()
        DndController.reconcile(context)
    }
}
