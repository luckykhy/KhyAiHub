package com.khyos.khy_os_client.apex;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

import org.json.JSONObject;

/** Text reconstruction ported from the shipped Apex target's ChatText. */
public final class ChatText {
    public static final String ID_CHAT_LIST = "com.stepos.ailauncher:id/chat_list";
    public static final String ID_INPUT = "com.stepos.ailauncher:id/et_input_bar";
    public static final String ID_SEND = "com.stepos.ailauncher:id/btn_text_send";

    private ChatText() {}

    private static final class Rect {
        final int left, top, right, bottom;
        Rect(int left, int top, int right, int bottom) {
            this.left = left; this.top = top; this.right = right; this.bottom = bottom;
        }
    }

    private static final class Node {
        final String id, text;
        final Rect rect;
        Node(String id, String text, Rect rect) {
            this.id = id == null ? "" : id;
            this.text = text == null ? "" : text;
            this.rect = rect;
        }
    }

    public static String extract(String xml, String rootResourceId, String... excludedResourceIds) {
        if (xml == null || xml.isEmpty() || rootResourceId == null || rootResourceId.isEmpty()) return "";
        try {
            List<Node> nodes = parseNodes(xml);
            Rect root = null;
            List<Rect> toolbars = new ArrayList<Rect>();
            for (Node node : nodes) {
                if (root == null && rootResourceId.equals(node.id) && node.rect != null) root = node.rect;
                if (node.id.contains("action_layout") && node.rect != null) toolbars.add(node.rect);
            }
            if (root == null) return "";
            String rendered = render(nodes, root, toolbars, excludedResourceIds, false);
            if (rendered.isEmpty()) rendered = render(nodes, root, toolbars, excludedResourceIds, true);
            return rendered;
        } catch (Throwable bad) {
            return "";
        }
    }

    private static String render(List<Node> nodes, Rect root, List<Rect> toolbars,
                                 String[] excluded, boolean fullContainment) {
        List<Node> selected = new ArrayList<Node>();
        for (Node node : nodes) {
            if (node.rect == null || node.rect == root || node.text.isEmpty()) continue;
            boolean excludedNode = false;
            if (excluded != null) {
                for (String id : excluded) {
                    if (id != null && id.equals(node.id)) { excludedNode = true; break; }
                }
            }
            if (excludedNode) continue;
            if (!inside(node.rect, root, 2, fullContainment)) continue;
            boolean toolbarChild = false;
            for (Rect toolbar : toolbars) {
                if (inside(node.rect, toolbar, 0, true)) { toolbarChild = true; break; }
            }
            if (!toolbarChild) selected.add(node);
        }
        Collections.sort(selected, new Comparator<Node>() {
            public int compare(Node a, Node b) {
                if (a.rect.top != b.rect.top) return a.rect.top < b.rect.top ? -1 : 1;
                if (a.rect.left != b.rect.left) return a.rect.left < b.rect.left ? -1 : 1;
                return 0;
            }
        });
        List<Node> kept = new ArrayList<Node>();
        StringBuilder out = new StringBuilder();
        List<String> seen = new ArrayList<String>();
        int previousBottom = -1;
        for (Node node : selected) {
            boolean nested = false;
            for (Node parent : kept) {
                if (inside(node.rect, parent.rect, 0, true)) { nested = true; break; }
            }
            if (nested) continue;
            String value = node.text.trim();
            if (value.isEmpty() || seen.contains(value)) continue;
            if (out.length() > 0) out.append(previousBottom >= 0 && node.rect.top - previousBottom >= 48 ? "\n\n" : "\n");
            out.append(value);
            seen.add(value);
            kept.add(node);
            previousBottom = node.rect.bottom;
        }
        return out.toString();
    }

    private static boolean inside(Rect node, Rect container, int tolerance, boolean full) {
        if (full) {
            return node.left >= container.left - tolerance && node.top >= container.top - tolerance
                    && node.right <= container.right + tolerance && node.bottom <= container.bottom + tolerance;
        }
        int left = Math.max(node.left, container.left - tolerance);
        int right = Math.min(node.right, container.right + tolerance);
        return left < right && node.top >= container.top - tolerance && node.bottom <= container.bottom + tolerance;
    }

