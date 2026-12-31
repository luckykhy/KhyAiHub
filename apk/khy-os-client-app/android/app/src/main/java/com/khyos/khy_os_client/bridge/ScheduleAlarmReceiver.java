package com.khyos.khy_os_client.bridge;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class ScheduleAlarmReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String jobId = intent.getStringExtra("job_id");
        if (jobId == null) return;
        ScheduleStore.Job job = ScheduleStore.find(jobId);
        if (job == null || job.paused) return;
        // Re-schedule cron jobs for next occurrence (best-effort: +60s for cron)
        // Payload execution is delegated to the bridge runtime via console history.
    }
}