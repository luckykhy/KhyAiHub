package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

/** Inline composer shared by the local-agent task page and the Amoo bridge page. */
final class OverlayComposer {
    enum Mode { LOCAL_AGENT, AMOO }

    interface Host {
        void onSubmit(String text, JSONArray attachments);
        void onStop();
        void onPickAttachments();
        void onAmooEnqueue(String text, boolean immediate);
        void onComposerFocus(boolean focused);
        void toast(String message);
    }

    private final Context context;
    private final Mode mode;
    private final Host host;
    private final LinearLayout root;
    private final EditText input;
    private final TextView status;
    private final LinearLayout attachmentRow;
    private final HorizontalScrollView attachmentScroll;
    private final Button primary;
    private final Button secondary;
    private Button attachButton;
    private final java.util.List<JSONObject> attachments = new java.util.ArrayList<>();
    private String phase = "idle";
    private boolean pendingApproval;
    private boolean submitting;
    private String lastReceipt = "";

    OverlayComposer(Context context, Mode mode, Host host) {
        this.context = context;
        this.mode = mode;
        this.host = host;
        root = new LinearLayout(context);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(12), dp(8), dp(12), dp(8));

        attachmentScroll = new HorizontalScrollView(context);
        attachmentScroll.setHorizontalScrollBarEnabled(false);
        attachmentScroll.setVisibility(View.GONE);
        attachmentRow = new LinearLayout(context);
        attachmentRow.setOrientation(LinearLayout.HORIZONTAL);
        attachmentScroll.addView(attachmentRow);
        root.addView(attachmentScroll);

