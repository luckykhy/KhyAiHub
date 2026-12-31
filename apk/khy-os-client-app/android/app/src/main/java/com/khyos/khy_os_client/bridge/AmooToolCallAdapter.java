package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/** Maps Amoo's internal tool calls to the tool contract the request advertises. */
public final class AmooToolCallAdapter {
    public static final String CONTRACT_ZCODE = "zcode";
    public static final String CONTRACT_FLUTTER = "flutter";
    public static final String CONTRACT_MIXED = "mixed";
    public static final String CONTRACT_NONE = "none";
    public static final String CONTRACT_AMBIGUOUS = "ambiguous";

    private static final String[] AMOO_NAMES = {"read", "write", "edit", "exec"};
    private static final String[] ZCODE_NAMES = {"Read", "Write", "Edit", "Bash"};
    private static final String[] FLUTTER_NAMES = {
            "read_file", "write_file", "edit_file", "exec_shell"
    };

    private AmooToolCallAdapter() {}

    public static final class AdaptationResult {
        public final JSONArray calls;
        public final String contract;
        public final int rawCount;
        public final int adaptedCount;
        public final JSONObject droppedByReason;

        private AdaptationResult(JSONArray calls, String contract, int rawCount,
                                 JSONObject droppedByReason) {
            this.calls = calls;
            this.contract = contract;
            this.rawCount = rawCount;
            this.adaptedCount = calls.length();
            this.droppedByReason = droppedByReason;
        }
    }

    /** Compatibility entry point; new callers can inspect adaptation accounting. */
    public static JSONArray toOpenAi(JSONArray calls, String workspace, JSONArray tools,
                                      JSONArray messages) {
        return adapt(calls, workspace, tools, messages).calls;
    }

    public static AdaptationResult adapt(JSONArray calls, String workspace, JSONArray tools,
                                           JSONArray messages) {
        JSONArray out = new JSONArray();
        JSONObject dropped = new JSONObject();
        if (calls == null || tools == null) {
            return new AdaptationResult(out, CONTRACT_NONE, 0, dropped);
        }
        Map<String, JSONObject> schemas = toolSchemas(tools);
        boolean zcode = false;
        boolean flutter = false;
        boolean overlapping = false;
        for (int i = 0; i < AMOO_NAMES.length; i++) {
            boolean hasZcode = schemas.containsKey(ZCODE_NAMES[i]);
            boolean hasFlutter = schemas.containsKey(FLUTTER_NAMES[i]);
            zcode |= hasZcode;
            flutter |= hasFlutter;
            overlapping |= hasZcode && hasFlutter;
        }
        String contract = overlapping ? CONTRACT_AMBIGUOUS
                : zcode && flutter ? CONTRACT_MIXED
                : zcode ? CONTRACT_ZCODE : flutter ? CONTRACT_FLUTTER : CONTRACT_NONE;
        for (int i = 0; i < calls.length(); i++) {
            JSONObject call = calls.optJSONObject(i);
            if (call == null) {
                drop(dropped, "malformed_call");
                continue;
            }
            String amooName = call.optString("name", "");
            if ("amoo_ask".equals(amooName) || amooName.startsWith("loop_")) {
                drop(dropped, "self_delegate_forbidden");
                continue;
            }
            JSONObject args = arguments(call);
            if (args == null) {
                drop(dropped, "invalid_arguments");
                continue;
            }
            String rawName = amooName;
            String name;
            JSONObject mapped;
            boolean nativeOnly = false;
            int operation = operationIndex(amooName);
            if (operation >= 0) {
                boolean hasZcode = schemas.containsKey(ZCODE_NAMES[operation]);
                boolean hasFlutter = schemas.containsKey(FLUTTER_NAMES[operation]);
                if (hasZcode == hasFlutter) {
                    if (!hasZcode) {
                        nativeOnly = true;
                        name = rawName;
                        mapped = args;
                    } else {
                        drop(dropped, "ambiguous_contract");
                        continue;
                    }
                } else {
                    name = hasZcode ? ZCODE_NAMES[operation] : FLUTTER_NAMES[operation];
                    mapped = mapArguments(operation, hasZcode, args, workspace);
                    if (mapped == null) {
                        drop(dropped, "missing_parameter");
                        continue;
                    }
                }
            } else {
                // Exact-name passthrough is intentionally strict: no aliases and no
                // fuzzy matching. Unknown names stay visible as native-only evidence.
                name = rawName;
                if (!schemas.containsKey(name)) {
                    nativeOnly = true;
                    mapped = args;
                } else {
                    if (!hasRequired(args, schemas.get(name))) {
                        drop(dropped, "missing_parameter");
                        continue;
                    }
                    mapped = args;
                }
            }
            // History is only evidence for the four stateful file/shell operations.
            // GUI actions must be allowed to repeat the same visible interaction.
            if (!nativeOnly && operation >= 0 && alreadyExecuted(messages, name, mapped, operation, workspace)) {
                drop(dropped, "already_executed");
                continue;
            }
            String id = call.optString("id", "");
            if (id.isEmpty()) id = "call_amoo_" + i;
            try {
                JSONObject adapted = new JSONObject()
                        .put("index", out.length())
                        .put("id", id)
                        .put("type", "function")
                        .put("function", new JSONObject()
                                .put("name", name)
                                .put("arguments", mapped.toString()));
                if (nativeOnly) {
                    adapted.put("native_only", true);
                    adapted.put("amoo_tool_call_id", id);
                }
                out.put(adapted);
            } catch (org.json.JSONException ignored) {
                // Skip a malformed call; the final text still remains usable.
                drop(dropped, "malformed_call");
            }
        }
        return new AdaptationResult(out, contract, calls.length(), dropped);
    }

