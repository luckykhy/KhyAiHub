package com.khyos.khy_os_client.mgmt;

import android.content.Context;

import com.khyos.khy_os_client.bridge.ShellSidecarClient;
import com.khyos.khy_os_client.shell.ElevationState;
import com.khyos.khy_os_client.shell.ShellSidecarProtocol;

import org.json.JSONObject;

/**
 * The production ShellExecutor: the existing uid-2000 sidecar, nothing else.
 *
 * The elevation switch is checked here because the bridge's exec path has the
 * same gate: turning it off is the user's statement that they no longer want
 * commands running at shell layer, and a control tool that ignored it would be
 * a second, quieter privilege path. The switch is intent; the sidecar PING is
 * device fact — both are reported separately by probe_capabilities.
 */
public final class SidecarShellExecutor implements ShellExecutor {

    private final Context context;

    public SidecarShellExecutor(Context context) {
        this.context = context;
    }

    @Override
    public Result exec(String command, int timeoutSec) {
        return run(command, null, timeoutSec, false);
    }

    @Override
    public Result execWithInput(String command, String stdin, int timeoutSec) {
        return run(command, stdin == null ? "" : stdin, timeoutSec, true);
    }

    private Result run(String command, String stdin, int timeoutSec, boolean withInput) {
        if (context != null && !ElevationState.isEnabled(context)) {
            return Result.unavailable("needs_shell",
                    "提权开关未开启：先在 App 的「激活提权」里打开开关并拉起代理"
                            + "（或调用工具 elevate：op=on 后 op=raise），再重试本操作。");
        }
        int sec = Math.max(1, Math.min(timeoutSec, ShellSidecarProtocol.MAX_TIMEOUT_SEC));
        JSONObject r;
        try {
            r = withInput
                    ? ShellSidecarClient.execWithInput(command, "/sdcard", stdin, sec)
                    : ShellSidecarClient.exec(command, "/sdcard", sec);
        } catch (Throwable t) {
            return Result.unavailable("needs_shell",
                    "shell 2000 通道调用异常：" + t.getClass().getSimpleName());
        }
        if (r == null) {
            String why = ShellSidecarClient.why();
            return Result.unavailable("needs_shell",
                    "shell 2000 通道未就绪" + (why.isEmpty() ? "" : "：" + why));
        }
        if (r.optBoolean("unknownOutcome", false) || "protocol-error".equals(r.optString("code"))) {
            return Result.unavailable("sidecar_unknown_outcome",
                    r.optString("error", "sidecar 回执未知，拒绝把它当成失败或成功"));
        }
        int exit = r.optInt("exit", -1);
        boolean timedOut = r.optBoolean("timed_out", false) || "timeout".equals(r.optString("code"));
        return Result.of(exit, r.optString("out", ""), r.optString("err", ""), timedOut);
    }
}
