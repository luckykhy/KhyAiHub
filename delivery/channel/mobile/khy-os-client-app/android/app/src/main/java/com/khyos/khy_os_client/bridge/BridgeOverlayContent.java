// khy-canary: Khy-20261101-010-EH750FJZ
package com.khyos.khy_os_client.bridge;

import android.animation.ValueAnimator;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;

/**
 * 悬浮框内容：桥工作期间常驻屏幕的可见抓手。
 *
 * 两层结构：
 *   - 44dp 状态红绿灯：五态镜片（绿=在线空闲、绿呼吸=忙碌、红=有错误记录、
 *     黄=无障碍未开、灰=桥离线）+ 2 字进度前缀。
 *   - 面板：标题行（三颗状态灯仪表：桥/工作/无障碍）+ 工作区（本轮进行中/
 *     接下来/待发，忙碌换绿）+ 参考区（在线/端口/令牌掩码/写回/上一条错误/
 *     UI 能力/提权/工具数，压暗）+ 刷新、复制令牌、停止桥或关闭悬浮框 + Amoo 行。
 *
 * 本类不创建窗口、不继承 Service；统一宿主负责嵌入根窗口、折叠、启停策略与
 * 无障碍恢复。View 代码构建（不新增 res 资源），显示前不读偏好、不碰磁盘。
 */
public final class BridgeOverlayContent {
    public interface Host {
        Context context();
        void stopBridge();
        void dismissUnifiedOverlay();
        void openAccessibilityRecovery();
        void toast(String message);
    }

    private final Host host;
    private final Handler handler = new Handler(Looper.getMainLooper());

    private View indicator;
    private View panel;
    /** 面板的实时工作区：本轮进行中/接下来/待发——用户开着悬浮窗最想看的部分。 */
    private TextView workText;
    /** 面板的参考区：端口/令牌/UI 能力/提权/工具，压暗弱化，排查时才细看。 */
    private TextView infoText;
    private Button stopOrCloseButton;
    private boolean stopOrCloseOnline;
    private OverlayComposer amooComposer;

    private TextView bubbleText;
    private GradientDrawable bubbleBgIdle;
    private GradientDrawable bubbleBgBusy;
    private GradientDrawable bubbleBgError;
    private GradientDrawable bubbleBgNow;
    private GradientDrawable bubbleBgWarn;
    private GradientDrawable bubbleBgOff;
    /** 忙碌呼吸动画：绿镜片 alpha 255↔90 往返。离开忙碌即取消复位，不空转。 */
    private ValueAnimator busyPulse;
    /** 面板头三颗状态灯的镜片（桥在线/工作/无障碍），颜色由 refreshPanel 回填。 */
    private GradientDrawable ledBridgeBg;
    private GradientDrawable ledWorkBg;
    private GradientDrawable ledA11yBg;

    private boolean updatesRunning;
    private final Runnable ticker = new Runnable() {
        public void run() {
            // Indicator first: refreshPanel early-returns on workText == null once
            // the panel is not attached, so running it first would freeze the badge.
            refreshIndicatorStatus();
            refreshPanel();
            handler.postDelayed(this, 2000);
        }
    };

    public BridgeOverlayContent(Host host) {
        if (host == null) throw new IllegalArgumentException("host == null");
        this.host = host;
    }

    private Context context() { return host.context(); }

    private int dp(int v) {
        return (int) (v * context().getResources().getDisplayMetrics().density);
    }

    // 1.5dp 描边这类小数尺寸走这个重载。
    private int dp(float v) {
        return Math.round(v * context().getResources().getDisplayMetrics().density);
    }

    /** 44dp 状态镜片 + 两字进度；宿主决定把它摆在哪里、怎么拖动。 */
    public View createIndicator() {
        if (indicator != null) return indicator;
        TextView tv = new TextView(context());
        tv.setText("桥");
        tv.setTextColor(Color.WHITE);
        tv.setTextSize(13);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setGravity(Gravity.CENTER);
        tv.setPadding(dp(6), dp(6), dp(6), dp(6));
        tv.setLayoutParams(new LinearLayout.LayoutParams(dp(44), dp(44)));
        // 红绿灯五态镜片，全部预建：GradientDrawable.setColors(int[]) 是 API 24+，
        // minSdk 不保证 24，运行中换渐变不可行；预建实例 + setBackground（API 16+）
        // 无版本风险。旧「渐变=空闲」换成实心绿——红绿灯的语义靠灯色+呼吸表达，
        // 不再靠品牌渐变。
        bubbleBgIdle = lens(0xFF2ECC71);
        bubbleBgBusy = lens(0xFF2ECC71);
        bubbleBgError = lens(0xFFE05252);
        bubbleBgWarn = lens(0xFFFFB300);
        bubbleBgOff = lens(0xFF5A6478);
        bubbleBgNow = bubbleBgIdle;
        tv.setBackground(bubbleBgNow);
        indicator = tv;
        bubbleText = tv;
        refreshIndicatorStatus();
        return indicator;
    }

