package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONObject;

/** Maps Amoo's internal tool calls to the OpenAI tool contract ZCode expects. */
public final class AmooToolCallAdapter {
    private AmooToolCallAdapter() {}

    public static JSONArray toOpenAi(JSONArray calls, String workspace, JSONArray tools,
                                      JSONArray messages) {
        JSONArray out = new JSONArray();
        if (calls == null || tools == null) return out;
        for (int i = 0; i < calls.length(); i++) {
            JSONObject call = calls.optJSONObject(i);
            if (call == null) continue;
            String amooName = call.optString("name", "");
            String zcodeName;
            JSONObject args = call.optJSONObject("arguments");
            if (args == null) continue;
            JSONObject mapped = new JSONObject();
            if ("write".equals(amooName)) {
                zcodeName = "Write";
                String path = absolutePath(args.optString("path", ""), workspace);
                if (path.isEmpty()) continue;
                try { mapped.put("file_path", path).put("content", args.optString("content", "")); }
                catch (org.json.JSONException error) { continue; }
            } else if ("read".equals(amooName)) {
                zcodeName = "Read";
                String path = absolutePath(args.optString("path", ""), workspace);
                if (path.isEmpty()) continue;
                try { mapped.put("file_path", path); } catch (org.json.JSONException error) { continue; }
            } else if ("edit".equals(amooName)) {
                zcodeName = "Edit";
                String path = absolutePath(args.optString("path", ""), workspace);
                String oldText = args.optString("oldText", args.optString("old_string", ""));
                String newText = args.optString("newText", args.optString("new_string", ""));
                if (path.isEmpty() || oldText.isEmpty()) continue;
                try {
                    mapped.put("file_path", path).put("old_string", oldText).put("new_string", newText);
                    mapped.put("replace_all", args.optBoolean("replaceAll", args.optBoolean("replace_all", false)));
                } catch (org.json.JSONException error) { continue; }
            } else if ("exec".equals(amooName)) {
                zcodeName = "Bash";
                String command = args.optString("command", "");
                if (command.isEmpty()) continue;
                try { mapped.put("command", command); } catch (org.json.JSONException error) { continue; }
            } else {
                continue;
            }
            if (!hasTool(tools, zcodeName)) continue;
            if (alreadyExecuted(messages, zcodeName, mapped)) continue;
            String id = call.optString("id", "");
            if (id.isEmpty()) id = "call_amoo_" + i;
            try {
                out.put(new JSONObject()
                        .put("index", out.length())
                        .put("id", id)
                        .put("type", "function")
                        .put("function", new JSONObject()
                                .put("name", zcodeName)
                                .put("arguments", mapped.toString())));
            } catch (org.json.JSONException ignored) {
                // Skip a malformed call; the final text still remains usable.
            }
        }
        return out;
    }

    private static boolean alreadyExecuted(JSONArray messages, String name, JSONObject args) {
        if (messages == null) return false;
        for (int i = 0; i < messages.length(); i++) {
            JSONObject message = messages.optJSONObject(i);
            if (message == null || !"assistant".equals(message.optString("role", ""))) continue;
            JSONArray calls = message.optJSONArray("tool_calls");
            if (calls == null) continue;
            for (int j = 0; j < calls.length(); j++) {
                JSONObject call = calls.optJSONObject(j);
                JSONObject function = call == null ? null : call.optJSONObject("function");
                if (function == null || !name.equals(function.optString("name", ""))) continue;
                try {
                    JSONObject previous = new JSONObject(function.optString("arguments", "{}"));
                    if (sameArguments(previous, args)) return true;
                } catch (Throwable ignored) {
                    // Malformed history does not prove the call ran.
                }
            }
        }
        return false;
    }

    private static boolean sameArguments(JSONObject left, JSONObject right) {
        for (String key : new String[] {"file_path", "content", "old_string", "new_string", "command"}) {
            if (left.has(key) || right.has(key)) {
                if (!left.optString(key, "").equals(right.optString(key, ""))) return false;
            }
        }
        return true;
    }

    private static boolean hasTool(JSONArray tools, String name) {
        for (int i = 0; i < tools.length(); i++) {
            JSONObject tool = tools.optJSONObject(i);
            if (tool == null) continue;
            JSONObject function = tool.optJSONObject("function");
            if (function != null && name.equals(function.optString("name", ""))) return true;
        }
        return false;
    }

    private static String absolutePath(String input, String workspace) {
        String relative = AmooArtifactStore.safeRelativePath(input);
        if (relative.isEmpty()) return "";
        String root = workspace == null || workspace.trim().isEmpty()
                ? AmooArtifactStore.workspacePath() : workspace.trim();
        return root.replaceAll("[\\\\/]+$", "") + "\\" + relative.replace('/', '\\');
    }
}
