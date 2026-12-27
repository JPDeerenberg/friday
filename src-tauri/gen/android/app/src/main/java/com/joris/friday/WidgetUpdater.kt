package com.joris.friday

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Color
import android.os.Bundle
import android.util.Log
import android.widget.RemoteViews
import org.json.JSONObject
import java.io.File

/**
 * Renders the Friday widget snapshot into every placed widget.
 *
 * Data source: `snapshot.json` in `filesDir`, written by the TypeScript side
 * (`writeWidgetSnapshot` in `widget-snapshot-writer.ts`, via the Rust
 * `write_widget_snapshot` command; < 50 KB, whitelist-only fields). The
 * privacy invariant lives in that builder: unrevealed grades are absent from
 * the file, so this reader simply renders what is there.
 *
 * Per-widget customization: [WidgetConfigActivity] stores section/theme
 * choices per widget id in [PREFS_NAME]; [refreshWidget] applies them (plus a
 * size bucket from the widget's current options) on every repaint. Layouts:
 * small (2 lines), medium (default 4x2, 5 lines + shortcut chips), large
 * (9 lines + chips) — all share the same view ids.
 *
 * [refresh] never throws: it runs inside the sync path, and a widget hiccup
 * must not break notifications or DND scheduling. It is the ONLY widget
 * refresh trigger (see FridayWidgetProvider; updatePeriodMillis="0").
 */
object WidgetUpdater {

    private const val TAG = "FridayWidget"
    private const val SNAPSHOT_FILE = "snapshot.json"
    private const val REQUEST_CODE_OPEN = 7001
    private const val REQUEST_CODE_AGENDA = 7002
    private const val REQUEST_CODE_GRADES = 7003

    const val PREFS_NAME = "friday_widget_prefs"
    const val PREF_LESSONS = "lessons"
    const val PREF_HOMEWORK = "homework"
    const val PREF_TODOS = "todos"
    const val PREF_PLAN = "plan"
    const val PREF_XP = "xp"
    const val PREF_GRADES = "grades"
    const val PREF_LIGHT = "light"

    fun prefs(context: Context): SharedPreferences =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun key(widgetId: Int, name: String): String = "w${widgetId}_$name"

    private data class WidgetPrefs(
        val lessons: Boolean,
        val homework: Boolean,
        val todos: Boolean,
        val plan: Boolean,
        val xp: Boolean,
        val grades: Boolean,
        val light: Boolean,
    )

    private fun prefsFor(context: Context, widgetId: Int): WidgetPrefs {
        val p = prefs(context)
        fun flag(name: String, default: Boolean) = p.getBoolean(key(widgetId, name), default)
        return WidgetPrefs(
            lessons = flag(PREF_LESSONS, true),
            homework = flag(PREF_HOMEWORK, true),
            todos = flag(PREF_TODOS, true),
            plan = flag(PREF_PLAN, true),
            xp = flag(PREF_XP, true),
            grades = flag(PREF_GRADES, false),
            light = flag(PREF_LIGHT, false),
        )
    }

    fun refresh(context: Context) {
        try {
            val manager = AppWidgetManager.getInstance(context) ?: return
            val ids = manager.getAppWidgetIds(
                ComponentName(context, FridayWidgetProvider::class.java),
            )
            for (id in ids) refreshWidget(context, id)
        } catch (e: Throwable) {
            Log.w(TAG, "Widget refresh failed", e)
        }
    }

    fun refreshWidget(context: Context, widgetId: Int) {
        try {
            val manager = AppWidgetManager.getInstance(context) ?: return
            val prefs = prefsFor(context, widgetId)
            val options: Bundle = try {
                manager.getAppWidgetOptions(widgetId)
            } catch (e: Exception) {
                Bundle.EMPTY
            }
            val widthDp = options.getInt(
                AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 250,
            )
            val heightDp = options.getInt(
                AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 110,
            )
            val rows = ((heightDp + 30) / 70).coerceAtLeast(1)
            val (layout, maxLines) = when {
                rows >= 3 && widthDp >= 250 -> R.layout.widget_friday_large to 9
                widthDp < 200 || rows <= 1 -> R.layout.widget_friday_small to 2
                else -> R.layout.widget_friday to 5
            }

            val root = readSnapshot(context)
            val views = RemoteViews(context.packageName, layout)
            views.setTextViewText(R.id.widget_title, titleOf(root, prefs))
            views.setTextViewText(
                R.id.widget_lines,
                linesOf(root, prefs, maxLines).joinToString("\n"),
            )
            views.setOnClickPendingIntent(
                R.id.widget_root,
                openAppIntent(context, "calendar", REQUEST_CODE_OPEN),
            )
            views.setOnClickPendingIntent(
                R.id.widget_btn_agenda,
                openAppIntent(context, "calendar", REQUEST_CODE_AGENDA),
            )
            views.setOnClickPendingIntent(
                R.id.widget_btn_grades,
                openAppIntent(context, "grades", REQUEST_CODE_GRADES),
            )
            if (prefs.light) {
                views.setInt(
                    R.id.widget_root,
                    "setBackgroundResource",
                    R.drawable.widget_background_light,
                )
                views.setTextColor(R.id.widget_title, Color.parseColor("#1F1B2E"))
                views.setTextColor(R.id.widget_lines, Color.parseColor("#4A4458"))
            }
            manager.updateAppWidget(widgetId, views)
        } catch (e: Throwable) {
            Log.w(TAG, "Widget refresh failed for widget", e)
        }
    }

