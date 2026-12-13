package com.joris.friday

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context

/**
 * Home-screen widget (Phase 8, RemoteViews — no Glance, see AGENTS.md §12).
 *
 * This provider only renders. It does NOT schedule anything:
 * `updatePeriodMillis="0"` in `widget_friday_info.xml` disables the system's
 * periodic widget refresh, and the single refresh trigger is the existing
 * background-sync path calling [WidgetUpdater.refresh] from
 * `SyncWorker.processSyncResult` (AGENTS.md §6: no new scheduler, ever).
 * `onUpdate` merely covers the "widget just placed on the home screen" case,
 * reusing that same one refresh entry point.
 */
class FridayWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        WidgetUpdater.refresh(context)
    }
}
