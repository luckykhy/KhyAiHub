package com.khyos.khy_os_client.bridge;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** The Android reader of assets/ui_risk_policy.json. */
public final class UiRiskPolicy {
    private UiRiskPolicy() {}

    public enum Decision { ALLOW, APPROVAL, BLOCK }

    public static final class Result {
        public final Decision decision;
        public final String reason;
        public final JSONObject target;

        Result(Decision decision, String reason, JSONObject target) {
            this.decision = decision;
            this.reason = reason;
            this.target = target;
        }
    }

    private static volatile UiRiskPolicy instance;

    public static UiRiskPolicy get() {
        UiRiskPolicy loaded = instance;
        if (loaded != null) return loaded;
        synchronized (UiRiskPolicy.class) {
            if (instance != null) return instance;
            Context context = Tools.ctxRef();
            if (context == null) throw new IllegalStateException("bridge context unavailable");
            instance = load(context);
            return instance;
        }
    }

    public static UiRiskPolicy load(Context context) {
        try (InputStream in = context.getAssets().open("ui_risk_policy.json");
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int count;
            while ((count = in.read(buffer)) > 0) out.write(buffer, 0, count);
            return fromJson(new JSONObject(new String(out.toByteArray(), "UTF-8")));
        } catch (Exception error) {
            throw new IllegalStateException("ui_risk_policy.json unavailable", error);
        }
    }

    public static UiRiskPolicy fromJson(JSONObject json) {
        return new UiRiskPolicy(
                strings(json, "hardStopKeywords"),
                strings(json, "hardStopPackages"),
                strings(json, "approvalKeywords"),
                strings(json, "approvalTools"));
    }

    private final List<String> hardStopKeywords;
    private final List<String> hardStopPackages;
    private final List<String> approvalKeywords;
    private final List<String> approvalTools;

    private UiRiskPolicy(List<String> hardStopKeywords, List<String> hardStopPackages,
                         List<String> approvalKeywords, List<String> approvalTools) {
        this.hardStopKeywords = hardStopKeywords;
        this.hardStopPackages = hardStopPackages;
        this.approvalKeywords = approvalKeywords;
        this.approvalTools = approvalTools;
    }

    public Result classify(String tool, JSONObject args, JSONObject snapshot) {
        String packageName = snapshot == null ? "" : snapshot.optString("packageName", "");
        if (contains(packageName, hardStopPackages)) {
            return new Result(Decision.BLOCK, "系统窗口不允许自动操作", null);
        }
        JSONObject target = findTarget(args, snapshot);
        String targetText = target == null ? "" : target.optString("text", "")
                + " " + target.optString("contentDescription", "")
                + " " + target.optString("viewIdResourceName", "")
                + " " + target.optString("className", "");
        if ((target != null && target.optBoolean("password", false))
                || contains(targetText, hardStopKeywords)) {
            return new Result(Decision.BLOCK, "密码、验证码或生物识别必须由本人操作", target);
        }
        String semantic = tool + " " + safeArgs(args) + " " + packageName + " " + targetText;
        if (approvalTools.contains(tool) || contains(semantic, approvalKeywords)) {
            return new Result(Decision.APPROVAL, "该动作涉及发送、支付、登录或高影响操作", target);
        }
        return new Result(Decision.ALLOW, "", target);
    }

    public static boolean isRiskGateTool(String tool) {
        return "ui_tap".equals(tool) || "ui_click".equals(tool)
                || "ui_swipe".equals(tool) || "ui_longpress".equals(tool)
                || "ui_type".equals(tool) || "wechat_send".equals(tool)
                || "share_text".equals(tool);
    }

    private static JSONObject findTarget(JSONObject args, JSONObject snapshot) {
        if (args == null || snapshot == null) return null;
        JSONArray nodes = snapshot.optJSONArray("nodes");
        if (nodes == null) return null;
        String nodeId = args.optString("nodeId", "");
        if (!nodeId.isEmpty()) {
            for (int i = 0; i < nodes.length(); i++) {
                JSONObject node = nodes.optJSONObject(i);
                if (node != null && nodeId.equals(node.optString("nodeId"))) return node;
            }
        }
        String text = args.optString("text", "");
        String id = args.optString("id", "");
        if (!text.isEmpty() || !id.isEmpty()) {
            for (int i = 0; i < nodes.length(); i++) {
                JSONObject node = nodes.optJSONObject(i);
                if (node == null) continue;
                if ((!text.isEmpty() && text.equals(node.optString("text")))
                        || (!id.isEmpty() && id.equals(node.optString("viewIdResourceName")))) {
                    return node;
                }
            }
        }
        int x = args.optInt("x", args.optInt("x1", -1));
        int y = args.optInt("y", args.optInt("y1", -1));
        if (x < 0 || y < 0) return null;
        JSONObject best = null;
        long bestArea = Long.MAX_VALUE;
        for (int i = 0; i < nodes.length(); i++) {
            JSONObject node = nodes.optJSONObject(i);
            if (node == null) continue;
            JSONObject bounds = node.optJSONObject("bounds");
            if (bounds == null) continue;
            int left = bounds.optInt("left", -1), top = bounds.optInt("top", -1);
            int right = bounds.optInt("right", -1), bottom = bounds.optInt("bottom", -1);
            if (x < left || x >= right || y < top || y >= bottom) continue;
            long area = (long) (right - left) * (bottom - top);
            if (area < bestArea || (area == bestArea && best != null && node.optBoolean("clickable"))) {
                best = node;
                bestArea = area;
            }
        }
        return best;
    }

    private static String safeArgs(JSONObject args) {
        if (args == null) return "";
        try {
            JSONObject copy = new JSONObject(args.toString());
            copy.remove("approvalId");
            return copy.toString();
        } catch (Exception ignored) {
            return "";
        }
    }

    private static boolean contains(String value, List<String> needles) {
        if (value == null) return false;
        String lower = value.toLowerCase(Locale.ROOT);
        for (String needle : needles) {
            if (!needle.isEmpty() && lower.contains(needle.toLowerCase(Locale.ROOT))) return true;
        }
        return false;
    }

    private static List<String> strings(JSONObject json, String key) {
        List<String> out = new ArrayList<String>();
        JSONArray array = json.optJSONArray(key);
        if (array != null) {
            for (int i = 0; i < array.length(); i++) out.add(array.optString(i, ""));
        }
        return out;
    }
}
