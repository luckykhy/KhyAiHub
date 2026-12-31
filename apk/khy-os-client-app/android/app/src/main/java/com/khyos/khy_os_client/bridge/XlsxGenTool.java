package com.khyos.khy_os_client.bridge;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/** Bridge tool: generate a minimal OOXML .xlsx file. */
public final class XlsxGenTool {
    private XlsxGenTool() {}

    public static JSONObject run(JSONObject args) {
        JSONObject result = new JSONObject();
        try {
            JSONArray rows = args.optJSONArray("rows");
            String outPath = args.optString("out", "/sdcard/bridge-amoobridge/xlsx/out.xlsx");
            File out = new File(outPath);
            File parent = out.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();

            StringBuilder sheet = new StringBuilder();
            sheet.append("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                    + "<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>");
            if (rows != null) {
                for (int r = 0; r < rows.length(); r++) {
                    JSONArray row = rows.optJSONArray(r);
                    sheet.append("<row r=\"").append(r + 1).append("\">");
                    if (row != null) {
                        for (int c = 0; c < row.length(); c++) {
                            String v = row.optString(c, "");
                            String col = colName(c);
                            sheet.append("<c r=\"").append(col).append(r + 1).append("\" t=\"str\"><v>")
                                    .append(escape(v)).append("</v></c>");
                        }
                    }
                    sheet.append("</row>");
                }
            }
            sheet.append("</sheetData></worksheet>");

            try (ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(out))) {
                zos.putNextEntry(new ZipEntry("[Content_Types].xml"));
                zos.write(("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                        + "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">"
                        + "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>"
                        + "<Default Extension=\"xml\" ContentType=\"application/xml\"/>"
                        + "<Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>"
                        + "<Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>"
                        + "</Types>").getBytes("UTF-8"));
                zos.closeEntry();
                zos.putNextEntry(new ZipEntry("_rels/.rels"));
                zos.write(("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                        + "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
                        + "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/>"
                        + "</Relationships>").getBytes("UTF-8"));
                zos.closeEntry();
                zos.putNextEntry(new ZipEntry("xl/workbook.xml"));
                zos.write(("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                        + "<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" "
                        + "xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">"
                        + "<sheets><sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>").getBytes("UTF-8"));
                zos.closeEntry();
                zos.putNextEntry(new ZipEntry("xl/_rels/workbook.xml.rels"));
                zos.write(("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>"
                        + "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
                        + "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/>"
                        + "</Relationships>").getBytes("UTF-8"));
                zos.closeEntry();
                zos.putNextEntry(new ZipEntry("xl/worksheets/sheet1.xml"));
                zos.write(sheet.toString().getBytes("UTF-8"));
                zos.closeEntry();
            }
            result.put("ok", true);
            result.put("path", out.getAbsolutePath());
            result.put("bytes", out.length());
        } catch (Exception e) {
            try { result.put("ok", false); result.put("code", "xlsx_gen_failed"); result.put("error", e.getMessage()); } catch (JSONException ignored) {}
        }
        return result;
    }

    private static String colName(int c) {
        StringBuilder sb = new StringBuilder();
        c++;
        while (c > 0) {
            int rem = (c - 1) % 26;
            sb.insert(0, (char) ('A' + rem));
            c = (c - 1) / 26;
        }
        return sb.toString();
    }

    private static String escape(String s) {
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }
}