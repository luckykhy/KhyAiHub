package com.khyos.khy_os_client.bridge;

import java.util.ArrayList;
import java.util.List;

/** Pure snapshot-to-display projection shared by the capsule and task panel. */
final class OverlayTaskPresentation {
    static final class Result {
        public final String capsuleTitle;
        public final String capsuleSubtitle;
        public final String statusBody;
        public final List<String> metaLines;
        public final boolean approvalVisible;
        public final String approvalTool;
        public final String approvalTarget;

        Result(String capsuleTitle, String capsuleSubtitle, String statusBody,
               List<String> metaLines, boolean approvalVisible,
               String approvalTool, String approvalTarget) {
            this.capsuleTitle = capsuleTitle;
            this.capsuleSubtitle = capsuleSubtitle;
            this.statusBody = statusBody;
            this.metaLines = metaLines;
            this.approvalVisible = approvalVisible;
            this.approvalTool = approvalTool;
            this.approvalTarget = approvalTarget;
        }
    }

    private OverlayTaskPresentation() {}

    static Result project(String phase, String summary, String currentStep,
                          String lastResult, String errorMessage, String hint,
                          String source, String timer, boolean hasScreenshot,
                          String approvalTool, String approvalTarget) {
        String safePhase = phase == null ? "idle" : phase;
        String safeSummary = clean(summary);
        String safeStep = clean(currentStep);
        String safeResult = clean(lastResult);
        String safeError = clean(errorMessage);
        String safeHint = clean(hint);
        String safeTool = clean(approvalTool);
        String safeTarget = clean(approvalTarget);
        boolean approval = "awaiting_approval".equals(safePhase)
                || safeTool.length() > 0;

        String status;
        if (approval) {
            status = "等待授权";
        } else if ("error".equals(safePhase)) {
            status = firstNonEmpty(safeError, safeSummary, "任务出错，请查看详情");
        } else if ("done".equals(safePhase)) {
            status = firstNonEmpty(safeResult, safeSummary, "任务已完成");
        } else if ("cancelled".equals(safePhase)) {
            status = firstNonEmpty(safeResult, safeSummary, "任务已取消，可返回查看");
        } else if ("unknown".equals(safePhase)) {
            status = firstNonEmpty(safeError, safeResult, safeSummary, "任务状态未知，可返回查看");
        } else if ("idle".equals(safePhase)) {
            status = "输入一条指令开始新任务";
        } else {
            status = firstNonEmpty(safeStep, safeSummary, OverlayUi.phaseLabel(safePhase));
        }

        String capsuleTitle = abbrev(capsuleStatus(status), 30);
        String capsuleSubtitle;
        if ("idle".equals(safePhase)) {
            capsuleSubtitle = "点按开始";
        } else if ("done".equals(safePhase)) {
            capsuleSubtitle = "点按展开结果";
        } else if ("error".equals(safePhase)) {
            capsuleSubtitle = "点按展开原因";
        } else if ("cancelled".equals(safePhase)) {
            capsuleSubtitle = "点按展开结果";
        } else if ("unknown".equals(safePhase)) {
            capsuleSubtitle = "点按展开状态";
        } else if (approval) {
            capsuleSubtitle = "点按处理授权";
        } else {
            capsuleSubtitle = clean(timer);
        }

        List<String> meta = new ArrayList<>();
        meta.add("来源：" + ("wechat".equals(source) ? "微信" : "悬浮窗"));
        if (safeHint.length() > 0 && !duplicateOf(safeHint, status)) {
            meta.add("在想：" + abbrev(safeHint, 80));
        }
        if (!hasScreenshot) meta.add("截图：暂无");
        if (safeSummary.length() > 0 && !duplicateOf(safeSummary, status)
                && ("error".equals(safePhase) || !duplicateOf(safeSummary, safeStep))) {
            meta.add("任务：" + abbrev(safeSummary, 80));
        }
        return new Result(capsuleTitle, capsuleSubtitle, status, meta,
                approval, safeTool, safeTarget);
    }

    static String capsuleStatus(String status) {
        String value = clean(status);
        int stepMarker = value.indexOf(" · ");
        if (value.startsWith("第 ") && stepMarker > 0) {
            value = value.substring(stepMarker + 3);
        }
        if (value.contains("识别失败") || value.contains("解析失败")
                || value.contains("点击失败") || value.contains("无法解析")) {
            return "视觉识别失败";
        }
        if (value.contains("正在截取")) return "正在截屏";
        if (value.contains("读取 UI 树")) return "读取界面";
        if (value.contains("OCR 识别")) return "OCR 识别中";
        if (value.contains("返回目标应用")) return "返回目标应用";
        if (value.contains("检查主屏与副屏")) return "检查显示器";
        if (value.contains("正在识别屏幕内容")
                || value.contains("正在识别并点击")
                || value.contains("正在识别屏幕，查找")) {
            return "视觉识别中";
        }
        if (value.contains("屏幕识别完成")) return "识别完成";
        if (value.contains("正在点击识别")) return "正在点击目标";
        return value;
    }

    static boolean duplicateOf(String value, String other) {
        String a = clean(value).replace(" ", "");
        String b = clean(other).replace(" ", "");
        if (a.length() == 0 || b.length() == 0) return false;
        return a.equals(b) || a.contains(b) || b.contains(a);
    }

    static String firstNonEmpty(String... values) {
        for (String value : values) {
            String safe = clean(value);
            if (safe.length() > 0) return safe;
        }
        return "";
    }

    static String clean(String value) {
        if (value == null) return "";
        return value.replaceAll("\\s+", " ").trim();
    }

    static String abbrev(String value, int max) {
        String safe = clean(value);
        return safe.length() <= max ? safe : safe.substring(0, max) + "…";
    }
}
