package com.joris.friday

import android.app.AlarmManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log

/**
 * Re-arms the exact-alarm sync chain and DND schedule after events that lose
 * or invalidate AlarmManager state: boot, app update, wall-clock/timezone
 * changes and exact-alarm permission changes.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        val handled = when (action) {
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
            Intent.ACTION_TIME_CHANGED,
            Intent.ACTION_TIMEZONE_CHANGED,
            -> true
            else -> Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                action == AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED
        }
        if (!handled) return
        Log.d("FridayBootReceiver", "Handling $action")
        try {
            SyncAlarmReceiver.scheduleNext(context)
        } catch (e: Exception) {
            Log.e("FridayBootReceiver", "Failed to re-arm sync alarm chain", e)
        }
        try {
            DndController.reconcile(context)
        } catch (e: Exception) {
            Log.e("FridayBootReceiver", "Failed to reconcile DND", e)
        }
    }
}
