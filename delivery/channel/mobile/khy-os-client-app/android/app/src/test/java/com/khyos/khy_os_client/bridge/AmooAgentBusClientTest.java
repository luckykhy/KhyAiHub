package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class AmooAgentBusClientTest {
    @Test
    public void buildsPromptWithSystemAndConversationRoles() throws Exception {
        JSONArray messages = new JSONArray()
                .put(new JSONObject().put("role", "system").put("content", "Be concise."))
                .put(new JSONObject().put("role", "user").put("content", "Hello"))
                .put(new JSONObject().put("role", "assistant").put("content", "Hi"))
                .put(new JSONObject().put("role", "user").put("content", new JSONArray()
                        .put(new JSONObject().put("type", "text").put("text", "Bye"))));
        String prompt = AmooAgentBusClient.buildPrompt(messages);
        assertTrue(prompt.contains("System: Be concise."));
        assertTrue(prompt.contains("User: Hello"));
        assertTrue(prompt.contains("Assistant: Hi"));
        assertTrue(prompt.contains("User: Bye"));
    }

    @Test
    public void emptyMessagesGetSafeDefaultPrompt() {
        assertEquals("你好", AmooAgentBusClient.buildPrompt(new JSONArray()));
        assertEquals("你好", AmooAgentBusClient.buildPrompt(null));
    }
}
