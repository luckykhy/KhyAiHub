package com.khyos.khy_os_client.bridge;

public final class PetPolicy {
    private PetPolicy() {}

    public enum Mood {
        IDLE("expr_normal"),
        WORKING("act_walk"),
        APPROVAL("act_flash"),
        SUCCESS("act_wave"),
        ERROR("expr_dizzy"),
        NOTICE("act_jump"),
        CONNECTED("expr_love");

        public final String asset;

        Mood(String asset) {
            this.asset = asset;
        }
    }

    public static final class Snapshot {
        public String taskPhase = "idle";
        public String lastAction = "";
        public String thinkingHint = "";
        public String pendingTool = "";
        public String pendingTarget = "";
        public String result = "";
        public String error = "";
        public int stepIndex;
        public int totalSteps;
        public boolean pcConnected;
        public boolean bridgeRunning;
        public boolean notificationsEnabled;
        public int notificationPending;

    }

    public static final class Decision {
        public final Mood mood;
        public final String asset;
        public final String bubble;

        Decision(Mood mood, String asset, String bubble) {
            this.mood = mood;
            this.asset = asset;
            this.bubble = bubble;
        }
    }

    public static Decision decide(Snapshot s) {
        if (s == null) return new Decision(Mood.IDLE, Mood.IDLE.asset, "Khy 桌宠已就绪");

        if (hasApproval(s) || "awaiting_approval".equals(s.taskPhase)) {
            String target = joinNonEmpty(s.pendingTool, s.pendingTarget);
            return new Decision(Mood.APPROVAL, Mood.APPROVAL.asset,
                    target.isEmpty() ? "等待审批：打开 KhyAiHub 查看待确认操作" : "待审批：" + target);
        }
        if (isWorking(s.taskPhase)) {
            String progress = s.totalSteps > 0
                    ? "（" + Math.max(0, s.stepIndex) + "/" + s.totalSteps + "）"
                    : "";
            String action = firstNonEmpty(s.lastAction, s.thinkingHint, "正在执行任务");
            return new Decision(Mood.WORKING, Mood.WORKING.asset, action + progress);
        }
        if ("error".equals(s.taskPhase) || "cancelled".equals(s.taskPhase)) {
            String reason = firstNonEmpty(s.error, s.lastAction,
                    "cancelled".equals(s.taskPhase) ? "任务已取消" : "任务执行失败");
            return new Decision(Mood.ERROR, Mood.ERROR.asset, reason);
        }
        if ("done".equals(s.taskPhase)) {
            String result = abbreviate(s.result, 80);
            return new Decision(Mood.SUCCESS, Mood.SUCCESS.asset,
                    result.isEmpty() ? "任务完成" : "任务完成：" + result);
        }
        if (s.notificationPending > 0) {
            return new Decision(Mood.NOTICE, Mood.NOTICE.asset,
                    "收到通知：" + s.notificationPending + " 条待处理");
        }
        if (s.pcConnected) {
            return new Decision(Mood.CONNECTED, Mood.CONNECTED.asset, "电脑已连接：auth:ok");
        }
        if (!s.bridgeRunning) {
            return new Decision(Mood.IDLE, Mood.IDLE.asset,
                    "桥服务未运行：可在 KhyAiHub 设置中重新启动");
        }
        return new Decision(Mood.IDLE, Mood.IDLE.asset, "Khy 桌宠待命中");
    }

    public static boolean isWorking(String phase) {
        return "thinking".equals(phase) || "acting".equals(phase)
                || "reflecting".equals(phase);
    }

    public static boolean hasApproval(Snapshot s) {
        return s != null && (!s.pendingTool.trim().isEmpty()
                || !s.pendingTarget.trim().isEmpty());
    }

    private static String joinNonEmpty(String first, String second) {
        String a = safe(first);
        String b = safe(second);
        if (a.isEmpty()) return b;
        if (b.isEmpty() || a.equals(b)) return a;
        return a + " → " + b;
    }

    private static String firstNonEmpty(String... values) {
        for (String value : values) {
            String text = safe(value);
            if (!text.isEmpty()) return text;
        }
        return "";
    }

    private static String safe(String value) {
        return value == null ? "" : value.trim();
    }

    private static String abbreviate(String value, int max) {
        String text = safe(value);
        if (text.length() <= max) return text;
        return text.substring(0, Math.max(0, max - 1)) + "…";
    }
}
