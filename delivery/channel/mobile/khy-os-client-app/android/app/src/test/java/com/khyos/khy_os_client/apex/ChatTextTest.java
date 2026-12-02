package com.khyos.khy_os_client.apex;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ChatTextTest {
    private static String node(String id, String text, String bounds) {
        return "<node resource-id=\"" + id + "\" text=\"" + text
                + "\" content-desc=\"\" bounds=\"" + bounds + "\" />";
    }

    @Test
    public void reconstructsInReadingOrderAndSeparatesBubbles() {
        String xml = node(ChatText.ID_CHAT_LIST, "", "[0,0][1000,2000]")
                + node("", "第二行", "[0,700][500,750]")
                + node("", "第一行", "[0,100][500,150]");
        assertEquals("第一行\n\n第二行", ChatText.extract(xml, ChatText.ID_CHAT_LIST,
                ChatText.ID_INPUT, ChatText.ID_SEND));
    }

    @Test
    public void excludesToolbarAndInputAndNestedDuplicates() {
        String xml = node(ChatText.ID_CHAT_LIST, "", "[0,0][1000,2000]")
                + node("parent", "父文本", "[0,100][600,200]")
                + node("child", "子文本", "[0,110][500,190]")
                + node("com.stepos.ailauncher:id/action_layout", "工具条", "[0,120][900,180]")
                + node(ChatText.ID_INPUT, "发消息", "[0,1900][900,1950]");
        assertEquals("父文本", ChatText.extract(xml, ChatText.ID_CHAT_LIST,
                ChatText.ID_INPUT, ChatText.ID_SEND));
    }

    @Test
    public void decodeDoesNotDoubleUnescape() {
        assertEquals("&#10;", ChatText.decode("&amp;#10;"));
        assertEquals("a & b", ChatText.decode("a &amp; b"));
        assertEquals("\n", ChatText.decode("&#10;"));
    }

    @Test
    public void latestBlockAndReplyAfterMatchShippedSemantics() {
        String chat = "旧回复\n\n问题\n\n新回复";
        assertEquals("新回复", ChatText.lastChatBlock(chat));
        assertEquals("新回复", ChatText.replyAfter(chat, "问题"));
        assertEquals("", ChatText.lastChatBlock(null));
        assertEquals("新回复", ChatText.replyAfter(chat, ""));
    }

    @Test
    public void readEnvelopeAndTruncationAreBounded() {
        String xml = node(ChatText.ID_CHAT_LIST, "", "[0,0][1000,100]")
                + node("", "回复", "[0,10][500,50]");
        String json = "{\"ok\":true,\"xml\":" + org.json.JSONObject.quote(xml) + "}";
        assertEquals("回复", ChatText.fromReadResult(json, ChatText.ID_CHAT_LIST));
        assertTrue(ChatText.isTruncated(xml, 2));
        assertFalse(ChatText.isTruncated(xml, 3));
        assertEquals("", ChatText.fromReadResult("{\"ok\":false}", ChatText.ID_CHAT_LIST));
        assertEquals("", ChatText.extract("broken", ChatText.ID_CHAT_LIST));
    }
}