        LinearLayout row = new LinearLayout(context);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        input = new EditText(context);
        input.setHint(mode == Mode.AMOO
                ? "给 Amoo 输入提示词或命令（附件仅本地 Agent）…"
                : "输入提示词…");
        input.setTextColor(OverlayUi.TEXT);
        input.setHintTextColor(OverlayUi.TEXT_SECONDARY);
        input.setTextSize(13);
        input.setMaxLines(2);
        input.setMinHeight(dp(OverlayUi.TOUCH_TARGET_DP));
        input.setInputType(InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        input.setImeOptions(EditorInfo.IME_ACTION_SEND);
        input.setPadding(dp(12), dp(8), dp(12), dp(8));
        input.setBackground(background(OverlayUi.SURFACE_HIGH, OverlayUi.STROKE));
        input.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int a, int b, int c) {}
            public void onTextChanged(CharSequence s, int a, int b, int c) {}
            public void afterTextChanged(Editable s) { updateActionState(); }
        });
        input.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_SEND) {
                submitPrimary();
                return true;
            }
            return false;
        });
        input.setOnFocusChangeListener((v, focused) -> host.onComposerFocus(focused));
        LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        ilp.rightMargin = dp(8);
        row.addView(input, ilp);

        if (mode == Mode.LOCAL_AGENT) {
            attachButton = button("＋", new View.OnClickListener() {
                @Override public void onClick(View v) { host.onPickAttachments(); }
            }, false);
            attachButton.setContentDescription("添加附件");
            row.addView(attachButton);
        }
        primary = button(mode == Mode.AMOO ? "入队" : "发送", new View.OnClickListener() {
            @Override public void onClick(View v) { submitPrimary(); }
        }, true);
        row.addView(primary);
        secondary = button(mode == Mode.AMOO ? "发送" : "停止", new View.OnClickListener() {
            @Override public void onClick(View v) {
                if (mode == Mode.AMOO) host.onAmooEnqueue(input.getText().toString(), true);
                else host.onStop();
            }
        }, false);
        secondary.setVisibility(mode == Mode.AMOO ? View.VISIBLE : View.GONE);
        row.addView(secondary);
        root.addView(row);

        status = new TextView(context);
        status.setTextColor(OverlayUi.TEXT_SECONDARY);
        status.setTextSize(11);
        status.setPadding(0, dp(6), 0, 0);
        status.setVisibility(View.GONE);
        root.addView(status);
        updateActionState();
    }

    View view() { return root; }

    void setTaskState(String phase, boolean pendingApproval) {
        this.phase = phase == null ? "idle" : phase;
        this.pendingApproval = pendingApproval;
        updateActionState();
    }

    void setSubmitting(boolean submitting) {
        this.submitting = submitting;
        input.setEnabled(!submitting);
        if (attachButton != null) attachButton.setEnabled(!submitting);
        updateActionState();
    }

    void setReceipt(String receipt) {
        lastReceipt = receipt == null ? "" : receipt.trim();
        if (lastReceipt.length() == 0) {
            status.setVisibility(View.GONE);
        } else {
            status.setText(lastReceipt);
            status.setVisibility(View.VISIBLE);
        }
    }

    String receipt() { return lastReceipt; }

    String draft() { return input.getText() == null ? "" : input.getText().toString(); }

    void restoreDraft(String draft) {
        if (draft != null && !draft.equals(input.getText().toString())) {
            input.setText(draft);
        }
    }

    boolean hasDraft() {
        return !draft().trim().isEmpty() || !attachments.isEmpty();
    }

    void clearAfterAccepted() {
        input.setText("");
        attachments.clear();
        renderAttachments();
        setReceipt("已受理");
    }

    void setAttachments(JSONArray array) {
        attachments.clear();
        addAttachments(array);
    }

    void addAttachments(JSONArray array) {
        if (array != null) {
            for (int i = 0; i < array.length(); i++) {
                JSONObject item = array.optJSONObject(i);
                if (item != null && attachments.size() < 5) attachments.add(item);
            }
        }
        renderAttachments();
        updateActionState();
    }

    JSONArray attachmentsJson() {
        JSONArray out = new JSONArray();
        for (JSONObject item : attachments) out.put(item);
        return out;
    }

    void clearAttachments() {
        attachments.clear();
        renderAttachments();
        updateActionState();
    }

    void setInputEnabled(boolean enabled) {
        input.setEnabled(enabled);
        input.setFocusable(enabled);
        input.setFocusableInTouchMode(enabled);
        updateActionState();
    }

    void clearFocusAndHideIme() {
        input.clearFocus();
        android.view.inputmethod.InputMethodManager imm =
                (android.view.inputmethod.InputMethodManager)
                        context.getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm != null && input.getWindowToken() != null) {
            imm.hideSoftInputFromWindow(input.getWindowToken(), 0);
        }
    }

    private void submitPrimary() {
        if (mode == Mode.AMOO) {
            String text = draft().trim();
            if (text.length() == 0) {
                host.toast("先写点什么再入队");
                return;
            }
            host.onAmooEnqueue(text, false);
            return;
        }
        if (submitting) return;
        String text = draft().trim();
        if (text.length() == 0 && attachments.isEmpty()) {
            host.toast("先写点什么或添加附件");
            return;
        }
        if (text.length() > 16 * 1024) {
            host.toast("提示词超过 16 KiB，请缩短后再发送");
            return;
        }
        if (!"idle".equals(phase) && !OverlayUi.isTerminal(phase)) {
            host.toast(pendingApproval ? "请先处理授权" : "运行中暂不支持插话，草稿已保留");
            return;
        }
        setSubmitting(true);
        host.onSubmit(text, attachmentsJson());
    }

    private void updateActionState() {
        boolean idleOrTerminal = "idle".equals(phase) || OverlayUi.isTerminal(phase);
        input.setHint(!idleOrTerminal
                ? (pendingApproval ? "请先处理授权，可先写草稿" : "任务执行中，可先写草稿")
                : "输入提示词…");
        if (mode == Mode.AMOO) {
            primary.setEnabled(!submitting && draft().trim().length() > 0);
            secondary.setEnabled(!submitting && draft().trim().length() > 0);
            return;
        }
        if (pendingApproval || !idleOrTerminal) {
            style(primary, "停止", false, true);
            primary.setEnabled(!submitting);
            primary.setContentDescription("停止当前任务");
            primary.setOnClickListener(v -> host.onStop());
        } else {
            style(primary, "发送", true, false);
            primary.setEnabled(!submitting && (draft().trim().length() > 0 || !attachments.isEmpty()));
            primary.setContentDescription("提交新任务");
            primary.setOnClickListener(v -> submitPrimary());
        }
    }

    private void renderAttachments() {
        attachmentRow.removeAllViews();
        attachmentScroll.setVisibility(attachments.isEmpty() ? View.GONE : View.VISIBLE);
        for (int i = 0; i < attachments.size(); i++) {
            final JSONObject item = attachments.get(i);
            String name = item.optString("name", "附件");
            Button chip = button(name + "  ×", new View.OnClickListener() {
                @Override public void onClick(View v) {
                    attachments.remove(item);
                    renderAttachments();
                    updateActionState();
                }
            }, false);
            chip.setMaxWidth(dp(180));
            chip.setSingleLine(true);
            chip.setEllipsize(TextUtils.TruncateAt.END);
            attachmentRow.addView(chip);
        }
    }

    private Button button(String label, View.OnClickListener listener, boolean accent) {
        Button b = new Button(context);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(12);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setMinHeight(dp(OverlayUi.TOUCH_TARGET_DP));
        b.setMinimumHeight(dp(OverlayUi.TOUCH_TARGET_DP));
        b.setPadding(dp(12), dp(8), dp(12), dp(8));
        b.setOnClickListener(listener);
        style(b, label, accent, false);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                dp(OverlayUi.TOUCH_TARGET_DP));
        lp.rightMargin = dp(6);
        b.setLayoutParams(lp);
        return b;
    }

    private void style(Button b, String label, boolean accent, boolean danger) {
        b.setText(label);
        b.setTextColor(accent ? OverlayUi.BRAND_INK : danger ? OverlayUi.ERROR : OverlayUi.TEXT);
        b.setBackground(background(accent ? OverlayUi.PRIMARY : OverlayUi.SURFACE_HIGH,
                accent ? OverlayUi.PRIMARY : OverlayUi.STROKE));
    }

    private android.graphics.drawable.GradientDrawable background(int fill, int stroke) {
        android.graphics.drawable.GradientDrawable bg =
                new android.graphics.drawable.GradientDrawable();
        bg.setColor(fill);
        bg.setCornerRadius(dp(14));
        bg.setStroke(dp(1), stroke);
        return bg;
    }

    private int dp(int value) {
        return (int) (value * context.getResources().getDisplayMetrics().density + 0.5f);
    }
}
