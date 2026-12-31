package com.khyos.khy_os_client.bridge;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Bundle;

public class AskUserActivity extends Activity {
    public static final String EXTRA_ID = "inquiry_id";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String id = getIntent() == null ? null : getIntent().getStringExtra(EXTRA_ID);
        AskUserStore.Inquiry inq = id == null ? null : AskUserStore.get(id);
        if (inq == null) {
            finish();
            return;
        }
        askQuestion(inq, 0, new String[inq.questions.length]);
    }

    private void askQuestion(AskUserStore.Inquiry inq, int idx, String[] answers) {
        if (idx >= inq.questions.length) {
            AskUserStore.complete(inq.id, answers);
            finish();
            return;
        }
        new AlertDialog.Builder(this)
                .setTitle("问题 " + (idx + 1) + "/" + inq.questions.length)
                .setMessage(inq.questions[idx])
                .setSingleChoiceItems(inq.choices[idx], -1, (dialog, which) -> {
                    answers[idx] = inq.choices[idx][which];
                })
                .setPositiveButton("确定", (dialog, which) -> askQuestion(inq, idx + 1, answers))
                .setNegativeButton("取消", (dialog, which) -> {
                    AskUserStore.timeout(inq.id);
                    finish();
                })
                .setOnCancelListener(dialog -> {
                    AskUserStore.timeout(inq.id);
                    finish();
                })
                .show();
    }
}