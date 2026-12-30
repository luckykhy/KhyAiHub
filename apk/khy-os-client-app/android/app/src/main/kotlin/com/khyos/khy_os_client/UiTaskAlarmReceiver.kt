package com.khyos.khy_os_client

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings

/**
 * OS-level wake-up for a due UI-task schedule.
 *
 * Why a receiver and not a WorkManager job: the task itself needs the Flutter
 * engine, the accessibility service and the normal approval gate. A worker
 * cannot host any of those. What the OS *can* do is wake us at the exact time
 * and bring the app forward; the Dart scheduler then runs the schedule through
 * the same `UiAgentRunner` it uses for a typed sentence.
 *
 * Two honest paths:
 * - with SYSTEM_ALERT_WINDOW (the floating capsule already needs it), the
 *   system grants the background-activity-start exemption, so the app opens
 *   directly;
 * - without it, Android would silently drop the start, so we post a
 *   high-priority notification the user taps instead. We never pretend the
 *   task ran when it did not.
 */
class UiTaskAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val scheduleId = intent.getStringExtra(MainActivity.EXTRA_SCHEDULE_ID)
            ?.takeIf { it.isNotBlank() } ?: return
        val goal = intent.getStringExtra(MainActivity.EXTRA_SCHEDULE_GOAL).orEmpty()

        val open = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            putExtra(MainActivity.EXTRA_SCHEDULE_ID, scheduleId)
        }
        val canOverlay = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Settings.canDrawOverlays(context)
            } else {
                true
            }
        } catch (_: Exception) {
            false
        }
        if (canOverlay) {
            try {
                context.startActivity(open)
                return
            } catch (_: Exception) {
                // Fall through to the notification path.
            }
        }
        MainActivity.postScheduleNotification(context, scheduleId, goal)
    }
}
