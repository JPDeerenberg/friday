package com.joris.friday

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * Configuration entry Android links from the "Friday – lessen" automatic zen
 * rule (NotificationManager.ACTION_AUTOMATIC_ZEN_RULE). Opens the app's
 * notification settings and finishes; Friday's rule has no user-tunable
 * condition beyond the app's own DND settings.
 */
class DndRuleActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            startActivity(
                Intent(this, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                    putExtra("target_page", "settings")
                },
            )
        } catch (_: Exception) {
        }
        finish()
    }
}
