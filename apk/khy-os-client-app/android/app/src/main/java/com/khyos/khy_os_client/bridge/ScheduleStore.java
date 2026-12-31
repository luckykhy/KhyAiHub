package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** Persistent store for scheduled jobs (SharedPreferences-backed). */
public final class ScheduleStore {
    private static final String PREFS = "khy_schedule_jobs";
    public static final int MAX_JOBS = 32;

    public static final class Job {
        public final String id;
        public final String name;
        public final String cron;      // 5-field cron or empty
        public final long atMillis;     // absolute trigger time (0 if cron)
        public final String payload;    // JSON string: {tool, args}
        public volatile boolean paused;

        public Job(String id, String name, String cron, long atMillis, String payload, boolean paused) {
            this.id = id;
            this.name = name;
            this.cron = cron == null ? "" : cron;
            this.atMillis = atMillis;
            this.payload = payload == null ? "{}" : payload;
            this.paused = paused;
        }

        public JSONObject toJson() throws JSONException {
            JSONObject o = new JSONObject();
            o.put("id", id);
            o.put("name", name);
            o.put("cron", cron);
            o.put("at", atMillis);
            o.put("payload", payload);
            o.put("paused", paused);
            return o;
        }
    }

    private ScheduleStore() {}

    private static SharedPreferences prefs() {
        Context c = Tools.ctxRef();
        if (c == null) return null;
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static synchronized List<Job> list() {
        List<Job> out = new ArrayList<>();
        SharedPreferences p = prefs();
        if (p == null) return out;
        String raw = p.getString("jobs", "[]");
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.getJSONObject(i);
                out.add(new Job(
                        o.optString("id"),
                        o.optString("name", ""),
                        o.optString("cron", ""),
                        o.optLong("at", 0),
                        o.optString("payload", "{}"),
                        o.optBoolean("paused", false)));
            }
        } catch (JSONException ignored) {}
        return out;
    }

    public static synchronized void save(List<Job> jobs) {
        SharedPreferences p = prefs();
        if (p == null) return;
        JSONArray arr = new JSONArray();
        for (Job j : jobs) {
            try { arr.put(j.toJson()); } catch (JSONException ignored) {}
        }
        p.edit().putString("jobs", arr.toString()).apply();
    }

    public static synchronized Job find(String id) {
        for (Job j : list()) if (j.id.equals(id)) return j;
        return null;
    }

    public static synchronized boolean validCron(String cron) {
        if (cron == null || cron.trim().isEmpty()) return false;
        String[] parts = cron.trim().split("\\s+");
        if (parts.length != 5) return false;
        for (String part : parts) {
            if (part.isEmpty()) return false;
            // basic charset check: digits, *, -, /, ,
            for (char ch : part.toCharArray()) {
                if (!(Character.isDigit(ch) || ch == '*' || ch == '-' || ch == '/' || ch == ',')) {
                    return false;
                }
            }
        }
        return true;
    }

    public static synchronized String newId() {
        return "sched-" + System.currentTimeMillis();
    }
}