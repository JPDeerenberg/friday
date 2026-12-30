package com.joris.friday

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/** Single DND alarm receiver: recompute everything from cached lessons. */
class DndReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == DndController.ACTION_DND_RECONCILE) {
            Log.d("FridayDnd", "DND reconcile alarm fired")
            DndController.reconcile(context)
        } else {
            Log.w("FridayDnd", "Ignoring unknown DND action: ${intent.action}")
        }
    }
}
