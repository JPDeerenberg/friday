package com.joris.friday

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.CheckBox

/**
 * Per-widget configure screen for the Friday home-screen widget.
 *
 * Reached via `android:configure` in `widget_friday_info.xml` — right after
 * placement, and later when the user long-presses the widget and chooses
 * widget settings/edit. Choices are stored per widget id in
 * `friday_widget_prefs` and read by [WidgetUpdater] on every refresh.
 *
 * Contract (AppWidgetProvider docs): the result starts as CANCELED so that
 * backing out removes the just-placed widget; confirming sets RESULT_OK
 * with [AppWidgetManager.EXTRA_APPWIDGET_ID] and refreshes that widget.
 * Plain [Activity] + framework views only — no new dependencies (§12).
 */
class WidgetConfigActivity : Activity() {

    private var widgetId: Int = AppWidgetManager.INVALID_APPWIDGET_ID

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setResult(RESULT_CANCELED)

        widgetId = intent?.extras?.getInt(
            AppWidgetManager.EXTRA_APPWIDGET_ID,
            AppWidgetManager.INVALID_APPWIDGET_ID,
        ) ?: AppWidgetManager.INVALID_APPWIDGET_ID
        if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
            finish()
            return
        }

        setContentView(R.layout.widget_config)

        val prefs = WidgetUpdater.prefs(this)
        fun check(id: Int, key: String, default: Boolean) {
            findViewById<CheckBox>(id).isChecked = prefs.getBoolean(key, default)
        }
        check(R.id.cfg_lessons, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_LESSONS), true)
        check(R.id.cfg_homework, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_HOMEWORK), true)
        check(R.id.cfg_todos, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_TODOS), true)
        check(R.id.cfg_plan, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_PLAN), true)
        check(R.id.cfg_xp, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_XP), true)
        check(R.id.cfg_grades, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_GRADES), false)
        check(R.id.cfg_light, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_LIGHT), false)

        findViewById<Button>(R.id.cfg_done).setOnClickListener {
            fun save(id: Int, key: String) {
                prefs.edit()
                    .putBoolean(key, findViewById<CheckBox>(id).isChecked)
                    .apply()
            }
            save(R.id.cfg_lessons, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_LESSONS))
            save(R.id.cfg_homework, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_HOMEWORK))
            save(R.id.cfg_todos, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_TODOS))
            save(R.id.cfg_plan, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_PLAN))
            save(R.id.cfg_xp, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_XP))
            save(R.id.cfg_grades, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_GRADES))
            save(R.id.cfg_light, WidgetUpdater.key(widgetId, WidgetUpdater.PREF_LIGHT))

            WidgetUpdater.refreshWidget(this, widgetId)

            val result = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId)
            setResult(RESULT_OK, result)
            finish()
        }
    }
}
