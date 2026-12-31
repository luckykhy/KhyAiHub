package com.khyos.khy_os_client.bridge;

import android.content.Context;
import android.media.session.MediaController;
import android.media.session.MediaSessionManager;
import android.service.notification.NotificationListenerService;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.List;

/** Bridge tool: control local media playback via MediaSession. */
public final class MusicControlTool {
    private MusicControlTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            String action = args.optString("action", "status");
            Context ctx = Tools.ctxRef();
            if (ctx == null) {
                return error("music_unavailable", "桥未初始化", "在 App 内调用");
            }
            MediaSessionManager msm = (MediaSessionManager) ctx.getSystemService(Context.MEDIA_SESSION_SERVICE);
            if (msm == null) {
                return error("music_unavailable", "MediaSession 不可用", "设备不支持");
            }
            List<MediaController> controllers;
            try {
                controllers = msm.getActiveSessions(new android.content.ComponentName(ctx, MusicControlTool.class));
            } catch (SecurityException e) {
                return error("music_unavailable", "需要通知访问权限", "在设置中开启通知访问");
            }
            if (controllers == null || controllers.isEmpty()) {
                return error("music_unavailable", "未找到活跃播放器", "先打开一个播放器 App");
            }
            MediaController mc = controllers.get(0);
            MediaController.TransportControls tc = mc.getTransportControls();
            if (action.equals("play")) tc.play();
            else if (action.equals("pause")) tc.pause();
            else if (action.equals("next")) tc.skipToNext();
            else if (action.equals("prev")) tc.skipToPrevious();
            else if (action.equals("stop")) tc.stop();
            else if (!action.equals("status")) {
                return error("invalid_arguments", "未知 action：" + action, "action 取 play/pause/next/prev/stop/status");
            }
            result.put("ok", true);
            result.put("action", action);
            result.put("package", mc.getPackageName());
            android.media.MediaMetadata md = mc.getMetadata();
            if (md != null) {
                result.put("title", md.getString(android.media.MediaMetadata.METADATA_KEY_TITLE));
                result.put("artist", md.getString(android.media.MediaMetadata.METADATA_KEY_ARTIST));
            }
            result.put("state", mc.getPlaybackState() == null ? -1 : mc.getPlaybackState().getState());
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("code", "music_failed");
                result.put("error", e.getMessage());
            } catch (JSONException ignored) {}
        }
        return result;
    }

    private static JSONObject error(String code, String message, String fix) throws JSONException {
        JSONObject o = new JSONObject();
        o.put("ok", false);
        o.put("code", code);
        o.put("error", message);
        o.put("fix", fix);
        return o;
    }
}