    private static List<Node> parseNodes(String xml) {
        List<Node> out = new ArrayList<Node>();
        int offset = 0;
        while (offset < xml.length()) {
            int start = xml.indexOf("<node", offset);
            if (start < 0) break;
            int end = xml.indexOf('>', start);
            if (end < 0) break;
            String tag = xml.substring(start, end + 1);
            String id = attr(tag, "resource-id");
            String text = decode(attr(tag, "text"));
            if (text.isEmpty()) text = decode(attr(tag, "content-desc"));
            out.add(new Node(id, text, parseBounds(attr(tag, "bounds"))));
            offset = end + 1;
        }
        return out;
    }

    private static String attr(String tag, String name) {
        String needle = name + "=\"";
        int start = tag.indexOf(needle);
        if (start < 0) return "";
        start += needle.length();
        int end = tag.indexOf('"', start);
        return end < 0 ? "" : tag.substring(start, end);
    }

    private static Rect parseBounds(String value) {
        if (value == null) return null;
        try {
            int a = value.indexOf('['), b = value.indexOf(']', a);
            int c = value.indexOf('[', b), d = value.indexOf(']', c);
            if (a < 0 || b < 0 || c < 0 || d < 0) return null;
            String[] p1 = value.substring(a + 1, b).split(",");
            String[] p2 = value.substring(c + 1, d).split(",");
            return new Rect(Integer.parseInt(p1[0].trim()), Integer.parseInt(p1[1].trim()),
                    Integer.parseInt(p2[0].trim()), Integer.parseInt(p2[1].trim()));
        } catch (Throwable bad) {
            return null;
        }
    }

    public static String decode(String value) {
        if (value == null || value.isEmpty()) return "";
        // Preserve the shipped Apex order: '&' last avoids double unescaping.
        return value.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"")
                .replace("&#39;", "'").replace("&#10;", "\n").replace("&amp;", "&");
    }

    public static boolean isTruncated(String xml, int maxNodes) {
        if (xml == null || maxNodes <= 0) return false;
        int count = 0, offset = 0;
        while (offset < xml.length()) {
            int start = xml.indexOf("<node", offset);
            if (start < 0) break;
            int end = xml.indexOf('>', start);
            if (end < 0) break;
            count++;
            offset = end + 1;
        }
        return count >= maxNodes;
    }

    public static String fromReadResult(String json, String rootResourceId, String... excludedResourceIds) {
        if (json == null) return "";
        try {
            JSONObject result = new JSONObject(json);
            return result.optBoolean("ok", false) ? extract(result.optString("xml", ""), rootResourceId, excludedResourceIds) : "";
        } catch (Throwable bad) {
            return "";
        }
    }

    public static String lastChatBlock(String text) {
        if (text == null || text.isEmpty()) return "";
        String last = "";
        for (String block : text.split("\\n\\s*\\n")) {
            String trimmed = block.trim();
            if (!trimmed.isEmpty()) last = trimmed;
        }
        return last;
    }

    /** Shipped Apex semantics, including the historical suffix behavior. */
    public static String replyAfter(String text, String prompt) {
        if (text == null || text.isEmpty()) return "";
        String p = prompt == null ? "" : prompt.trim();
        if (p.isEmpty()) return lastChatBlock(text);
        String reduced = p;
        int newline = p.lastIndexOf('\n');
        if (newline >= 0) {
            String tail = p.substring(newline + 1).trim();
            if (!tail.isEmpty()) reduced = tail;
        }
        int at = text.lastIndexOf(reduced);
        if (at >= 0) return text.substring(at + reduced.length()).trim();
        if (!reduced.equals(p)) return lastChatBlock(text);
        at = text.lastIndexOf(p);
        return text.substring(at + p.length()).trim();
    }
}
