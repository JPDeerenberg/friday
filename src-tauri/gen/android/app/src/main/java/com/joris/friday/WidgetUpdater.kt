package com.joris.friday

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.util.Log
import android.widget.RemoteViews
import org.json.JSONObject
import java.io.File

/**
 * Renders the Phase 8 widget snapshot into every placed Friday widget.
 *
 * Data source: `snapshot.json` in `filesDir`, written by the TypeScript side
 * (`buildWidgetSnapshot` in `src/lib/widget-snapshot.ts`, < 50 KB,
 * whitelist-only fields). The privacy invariant lives in that builder:
 * unrevealed grades are absent from the file, so this reader simply renders
 * what is there and never sees anything else.
 *
 * TODO(Phase 8 wiring): the TS/Rust side that writes `snapshot.json` (next to
 * the other app-data files) is not part of this change. Until it lands, the
 * file is absent, [refresh] paints the placeholder lines, and nothing else
 * changes. The file must be written to `context.filesDir` — the same
 * location this object reads — or this path adjusted deliberately.
 *
 * [refresh] never throws: it runs inside the sync path, and a widget hiccup
 * must not break notifications or DND scheduling. It is the ONLY widget
 * refresh trigger (see FridayWidgetProvider).
 */
object WidgetUpdater {

    private const val TAG = "FridayWidget"
    private const val SNAPSHOT_FILE = "snapshot.json"
    private const val REQUEST_CODE_OPEN = 7001
    private const val MAX_LINES = 6

    fun refresh(context: Context) {
        try {
            val manager = AppWidgetManager.getInstance(context) ?: return
            val ids = manager.getAppWidgetIds(
                ComponentName(context, FridayWidgetProvider::class.java),
            )
            if (ids.isEmpty()) return

            val root = readSnapshot(context)
            val title = titleOf(root)
            val lines = linesOf(root).joinToString("\n")
            val openIntent = openAppIntent(context)

            for (id in ids) {
                val views = RemoteViews(context.packageName, R.layout.widget_friday)
                views.setTextViewText(R.id.widget_title, title)
                views.setTextViewText(R.id.widget_lines, lines)
                views.setOnClickPendingIntent(R.id.widget_root, openIntent)
                manager.updateAppWidget(id, views)
            }
        } catch (e: Throwable) {
            Log.w(TAG, "Widget refresh failed", e)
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
     * `MainActivity.rememberNotificationTap`. The widget's headline content is
     * the upcoming lessons, so it lands on the calendar.
     */
    private fun openAppIntent(context: Context): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("target_page", "calendar")
        }
        return PendingIntent.getActivity(
            context,
            REQUEST_CODE_OPEN,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun titleOf(root: JSONObject?): String {
        val level = root?.optInt("level", -1) ?: -1
        return if (level >= 0) "Friday · level $level" else "Friday"
    }

    private fun linesOf(root: JSONObject?): List<String> {
        if (root == null) return listOf("Open Friday voor je rooster")

        val lines = mutableListOf<String>()
        firstObject(root, "nextLessons")?.let { lesson ->
            val subject = lesson.optString("subject")
            val time = timeOf(lesson.optString("start"))
            val room = lesson.optString("room")
            val line = listOf(subject, time, room)
                .filter { it.isNotBlank() }
                .joinToString(" · ")
            if (line.isNotBlank()) lines.add(line)
        }
        firstObject(root, "todayTests")?.let { test ->
            val subject = test.optString("subject")
            if (subject.isNotBlank()) lines.add("Toets: $subject")
        }
        firstObject(root, "homeworkDue")?.let { homework ->
            val title = homework.optString("title")
            if (title.isNotBlank()) lines.add("Huiswerk: $title")
        }
        firstObject(root, "todosDue")?.let { todo ->
            val title = todo.optString("title")
            if (title.isNotBlank()) lines.add("Taken: $title")
        }
        root.optJSONObject("nextPlanBlock")?.let { block ->
            val title = block.optString("title")
            if (title.isNotBlank()) lines.add("Plan: $title")
        }
        // Grades arrive pre-gated by the TS builder (opt-in + opened only);
        // render at most two so the widget stays a glance, not a list.
        val grades = root.optJSONArray("grades")
        if (grades != null) {
            var shown = 0
            var i = 0
            while (i < grades.length() && shown < 2) {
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
            lines.take(MAX_LINES)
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
