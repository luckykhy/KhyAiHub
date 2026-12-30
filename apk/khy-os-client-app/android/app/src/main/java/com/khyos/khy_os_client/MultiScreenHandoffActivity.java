package com.khyos.khy_os_client;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.nfc.NdefMessage;
import android.nfc.NdefRecord;
import android.nfc.NfcAdapter;
import android.nfc.Tag;
import android.nfc.tech.Ndef;
import android.nfc.tech.NfcV;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Parcelable;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;

/**
 * Reads the NFC label of a Huawei / HONOR laptop (the one used for
 * "碰一碰" multi-screen collaboration) and triggers the PC-side
 * scrcpy mirror via the tap-server HTTP API.
 *
 * Ported from the standalone StepX tag-app into khy-os-client-app
 * so multi-screen collaboration lives in the same APK as the rest
 * of khy-os — no separate install needed.
 *
 * Observed on MateBook D (ISO 15693 / NfcV, UID 9D84037AA6201DE0):
 *   TLV 03 85 <133-byte NDEF message> FE
 *   Record 1: 91 01 2C 'U' 04 "consumer.huawei.com/cn/support/huaweishare/"
 *   Record 2: 52 26 2C "application/vnd.huawei.handoff.ndefmsg"
 *             payload 44 bytes: 80 64 <bt mac 6> <random 32> <pcModel 4 LE>
 *             Huawei = 0x00050000, HONOR = 0x00080000
 * Android's own NDEF detection times out on the second chunk read on
 * StepOS and deactivates the tag, so this Activity uses
 * FLAG_READER_SKIP_NDEF_CHECK and reads NfcV blocks itself.
 */
public class MultiScreenHandoffActivity extends Activity {
    private static final String MIME_HANDOFF = "application/vnd.huawei.handoff.ndefmsg";
    private static final String PREFS = "khy_multiscreen";
    private static final String KEY_ADDR = "pc_addr";
    private static final String KEY_MAC = "last_mac";
    private static final String KEY_MODEL = "last_model";
    private static final String KEY_URI = "last_uri";
    private static final String KEY_PIN = "pin_top";
    private static final String DEFAULT_ADDR = "http://192.168.2.11:8890";

    private static final int C_BG = 0xFFF3F5F9;
    private static final int C_CARD = 0xFFFFFFFF;
    private static final int C_TEXT = 0xFF111827;
    private static final int C_MUTED = 0xFF6B7280;
    private static final int C_PRIMARY = 0xFF2563EB;
    private static final int C_PRIMARY_SOFT = 0xFFEAF1FF;
    private static final int C_GREEN = 0xFF16A34A;
    private static final int C_GREEN_SOFT = 0xFFE7F6EC;
    private static final int C_RED = 0xFFDC2626;
    private static final int C_BORDER = 0xFFE5E7EB;

    private TextView statusView;
    private TextView dumpView;
    private TextView connPill;
    private EditText addrView;
    private CheckBox pinBox;
    private LinearLayout winBox;
    private NfcAdapter nfcAdapter;

    private String lastMac = "";
    private String lastModel = "";
    private String lastUri = "";
    private volatile String cachedBase = DEFAULT_ADDR;
    private volatile boolean cachedPin = true;
    private volatile boolean refreshing = false;

    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private final Runnable pollTask = new Runnable() {
        @Override
        public void run() {
            refreshWindows();
            uiHandler.postDelayed(this, 1200);
        }
    };

