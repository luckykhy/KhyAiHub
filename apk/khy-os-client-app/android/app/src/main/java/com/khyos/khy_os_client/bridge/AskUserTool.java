package com.khyos.khy_os_client.bridge;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public final class AskUserTool {
    private static final int MAX_QUESTIONS = 8;
    private static final long TIMEOUT_MS = 60_000;

    private AskUserTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            JSONArray qs = args.optJSONArray("questions");
            if (qs == null || qs.length() == 0) {
                return error("invalid_arguments", "缺少 questions", "传入 1-8 题");
            }
            if (qs.length() > MAX_QUESTIONS) {
                return error("too_many_questions", "题目数量超过 " + MAX_QUESTIONS, "每次最多 " + MAX_QUESTIONS + " 题");
            }
            String[] questions = new String[qs.length()];
            String[][] choices = new String[qs.length()][];
            for (int i = 0; i < qs.length(); i++) {
                JSONObject q = qs.getJSONObject(i);
                questions[i] = q.optString("question", "");
                if (questions[i].isEmpty()) {
                    return error("invalid_arguments", "第 " + (i + 1) + " 题缺少 question", "每题需 question");
                }
                JSONArray ch = q.optJSONArray("choices");
                if (ch == null || ch.length() < 2) {
                    return error("invalid_choice", "第 " + (i + 1) + " 题选项少于 2 个", "每题至少 2 个选项");
                }
                choices[i] = new String[ch.length()];
                for (int j = 0; j < ch.length(); j++) {
                    choices[i][j] = ch.optString(j, "");
                    if (choices[i][j].isEmpty()) {
                        return error("invalid_choice", "第 " + (i + 1) + " 题存在空选项", "选项不能为空");
                    }
                }
            }

            AskUserStore.Inquiry inq = AskUserStore.create(questions, choices);

            Context ctx = Tools.ctxRef();
            if (ctx != null) {
                Intent intent = new Intent(ctx, AskUserActivity.class);
                intent.putExtra("inquiry_id", inq.id);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(intent);
            }

            boolean finished = AskUserStore.await(inq, TIMEOUT_MS);
            if (!finished || inq.timeout) {
                result.put("ok", false);
                result.put("code", "timeout");
                result.put("error", "用户未在 " + (TIMEOUT_MS / 1000) + " 秒内完成选择");
                result.put("inquiry_id", inq.id);
                return result;
            }
            if (inq.answers == null) {
                result.put("ok", false);
                result.put("code", "timeout");
                result.put("error", "未收到答案");
                result.put("inquiry_id", inq.id);
                return result;
            }
            JSONArray ansArr = new JSONArray();
            for (String a : inq.answers) ansArr.put(a);
            result.put("ok", true);
            result.put("inquiry_id", inq.id);
            result.put("answers", ansArr);
        } catch (JSONException e) {
            try {
                result.put("ok", false);
                result.put("code", "invalid_arguments");
                result.put("error", e.getMessage());
            } catch (JSONException ignored) {}
        } catch (Exception e) {
            try {
                result.put("ok", false);
                result.put("code", "ask_failed");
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