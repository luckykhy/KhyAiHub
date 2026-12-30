package com.khyos.khy_os_client.bridge;

/** Native overlay tokens mirrored from the Flutter dark palette. */
final class OverlayUi {
    static final int PAGE = 0xFF0A0E1C;
    static final int SURFACE = 0xFF121A30;
    static final int SURFACE_HIGH = 0xFF1A2342;
    static final int STROKE = 0xFF263153;
    static final int TEXT = 0xFFEBF0FF;
    static final int TEXT_SECONDARY = 0xFF96A2C5;
    static final int PRIMARY = 0xFFF0A868;
    static final int BRAND_INK = 0xFF14110E;
    static final int SUCCESS = 0xFF3DDC97;
    static final int WARNING = 0xFFFFB74A;
    static final int ERROR = 0xFFFF6B6B;

    static final int TOUCH_TARGET_DP = 48;
    static final int OVERLAY_COLLAPSED_HEIGHT_DP = 56;
    static final int OVERLAY_WIDTH_DP = 360;
    static final int PANEL_DEFAULT_HEIGHT_DP = 480;
    static final int PANEL_MIN_HEIGHT_DP = 240;
    static final float PANEL_MAX_HEIGHT_RATIO = 0.70f;
    static final int RESIZE_HANDLE_DP = 48;
    static final int DRAG_SLOP_DP = 6;

    private OverlayUi() {}

    static boolean isTerminal(String phase) {
        return "done".equals(phase) || "error".equals(phase)
                || "cancelled".equals(phase) || "unknown".equals(phase);
    }

    static boolean isRunning(String phase) {
        return !"idle".equals(phase) && !isTerminal(phase);
    }

    static String phaseLabel(String phase) {
        if ("thinking".equals(phase)) return "在想下一步";
        if ("acting".equals(phase)) return "执行中";
        if ("reflecting".equals(phase)) return "核对结果";
        if ("awaiting_approval".equals(phase)) return "等你批准";
        if ("done".equals(phase)) return "已完成";
        if ("error".equals(phase)) return "出错";
        if ("cancelled".equals(phase)) return "已取消";
        if ("unknown".equals(phase)) return "状态未知";
        return "空闲";
    }

    static int phaseColor(String phase) {
        if ("done".equals(phase)) return SUCCESS;
        if ("error".equals(phase)) return ERROR;
        if ("cancelled".equals(phase)) return TEXT_SECONDARY;
        if ("unknown".equals(phase) || "awaiting_approval".equals(phase)) return WARNING;
        if ("idle".equals(phase)) return TEXT_SECONDARY;
        return PRIMARY;
    }
}
