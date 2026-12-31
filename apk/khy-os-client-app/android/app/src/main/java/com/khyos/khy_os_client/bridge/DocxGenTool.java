package com.khyos.khy_os_client.bridge;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/** Bridge tool: generate a minimal OOXML .docx file. */
public final class DocxGenTool {
    private DocxGenTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            String text = args.optString("text", "");
            String outPath = args.optString("out", "/sdcard/bridge-amoobridge/docx/out.docx");
            File out = new File(outPath);
            File parent = out.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();

            String xml = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                    + "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">"
                    + "<w:body><w:p><w:r><w:t>" + escape(text) + "</w:t></w:r></w:p></w:body></w:document>";

            try (ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(out))) {
                // [Content_Types].xml
                zos.putNextEntry(new ZipEntry("[Content_Types].xml"));
                zos.write(("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                        + "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">"
                        + "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>"
                        + "<Default Extension=\"xml\" ContentType=\"application/xml\"/>"
                        + "<Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/>"
                        + "</Types>").getBytes("UTF-8"));
                zos.closeEntry();
                // _rels/.rels
                zos.putNextEntry(new ZipEntry("_rels/.rels"));
                zos.write(("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                        + "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
                        + "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/>"
                        + "</Relationships>").getBytes("UTF-8"));
                zos.closeEntry();
                // word/document.xml
                zos.putNextEntry(new ZipEntry("word/document.xml"));
                zos.write(xml.getBytes("UTF-8"));
                zos.closeEntry();
            }
            result.put("ok", true);
            result.put("path", out.getAbsolutePath());
            result.put("bytes", out.length());
        } catch (Exception e) {
            try { result.put("ok", false); result.put("code", "docx_gen_failed"); result.put("error", e.getMessage()); } catch (JSONException ignored) {}
        }
        return result;
    }

    private static String escape(String s) {
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }
}