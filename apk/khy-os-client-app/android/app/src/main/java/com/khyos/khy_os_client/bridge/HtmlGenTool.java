package com.khyos.khy_os_client.bridge;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileWriter;

/** Bridge tool: generate a single-file HTML from a template. */
public final class HtmlGenTool {
    private HtmlGenTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            String title = args.optString("title", "Untitled");
            String body = args.optString("body", "");
            String css = args.optString("css", "");
            String outPath = args.optString("out", "/sdcard/bridge-amoobridge/html/out.html");
            File out = new File(outPath);
            File parent = out.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();

            StringBuilder sb = new StringBuilder();
            sb.append("<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>")
              .append(escape(title)).append("</title><style>")
              .append(css).append("</style></head><body>")
              .append(body).append("</body></html>");

            try (FileWriter w = new FileWriter(out)) {
                w.write(sb.toString());
            }
            result.put("ok", true);
            result.put("path", out.getAbsolutePath());
            result.put("bytes", out.length());
        } catch (Exception e) {
            try { result.put("ok", false); result.put("code", "html_gen_failed"); result.put("error", e.getMessage()); } catch (JSONException ignored) {}
        }
        return result;
    }

    private static String escape(String s) {
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }
}