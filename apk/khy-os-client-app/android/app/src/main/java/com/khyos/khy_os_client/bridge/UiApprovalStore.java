package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONObject;

import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Bounded, one-shot approvals. Only the phone UI calls decide(). */
public final class UiApprovalStore {
    private UiApprovalStore() {}

    public static final long TTL_MS = 120_000L;
    private static final int MAX_RECORDS = 32;
    private static final Map<String, Record> RECORDS = new LinkedHashMap<String, Record>();

    private static final class Record {
        final String id;
        final String tool;
        final String digest;
        final String observation;
        final String packageName;
        final String targetLabel;
        final String intent;
        final long createdAtMs;
        final long expiresAtMs;
        String status;

        Record(String id, String tool, String digest, String observation,
               String packageName, String targetLabel, String intent, long now) {
            this.id = id;
            this.tool = tool;
            this.digest = digest;
            this.observation = observation;
            this.packageName = packageName;
            this.targetLabel = targetLabel;
            this.intent = intent;
            this.createdAtMs = now;
            this.expiresAtMs = now + TTL_MS;
            this.status = "pending";
        }
    }

    public static synchronized String request(String tool, JSONObject args,
                                               JSONObject observation, String targetLabel) {
        return request(tool, args, observation, targetLabel,
                args == null ? "" : args.optString("intent", ""), System.currentTimeMillis());
    }

    static synchronized String request(String tool, JSONObject args, JSONObject observation,
                                       String targetLabel, String intent, long now) {
        prune(now);
        while (RECORDS.size() >= MAX_RECORDS) {
            String oldest = RECORDS.keySet().iterator().next();
            RECORDS.remove(oldest);
        }
        String id = "ui-" + UUID.randomUUID().toString();
        Record record = new Record(id, tool, digest(tool, args), observationKey(observation),
                observation == null ? "" : observation.optString("packageName", ""),
                targetLabel == null ? "" : targetLabel,
                intent == null ? "" : intent, now);
        RECORDS.put(id, record);
        return id;
    }

    public static JSONObject status(String id) {
        return status(id, System.currentTimeMillis());
    }

    static synchronized JSONObject status(String id, long now) {
        try {
            Record record = id == null ? null : RECORDS.get(id);
            if (record == null) {
                return new JSONObject().put("ok", false).put("code", "approval_not_found")
                        .put("status", "unknown").put("approvalId", id == null ? "" : id);
            }
            expire(record, now);
            JSONObject out = new JSONObject().put("ok", true).put("approvalId", record.id)
                    .put("status", record.status).put("tool", record.tool)
                    .put("packageName", record.packageName).put("targetLabel", record.targetLabel)
                    .put("intent", record.intent).put("createdAt", record.createdAtMs)
                    .put("expiresAt", record.expiresAtMs)
                    .put("remainingMs", Math.max(0L, record.expiresAtMs - now));
            return out;
        } catch (org.json.JSONException error) {
            return failClosed();
        }
    }

    /** Serialization failure must never read as approval. */
    private static JSONObject failClosed() {
        JSONObject fail = new JSONObject();
        try {
            fail.put("ok", false).put("code", "approval_store_error").put("status", "unknown");
        } catch (org.json.JSONException ignored) {
            // An empty object still fails closed.
        }
        return fail;
    }

    public static JSONObject decide(String id, boolean approved) {
        return decide(id, approved, System.currentTimeMillis());
    }

    static synchronized JSONObject decide(String id, boolean approved, long now) {
        try {
            Record record = id == null ? null : RECORDS.get(id);
            if (record == null) {
                return new JSONObject().put("ok", false).put("code", "approval_not_found")
                        .put("status", "unknown");
            }
            expire(record, now);
            if (!"pending".equals(record.status)) {
                return status(id, now).put("changed", false);
            }
            record.status = approved ? "approved" : "denied";
            return status(id, now).put("changed", true);
        } catch (org.json.JSONException error) {
            return failClosed();
        }
    }

    public static JSONObject consume(String id, String expectedDigest,
                                      JSONObject currentObservation, String ownPackage) {
        return consume(id, expectedDigest, currentObservation, ownPackage, System.currentTimeMillis());
    }

