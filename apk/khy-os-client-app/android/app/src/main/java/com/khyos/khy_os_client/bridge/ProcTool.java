package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public final class ProcTool {
    private ProcTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            String op = args.optString("op", "list");
            if (op.equals("start")) {
                String cmd = args.optString("cmd", null);
                if (cmd == null || cmd.trim().isEmpty()) {
                    return error("invalid_arguments", "缺少 cmd 参数", "传入要执行的命令");
                }
                int timeout = args.optInt("timeout", 0);
                if (ProcRegistry.activeCount() >= ProcRegistry.MAX_JOBS) {
                    return error("too_many_jobs", "并发任务已达上限 " + ProcRegistry.MAX_JOBS,
                            "先 kill 旧任务或等待完成");
                }
                ProcRegistry.Job job = ProcRegistry.start(cmd, timeout > 0 ? timeout : 3600);
                if (job == null) {
                    return error("too_many_jobs", "无法创建任务", "稍后重试");
                }
                result.put("ok", true);
                result.put("job_id", job.id);
                result.put("cmd", job.cmd);
                result.put("started_at", job.startedAt);
            } else if (op.equals("list")) {
                JSONArray arr = new JSONArray();
                for (ProcRegistry.Job j : ProcRegistry.list()) {
                    JSONObject o = new JSONObject();
                    o.put("job_id", j.id);
                    o.put("cmd", j.cmd);
                    o.put("running", j.running);
                    o.put("exit_code", j.exitCode);
                    o.put("killed", j.killed);
                    o.put("started_at", j.startedAt);
                    arr.put(o);
                }
                result.put("ok", true);
                result.put("jobs", arr);
                result.put("count", arr.length());
            } else if (op.equals("poll")) {
                String jobId = args.optString("job_id", null);
                if (jobId == null || jobId.isEmpty()) {
                    return error("invalid_arguments", "缺少 job_id", "传入要查询的任务 id");
                }
                ProcRegistry.Job job = ProcRegistry.get(jobId);
                if (job == null) {
                    return error("job_not_found", "任务不存在：" + jobId, "用 list 查看现有任务");
                }
                result.put("ok", true);
                result.put("job_id", job.id);
                result.put("running", job.running);
                result.put("exit_code", job.exitCode);
                result.put("killed", job.killed);
            } else if (op.equals("log")) {
                String jobId = args.optString("job_id", null);
                if (jobId == null || jobId.isEmpty()) {
                    return error("invalid_arguments", "缺少 job_id", "传入要查询的任务 id");
                }
                ProcRegistry.Job job = ProcRegistry.get(jobId);
                if (job == null) {
                    return error("job_not_found", "任务不存在：" + jobId, "用 list 查看现有任务");
                }
                int tailBytes = args.optInt("tail_bytes", 4096);
                boolean stderr = args.optBoolean("stderr", false);
                String tail = ProcRegistry.tail(job, tailBytes, !stderr);
                result.put("ok", true);
                result.put("job_id", job.id);
                result.put("content", tail);
                result.put("bytes", tail.length());
            } else if (op.equals("kill")) {
                String jobId = args.optString("job_id", null);
                if (jobId == null || jobId.isEmpty()) {
                    return error("invalid_arguments", "缺少 job_id", "传入要终止的任务 id");
                }
                boolean killed = ProcRegistry.kill(jobId);
                if (!killed) {
                    ProcRegistry.Job job = ProcRegistry.get(jobId);
                    if (job == null) {
                        return error("job_not_found", "任务不存在：" + jobId, "用 list 查看现有任务");
                    }
                }
                result.put("ok", true);
                result.put("job_id", jobId);
                result.put("killed", killed);
            } else {
                return error("invalid_arguments", "未知 op：" + op, "op 取 start/list/poll/log/kill");
            }
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("code", "proc_failed");
                result.put("error", e.getMessage());
            } catch (Exception ignored) {}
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