    private static Map<String, JSONObject> toolSchemas(JSONArray tools) {
        Map<String, JSONObject> schemas = new LinkedHashMap<String, JSONObject>();
        for (int i = 0; i < tools.length(); i++) {
            JSONObject tool = tools.optJSONObject(i);
            JSONObject function = tool == null ? null : tool.optJSONObject("function");
            if (function == null) continue;
            String name = function.optString("name", "");
            if (name.isEmpty()) continue;
            JSONObject parameters = function.optJSONObject("parameters");
            schemas.put(name, parameters == null ? new JSONObject() : parameters);
        }
        return schemas;
    }

    private static JSONObject arguments(JSONObject call) {
        if (call == null) return null;
        JSONObject args = call.optJSONObject("arguments");
        if (args != null) return args;
        String encoded = call.optString("arguments", "");
        if (encoded.isEmpty()) return null;
        try {
            return new JSONObject(encoded);
        } catch (org.json.JSONException ignored) {
            return null;
        }
    }

    private static int operationIndex(String name) {
        for (int i = 0; i < AMOO_NAMES.length; i++) {
            if (AMOO_NAMES[i].equals(name)) return i;
        }
        return -1;
    }

    private static JSONObject mapArguments(int operation, boolean zcode, JSONObject args,
                                            String workspace) {
        String pathKey = zcode ? "file_path" : "path";
        try {
            JSONObject mapped = new JSONObject();
            if (operation == 3) {
                String command = stringArgument(args, "command");
                if (command.isEmpty()) return null;
                return mapped.put("command", command);
            }
            String input = stringArgument(args, "path", "file_path", "filePath");
            String path = zcode ? absoluteWindowsPath(input, workspace)
                    : AmooArtifactStore.safeRelativePath(input);
            if (path.isEmpty()) return null;
            mapped.put(pathKey, path);
            if (operation == 1) {
                if (!args.has("content")) return null;
                mapped.put("content", args.opt("content"));
            } else if (operation == 2) {
                String oldText = stringArgument(args, "oldText", "old_string");
                String newText = stringArgument(args, "newText", "new_string");
                if (oldText.isEmpty()) return null;
                mapped.put(zcode ? "old_string" : "oldText", oldText);
                mapped.put(zcode ? "new_string" : "newText", newText);
                mapped.put(zcode ? "replace_all" : "replaceAll",
                        args.optBoolean("replaceAll", args.optBoolean("replace_all", false)));
            }
            return mapped;
        } catch (org.json.JSONException ignored) {
            return null;
        }
    }

    private static String stringArgument(JSONObject args, String... keys) {
        for (String key : keys) {
            Object value = args.opt(key);
            if (value instanceof String) return (String) value;
        }
        return "";
    }

    private static boolean hasRequired(JSONObject args, JSONObject parameters) {
        JSONArray required = parameters.optJSONArray("required");
        if (required == null) return true;
        for (int i = 0; i < required.length(); i++) {
            String key = required.optString(i, "");
            if (key.isEmpty() || args.isNull(key) || !args.has(key)) return false;
        }
        return true;
    }

