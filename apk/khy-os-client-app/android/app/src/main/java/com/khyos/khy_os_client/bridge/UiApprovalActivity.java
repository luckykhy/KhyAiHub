package com.khyos.khy_os_client.bridge;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Bundle;
import android.widget.Toast;

import org.json.JSONObject;

/** The only approve/deny UI. There is deliberately no HTTP mutation endpoint. */
public final class UiApprovalActivity extends Activity {
    public static final String EXTRA_ID = "approvalId";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String approvalId = getIntent() == null ? null : getIntent().getStringExtra(EXTRA_ID);
        JSONObject status = UiApprovalStore.status(approvalId);
        if (!status.optBoolean("ok", false) || !"pending".equals(status.optString("status"))) {
            Toast.makeText(this, "审批已结束：" + status.optString("status", "unknown"),
                    Toast.LENGTH_LONG).show();
            finish();
            return;
        }
        String message = "应用：" + status.optString("packageName")
                + "\n动作：" + status.optString("tool")
                + "\n目标：" + status.optString("targetLabel")
                + "\n说明：" + status.optString("intent")
                + "\n\n批准后仅执行一次；界面变化会使审批失效。";
        new AlertDialog.Builder(this)
                .setTitle("确认 UI 操作")
                .setMessage(message)
                .setNegativeButton("拒绝", (dialog, which) -> {
                    UiApprovalNotifier.decide(approvalId, false);
                    finish();
                })
                .setPositiveButton("批准并执行一次", (dialog, which) -> {
                    UiApprovalNotifier.decide(approvalId, true);
                    finish();
                })
                .setOnCancelListener(dialog -> {
                    UiApprovalNotifier.decide(approvalId, false);
                    finish();
                })
                .show();
    }
}
