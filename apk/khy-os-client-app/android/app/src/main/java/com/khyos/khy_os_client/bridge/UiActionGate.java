package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.view.Display;

import org.json.JSONObject;

/** Common pre-dispatch gate for every remote UI write. */
public final class UiActionGate {
    private UiActionGate() {}

    public static JSONObject check(String tool, JSONObject args) {
        try {
            return checkOrThrow(tool, args);
        } catch (org.json.JSONException error) {
            // Fail closed: never let a gate serialization failure read as
            // "allowed". An empty object still stops the caller's dispatch.
            JSONObject fail = new JSONObject();
            try {
                fail.put("ok", false)
                        .put("code", "gate_error")
                        .put("error", "审批门内部错误，已拒绝执行")
                        .put("dispatchMayHaveOccurred", false);
            } catch (org.json.JSONException ignored) {
                // Keep the empty object; it still blocks dispatch.
            }
            return fail;
        }
    }

    private static JSONObject checkOrThrow(String tool, JSONObject args)
            throws org.json.JSONException {
        if (!UiRiskPolicy.isRiskGateTool(tool)) return null;
        if (args == null) args = new JSONObject();
        JSONObject observation = KhyInputBridge.dump(new JSONObject()
                .put("displayId", args.optInt("displayId", Display.DEFAULT_DISPLAY)));
        if (!observation.optBoolean("ok", false)) {
            return new JSONObject().put("ok", false).put("code", "observation_unavailable")
                    .put("error", "无法读取当前界面，未派发动作；请重新观察后重试")
                    .put("dispatchMayHaveOccurred", false);
        }
        UiRiskPolicy.Result classified = UiRiskPolicy.get().classify(tool, args, observation);
        if (classified.decision == UiRiskPolicy.Decision.BLOCK) {
            return new JSONObject().put("ok", false).put("code", "high_risk_blocked")
                    .put("error", classified.reason).put("dispatchMayHaveOccurred", false);
        }
        if (classified.decision == UiRiskPolicy.Decision.ALLOW) return null;

        String approvalId = args.optString("approvalId", "");
        if (approvalId.isEmpty()) {
            String label = UiApprovalStore.targetLabel(tool, args, classified);
            String intent = args.optString("intent", "");
            if (intent.isEmpty()) intent = classified.reason;
            approvalId = UiApprovalStore.request(tool, args, observation, label, intent,
                    System.currentTimeMillis());
            UiApprovalNotifier.requested(approvalId);
            return new JSONObject().put("ok", false).put("code", "approval_required")
                    .put("approvalId", approvalId).put("status", "pending")
                    .put("targetLabel", label).put("packageName", observation.optString("packageName"))
                    .put("error", "需要在本机确认后重试；批准仅对当前动作和当前界面有效")
                    .put("dispatchMayHaveOccurred", false);
        }

        String digest = UiApprovalStore.digest(tool, args);
        Context context = Tools.ctxRef();
        JSONObject consumed = UiApprovalStore.consume(approvalId, digest, observation,
                context == null ? "" : context.getPackageName(), System.currentTimeMillis());
        if (!consumed.optBoolean("ok", false)) {
            return consumed.put("error", approvalError(consumed.optString("code", "")))
                    .put("dispatchMayHaveOccurred", false);
        }
        return null;
    }

    private static String approvalError(String code) {
        if ("approval_denied".equals(code)) return "用户已拒绝该动作";
        if ("approval_expired".equals(code)) return "审批已过期，请重新发起";
        if ("approval_observation_mismatch".equals(code)) return "界面已变化，审批失效；请重新观察并重新确认";
        if ("approval_action_mismatch".equals(code)) return "审批与当前动作不一致，请重新确认";
        if ("approval_consumed".equals(code)) return "审批已使用，不能重复执行";
        return "审批尚未完成或已失效";
    }
}