    static synchronized JSONObject consume(String id, String expectedDigest,
                                           JSONObject currentObservation, String ownPackage,
                                           long now) {
        try {
            Record record = id == null ? null : RECORDS.get(id);
            if (record == null) {
                return new JSONObject().put("ok", false).put("code", "approval_not_found")
                        .put("status", "unknown");
            }
            expire(record, now);
            if (!"approved".equals(record.status)) {
                return status(id, now).put("ok", false).put("code", "approval_" + record.status);
            }
            if (!record.digest.equals(expectedDigest)) {
                return status(id, now).put("ok", false).put("code", "approval_action_mismatch");
            }
            String currentPackage = currentObservation == null
                    ? "" : currentObservation.optString("packageName", "");
            if (!record.observation.equals(observationKey(currentObservation))
                    && !currentPackage.equals(ownPackage)) {
                return status(id, now).put("ok", false).put("code", "approval_observation_mismatch");
            }
            record.status = "consumed";
            return status(id, now).put("ok", true).put("code", "ok");
        } catch (org.json.JSONException error) {
            return failClosed();
        }
    }

    static String digest(String tool, JSONObject args) {
        try {
            JSONObject copy = args == null ? new JSONObject() : new JSONObject(args.toString());
            copy.remove("approvalId");
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] bytes = md.digest((tool + "\n" + canonical(copy)).getBytes("UTF-8"));
            StringBuilder out = new StringBuilder(bytes.length * 2);
            for (byte value : bytes) out.append(String.format("%02x", value & 0xff));
            return out.toString();
        } catch (Exception error) {
            throw new IllegalStateException("cannot digest UI action", error);
        }
    }

    static String observationKey(JSONObject observation) {
        if (observation == null) return "";
        return observation.optLong("generation", 0L) + "|"
                + observation.optInt("windowId", -1) + "|"
                + observation.optString("packageName", "") + "|"
                + observation.optInt("displayId", observation.optInt("display_id", -1));
    }

    static String targetLabel(String tool, JSONObject args, UiRiskPolicy.Result classification) {
        if (classification != null && classification.target != null) {
            JSONObject target = classification.target;
            String label = target.optString("text", "");
            if (label.isEmpty()) label = target.optString("contentDescription", "");
            if (label.isEmpty()) label = target.optString("viewIdResourceName", "");
            if (!label.isEmpty()) return label;
        }
        if (args == null) return tool;
        String label = args.optString("text", "");
        if (label.isEmpty()) label = args.optString("contact", "");
        if (label.isEmpty()) label = args.optString("id", "");
        return label.isEmpty() ? tool : label;
    }

    private static void prune(long now) {
        Iterator<Record> iterator = RECORDS.values().iterator();
        while (iterator.hasNext()) {
            Record record = iterator.next();
            expire(record, now);
            if ("expired".equals(record.status) || "consumed".equals(record.status)
                    || "denied".equals(record.status)) {
                iterator.remove();
            }
        }
    }

    private static void expire(Record record, long now) {
        if ("pending".equals(record.status) && now >= record.expiresAtMs) record.status = "expired";
    }

    private static String canonical(Object value) {
        if (value == null || value == JSONObject.NULL) return "null";
        if (value instanceof JSONObject) {
            JSONObject object = (JSONObject) value;
            List<String> keys = new ArrayList<String>();
            Iterator<String> iterator = object.keys();
            while (iterator.hasNext()) keys.add(iterator.next());
            Collections.sort(keys);
            StringBuilder out = new StringBuilder("{");
            for (String key : keys) {
                if (out.length() > 1) out.append(',');
                out.append(JSONObject.quote(key)).append(':').append(canonical(object.opt(key)));
            }
            return out.append('}').toString();
        }
        if (value instanceof JSONArray) {
            JSONArray array = (JSONArray) value;
            StringBuilder out = new StringBuilder("[");
            for (int i = 0; i < array.length(); i++) {
                if (i > 0) out.append(',');
                out.append(canonical(array.opt(i)));
            }
            return out.append(']').toString();
        }
        return value.toString();
    }
}
