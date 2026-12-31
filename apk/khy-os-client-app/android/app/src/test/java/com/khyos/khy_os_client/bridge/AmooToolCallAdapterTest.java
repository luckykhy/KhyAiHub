package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/** Contract adaptation is a trust boundary: never invent a tool or its parameters. */
public class AmooToolCallAdapterTest {
    private static final String WORKSPACE = "D:\\Workspace\\Project";

    @Test
    public void mapsAllFourOperationsToZCodeWithAbsoluteWindowsPaths() throws Exception {
        JSONArray calls = new JSONArray()
                .put(call("read", "{\"filePath\":\"docs\\\\a.txt\"}"))
                .put(call("write", new JSONObject().put("path", "docs/a.txt").put("content", "")))
                .put(call("edit", new JSONObject().put("file_path", "docs/a.txt")
                        .put("old_string", "before").put("new_string", "after")
                        .put("replace_all", true)))
                .put(call("exec", "{\"command\":\"pwd\"}"));

        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                calls, WORKSPACE, zcodeTools(), null);

        assertEquals(AmooToolCallAdapter.CONTRACT_ZCODE, result.contract);
        assertEquals(4, result.rawCount);
        assertEquals(4, result.adaptedCount);
        assertTrue(result.droppedByReason.length() == 0);
        assertFunction(result.calls, 0, "Read", "file_path", "D:\\Workspace\\Project\\docs\\a.txt");
        assertFunction(result.calls, 1, "Write", "file_path", "D:\\Workspace\\Project\\docs\\a.txt");
        assertEquals("", arguments(result.calls, 1).getString("content"));
        JSONObject edit = arguments(result.calls, 2);
        assertEquals("before", edit.getString("old_string"));
        assertEquals("after", edit.getString("new_string"));
        assertTrue(edit.getBoolean("replace_all"));
        assertFalse(edit.has("oldText"));
        assertFunction(result.calls, 3, "Bash", "command", "pwd");
    }

    @Test
    public void acceptsWorkspaceAbsolutePathButRejectsOutside() throws Exception {
        AmooToolCallAdapter.AdaptationResult inside = AmooToolCallAdapter.adapt(
                new JSONArray().put(call("read", new JSONObject()
                        .put("path", WORKSPACE + "\\docs\\file.txt"))),
                WORKSPACE, zcodeTools(), null);
        assertEquals(WORKSPACE + "\\docs\\file.txt",
                arguments(inside.calls, 0).getString("file_path"));

        AmooToolCallAdapter.AdaptationResult outside = AmooToolCallAdapter.adapt(
                new JSONArray().put(call("read", new JSONObject()
                        .put("path", "E:\\Other\\file.txt"))),
                WORKSPACE, zcodeTools(), null);
        assertEquals(0, outside.adaptedCount);
        assertEquals(1, outside.droppedByReason.optInt("missing_parameter"));
    }

    @Test
    public void mapsAllFourOperationsToFlutterWithSafeRelativePaths() throws Exception {
        JSONArray calls = new JSONArray()
                .put(call("read", new JSONObject().put("file_path", "docs\\a.txt")))
                .put(call("write", new JSONObject().put("filePath", "docs/a.txt")
                        .put("content", "text")))
                .put(call("edit", new JSONObject().put("path", "docs/a.txt")
                        .put("oldText", "before").put("newText", "after")
                        .put("replaceAll", true)))
                .put(call("exec", new JSONObject().put("command", "pwd")));

        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                calls, WORKSPACE, flutterTools(), null);

        assertEquals(AmooToolCallAdapter.CONTRACT_FLUTTER, result.contract);
        assertEquals(4, result.adaptedCount);
        assertFunction(result.calls, 0, "read_file", "path", "docs/a.txt");
        assertFunction(result.calls, 1, "write_file", "path", "docs/a.txt");
        JSONObject edit = arguments(result.calls, 2);
        assertEquals("before", edit.getString("oldText"));
        assertEquals("after", edit.getString("newText"));
        assertTrue(edit.getBoolean("replaceAll"));
        assertFalse(edit.has("old_string"));
        assertFunction(result.calls, 3, "exec_shell", "command", "pwd");
    }

    @Test
    public void rejectsUnsafeFlutterPaths() throws Exception {
        JSONArray calls = new JSONArray()
                .put(call("read", new JSONObject().put("path", "../secret")))
                .put(call("read", new JSONObject().put("path", "/sdcard/secret")))
                .put(call("read", new JSONObject().put("path", "D:\\secret")));
        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                calls, WORKSPACE, flutterTools(), null);
        assertEquals(0, result.adaptedCount);
        assertEquals(3, result.droppedByReason.optInt("missing_parameter"));
    }

    @Test
    public void passesExactNamedToolsThroughAfterRequiredValidation() throws Exception {
        JSONArray tools = new JSONArray()
                .put(tool("open_url", "url"))
                .put(tool("browser_search", "query"));
        JSONObject openArgs = new JSONObject().put("url", "https://example.test")
                .put("timeout", 10);
        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                new JSONArray()
                        .put(call("open_url", openArgs.toString()))
                        .put(call("browser_search", new JSONObject().put("query", "test")))
                        .put(call("open_url", new JSONObject()))
                        .put(call("Open_URL", openArgs))
                        .put(call("unknown_tool", new JSONObject())),
                WORKSPACE, tools, null);

        assertEquals(AmooToolCallAdapter.CONTRACT_NONE, result.contract);
        assertEquals(4, result.adaptedCount);
        assertFunction(result.calls, 0, "open_url", "url", "https://example.test");
        assertEquals(10, arguments(result.calls, 0).getInt("timeout"));
        assertFunction(result.calls, 1, "browser_search", "query", "test");
        assertTrue(result.calls.getJSONObject(2).getBoolean("native_only"));
        assertTrue(result.calls.getJSONObject(3).getBoolean("native_only"));
        assertEquals(1, result.droppedByReason.optInt("missing_parameter"));
        assertEquals(0, result.droppedByReason.optInt("unknown_tool"));
    }

    @Test
    public void dropsAmbiguousOperationsWhenBothContractsAreAdvertised() throws Exception {
        JSONArray tools = new JSONArray().put(tool("Read", "file_path"))
                .put(tool("read_file", "path"));
        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                new JSONArray().put(call("read", new JSONObject().put("path", "a.txt"))),
                WORKSPACE, tools, null);
        assertEquals(AmooToolCallAdapter.CONTRACT_AMBIGUOUS, result.contract);
        assertEquals(0, result.adaptedCount);
        assertEquals(1, result.droppedByReason.optInt("ambiguous_contract"));
    }

    @Test
    public void reportsMixedWhenBothContractsCoverDifferentOperations() throws Exception {
        JSONArray tools = new JSONArray().put(tool("Read", "file_path"))
                .put(tool("exec_shell", "command"));
        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                new JSONArray().put(call("read", new JSONObject().put("path", "a.txt")))
                        .put(call("exec", new JSONObject().put("command", "pwd"))),
                WORKSPACE, tools, null);
        assertEquals(AmooToolCallAdapter.CONTRACT_MIXED, result.contract);
        assertEquals(2, result.adaptedCount);
    }

    @Test
    public void reportsMalformedArgumentsAndMissingRequiredParameters() throws Exception {
        JSONArray calls = new JSONArray()
                .put(call("read", "not json"))
                .put(call("write", new JSONObject().put("path", "a.txt")))
                .put(call("edit", new JSONObject().put("path", "a.txt")))
                .put(call("exec", new JSONObject()))
                .put(new JSONObject().put("name", "read"));
        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                calls, WORKSPACE, zcodeTools(), null);
        assertEquals(5, result.rawCount);
        assertEquals(0, result.adaptedCount);
        assertEquals(2, result.droppedByReason.optInt("invalid_arguments"));
        assertEquals(3, result.droppedByReason.optInt("missing_parameter"));
    }

    @Test
    public void refusesSelfDelegationBeforeLookingUpTools() throws Exception {
        JSONArray tools = new JSONArray().put(tool("amoo_ask", "prompt"))
                .put(tool("loop_status", ""));
        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                new JSONArray()
                        .put(call("amoo_ask", new JSONObject().put("prompt", "continue")))
                        .put(call("loop_status", new JSONObject())),
                WORKSPACE, tools, null);
        assertEquals(0, result.adaptedCount);
        assertEquals(2, result.droppedByReason.optInt("self_delegate_forbidden"));
    }

    @Test
    public void deduplicatesEquivalentCallsAcrossContractsButNotDifferentArguments() throws Exception {
        JSONArray history = new JSONArray().put(new JSONObject().put("role", "assistant")
                .put("tool_calls", new JSONArray().put(new JSONObject().put("function",
                        new JSONObject().put("name", "read_file")
                                .put("arguments", "{\"path\":\"DOCS/a.txt\"}")))));
        JSONArray calls = new JSONArray()
                .put(call("read", new JSONObject().put("path", "docs\\a.txt")))
                .put(call("read", new JSONObject().put("path", "docs/b.txt")));

        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                calls, WORKSPACE, zcodeTools(), history);

        assertEquals(1, result.adaptedCount);
        assertEquals(1, result.droppedByReason.optInt("already_executed"));
        assertEquals("D:\\Workspace\\Project\\docs\\b.txt",
                arguments(result.calls, 0).getString("file_path"));
    }

    @Test
    public void deduplicatesRelativeCallAgainstAbsoluteZCodeHistory() throws Exception {
        JSONArray history = new JSONArray().put(new JSONObject().put("role", "assistant")
                .put("tool_calls", new JSONArray().put(new JSONObject().put("function",
                        new JSONObject().put("name", "Read").put("arguments",
                                new JSONObject().put("file_path", WORKSPACE + "\\a.txt"))))));
        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                new JSONArray().put(call("read", new JSONObject().put("path", "a.txt"))),
                WORKSPACE, flutterTools(), history);
        assertEquals(0, result.adaptedCount);
        assertEquals(1, result.droppedByReason.optInt("already_executed"));
    }

    @Test
    public void deduplicatesEditsSemanticallyAcrossContracts() throws Exception {
        JSONArray history = new JSONArray().put(new JSONObject().put("role", "assistant")
                .put("tool_calls", new JSONArray().put(new JSONObject().put("function",
                        new JSONObject().put("name", "Edit").put("arguments",
                                new JSONObject().put("file_path", "D:\\Workspace\\Project\\a.txt")
                                        .put("old_string", "x").put("new_string", "y")
                                        .put("replace_all", true))))));
        JSONArray calls = new JSONArray()
                .put(call("edit", new JSONObject().put("path", "a.txt")
                        .put("old_string", "x").put("new_string", "y").put("replace_all", true)))
                .put(call("edit", new JSONObject().put("path", "a.txt")
                        .put("old_string", "x").put("new_string", "y").put("replace_all", false)));

        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                calls, WORKSPACE, flutterTools(), history);
        assertEquals(1, result.adaptedCount);
        assertFalse(arguments(result.calls, 0).getBoolean("replaceAll"));
    }

    @Test
    public void doesNotDeduplicateGuiPassthroughCalls() throws Exception {
        JSONArray history = new JSONArray().put(new JSONObject().put("role", "assistant")
                .put("tool_calls", new JSONArray().put(new JSONObject().put("function",
                        new JSONObject().put("name", "open_url")
                                .put("arguments", "{\"url\":\"https://example.test\"}")))));
        AmooToolCallAdapter.AdaptationResult result = AmooToolCallAdapter.adapt(
                new JSONArray().put(call("open_url",
                        new JSONObject().put("url", "https://example.test"))),
                WORKSPACE, new JSONArray().put(tool("open_url", "url")), history);
        assertEquals(1, result.adaptedCount);
    }

    @Test
    public void compatibilityDelegateUsesTheSameAdaptationPath() throws Exception {
        JSONArray tools = zcodeTools();
        JSONArray calls = new JSONArray().put(call("exec", new JSONObject().put("command", "pwd")));
        assertEquals(AmooToolCallAdapter.toOpenAi(calls, WORKSPACE, tools, null).toString(),
                AmooToolCallAdapter.adapt(calls, WORKSPACE, tools, null).calls.toString());
    }

    private static JSONObject tool(String name, String required) throws Exception {
        JSONObject parameters = new JSONObject();
        if (!required.isEmpty()) parameters.put("required", new JSONArray().put(required));
        return new JSONObject().put("type", "function")
                .put("function", new JSONObject().put("name", name).put("parameters", parameters));
    }

    private static JSONArray zcodeTools() throws Exception {
        return new JSONArray().put(tool("Read", "file_path")).put(tool("Write", "file_path"))
                .put(tool("Edit", "file_path")).put(tool("Bash", "command"));
    }

    private static JSONArray flutterTools() throws Exception {
        return new JSONArray().put(tool("read_file", "path")).put(tool("write_file", "path"))
                .put(tool("edit_file", "path")).put(tool("exec_shell", "command"));
    }

    private static JSONObject call(String name, Object arguments) throws Exception {
        return new JSONObject().put("id", "call_" + name).put("name", name)
                .put("arguments", arguments);
    }

    private static JSONObject arguments(JSONArray calls, int index) throws Exception {
        return new JSONObject(calls.getJSONObject(index).getJSONObject("function")
                .getString("arguments"));
    }

    private static void assertFunction(JSONArray calls, int index, String name, String key,
                                        String value) throws Exception {
        assertEquals(name, calls.getJSONObject(index).getJSONObject("function").getString("name"));
        assertEquals(value, arguments(calls, index).getString(key));
    }
}
