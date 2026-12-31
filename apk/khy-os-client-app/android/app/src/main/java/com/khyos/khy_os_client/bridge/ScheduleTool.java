package com.khyos.khy_os_client.bridge;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** Bridge tool: schedule jobs via AlarmManager. */
public final class ScheduleTool {
    private ScheduleTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            String op = args.optString("op", "list");
            if (op.equals("create")) {
                String name = args.optString("name", "");
                String cron = args.optString("cron", "");
                long at = args.optLong("at", 0);
                String payload = args.optString("payload", "{}");
                if (cron.isEmpty() && at <= 0) {
                    return error("invalid_arguments", "需要 at 或 cron", "传入触发时间(at, 毫秒)或 5 段 cron");
                }
                if (!cron.isEmpty() && !ScheduleStore.validCron(cron)) {
                    return error("invalid_cron", "cron 格式非法：" + cron, "传入 5 段 cron，如 \"0 9 * * 1-5\"");
                }
                List<ScheduleStore.Job> existing = ScheduleStore.list();
                if (existing.size() >= ScheduleStore.MAX_JOBS) {
                    return error("too_many_jobs", "定时任务已达上限 " + ScheduleStore.MAX_JOBS, "先删除旧任务");
                }
                Context ctx = Tools.ctxRef();
                if (ctx == null) {
                    return error("schedule_unavailable", "桥未初始化", "在 App 内调用");
                }
                AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
                if (am == null) {
                    return error("schedule_unavailable", "AlarmManager 不可用", "设备不支持定时");
                }
                // exact alarm permission check
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (!am.canScheduleExactAlarms()) {
                        // fall back to inexact
                    }
                }
                String id = ScheduleStore.newId();
                long triggerAt = at > 0 ? at : System.currentTimeMillis() + 60_000;
                ScheduleStore.Job job = new ScheduleStore.Job(id, name, cron, triggerAt, payload, false);
                List<ScheduleStore.Job> jobs = new ArrayList<>(existing);
                jobs.add(job);
                ScheduleStore.save(jobs);

                // schedule alarm
                try {
                    Intent i = new Intent(ctx, ScheduleAlarmReceiver.class);
                    i.putExtra("job_id", id);
                    PendingIntent pi = PendingIntent.getBroadcast(ctx, id.hashCode(), i,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && am.canScheduleExactAlarms()) {
                            am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);
                        } else {
                            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);
                        }
                    } else {
                        am.setExact(AlarmManager.RTC_WAKEUP, triggerAt, pi);
                    }
                } catch (Exception e) {
                    // alarm scheduling failed; job persisted, will be retried on boot
                }

                result.put("ok", true);
                result.put("id", id);
                result.put("name", name);
                result.put("trigger_at", triggerAt);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !am.canScheduleExactAlarms()) {
                    result.put("degraded", true);
                    result.put("note", "未授予 SCHEDULE_EXACT_ALARM，已降级为不精确定时");
                }
            } else if (op.equals("list")) {
                List<ScheduleStore.Job> jobs = ScheduleStore.list();
                org.json.JSONArray arr = new org.json.JSONArray();
                for (ScheduleStore.Job j : jobs) arr.put(j.toJson());
                result.put("ok", true);
                result.put("jobs", arr);
                result.put("count", arr.length());
            } else if (op.equals("delete")) {
                String id = args.optString("id", null);
                if (id == null || id.isEmpty()) {
                    return error("invalid_arguments", "缺少 id", "传入任务 id");
                }
                ScheduleStore.Job job = ScheduleStore.find(id);
                if (job == null) {
                    return error("job_not_found", "任务不存在：" + id, "用 list 查看");
                }
                // cancel alarm
                Context ctx = Tools.ctxRef();
                if (ctx != null) {
                    try {
                        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
                        Intent i = new Intent(ctx, ScheduleAlarmReceiver.class);
                        PendingIntent pi = PendingIntent.getBroadcast(ctx, id.hashCode(), i,
                                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                        if (am != null) am.cancel(pi);
                    } catch (Exception ignored) {}
                }
                List<ScheduleStore.Job> jobs = new java.util.ArrayList<>(ScheduleStore.list());
                jobs.removeIf(j -> j.id.equals(id));
                ScheduleStore.save(jobs);
                result.put("ok", true);
                result.put("id", id);
                result.put("deleted", true);
            } else if (op.equals("pause")) {
                String id = args.optString("id", null);
                if (id == null || id.isEmpty()) {
                    return error("invalid_arguments", "缺少 id", "传入任务 id");
                }
                ScheduleStore.Job job = ScheduleStore.find(id);
                if (job == null) {
                    return error("job_not_found", "任务不存在：" + id, "用 list 查看");
                }
                job.paused = !job.paused;
                List<ScheduleStore.Job> jobs = new java.util.ArrayList<>(ScheduleStore.list());
                for (ScheduleStore.Job j : jobs) {
                    if (j.id.equals(id)) j.paused = job.paused;
                }
                ScheduleStore.save(jobs);
                result.put("ok", true);
                result.put("id", id);
                result.put("paused", job.paused);
            } else {
                return error("invalid_arguments", "未知 op：" + op, "op 取 create/list/delete/pause");
            }
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("code", "schedule_failed");
                result.put("error", e.getMessage());
            } catch (Exception ignored) {}
        }
        return result;
    }

    private static JSONObject error(String code, String message, String fix) throws JSONException {
        JSONObject o = new JSONObject();
        o.put("ok", false);
        o.put("code", code);
        o.put("error", message);
        o.put("fix", fix);
        return o;
    }
}