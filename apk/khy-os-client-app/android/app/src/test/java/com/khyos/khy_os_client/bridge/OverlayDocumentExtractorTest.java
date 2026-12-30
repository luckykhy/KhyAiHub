package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/** Real file/ZIP tests; these do not use Android framework methods. */
public class OverlayDocumentExtractorTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();

    @Test public void textFormatsAreStrictUtf8AndBomIsRemoved() throws Exception {
        File txt = file("notes.txt", "﻿第一行\nsecond line");
        OverlayDocumentExtractor.Result result = OverlayDocumentExtractor.extract(txt);
        assertTrue(result.ok());
        assertEquals("第一行\nsecond line", result.text());
        assertFalse(result.truncated());

        for (String name : new String[]{"readme.md", "table.csv", "data.json"}) {
            File other = file(name, "hello 世界");
            assertEquals("hello 世界", OverlayDocumentExtractor.extract(other).text());
        }
    }

    @Test public void invalidUtf8IsCorruptRatherThanReplacementText() throws Exception {
        File bad = temporary.newFile("bad.txt");
        Files.write(bad.toPath(), new byte[]{'a', (byte) 0xc3, (byte) 0x28});
        OverlayDocumentExtractor.Result result = OverlayDocumentExtractor.extract(bad);
        assertEquals(OverlayDocumentExtractor.STATUS_CORRUPT, result.status());
        assertNull(result.text());
    }

    @Test public void oversizedTextIsCappedByBytesWithoutSplittingChineseCharacters() throws Exception {
        StringBuilder source = new StringBuilder();
        for (int i = 0; i < 100000; i++) source.append('中');
        File txt = file("large.txt", source.toString());
        OverlayDocumentExtractor.Result result = OverlayDocumentExtractor.extract(txt);
        assertTrue(result.ok());
        assertTrue(result.truncated());
        assertTrue(result.text().getBytes(StandardCharsets.UTF_8).length
                <= OverlayDocumentExtractor.MAX_TEXT_BYTES);
        assertFalse(result.text().endsWith("�"));
    }

    @Test public void docxExtractsParagraphsAndTableSeparatorsAndWritesSidecar() throws Exception {
        File docx = temporary.newFile("report.docx");
        String xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>"
                + "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\">"
                + "<w:body><w:p><w:r><w:t>Hello 世界</w:t></w:r></w:p>"
                + "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc>"
                + "<w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr>"
                + "<w:tr><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc>"
                + "<w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"
                + "<w:p><w:r><w:t>Last</w:t><w:tab/><w:t>cell</w:t><w:br/><w:t>line</w:t>"
                + "</w:r></w:p></w:body></w:document>";
        try (ZipOutputStream zip = new ZipOutputStream(new FileOutputStream(docx))) {
            zip.putNextEntry(new ZipEntry("word/document.xml"));
            zip.write(xml.getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
        }
        OverlayDocumentExtractor.Result result = OverlayDocumentExtractor.extract(docx);
        assertTrue(result.message(), result.ok());
        assertTrue(result.text().contains("Hello 世界"));
        assertTrue(result.text().contains("A\tB"));
        assertTrue(result.text().contains("C\tD"));
        assertTrue(result.text().contains("Last\tcell\nline"));

        result = OverlayDocumentExtractor.extractToSidecar(docx);
        assertTrue(result.ok());
        File sidecar = new File(docx.getParentFile(), docx.getName() + ".txt");
        assertTrue(sidecar.isFile());
        assertEquals(result.text(), new String(Files.readAllBytes(sidecar.toPath()),
                StandardCharsets.UTF_8));
    }

    @Test public void docxWithoutBodyOrWithMalformedXmlIsNotFakeSuccess() throws Exception {
        File empty = temporary.newFile("empty.docx");
        try (ZipOutputStream zip = new ZipOutputStream(new FileOutputStream(empty))) {
            zip.putNextEntry(new ZipEntry("[Content_Types].xml"));
            zip.write("<Types/>".getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
        }
        assertEquals(OverlayDocumentExtractor.STATUS_UNSUPPORTED,
                OverlayDocumentExtractor.extract(empty).status());

        File malformed = temporary.newFile("malformed.docx");
        try (ZipOutputStream zip = new ZipOutputStream(new FileOutputStream(malformed))) {
            zip.putNextEntry(new ZipEntry("word/document.xml"));
            zip.write("<w:document><w:p>".getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
        }
        assertEquals(OverlayDocumentExtractor.STATUS_CORRUPT,
                OverlayDocumentExtractor.extract(malformed).status());
    }

    @Test public void corruptAndUnsupportedFormatsReportTheirRealStatus() throws Exception {
        File corruptZip = temporary.newFile("corrupt.docx");
        Files.write(corruptZip.toPath(), "not a zip".getBytes(StandardCharsets.UTF_8));
        assertEquals(OverlayDocumentExtractor.STATUS_CORRUPT,
                OverlayDocumentExtractor.extract(corruptZip).status());

        File legacy = file("legacy.doc", "binary-ish");
        OverlayDocumentExtractor.Result legacyResult = OverlayDocumentExtractor.extract(legacy);
        assertEquals(OverlayDocumentExtractor.STATUS_UNSUPPORTED, legacyResult.status());
        assertTrue(legacyResult.message().contains("Legacy"));

        File unknown = file("archive.zip", "pk");
        assertEquals(OverlayDocumentExtractor.STATUS_UNSUPPORTED,
                OverlayDocumentExtractor.extract(unknown).status());

        File corruptPdf = file("corrupt.pdf", "not a pdf");
        assertEquals(OverlayDocumentExtractor.STATUS_CORRUPT,
                OverlayDocumentExtractor.extract(corruptPdf).status());
    }

    @Test public void unsupportedExtractionRemovesStaleSidecar() throws Exception {
        File legacy = file("legacy.doc", "old binary word file");
        File sidecar = new File(legacy.getParentFile(), legacy.getName() + ".txt");
        Files.write(sidecar.toPath(), "stale".getBytes(StandardCharsets.UTF_8));
        OverlayDocumentExtractor.Result result = OverlayDocumentExtractor.extractToSidecar(legacy);
        assertEquals(OverlayDocumentExtractor.STATUS_UNSUPPORTED, result.status());
        assertFalse(sidecar.exists());
    }

    @Test public void pdfHeaderValidationNeedsNoPdfBoxExecution() throws Exception {
        File fake = file("fake.pdf", "%PDF");
        OverlayDocumentExtractor.Result result = OverlayDocumentExtractor.validatePdfHeader(fake);
        assertEquals(OverlayDocumentExtractor.STATUS_CORRUPT, result.status());
        assertNotNull(result.message());
    }

    private File file(String name, String content) throws Exception {
        File file = new File(temporary.getRoot(), name);
        Files.write(file.toPath(), content.getBytes(StandardCharsets.UTF_8));
        return file;
    }
}