    private final NfcAdapter.ReaderCallback readerCallback = new NfcAdapter.ReaderCallback() {
        @Override
        public void onTagDiscovered(Tag tag) {
            handleTag(tag, null);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(buildUi());
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        try {
            getWindow().setStatusBarColor(C_BG);
            getWindow().setNavigationBarColor(C_BG);
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        } catch (Exception ignored) {
        }

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        addrView.setText(prefs.getString(KEY_ADDR, DEFAULT_ADDR));
        cachedBase = baseAddr();
        lastMac = prefs.getString(KEY_MAC, "");
        lastModel = prefs.getString(KEY_MODEL, "");
        lastUri = prefs.getString(KEY_URI, "");
        cachedPin = prefs.getBoolean(KEY_PIN, true);

        nfcAdapter = NfcAdapter.getDefaultAdapter(this);
        if (nfcAdapter == null) {
            setStatus("这台设备没有 NFC 硬件");
        }

        handleIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (nfcAdapter != null) {
            int flags = NfcAdapter.FLAG_READER_NFC_A
                    | NfcAdapter.FLAG_READER_NFC_B
                    | NfcAdapter.FLAG_READER_NFC_F
                    | NfcAdapter.FLAG_READER_NFC_V
                    | NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK;
            try {
                nfcAdapter.enableReaderMode(this, readerCallback, flags, null);
            } catch (Exception e) {
                setStatus("启用 NFC 读卡失败: " + e);
            }
        }
        uiHandler.removeCallbacks(pollTask);
        uiHandler.post(pollTask);
    }

    @Override
    protected void onPause() {
        super.onPause();
        uiHandler.removeCallbacks(pollTask);
        if (nfcAdapter != null) {
            try {
                nfcAdapter.disableReaderMode(this);
            } catch (Exception ignored) {
            }
        }
    }

    private GradientDrawable roundBg(int fill, float radiusDp, int strokeColor, float strokeDp) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(fill);
        g.setCornerRadius(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, radiusDp, getResources().getDisplayMetrics()));
        if (strokeDp > 0) g.setStroke(Math.max(1, dp((int) strokeDp)), strokeColor);
        return g;
    }

    private TextView label(String text, float sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return t;
    }

    private Button makeButton(String text, int style, boolean compact) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, compact ? 12 : 14);
        b.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setStateListAnimator(null);
        int px = compact ? dp(8) : dp(10);
        int py = compact ? dp(5) : dp(10);
        b.setPadding(px, py, px, py);
        if (style == 1) {
            b.setBackground(roundBg(C_PRIMARY, 12, 0, 0));
            b.setTextColor(0xFFFFFFFF);
        } else if (style == 2) {
            b.setBackground(roundBg(C_CARD, 12, C_RED, 1));
            b.setTextColor(C_RED);
        } else {
            b.setBackground(roundBg(C_PRIMARY_SOFT, 12, 0, 0));
            b.setTextColor(C_PRIMARY);
        }
        return b;
    }

    private LinearLayout makeCard() {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setBackground(roundBg(C_CARD, 16, C_BORDER, 1));
        c.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(12);
        c.setLayoutParams(lp);
        return c;
    }

    private View buildUi() {
        ScrollView sv = new ScrollView(this);
        sv.setFillViewport(true);
        sv.setBackgroundColor(C_BG);
        sv.setVerticalScrollBarEnabled(false);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(14), dp(16), dp(20));
        sv.addView(root);

        // ---- header ----
        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = label("多屏协同", 22, C_TEXT, true);
        title.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        head.addView(title);
        connPill = label("● 检测中…", 12, C_MUTED, true);
        connPill.setPadding(dp(10), dp(4), dp(10), dp(4));
        connPill.setBackground(roundBg(0xFFE5E7EB, 999, 0, 0));
        head.addView(connPill);
        root.addView(head);

        TextView hint = label("轻碰电脑上的华为 NFC 标签即可连接，也可以点下面的按钮直接连。", 13, C_MUTED, false);
        hint.setPadding(0, dp(6), 0, dp(12));
        root.addView(hint);

        // ---- connect card ----
        LinearLayout connCard = makeCard();
        connCard.addView(label("电脑地址", 12, C_MUTED, true));

        addrView = new EditText(this);
        addrView.setHint("例如 http://192.168.2.11:8890");
        addrView.setHintTextColor(0xFF9CA3AF);
        addrView.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        addrView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        addrView.setTextColor(C_TEXT);
        addrView.setSingleLine(true);
        addrView.setBackground(roundBg(0xFFF9FAFB, 10, C_BORDER, 1));
        addrView.setPadding(dp(12), dp(10), dp(12), dp(10));
        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        alp.topMargin = dp(6);
        alp.bottomMargin = dp(10);
        connCard.addView(addrView, alp);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);

        Button pingBtn = makeButton("测试连接", 0, false);
        pingBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                saveAddr();
                new Thread(new Runnable() {
                    @Override
                    public void run() {
                        String r = httpGet(cachedBase + "/ping");
                        setStatus("电脑端: " + r);
                    }
                }).start();
            }
        });
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        blp.rightMargin = dp(8);
        row.addView(pingBtn, blp);

        Button resendBtn = makeButton("连接电脑（不用碰）", 1, false);
        resendBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                saveAddr();
                triggerPc();
            }
        });
        row.addView(resendBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.6f));
        connCard.addView(row);
        root.addView(connCard);

        // ---- actions card ----
        LinearLayout actCard = makeCard();
        LinearLayout row2 = new LinearLayout(this);
        row2.setOrientation(LinearLayout.HORIZONTAL);

        Button newWinBtn = makeButton("新开窗口", 1, false);
        newWinBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                saveAddr();
                showAppPicker();
            }
        });
        LinearLayout.LayoutParams b2 = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        b2.rightMargin = dp(8);
        row2.addView(newWinBtn, b2);

        Button closeBtn = makeButton("关闭全部", 2, false);
        closeBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                saveAddr();
                final String base = cachedBase;
                new Thread(new Runnable() {
                    @Override
                    public void run() {
                        String r = httpGet(base + "/close");
                        setStatus("关闭全部窗口: " + r);
                        try { Thread.sleep(400); } catch (InterruptedException ignored) {}
                        refreshWindows();
                    }
                }).start();
            }
        });
        row2.addView(closeBtn, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        actCard.addView(row2);

        pinBox = new CheckBox(this);
        pinBox.setText("连接 / 新窗口时固定在最前（置顶）");
        pinBox.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        pinBox.setTextColor(C_TEXT);
        try { pinBox.setButtonTintList(ColorStateList.valueOf(C_PRIMARY)); } catch (Exception ignored) {}
        pinBox.setChecked(cachedPin);
        pinBox.setPadding(0, dp(8), 0, 0);
        pinBox.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
            @Override
            public void onCheckedChanged(android.widget.CompoundButton buttonView, boolean isChecked) {
                cachedPin = isChecked;
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putBoolean(KEY_PIN, isChecked).apply();
            }
        });
        actCard.addView(pinBox);

        statusView = label("等待碰一碰…", 13, C_MUTED, false);
        statusView.setPadding(0, dp(6), 0, 0);
        actCard.addView(statusView);
        root.addView(actCard);

        // ---- windows card ----
        LinearLayout winCard = makeCard();
        LinearLayout winHead = new LinearLayout(this);
        winHead.setOrientation(LinearLayout.HORIZONTAL);
        winHead.setGravity(Gravity.CENTER_VERTICAL);
        TextView winTitle = label("电脑上的窗口", 15, C_TEXT, true);
        winTitle.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        winHead.addView(winTitle);
        Button refreshBtn = makeButton("刷新", 0, true);
        refreshBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                refreshWindows();
            }
        });
        winHead.addView(refreshBtn);
        winCard.addView(winHead);

        winBox = new LinearLayout(this);
        winBox.setOrientation(LinearLayout.VERTICAL);
        winBox.setPadding(0, dp(4), 0, 0);
        winCard.addView(winBox);
        root.addView(winCard);

        // ---- tag dump card ----
        LinearLayout dumpCard = makeCard();
        dumpCard.addView(label("标签信息", 15, C_TEXT, true));
        dumpView = new TextView(this);
        dumpView.setTypeface(Typeface.MONOSPACE);
        dumpView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        dumpView.setTextColor(C_MUTED);
        dumpView.setText("（尚未读到标签）");
        dumpView.setTextIsSelectable(true);
        dumpView.setPadding(0, dp(6), 0, 0);
        dumpCard.addView(dumpView);
        root.addView(dumpCard);

        return sv;
    }

    private int dp(int v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    private void saveAddr() {
        String a = addrView.getText().toString().trim();
        cachedBase = baseAddr();
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_ADDR, a).apply();
    }

    private String baseAddr() {
        String a = addrView.getText().toString().trim();
        while (a.endsWith("/")) {
            a = a.substring(0, a.length() - 1);
        }
        return a;
    }

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!NfcAdapter.ACTION_NDEF_DISCOVERED.equals(action)
                && !NfcAdapter.ACTION_TECH_DISCOVERED.equals(action)) {
            return;
        }
        triggerPc();
        Tag tag = intent.getParcelableExtra(NfcAdapter.EXTRA_TAG);
        NdefMessage msg = null;
        Parcelable[] raw = intent.getParcelableArrayExtra(NfcAdapter.EXTRA_NDEF_MESSAGES);
        if (raw != null && raw.length > 0 && raw[0] instanceof NdefMessage) {
            msg = (NdefMessage) raw[0];
        }
        handleTag(tag, msg);
    }

    private void handleTag(Tag tag, NdefMessage knownMsg) {
        if (tag == null) {
            setStatus("没有拿到标签对象");
            return;
        }
        boolean hasNfcv = false;
        for (String t : tag.getTechList()) {
            if (t != null && t.endsWith("NfcV")) { hasNfcv = true; break; }
        }
        if (hasNfcv) {
            triggerPc();
        }
        final StringBuilder out = new StringBuilder();
        out.append("UID: ").append(bytesToHex(tag.getId())).append('\n');
        out.append("Tech: ");
        for (String t : tag.getTechList()) {
            out.append(t).append(' ');
        }
        out.append('\n');

        lastMac = "";
        lastModel = "";
        lastUri = "";

        byte[] rawMem = null;
        NfcV nfcv = NfcV.get(tag);
        if (nfcv != null) {
            rawMem = readNfcvMemory(tag, out);
        }

        if (rawMem != null && rawMem.length > 0) {
            parseNdefFromRaw(rawMem, out);
        }

        NdefMessage msg = knownMsg;
        if (msg == null && lastMac.isEmpty()) {
            Ndef ndef = Ndef.get(tag);
            if (ndef != null) {
                try {
                    ndef.connect();
                    out.append("\nNDEF type: ").append(ndef.getType()).append('\n');
                    out.append("Writable: ").append(ndef.isWritable()).append(", maxSize: ").append(ndef.getMaxSize()).append('\n');
                    msg = ndef.getNdefMessage();
                    out.append("getNdefMessage: ").append(msg == null ? "null" : (msg.getByteArrayLength() + " bytes")).append('\n');
                } catch (Exception e) {
                    out.append("读取 NDEF 失败: ").append(e).append('\n');
                } finally {
                    try {
                        ndef.close();
                    } catch (Exception ignored) {
                    }
                }
            }
        }
        if (msg != null) {
            parseNdefBytes(msg.toByteArray(), out);
        }

        final String dump = out.toString();
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                dumpView.setText(dump);
                if (!lastMac.isEmpty()) {
                    setStatus("已解析: 电脑蓝牙 " + lastMac + " / 型号 " + (lastModel.isEmpty() ? "?" : lastModel) + " → 正在通知电脑…");
                } else {
                    setStatus("已读到标签（未识别出华为 handoff 数据）");
                }
            }
        });
        writeDump(dump);

        if (!lastMac.isEmpty() || !lastModel.isEmpty()) {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                    .putString(KEY_MAC, lastMac)
                    .putString(KEY_MODEL, lastModel)
                    .putString(KEY_URI, lastUri)
                    .apply();
            triggerPc();
        }
    }

    private byte[] nfcvTransceive(Tag tag, byte[] cmd) throws Exception {
        NfcV v = NfcV.get(tag);
        if (v == null) throw new Exception("no NfcV tech");
        try {
            v.connect();
            return v.transceive(cmd);
        } finally {
            try {
                v.close();
            } catch (Exception ignored) {
            }
        }
    }

    private byte[] readNfcvMemory(Tag tag, StringBuilder out) {
        out.append("\n=== NfcV raw memory ===\n");
        byte[] uid = tag.getId();
        byte[] uidRev = reverse(uid);

        boolean singleOk = false;
        boolean multiOk = false;
        int singleFlags = -1;
        String[] probeNames = {"flags02 read blk0", "flags00 read blk0", "flags02 multiread blk0-3",
                "flags22 addr(uid) read blk0", "flags22 addr(uidRev) read blk0", "flags02 sysinfo"};
        byte[][] probes = new byte[6][];
        probes[0] = new byte[]{(byte) 0x02, (byte) 0x20, 0x00};
        probes[1] = new byte[]{(byte) 0x00, (byte) 0x20, 0x00};
        probes[2] = new byte[]{(byte) 0x02, (byte) 0x23, 0x00, 0x03};
        probes[3] = new byte[11];
        probes[3][0] = 0x22; probes[3][1] = 0x20;
        System.arraycopy(uid, 0, probes[3], 2, 8);
        probes[3][10] = 0x00;
        probes[4] = new byte[11];
        probes[4][0] = 0x22; probes[4][1] = 0x20;
        System.arraycopy(uidRev, 0, probes[4], 2, 8);
        probes[4][10] = 0x00;
        probes[5] = new byte[]{(byte) 0x02, (byte) 0x2B};

        int working = -1;
        for (int i = 0; i < probes.length; i++) {
            try {
                byte[] r = nfcvTransceive(tag, probes[i]);
                out.append(probeNames[i]).append(" -> ").append(r == null ? "null" : bytesToHex(r)).append('\n');
                if (r != null && r.length >= 5) {
                    working = i;
                    if (i == 0 || i == 1) { singleOk = true; singleFlags = i == 0 ? 0x02 : 0x00; }
                    if (i == 2) multiOk = true;
                    break;
                }
            } catch (Exception e) {
                out.append(probeNames[i]).append(" err: ").append(e).append('\n');
            }
        }
        if (working < 0) {
            out.append("所有 NfcV 读取方式都失败\n");
            return null;
        }

        if (!multiOk && working != 2) {
            try {
                byte[] r = nfcvTransceive(tag, new byte[]{(byte) 0x02, (byte) 0x23, 0x00, 0x03});
                out.append("multiread probe -> ").append(r == null ? "null" : bytesToHex(r)).append('\n');
                if (r != null && r.length >= 1 + 16) multiOk = true;
            } catch (Exception e) {
                out.append("multiread probe err: ").append(e).append('\n');
            }
        }

        ByteArrayOutputStream mem = new ByteArrayOutputStream();
        int block = 0;
        int consecutiveFails = 0;
        while (block < 80) {
            byte[] data = null;
            Exception lastErr = null;
            if (multiOk) {
                for (int attempt = 0; attempt < 2 && data == null; attempt++) {
                    try {
                        byte[] r = nfcvTransceive(tag, new byte[]{(byte) 0x02, (byte) 0x23, (byte) block, 0x03});
                        if (r != null && r.length >= 1 + 16) {
                            data = new byte[16];
                            System.arraycopy(r, 1, data, 0, 16);
                        } else {
                            lastErr = new Exception("short " + (r == null ? "null" : bytesToHex(r)));
                        }
                    } catch (Exception e) {
                        lastErr = e;
                        try { Thread.sleep(30); } catch (InterruptedException ignored) {}
                    }
                }
            }
            if (data == null && singleOk) {
                byte[] one = new byte[4];
                boolean ok = true;
                for (int k = 0; k < 4; k++) {
                    byte[] d = null;
                    for (int attempt = 0; attempt < 2 && d == null; attempt++) {
                        try {
                            byte[] r = nfcvTransceive(tag, new byte[]{(byte) singleFlags, (byte) 0x20, (byte) (block + k)});
                            if (r != null && r.length >= 5) {
                                d = new byte[4];
                                System.arraycopy(r, 1, d, 0, 4);
                            } else {
                                lastErr = new Exception("short " + (r == null ? "null" : bytesToHex(r)));
                            }
                        } catch (Exception e) {
                            lastErr = e;
                            try { Thread.sleep(30); } catch (InterruptedException ignored) {}
                        }
                    }
                    if (d == null) { ok = false; break; }
                    System.arraycopy(d, 0, one, k * 4, 4);
                }
                if (ok) data = one;
            }
            if (data != null) {
                mem.write(data, 0, data.length);
                for (int k = 0; k < data.length / 4; k++) {
                    byte[] d = new byte[4];
                    System.arraycopy(data, k * 4, d, 0, 4);
                    out.append(String.format("blk %03d: %s\n", block + k, bytesToHex(d)));
                }
                block += data.length / 4;
                consecutiveFails = 0;
            } else {
                out.append(String.format("blk %03d: err %s\n", block, lastErr));
                block++;
                consecutiveFails++;
                if (consecutiveFails >= 3) break;
            }
        }
        byte[] all = mem.toByteArray();
        out.append("raw hex: ").append(bytesToHex(all)).append('\n');
        return all;
    }

    private void parseNdefFromRaw(byte[] raw, StringBuilder out) {
        for (int start = 4; start + 1 < raw.length; start++) {
            if ((raw[start] & 0xff) != 0x03) continue;
            int len = raw[start + 1] & 0xff;
            int msgOff = start + 2;
            if (len == 0xff) {
                if (start + 3 >= raw.length) break;
                len = ((raw[start + 2] & 0xff) << 8) | (raw[start + 3] & 0xff);
                msgOff = start + 4;
            }
            if (len <= 0) continue;
            int avail = raw.length - msgOff;
            if (avail <= 0) continue;
            out.append("\nNDEF TLV at raw offset ").append(start).append(", declared len=").append(len)
                    .append(", available=").append(avail);
            if (avail < len) out.append(" (TRUNCATED)");
            out.append('\n');
            byte[] ndef = new byte[Math.min(avail, len)];
            System.arraycopy(raw, msgOff, ndef, 0, ndef.length);
            parseNdefBytes(ndef, out);
            return;
        }
        out.append("No NDEF TLV found in raw memory\n");
    }

    private void parseNdefBytes(byte[] ndef, StringBuilder out) {
        out.append("\n=== NDEF (").append(ndef.length).append(" bytes) ===\n");
        int p = 0;
        int recNo = 0;
        while (p + 3 <= ndef.length) {
            recNo++;
            int hdr = ndef[p] & 0xff;
            int tnf = hdr & 0x07;
            boolean sr = (hdr & 0x10) != 0;
            boolean il = (hdr & 0x08) != 0;
            int typeLen = ndef[p + 1] & 0xff;
            long payloadLen;
            int q = p + 3;
            if (sr) {
                payloadLen = ndef[p + 2] & 0xff;
            } else {
                if (p + 6 > ndef.length) { out.append("record ").append(recNo).append(" header truncated\n"); break; }
                payloadLen = ((long) (ndef[p + 2] & 0xff) << 24) | ((ndef[p + 3] & 0xff) << 16)
                        | ((ndef[p + 4] & 0xff) << 8) | (ndef[p + 5] & 0xff);
                q = p + 6;
            }
            if (il) q++;
            if (q + typeLen > ndef.length) { out.append("record ").append(recNo).append(" type truncated\n"); break; }
            byte[] type = new byte[typeLen];
            System.arraycopy(ndef, q, type, 0, typeLen);
            q += typeLen;
            int remaining = Math.max(0, ndef.length - q);
            int availPayload = (int) Math.min(payloadLen, remaining);
            byte[] payload = new byte[availPayload];
            System.arraycopy(ndef, q, payload, 0, availPayload);
            String typeStr = printable(type);
            out.append("\n-- Record ").append(recNo)
                    .append("  TNF=").append(tnf)
                    .append("  typeLen=").append(typeLen)
                    .append("  payloadLen=").append(payloadLen)
                    .append("  captured=").append(availPayload)
                    .append("  type=").append(typeStr.isEmpty() ? bytesToHex(type) : typeStr)
                    .append('\n');
            out.append("payload hex: ").append(bytesToHex(payload)).append('\n');

            if (tnf == NdefRecord.TNF_WELL_KNOWN && typeLen == 1 && type[0] == 'U') {
                String uri = decodeUri(payload);
                out.append("URI: ").append(uri).append('\n');
                lastUri = uri;
            }
            if (MIME_HANDOFF.equals(typeStr)) {
                parseHandoffBody(payload, out);
            }
            long next = q + payloadLen;
            if (next <= p || next > Integer.MAX_VALUE) break;
            if (next > ndef.length) break;
            p = (int) next;
        }
    }

    private void parseHandoffBody(byte[] p, StringBuilder out) {
        if (p.length < 8) {
            out.append("NfcBody too short: ").append(p.length).append('\n');
            return;
        }
        byte[] mac = new byte[6];
        System.arraycopy(p, 2, mac, 0, 6);
        lastMac = bytesToHex(mac);
        out.append("NfcBody header: ").append(bytesToHex(new byte[]{p[0], p[1]})).append('\n');
        out.append("BT MAC (as stored): ").append(colon(mac)).append('\n');
        out.append("BT MAC (reversed):  ").append(colon(reverse(mac))).append('\n');
        if (p.length >= 40) {
            byte[] rnd = new byte[Math.min(32, p.length - 8)];
            System.arraycopy(p, 8, rnd, 0, rnd.length);
            out.append("Random[").append(rnd.length).append("]: ").append(bytesToHex(rnd)).append('\n');
        }
        if (p.length >= 44) {
            int model = (p[40] & 0xff) | ((p[41] & 0xff) << 8) | ((p[42] & 0xff) << 16) | ((p[43] & 0xff) << 24);
            lastModel = String.format("%08X", model);
            out.append("pcModel: 0x").append(lastModel);
            if (model == 0x00050000) {
                out.append("  (Huawei PC)");
            } else if (model == 0x00080000) {
                out.append("  (HONOR PC)");
            }
            out.append('\n');
        } else {
            out.append("pcModel: not captured (payload truncated at ").append(p.length).append(" bytes)\n");
        }
    }

    private void showAppPicker() {
        final List<String> labels = new ArrayList<>();
        final List<String> pkgs = new ArrayList<>();
        labels.add("桌面 / 启动器（默认）");
        pkgs.add("");
        try {
            PackageManager pm = getPackageManager();
            Intent main = new Intent(Intent.ACTION_MAIN);
            main.addCategory(Intent.CATEGORY_LAUNCHER);
            List<ResolveInfo> apps = pm.queryIntentActivities(main, 0);
            List<String[]> rows = new ArrayList<>();
            HashSet<String> seen = new HashSet<>();
            for (ResolveInfo ri : apps) {
                String pkg = ri.activityInfo.packageName;
                if (pkg.equals(getPackageName())) continue;
                if (!seen.add(pkg)) continue;
                String label = ri.loadLabel(pm).toString();
                rows.add(new String[]{label, pkg});
            }
            Collections.sort(rows, new Comparator<String[]>() {
                @Override
                public int compare(String[] a, String[] b) {
                    return a[0].compareToIgnoreCase(b[0]);
                }
            });
            for (String[] r : rows) {
                labels.add(r[0]);
                pkgs.add(r[1]);
            }
        } catch (Exception e) {
            setStatus("读取应用列表失败: " + e);
        }
        final String[] items = labels.toArray(new String[0]);
        new AlertDialog.Builder(this)
                .setTitle("在新窗口打开…")
                .setItems(items, new android.content.DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(android.content.DialogInterface d, int which) {
                        final String pkg = pkgs.get(which);
                        final String base = baseAddr();
                        final boolean pin = cachedPin;
                        new Thread(new Runnable() {
                            @Override
                            public void run() {
                                String q = "";
                                if (!pkg.isEmpty()) q += "app=" + enc(pkg);
                                if (pin) q += (q.isEmpty() ? "" : "&") + "top=1";
                                String r = httpGet(base + "/new" + (q.isEmpty() ? "" : "?" + q));
                                setStatus("新窗口: " + r);
                                try { Thread.sleep(1800); } catch (InterruptedException ignored) {}
                                refreshWindows();
                            }
                        }).start();
                    }
                })
                .show();
    }

    private void triggerPc() {
        final String url = cachedBase + "/tap?mac=" + enc(lastMac)
                + "&model=" + enc(lastModel) + "&uri=" + enc(lastUri)
                + "&top=" + (cachedPin ? "1" : "0");
        new Thread(new Runnable() {
            @Override
            public void run() {
                String r = httpGet(url);
                setStatus("电脑端响应: " + r);
                try { Thread.sleep(1200); } catch (InterruptedException ignored) {}
                refreshWindows();
            }
        }).start();
    }

    private void refreshWindows() {
        if (refreshing) return;
        saveAddr();
        final String base = baseAddr();
        refreshing = true;
        new Thread(new Runnable() {
            @Override
            public void run() {
                final String r = httpGet(base + "/status");
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        refreshing = false;
                        renderWindows(r);
                    }
                });
            }
        }).start();
    }

    private void renderWindows(String r) {
        if (winBox == null) return;
        int sp = r.indexOf(' ');
        JSONObject o = null;
        if (sp > 0) {
            try {
                o = new JSONObject(r.substring(sp + 1));
            } catch (Exception ignored) {
            }
        }
        if (o == null) {
            if (connPill != null) {
                connPill.setText("● 未连接电脑");
                connPill.setTextColor(C_RED);
                connPill.setBackground(roundBg(0xFFFDECEC, 999, 0, 0));
            }
            winBox.removeAllViews();
            TextView err = label("电脑端未响应，请检查地址和网络", 13, C_MUTED, false);
            err.setPadding(0, dp(6), 0, dp(2));
            winBox.addView(err);
            return;
        }
        boolean phone = o.optBoolean("phone", false);
        if (connPill != null) {
            connPill.setText("● 已连接电脑");
            connPill.setTextColor(C_GREEN);
            connPill.setBackground(roundBg(C_GREEN_SOFT, 999, 0, 0));
        }
        JSONArray wins = o.optJSONArray("windows");
        int count = wins == null ? 0 : wins.length();
        winBox.removeAllViews();
        if (count == 0) {
            TextView none = label("没有打开的窗口", 13, C_MUTED, false);
            none.setPadding(0, dp(6), 0, dp(2));
            winBox.addView(none);
            return;
        }
        for (int i = 0; i < count; i++) {
            JSONObject w = wins.optJSONObject(i);
            if (w == null) continue;
            final String title = w.optString("title", "");
            if (title.isEmpty()) continue;
            final boolean topmost = w.optBoolean("topmost", false);
            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(0, dp(6), 0, dp(6));

            TextView t = label(title, 14, C_TEXT, true);
            t.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            row.addView(t);

            if (topmost) {
                TextView tag = label("置顶", 11, C_PRIMARY, true);
                tag.setPadding(dp(6), dp(2), dp(6), dp(2));
                tag.setBackground(roundBg(C_PRIMARY_SOFT, 999, 0, 0));
                LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                tlp.rightMargin = dp(6);
                row.addView(tag, tlp);
            }

            Button pin = makeButton(topmost ? "取消置顶" : "置顶", 0, true);
            LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            plp.rightMargin = dp(6);
            row.addView(pin, plp);
            pin.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    final String base = baseAddr();
                    new Thread(new Runnable() {
                        @Override
                        public void run() {
                            String rr = httpGet(base + "/pin?title=" + enc(title) + "&state=toggle");
                            setStatus("置顶 " + title + ": " + rr);
                            try { Thread.sleep(250); } catch (InterruptedException ignored) {}
                            refreshWindows();
                        }
                    }).start();
                }
            });

            Button close = makeButton("关闭", 2, true);
            row.addView(close, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            close.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    final String base = baseAddr();
                    new Thread(new Runnable() {
                        @Override
                        public void run() {
                            String rr = httpGet(base + "/close?title=" + enc(title));
                            setStatus("关闭 " + title + ": " + rr);
                            try { Thread.sleep(300); } catch (InterruptedException ignored) {}
                            refreshWindows();
                        }
                    }).start();
                }
            });
            winBox.addView(row);

            if (i < count - 1) {
                View divider = new View(this);
                divider.setBackgroundColor(C_BORDER);
                winBox.addView(divider, new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1) / 2)));
            }
        }
    }

    private static String enc(String s) {
        try {
            return URLEncoder.encode(s == null ? "" : s, "UTF-8");
        } catch (Exception e) {
            return "";
        }
    }

    private String httpGet(String u) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(u).openConnection();
            c.setConnectTimeout(2500);
            c.setReadTimeout(2500);
            c.setRequestMethod("GET");
            int code = c.getResponseCode();
            java.io.InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = "";
            if (is != null) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[1024];
                int n;
                while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
                body = new String(bos.toByteArray(), StandardCharsets.UTF_8);
            }
            return code + " " + body;
        } catch (Exception e) {
            return "失败(" + e + ")";
        } finally {
            if (c != null) c.disconnect();
        }
    }

    private void writeDump(String dump) {
        try {
            File dir = getExternalFilesDir(null);
            if (dir == null) return;
            File f = new File(dir, "last_tag.txt");
            FileOutputStream fos = new FileOutputStream(f, false);
            fos.write(dump.getBytes(StandardCharsets.UTF_8));
            fos.close();
        } catch (Exception ignored) {
        }
    }

    private void setStatus(final String s) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (statusView != null) statusView.setText(s);
            }
        });
    }

    private static String decodeUri(byte[] p) {
        if (p.length == 0) return "";
        String[] prefixes = {
                "", "http://www.", "https://www.", "http://", "https://", "tel:", "mailto:",
                "ftp://anonymous:anonymous@", "ftp://ftp.", "ftps://", "sftp://", "smb://",
                "nfs://", "ftp://", "dav://", "news:", "telnet://", "imap:", "rtsp://",
                "urn:", "pop:", "sip:", "sips:", "tftp:", "btspp://", "btl2cap://",
                "btgoep://", "tcpobex://", "irdaobex://", "file://", "urn:epc:id:",
                "urn:epc:tag:", "urn:epc:pat:", "urn:epc:raw:", "urn:epc:", "urn:nfc:"
        };
        int idx = p[0] & 0xff;
        String prefix = idx < prefixes.length ? prefixes[idx] : "";
        return prefix + new String(p, 1, p.length - 1, StandardCharsets.UTF_8);
    }

    private static String printable(byte[] b) {
        for (byte x : b) {
            if (x < 0x20 || x > 0x7e) return "";
        }
        return new String(b, StandardCharsets.US_ASCII);
    }

    private static String colon(byte[] b) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < b.length; i++) {
            if (i > 0) sb.append(':');
            sb.append(String.format("%02X", b[i] & 0xff));
        }
        return sb.toString();
    }

    private static byte[] reverse(byte[] b) {
        byte[] r = new byte[b.length];
        for (int i = 0; i < b.length; i++) r[i] = b[b.length - 1 - i];
        return r;
    }

    private static String bytesToHex(byte[] b) {
        StringBuilder sb = new StringBuilder();
        for (byte x : b) {
            sb.append(String.format("%02X", x & 0xff));
        }
        return sb.toString();
    }
}
