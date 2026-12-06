package com.joris.friday

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONObject

class BatteryReceiver : BroadcastReceiver() {
    companion object {
        private const val TAG = "FridayBattery"
    }

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action
        Log.d(TAG, "Received: $action")

        when (action) {
            Intent.ACTION_DEVICE_STORAGE_LOW -> handleStorageLow(context)
            Intent.ACTION_DEVICE_STORAGE_OK -> handleStorageOk(context)
        }
    }

    private fun setPaused(context: Context, paused: Boolean) {
        // notification_prefs.json is the source the :sync process reads (E1e).
        SyncPrefs.merge(context, JSONObject().put("syncPausedStorage", paused))
        SyncPrefs.mirror(context, "sync_paused_storage", paused)
    }

    private fun handleStorageLow(context: Context) {
        Log.w(TAG, "Storage low - pausing sync")
        setPaused(context, true)
    }

    private fun handleStorageOk(context: Context) {
        Log.d(TAG, "Storage ok - resuming sync")
        setPaused(context, false)
    }
}
