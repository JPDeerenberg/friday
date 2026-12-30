package com.joris.friday

import android.app.AlarmManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import android.webkit.WebView
import android.Manifest
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class MainActivity : TauriActivity() {
    // Initialize ndk-context early so keyring/session restore never races Tao's
    // async setup. Rust side is idempotent and race-safe with Tao (probe + catch).
    private external fun initNdkContext(context: Context)

    companion object {
        const val PREF_SYNC_INTERVAL = "sync_interval_minutes"
        /** `notification_prefs.json` key for the interval (E1e). */
        const val JSON_SYNC_INTERVAL = "syncIntervalMinutes"
        const val PERIODIC_SYNC_WORK = "FridayPeriodicSync"
        const val MIN_SYNC_INTERVAL_MINUTES = 15L

        // WorkManager's periodic interval is only a minimum the OS may defer for hours,
        // so the primary cadence is driven by the exact-alarm chain (SyncAlarmReceiver).
        // This slow job is kept only as a battery-friendly backstop in case that chain
        // is ever cancelled; SyncWorker guards against concurrent runs.
        const val BACKSTOP_INTERVAL_MINUTES = 60L

        // Set when the app is opened by tapping one of our notifications
        // (the page the notification belongs to, e.g. "calendar"). Read once by
        // the web app through FridayBridge.consumeNotificationTap().
        @Volatile
        private var pendingTap: String? = null

        @JvmStatic
        fun takePendingTap(): String? {
            val tap = pendingTap
            pendingTap = null
            return tap
        }

        // Answer of the folder picker ("Map kiezen" in Settings): null until the
        // user has chosen or cancelled. Read once by the web app through
        // FridayBridge.takePickedFolder().
        @Volatile
        private var pickedFolder: String? = null

        @JvmStatic
        fun takePickedFolder(): String? {
            val answer = pickedFolder
            pickedFolder = null
            return answer
        }
    }

    // Must be registered before the activity is STARTED, hence a property
    // initializer rather than something created on demand.
    private val folderPicker = registerForActivityResult(
        ActivityResultContracts.OpenDocumentTree()
    ) { uri: Uri? -> handleFolderPicked(uri) }

    /** Called from the WebView's JS thread, so hop to the UI thread first. */
    fun launchFolderPicker() {
        pickedFolder = null
        runOnUiThread {
            try {
                folderPicker.launch(null)
            } catch (e: Exception) {
                Log.e("FridayFolder", "Could not open the folder picker", e)
                pickedFolder = "ERROR:" + (e.message ?: e.javaClass.simpleName)
            }
        }
    }

    private fun handleFolderPicked(uri: Uri?) {
        if (uri == null) {
            pickedFolder = "CANCELLED"
            return
        }
        val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        try {
            // Keep access after a restart, and let go of folders chosen earlier so
            // we do not run into Android's cap on persisted permissions.
            contentResolver.takePersistableUriPermission(uri, flags)
            for (granted in contentResolver.persistedUriPermissions) {
                if (granted.uri != uri) {
                    try {
                        contentResolver.releasePersistableUriPermission(granted.uri, flags)
                    } catch (ignored: Exception) {
                    }
                }
            }
        } catch (e: Exception) {
            Log.e("FridayFolder", "Could not persist folder permission", e)
            pickedFolder = "ERROR:" + (e.message ?: e.javaClass.simpleName)
            return
        }
        pickedFolder = JSONObject()
            .put("uri", uri.toString())
            .put("name", ShareHelper.folderLabel(uri))
            .toString()
    }

    private fun rememberNotificationTap(intent: Intent?) {
        val page = intent?.getStringExtra("target_page") ?: return
        pendingTap = page
        // Consumed: a later recreate of the activity must not show it again.
        intent?.removeExtra("target_page")
    }

    // Lets the web app ask whether it was opened from a notification.
    override fun onWebViewCreate(webView: WebView) {
        webView.addJavascriptInterface(FridayBridge(applicationContext, this), "FridayNative")
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        initNdkContext(this.applicationContext)
        rememberNotificationTap(intent)

        // Primary sync driver: a self-rescheduling AlarmManager exact-alarm chain.
        // Each alarm firing enqueues a one-shot SyncWorker via WorkManager (keeping
        // its retry/constraint guarantees) and re-arms the next alarm at now + interval.
        // This fires reliably at the configured interval even under Doze/App Standby,
        // unlike WorkManager's periodic job which the OS may defer by hours.
        SyncAlarmReceiver.ensureArmed(this)

        // Battery-friendly backstop: a slow periodic job in case the exact-alarm chain
        // is ever cancelled. SyncWorker serializes execution, so overlap is safe.
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val backstop = PeriodicWorkRequestBuilder<SyncWorker>(BACKSTOP_INTERVAL_MINUTES, TimeUnit.MINUTES)
            .setConstraints(constraints)
            .setBackoffCriteria(
                BackoffPolicy.EXPONENTIAL,
                SyncWorker.BACKOFF_SECONDS,
                TimeUnit.SECONDS,
            )
            .setInputData(SyncWorker.remoteInput(this, "periodic"))
            .build()
        WorkManager.getInstance(this).enqueueUniquePeriodicWork(
            PERIODIC_SYNC_WORK,
            ExistingPeriodicWorkPolicy.UPDATE,
            backstop
        )
    }

    // With launchMode="singleTop", Android reuses this Activity via onNewIntent
    // instead of a fresh onCreate whenever it's still alive when a new intent
    // arrives — e.g. the Magister OAuth redirect, if the process survived being
    // backgrounded for the login browser (no memory pressure forcing a kill).
    // setIntent() keeps getIntent() — and anything that reads it, including the
    // deep-link plugin's own state — in sync with the intent that actually
    // re-triggered the activity. Without this, that redirect is silently
    // dropped whenever the process wasn't killed: no crash, no new process, no
    // new log output, just the same screen sitting there forever.
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        rememberNotificationTap(intent)
    }
  
    override fun onResume() {
        super.onResume()
        // Permission prompts are driven one at a time from Settings → Meldingen
        // (the "Herstel" panel), never several system screens at once on resume.

        // Keep the already-armed alarm time; only switch it from inexact to exact
        // after the user grants exact-alarm access, without pushing it away.
        SyncAlarmReceiver.ensureArmed(this)

        // Re-evaluate DND now (a lesson may have started/ended while backgrounded).
        try {
            DndController.reconcile(this)
        } catch (e: Exception) {
            Log.w("FridayDnd", "Could not reconcile DND on resume", e)
        }

        // NOTE: Do NOT overwrite stored notification preferences here.
        // They are set by the frontend via Tauri's sync_notification_preferences command.

        // NOTE: Do NOT trigger an extra sync on resume — WorkManager already guarantees
        // the periodic job runs; resuming the app should not enqueue additional sync work.
    }

    /** Settings "Herstel" for notifications: ask permission, or open the app's settings. */
    fun requestNotificationPermission() {
        runOnUiThread {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
                PackageManager.PERMISSION_GRANTED
            ) {
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    101,
                )
            } else {
                try {
                    startActivity(
                        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                            putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                        },
                    )
                } catch (e: Exception) {
                    Log.w("FridayNotifications", "Could not open notification settings", e)
                }
            }
        }
    }

    /** Run a one-off background check two minutes from now (diagnostics button). */
    fun scheduleCheckInTwoMinutes() {
        val workRequest = androidx.work.OneTimeWorkRequestBuilder<SyncWorker>()
            .setInitialDelay(2, TimeUnit.MINUTES)
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build(),
            )
            .setInputData(SyncWorker.remoteInput(this, "manual"))
            .build()
        WorkManager.getInstance(this).enqueue(workRequest)
    }

    fun setGradeReveal(enabled: Boolean) {
        SyncPrefs.merge(this, JSONObject().put("gradeReveal", enabled))
        SyncPrefs.mirror(this, "gradeReveal", enabled)
    }

    fun setDndConfig(leadMinutes: Int, includeOther: Boolean) {
        val lead = when {
            leadMinutes <= 0 -> 0
            leadMinutes <= 2 -> 2
            leadMinutes <= 5 -> 5
            else -> 10
        }
        SyncPrefs.merge(
            this,
            JSONObject()
                .put(DndController.KEY_LEAD_MINUTES, lead)
                .put(DndController.KEY_INCLUDE_OTHER, includeOther),
        )
        DndController.reconcile(this)
    }

    fun getDndStatusJson(): String = DndController.statusJson(this)

  /**
   * Manually trigger a sync via WorkManager (one-shot)
   */
    fun triggerManualSync() {
        val workRequest = androidx.work.OneTimeWorkRequestBuilder<SyncWorker>()
            .setBackoffCriteria(
                BackoffPolicy.EXPONENTIAL,
                SyncWorker.BACKOFF_SECONDS,
                TimeUnit.SECONDS,
            )
            .setInputData(SyncWorker.remoteInput(this, "manual"))
            .build()
    WorkManager.getInstance(this).enqueue(workRequest)
  }

  /**
   * Update the background sync interval.
   * intervalSeconds: minimum 900 (15 min), maximum 86400.
   * Persists the value and re-arms the exact-alarm sync chain with the new cadence.
   *
   * Written to notification_prefs.json (the :sync process reads that fresh) with
   * a SharedPreferences mirror for older builds (E1e).
   */
  fun setSyncInterval(intervalSeconds: Long) {
    val clamped = intervalSeconds.coerceIn(900L, 86400L)
    val minutes = clamped / 60L
    SyncPrefs.merge(this, JSONObject().put(JSON_SYNC_INTERVAL, minutes))
    SyncPrefs.mirror(this, PREF_SYNC_INTERVAL, minutes)

    // Re-arm the precise sync alarm chain with the new interval (scheduleNext with
    // FLAG_UPDATE_CURRENT replaces any previously-armed alarm).
    SyncAlarmReceiver.scheduleNext(this)
  }

  /**
   * Get the current sync interval in seconds.
   * Reads notification_prefs.json fresh (falls back to the seeded legacy value).
   */
  fun getSyncInterval(): Long {
    val minutes = SyncPrefs.long(this, JSON_SYNC_INTERVAL, MIN_SYNC_INTERVAL_MINUTES)
    return (minutes * 60L).coerceIn(900L, 86400L)
  }

  fun getNightSleepConfig(): String {
      val prefs = SyncPrefs.read(this)
      val enabled = prefs.optBoolean("disableSyncAtNight", false)
      val startHour = prefs.optInt("disableSyncAtNightStart", 22)
      val endHour = prefs.optInt("disableSyncAtNightEnd", 7)
      return "{\"enabled\":$enabled,\"startHour\":$startHour,\"endHour\":$endHour}"
  }

  fun setNightSleepConfig(enabled: Boolean, startHour: Int, endHour: Int) {
      SyncPrefs.merge(
          this,
          JSONObject()
              .put("disableSyncAtNight", enabled)
              .put("disableSyncAtNightStart", startHour)
              .put("disableSyncAtNightEnd", endHour),
      )
      SyncPrefs.mirror(this, "disableSyncAtNight", enabled)
      SyncPrefs.mirror(this, "disableSyncAtNightStart", startHour)
      SyncPrefs.mirror(this, "disableSyncAtNightEnd", endHour)
  }

  fun getDisableAllNotifications(): Boolean {
      return SyncPrefs.boolean(this, "disableAllNotifications", false)
  }

  fun setDisableAllNotifications(enabled: Boolean) {
      SyncPrefs.merge(this, JSONObject().put("disableAllNotifications", enabled))
      SyncPrefs.mirror(this, "disableAllNotifications", enabled)
  }

  /**
   * Snapshot for the "Meldingen komen te laat?" health card (E1f). Every value
   * is a cheap permission/state check or a fresh JSON read; it never touches
   * the keyring, so it is safe to call from the WebView JNI thread.
   */
  fun getSyncHealthJson(): String {
      val prefs = SyncPrefs.read(this)
      val alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager
      val canScheduleExactAlarms = Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
          alarmManager.canScheduleExactAlarms()
      val ignoringBatteryOptimizations = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          (getSystemService(Context.POWER_SERVICE) as PowerManager)
              .isIgnoringBatteryOptimizations(packageName)
      } else {
          true
      }
      return JSONObject().apply {
          put("supported", true)
          put("platform", "android")
          put("canScheduleExactAlarms", canScheduleExactAlarms)
          put("ignoringBatteryOptimizations", ignoringBatteryOptimizations)
          put("postNotificationsGranted", NotificationManagerCompat.from(this@MainActivity).areNotificationsEnabled())
          put("dndAccessGranted", NotificationHelper.hasDndAccess(this@MainActivity))
          put("syncIntervalMinutes", prefs.optLong(JSON_SYNC_INTERVAL, MIN_SYNC_INTERVAL_MINUTES))
          put("nextAlarmAt", prefs.optLong(SyncAlarmReceiver.JSON_SYNC_ALARM_SCHEDULED_AT, 0L))
          put("nightSleepEnabled", prefs.optBoolean("disableSyncAtNight", false))
          put("nightSleepStart", prefs.optInt("disableSyncAtNightStart", 22))
          put("nightSleepEnd", prefs.optInt("disableSyncAtNightEnd", 7))
      }.toString()
  }

  /** Open the system screen where exact-alarm access can be granted. */
  fun openExactAlarmSettings() {
      try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
              startActivity(
                  Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:$packageName")),
              )
          } else {
              startActivity(
                  Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")),
              )
          }
      } catch (e: Exception) {
          Log.w("FridayHealth", "Could not open exact-alarm settings", e)
      }
  }

  /** Open the battery-optimisation request/list so sync is not deferred. */
  fun openBatteryOptimizationSettings() {
      try {
          val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
          val alreadyExempt = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
              powerManager.isIgnoringBatteryOptimizations(packageName)
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !alreadyExempt) {
              startActivity(
                  Intent(
                      Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                      Uri.parse("package:$packageName"),
                  ),
              )
          } else {
              startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
          }
      } catch (e: Exception) {
          Log.w("FridayHealth", "Could not open battery-optimization settings", e)
      }
  }
}