    private static boolean alreadyExecuted(JSONArray messages, String name, JSONObject args,
                                            int operation, String workspace) {
        if (messages == null) return false;
        for (int i = 0; i < messages.length(); i++) {
            JSONObject message = messages.optJSONObject(i);
            if (message == null || !"assistant".equals(message.optString("role", ""))) continue;
            JSONArray calls = message.optJSONArray("tool_calls");
            if (calls == null) continue;
            for (int j = 0; j < calls.length(); j++) {
                JSONObject call = calls.optJSONObject(j);
                JSONObject function = call == null ? null : call.optJSONObject("function");
                if (function == null) continue;
                int previousOperation = operationForToolName(function.optString("name", ""));
                if (previousOperation != operation) continue;
                try {
                    JSONObject previous = arguments(function);
                    if (previous != null && sameArguments(previous, args, operation, workspace)) {
                        return true;
                    }
                } catch (Throwable ignored) {
                    // Malformed history does not prove the call ran.
                }
            }
        }
        return false;
    }

    private static int operationForToolName(String name) {
        for (int i = 0; i < ZCODE_NAMES.length; i++) {
            if (ZCODE_NAMES[i].equals(name) || FLUTTER_NAMES[i].equals(name)) return i;
        }
        return -1;
    }

    private static boolean sameArguments(JSONObject left, JSONObject right, int operation,
                                         String workspace) {
        if (operation == 3) {
            return stringArgument(left, "command").equals(stringArgument(right, "command"));
        }
        String leftPath = stringArgument(left, "file_path", "path", "filePath");
        String rightPath = stringArgument(right, "file_path", "path", "filePath");
        String root = workspace == null || workspace.trim().isEmpty()
                ? AmooArtifactStore.workspacePath() : workspace.trim();
        if (!relativeToWorkspace(normalizePath(leftPath), normalizePath(root))
                .equals(relativeToWorkspace(normalizePath(rightPath), normalizePath(root)))) {
            return false;
        }
        if (operation == 1) {
            return equalValues(left.opt("content"), right.opt("content"));
        }
        return stringArgument(left, "oldText", "old_string")
                .equals(stringArgument(right, "oldText", "old_string"))
                && stringArgument(left, "newText", "new_string")
                .equals(stringArgument(right, "newText", "new_string"))
                && left.optBoolean("replaceAll", left.optBoolean("replace_all", false))
                == right.optBoolean("replaceAll", right.optBoolean("replace_all", false));
    }

    private static String relativeToWorkspace(String path, String root) {
        String prefix = root.replaceAll("[\\\\/]+$", "") + "/";
        return path.startsWith(prefix) ? path.substring(prefix.length()) : path;
    }

    private static boolean equalValues(Object left, Object right) {
        return left == null ? right == null : left.equals(right);
    }

    private static String normalizePath(String path) {
        return path.replace('\\', '/').toLowerCase(Locale.ROOT);
    }

    private static String absoluteWindowsPath(String input, String workspace) {
        String path = input.trim();
        if (path.isEmpty() || path.indexOf('\0') >= 0) return "";
        String root = workspace == null || workspace.trim().isEmpty()
                ? AmooArtifactStore.workspacePath() : workspace.trim();
        root = root.replaceAll("[\\\\/]+$", "");
        if (root.isEmpty()) return "";
        String normalizedRoot = root.replace('\\', '/');
        String normalizedPath = path.replace('\\', '/');
        String relative;
        if (normalizedPath.matches("(?i)^[a-z]:/.*") || normalizedPath.startsWith("//")) {
            String prefix = normalizedRoot + "/";
            if (!normalizedPath.toLowerCase(Locale.ROOT).startsWith(prefix.toLowerCase(Locale.ROOT))) {
                return "";
            }
            relative = normalizedPath.substring(prefix.length());
        } else {
            relative = AmooArtifactStore.safeRelativePath(path);
        }
        if (relative.isEmpty()) return "";
        return root + "\\" + relative.replace('/', '\\');
    }

    private static void drop(JSONObject dropped, String reason) {
        try {
            dropped.put(reason, dropped.optInt(reason, 0) + 1);
        } catch (org.json.JSONException ignored) {
            // Accounting must never suppress an otherwise usable tool call.
        }
    }
}