    private fun readSnapshot(context: Context): JSONObject? {
        val file = File(context.filesDir, SNAPSHOT_FILE)
        if (!file.canRead()) return null
        return try {
            JSONObject(file.readText())
        } catch (e: Exception) {
            Log.w(TAG, "Unreadable $SNAPSHOT_FILE, showing placeholder", e)
            null
        }
    }

    /**
     * Same tap pattern as notification taps (NotificationHelper/MainActivity):
     * an explicit MainActivity intent carrying `target_page`, consumed once by
     * `MainActivity.rememberNotificationTap`.
     */
    private fun openAppIntent(
        context: Context,
        page: String,
        requestCode: Int,
    ): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("target_page", page)
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun titleOf(root: JSONObject?, prefs: WidgetPrefs): String {
        if (!prefs.xp) return "Friday"
        val level = root?.optInt("level", -1) ?: -1
        if (level < 0) return "Friday"
        val xp = root?.optInt("xp", 0) ?: 0
        return if (xp > 0) "Friday · Level $level · $xp XP" else "Friday · Level $level"
    }

    private fun linesOf(root: JSONObject?, prefs: WidgetPrefs, maxLines: Int): List<String> {
        if (root == null) return listOf("Open Friday voor je rooster")

        val lines = mutableListOf<String>()
        if (prefs.lessons) {
            val lessons = root.optJSONArray("nextLessons")
            var shown = 0
            var i = 0
            while (lessons != null && i < lessons.length() && shown < 2) {
                val lesson = lessons.optJSONObject(i)
                i++
                if (lesson == null) continue
                val subject = lesson.optString("subject")
                val time = timeOf(lesson.optString("start"))
                val room = lesson.optString("room")
                val line = listOf(subject, time, room)
                    .filter { it.isNotBlank() }
                    .joinToString(" · ")
                if (line.isNotBlank()) {
                    lines.add(line)
                    shown++
                }
            }
        }
        if (prefs.plan) {
            firstObject(root, "todayTests")?.let { test ->
                val subject = test.optString("subject")
                if (subject.isNotBlank()) lines.add("Toets: $subject")
            }
        }
        if (prefs.homework) {
            addUpTo(root, "homeworkDue", 2) { lines.add("Huiswerk: $it") }
        }
        if (prefs.todos) {
            addUpTo(root, "todosDue", 2) { lines.add("Taken: $it") }
        }
        if (prefs.plan) {
            root.optJSONObject("nextPlanBlock")?.let { block ->
                val title = block.optString("title")
                val time = timeOf(block.optString("start"))
                val line = listOf(title, time)
                    .filter { it.isNotBlank() }
                    .joinToString(" · ")
                if (line.isNotBlank()) lines.add("Plan: $line")
            }
        }
        // Grades arrive pre-gated by the TS builder (global opt-in + opened
        // only); the per-widget toggle is a second gate. Render at most two.
        if (prefs.grades) {
            val grades = root.optJSONArray("grades")
            var shown = 0
            var i = 0
            while (grades != null && i < grades.length() && shown < 2) {
                val grade = grades.optJSONObject(i)
                i++
                if (grade == null) continue
                val subject = grade.optString("subject")
                val value = grade.optString("value")
                if (subject.isNotBlank() && value.isNotBlank()) {
                    lines.add("$subject: $value")
                    shown++
                }
            }
        }

        return if (lines.isEmpty()) {
            listOf("Open Friday voor je rooster")
        } else {
            lines.take(maxLines)
        }
    }

    private fun addUpTo(
        root: JSONObject,
        key: String,
        max: Int,
        emit: (String) -> Unit,
    ) {
        val array = root.optJSONArray(key) ?: return
        var shown = 0
        var i = 0
        while (i < array.length() && shown < max) {
            val item = array.optJSONObject(i)
            i++
            if (item == null) continue
            val title = item.optString("title")
            if (title.isNotBlank()) {
                emit(title)
                shown++
            }
        }
    }

    private fun firstObject(root: JSONObject, key: String): JSONObject? {
        val array = root.optJSONArray(key) ?: return null
        return if (array.length() > 0) array.optJSONObject(0) else null
    }

    /** "2026-11-09T11:00:00.000Z" -> "11:00"; anything else passes through. */
    private fun timeOf(iso: String): String {
        if (iso.isBlank()) return ""
        val afterT = iso.substringAfter("T", iso)
        return if (afterT.length >= 5) afterT.substring(0, 5) else afterT
    }
}