    /** Embedded bridge content; the unified host owns the panel chrome and window. */
    public LinearLayout createPanel() {
        if (panel != null) return (LinearLayout) panel;
        LinearLayout root = new LinearLayout(context());
        root.setOrientation(LinearLayout.VERTICAL);
        root.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));
        root.setPadding(0, dp(4), 0, 0);

        // 标题行 = 红绿灯仪表。三颗灯把面板自己变成仪表盘：展开第一眼读灯不读字
        // 就知道桥在不在线、干不干活、无障碍缺不缺。拖动与折叠统一归宿主。
        LinearLayout head = new LinearLayout(context());
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = new TextView(context());
        title.setText("桥");
        title.setTextColor(OverlayUi.TEXT);
        title.setTextSize(15);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setPadding(0, dp(4), 0, dp(8));
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        tlp.weight = 1f;
        title.setLayoutParams(tlp);
        head.addView(title);
        head.addView(ledStrip());
        root.addView(head);

        // 工作区与参考区拆两块：旧版一整面 12sp 文字墙把「它现在在干什么」埋进
        // 端口/令牌/提权一堆静态参考里（用户报的「工作状态提示需要优化」）。
        // 工作区 12sp 粗体、忙碌换绿；参考区 11sp 压暗——哪半边会动一眼可辨。
        workText = new TextView(context());
        workText.setTextColor(OverlayUi.TEXT);
        workText.setTextSize(12);
        workText.setTypeface(Typeface.DEFAULT_BOLD);
        workText.setLineSpacing(0, 1.4f);
        workText.setPadding(0, 0, 0, dp(6));
        root.addView(workText);

        infoText = new TextView(context());
        infoText.setTextColor(OverlayUi.TEXT_SECONDARY);
        infoText.setTextSize(11);
        infoText.setLineSpacing(0, 1.4f);
        root.addView(infoText);

        LinearLayout row = new LinearLayout(context());
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.addView(actionButton("刷新", new View.OnClickListener() {
            public void onClick(View v) { refreshPanel(); }
        }, false));
        row.addView(actionButton("复制令牌", new View.OnClickListener() {
            public void onClick(View v) { copyToken(); }
        }, false));
        // 按钮按桥是否在线分流：桥在，这一颗停桥；桥不在（用户主动 show 的悬浮框
        // 仍在）时没有桥可停，它就变成关掉这个悬浮框本身。刷新时随在线态更新。
        stopOrCloseOnline = HttpBridge.healthy();
        stopOrCloseButton = actionButton(stopOrCloseOnline ? "停止桥" : "关闭悬浮框",
                new View.OnClickListener() {
                    public void onClick(View v) {
                        if (stopOrCloseOnline) {
                            host.stopBridge();
                            host.toast("桥已停止");
                        } else {
                            host.dismissUnifiedOverlay();
                            host.toast("悬浮框已关闭");
                        }
                    }
                }, true);
        row.addView(stopOrCloseButton);
        root.addView(row);
        // L4 输入行另起一行：320dp 是上面三颗胶囊不裁切的下限，往那一行里
        // 塞更多按钮会把它撑爆。
        root.addView(createAmooComposer());

        panel = root;
        refreshPanel();
        return root;
    }

    /** 更新镜片和面板；面板尚未创建时也保证镜片不冻结。 */
    public void refresh() {
        refreshIndicatorStatus();
        refreshPanel();
    }

    /** 2s ticker + 忙碌呼吸的驱动；可重复调用，不叠加轮询或动画。 */
    public void startUpdates() {
        if (updatesRunning) return;
        updatesRunning = true;
        refresh();
        handler.postDelayed(ticker, 2000);
    }

    public void stopUpdates() {
        updatesRunning = false;
        handler.removeCallbacks(ticker);
        setBusyPulse(false);
    }

    /** 内容是否启用属于宿主策略；内容组件本身始终可用。 */
    public boolean isEnabled() { return true; }

    /** 一片红绿灯镜片：实心灯色 + 深色灯罩厚描边，任何壁纸上都读得出「这是一盏灯」。 */
    private GradientDrawable lens(int color) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setShape(GradientDrawable.OVAL);
        d.setStroke(dp(3), 0xF20E1226);
        return d;
    }

    private LinearLayout createAmooComposer() {
        amooComposer = new OverlayComposer(context(), OverlayComposer.Mode.AMOO,
                new OverlayComposer.Host() {
                    @Override public void onSubmit(String text, JSONArray attachments) {}
                    @Override public void onStop() {}
                    @Override public void onPickAttachments() {
                        host.toast("附件暂仅支持本地 Agent 任务");
                    }
                    @Override public void onComposerFocus(boolean focused) {}
                    @Override public void toast(String message) { host.toast(message); }
                    @Override public void onAmooEnqueue(String text, boolean immediate) {
                        String result;
                        if (!immediate) {
                            int position = AmooLoop.enqueuePrompt(text, false);
                            result = position > 0
                                    ? "已加入 Amoo 队列（第 " + position + " 位）"
                                    : "内容为空，未加入队列";
                            if (position > 0 && amooComposer != null) {
                                amooComposer.restoreDraft("");
                            }
                        } else if (AmooLoop.looksLikeCommand(text)) {
                            result = AmooLoop.runCommandLocally(text);
                        } else {
                            result = AmooLoop.submitPrompt(text);
                        }
                        if (amooComposer != null) amooComposer.setReceipt(result);
                        host.toast(result);
                        refreshPanel();
                    }
                });
        return (LinearLayout) amooComposer.view();
    }

    /**
     * 队首是不是一条 JSON 命令（{@code {"tool":…,"args":{…}}}），而不是一句
     * 给 amoo 的话。
     *
     * 判定不在本类里：AmooLoop.looksLikeCommand 是唯一判据（它问
     * KhyConsole.prepare 有没有认出 tool 字段），这里只是把它读出来给两个地方
     * 用——面板上的「待发」行，和「发送下一笔」那颗按钮。悬浮框自己抄一份 JSON
     * 解析，两边迟早会对「算不算命令」给出不同答案，而那种分歧在 UI 上只看得出
     * 「有时候明明能跑却不让你跑」。
     *
     * 零 IO：pendingPromptHead 是 volatile 镜像读，looksLikeCommand 只做一次
     * JSONObject 解析，都不碰磁盘。ticker 是主线程 2s 路径。
     */
    private static boolean queueHeadIsCommand() {
        return AmooLoop.looksLikeCommand(AmooLoop.pendingPromptHead());
    }

    /** 面板头三颗状态灯：桥在线/工作/无障碍。每颗 = 8dp 镜片 + 9sp 名签，颜色由 refreshPanel 回填。 */
    private LinearLayout ledStrip() {
        LinearLayout strip = new LinearLayout(context());
        strip.setOrientation(LinearLayout.HORIZONTAL);
        strip.setGravity(Gravity.CENTER_VERTICAL);
        ledBridgeBg = led(strip, "桥");
        ledWorkBg = led(strip, "工作");
        ledA11yBg = led(strip, "无障碍");
        return strip;
    }

    private GradientDrawable led(LinearLayout strip, String label) {
        LinearLayout g = new LinearLayout(context());
        g.setOrientation(LinearLayout.HORIZONTAL);
        g.setGravity(Gravity.CENTER_VERTICAL);
        GradientDrawable dot = new GradientDrawable();
        dot.setShape(GradientDrawable.OVAL);
        dot.setColor(0xFF333D5C);
        View v = new View(context());
        v.setBackground(dot);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(dp(8), dp(8));
        dlp.rightMargin = dp(4);
        v.setLayoutParams(dlp);
        TextView t = new TextView(context());
        t.setText(label);
        t.setTextColor(0xFF8A96B8);
        t.setTextSize(9);
        g.addView(v);
        g.addView(t);
        LinearLayout.LayoutParams glp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        glp.rightMargin = dp(10);
        g.setLayoutParams(glp);
        strip.addView(g);
        return dot;
    }

    private Button actionButton(String label, View.OnClickListener l, boolean danger) {
        Button b = new Button(context());
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(danger ? OverlayUi.ERROR : OverlayUi.TEXT);
        b.setTextSize(12);
        b.setPadding(dp(14), dp(8), dp(14), dp(8));
        b.setMinimumWidth(0);
        b.setMinimumHeight(0);
        b.setMinHeight(dp(OverlayUi.TOUCH_TARGET_DP));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(danger ? 0x26FF6B6B : OverlayUi.SURFACE_HIGH);
        bg.setCornerRadius(dp(999));
        bg.setStroke(dp(1), danger ? OverlayUi.ERROR : OverlayUi.STROKE);
        b.setBackground(bg);
        b.setOnClickListener(l);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, dp(OverlayUi.TOUCH_TARGET_DP));
        lp.rightMargin = dp(6);
        b.setLayoutParams(lp);
        return b;
    }

    /**
     * 悬浮框状态红绿灯（五态，按优先级取一盏亮）：
     *   1. 绿呼吸 = 忙碌（进行中的工作最想看，压过一切；镜片 alpha 呼吸 600ms）
     *   2. 红     = 有错误记录（同面板「上一条错误」的数据源；语义是"有记录在案"，
     *      不是"当前这轮在失败"——跑完一轮好的还亮红就说谎了，见 AmooLoop.report
     *      关于它从不清 lastError 的说明）
     *   3. 黄     = 无障碍未开（能力降级、可行动的警告）
     *   4. 灰     = 桥离线（仅悬浮窗独存，不是故障）
     *   5. 绿     = 在线空闲
     *
     * The 44dp size stays put. Only the label and the lens change — two 13sp
     * glyphs still fit inside 44dp minus 6dp padding on each side.
     *
     * Zero IO: every read below is a volatile/cached field. Runs on the main
     * thread every 2s via the ticker, before refreshPanel.
     */
    private void refreshIndicatorStatus() {
        if (indicator == null || bubbleBgNow == null || bubbleText == null) return;
        GradientDrawable want;
        String label;
        if (AmooLoop.busy()) {
            want = bubbleBgBusy;
            String p = AmooLoop.progress().trim();
            label = p.length() == 0 ? "…" : p.substring(0, Math.min(2, p.length()));
        } else if (AmooLoop.lastError().length() > 0) {
            want = bubbleBgError;
            label = "!";
        } else if (!Tools.uiReady()) {
            want = bubbleBgWarn;
            label = "△";
        } else if (!HttpBridge.healthy()) {
            want = bubbleBgOff;
            label = "离";
        } else {
            want = bubbleBgIdle;
            label = "桥";
        }
        setBusyPulse(want == bubbleBgBusy);
        if (want != bubbleBgNow) {
            bubbleBgNow = want;
            indicator.setBackground(want);
        }
        if (!label.equals(bubbleText.getText().toString())) {
            bubbleText.setText(label);
        }
    }

    /**
     * 忙碌呼吸：绿镜片 alpha 255↔90 往返 600ms。常驻动画全屏只批「运行中」这一处
     * ——呼吸就是工作态本身，不是装饰；离开忙碌立即取消并复位，不留空转的循环。
     */
    private void setBusyPulse(boolean on) {
        if (on) {
            if (busyPulse != null) return;
            busyPulse = ValueAnimator.ofInt(255, 90);
            busyPulse.setDuration(600);
            busyPulse.setRepeatCount(ValueAnimator.INFINITE);
            busyPulse.setRepeatMode(ValueAnimator.REVERSE);
            busyPulse.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
                public void onAnimationUpdate(ValueAnimator a) {
                    if (indicator != null && bubbleBgNow == bubbleBgBusy) {
                        bubbleBgBusy.setAlpha((Integer) a.getAnimatedValue());
                        indicator.invalidate();
                    }
                }
            });
            busyPulse.start();
        } else if (busyPulse != null) {
            busyPulse.cancel();
            busyPulse = null;
            bubbleBgBusy.setAlpha(255);
            if (indicator != null) indicator.invalidate();
        }
    }

    private void refreshPanel() {
        if (workText == null || infoText == null) return;
        // Zero file IO: refreshing the panel must not read the disk, and must not
        // create a token as a side effect.
        boolean online = HttpBridge.healthy();
        boolean busy = AmooLoop.busy();
        boolean uiOk = Tools.uiReady();
        long elapsed = AmooLoop.elapsedMs();

        // ── 工作区：用户开着悬浮窗最想知道的「它现在在干什么」。
        // AmooLoop.progress()/elapsedMs() 都是纯内存读，零 IO，跟 currentToken()
        // 同一约束；elapsedMs 只在运行中非 0（见 AmooLoop.java 的说明）。
        StringBuilder w = new StringBuilder();
        String prog = AmooLoop.progress();
        if (prog.length() > 0) {
            // 「本轮」不是修饰：index/total 是本气泡内的序号，每轮从 1 重算，
            // 不写清楚用户会读成整个任务的进度。
            w.append("● 本轮进行中");
            if (elapsed > 0) w.append("（已 ").append(fmtElapsed(elapsed)).append('）');
            w.append('\n')
                    .append(prog.length() > 60 ? prog.substring(0, 60) + "…" : prog);
        } else if (busy) {
            // 反代 ask 通道在跑：没有 progress 文本也要给一行在动的，别让用户
            // 把工作态读成卡死。
            w.append("● 进行中");
            if (elapsed > 0) w.append("（已 ").append(fmtElapsed(elapsed)).append('）');
        } else if (online) {
            // 空闲要说清是「等活」：旧版空闲时只字不提，分不清是等 PC 派活还是桥挂了。
            w.append("○ 空闲 · 等 PC 派活");
        } else {
            // 窗在而桥不在（用户主动 show 的）是合法状态，不是说桥坏了。
            w.append("○ 桥未运行，仅悬浮窗");
        }
        // "接下来" is intent, not outcome: upcoming() reads Amoo's PLAN
        // restatement or derives from mode/busy. lastReport() is deliberately
        // not used here — a result sentence reworded as a plan would be a lie.
        String upcoming = AmooLoop.upcoming();
        if (upcoming.length() > 0) {
            w.append('\n').append("接下来：").append(abbrev(upcoming, 40));
        }
        // L4 待发队列。全是 volatile 镜像读（AmooLoop 的 queueSize/queueHead），
        // 零锁、零 IO —— ticker 是主线程 2s 路径，不能为读计数去抢
        // sendPendingPrompt() 那把会一路走到前台预检的 class 锁。
        int pending = AmooLoop.pendingPromptCount();
        if (pending > 0) {
            w.append('\n').append("待发：").append(pending).append(" 笔 · ")
                    .append(abbrev(AmooLoop.pendingPromptHead(), 24));
            // 队首是 JSON 命令还是提问，写在这一行上（判定见 queueHeadIsCommand）。
            // 两条路的等待时间差一个数量级（就地返回 vs 约 6 分钟），用户看着同一颗
            // 「发送下一笔」按钮，得知道按下去等什么。
            w.append(queueHeadIsCommand() ? "（本地命令）" : "（问 amoo）");
        }
        workText.setText(w.toString());
        // 忙绿闲灰：与气泡红绿灯同一套语义，两处不各说各话。
        workText.setTextColor(busy ? 0xFF7FDFA8 : 0xFFC9D4F2);
        // 面板头三颗灯：判据与气泡红绿灯完全同源（在线/忙碌/无障碍），不另说一套。
        // 灰镜片 0xFF333D5C = 「这路没在动」，黄 = 缺能力，红 = 离线。
        ledBridgeBg.setColor(online ? 0xFF2ECC71 : 0xFFE05252);
        ledWorkBg.setColor(busy ? 0xFF2ECC71 : 0xFF333D5C);
        ledA11yBg.setColor(uiOk ? 0xFF2ECC71 : 0xFFFFB300);

        if (stopOrCloseButton != null && online != stopOrCloseOnline) {
            stopOrCloseOnline = online;
            stopOrCloseButton.setText(online ? "停止桥" : "关闭悬浮框");
        }

        // ── 参考区：排查时才看的静态/半静态信息，压暗、小一号。
        String token = HttpBridge.currentToken();
        String masked = token.length() == 0 ? "未启动"
                : token.length() > 8
                ? token.substring(0, 4) + "…" + token.substring(token.length() - 4)
                : token;
        StringBuilder s = new StringBuilder();
        s.append("状态：").append(online ? "在线" : "离线")
                .append(" · 端口：")
                .append(HttpBridge.port() > 0 ? String.valueOf(HttpBridge.port()) : "未绑定")
                .append(" · 令牌：").append(masked);
        if (pending > 0) {
            String note = AmooLoop.queueNote();
            if (note.length() > 0) {
                s.append('\n').append("上次发送：").append(abbrev(note, 30));
            }
        }
        String wb = AmooLoop.lastWriteBack();
        if (wb.length() > 0) {
            s.append('\n').append("写回：").append(abbrev(wb, 20));
        }
        String err = AmooLoop.lastError();
        if (err.length() > 0) {
            s.append('\n').append("上一条错误：").append(abbrev(err, 24));
        }
        // 无障碍被系统清掉时（force-stop 会触发）把恢复入口直接做在悬浮框上：
        // 通知那条路要 POST_NOTIFICATIONS 运行时权限，用户未必授过，会静默失败；
        // 悬浮框本来就常驻可见、也不需要任何权限，是更可靠的主信号。路由与兜底归宿主。
        s.append('\n').append("UI 能力：").append(uiOk ? "无障碍已开" : "无障碍未开（点此恢复）");
        // 提权通道。零 IO：读的是 exec 上次实测后留下的缓存，不在这里查 binder、
        // 不开 socket。重启后 sidecar 会消失（无 root 无法常驻），所以这行要能把
        // 「该重跑 adb 命令了」说清楚，而不是笼统一个「未提权」。
        String elevation;
        if (Tools.sidecarReady()) {
            elevation = "shell sidecar 已就绪（exec 走 uid 2000）";
        } else {
            String why = Tools.sidecarWhy();
            elevation = "未提权（exec 走 App 自身 uid）"
                    + (why.length() > 0 ? " · " + why : "");
        }
        s.append('\n').append("提权：").append(elevation);
        // 可用数，不是 NAMES.length。悬浮框是用户在「桥好像坏了」时会去看的地方
        // 之一（Tools.java 里 info 那段注释自己这么说），报一个含 8 个调不了的名字
        // 的计数就是让它说谎。
        //
        // 读缓存而不是现探：本类的 ticker 是契约上的零 IO 路径，而每次探测要
        // 8 次 getPackageInfo。缓存由 Tools.refreshAvailability() 在后台刷。
        s.append('\n').append("工具：").append(Tools.availableCount()).append(" 个");
        infoText.setText(s.toString());

        if (uiOk) {
            infoText.setOnClickListener(null);
            infoText.setClickable(false);
        } else {
            infoText.setClickable(true);
            infoText.setOnClickListener(new View.OnClickListener() {
                public void onClick(View v) { host.openAccessibilityRecovery(); }
            });
        }
    }

    /**
     * Panel width is pinned at 320dp (the wider of the two button rows), so every
     * long value must be cut here. AmooLoop.abbreviate is private and appends a
     * character count the panel has no room for, so the panel truncates on its own
     * terms.
     *
     * The bound is expressed in characters rather than pixels because the text
     * view is measured against a fixed width: a value that fits today stops
     * fitting the moment someone lengthens a label, and the failure is silent
     * (an ellipsis) rather than visible. Raise n only with the width.
     */
    private static String abbrev(String s, int n) {
        return s.length() > n ? s.substring(0, n) + "…" : s;
    }

    private static String fmtElapsed(long ms) {
        long s = ms / 1000;
        if (s < 60) return s + " 秒";
        return (s / 60) + " 分 " + String.format("%02d", s % 60) + " 秒";
    }

    private void copyToken() {
        try {
            // currentToken() does zero file IO. ensureToken() would CREATE a token
            // as a side effect of tapping "copy", which is not what the user asked
            // for — and a status/display path doing disk IO is the stall class the
            // per-request-IO ban exists to prevent.
            String token = HttpBridge.currentToken();
            if (token.length() == 0) {
                host.toast("桥尚未启动，没有令牌可复制");
                return;
            }
            ClipboardManager cm = (ClipboardManager) context().getSystemService(Context.CLIPBOARD_SERVICE);
            cm.setPrimaryClip(ClipData.newPlainText("bridge-token", token));
            host.toast("令牌已复制");
        } catch (Throwable t) {
            host.toast("复制失败：" + t.getMessage());
        }
    }
}
