package com.khyos.khy_os_client.bridge;

import org.w3c.dom.Document;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;
import org.xml.sax.InputSource;
import org.xml.sax.SAXException;

import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import javax.xml.parsers.ParserConfigurationException;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.Arrays;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Bounded, synchronous document-to-text extraction for floating-panel attachments.
 *
 * <p>The caller owns the worker thread. This class never starts a thread and never keeps a
 * document open after returning. Text is strict UTF-8, capped at 256 KiB, and is only written
 * to a sidecar when extraction produced usable text. A scanned PDF and a legacy binary DOC are
 * explicitly unsupported rather than being reported as successful empty text.</p>
 */
public final class OverlayDocumentExtractor {
    public static final int MAX_TEXT_BYTES = 256 * 1024;
    private static final long MAX_DOCX_XML_BYTES = 32L * 1024 * 1024;
    private static final long MAX_DOCX_ARCHIVE_BYTES = 64L * 1024 * 1024;

    public static final String STATUS_OK = "ok";
    public static final String STATUS_TRUNCATED = "truncated";
    public static final String STATUS_UNSUPPORTED = "unsupported";
    public static final String STATUS_CORRUPT = "corrupt";
    public static final String STATUS_ERROR = "error";

    private OverlayDocumentExtractor() {}

    /** Immutable extraction outcome. {@code text} is null unless status is ok/truncated. */
    public static final class Result {
        private final String status;
        private final String text;
        private final boolean truncated;
        private final int pages;
        private final String message;

        private Result(String status, String text, boolean truncated, int pages, String message) {
            this.status = status;
            this.text = text;
            this.truncated = truncated;
            this.pages = pages;
            this.message = message;
        }

        public String status() { return status; }
        public String text() { return text; }
        public boolean truncated() { return truncated; }
        public boolean ok() { return STATUS_OK.equals(status) || STATUS_TRUNCATED.equals(status); }
        public int pages() { return pages; }
        public String message() { return message; }

        static Result ok(String text, boolean truncated, int pages) {
            return new Result(truncated ? STATUS_TRUNCATED : STATUS_OK,
                    text, truncated, pages, null);
        }

        static Result unsupported(String message) {
            return new Result(STATUS_UNSUPPORTED, null, false, 0, message);
        }

        static Result corrupt(String message) {
            return new Result(STATUS_CORRUPT, null, false, 0, message);
        }

        static Result error(String message) {
            return new Result(STATUS_ERROR, null, false, 0, message);
        }
    }

    /**
     * Extracts one staged file. This is the primary API and is safe to call off the main thread.
     * Supported: TXT/MD/CSV/JSON (strict UTF-8), DOCX, and text-bearing PDF.
     */
    public static Result extract(File source) {
        if (source == null || !source.isFile()) {
            return Result.corrupt("Attachment file is missing or not a regular file");
        }
        String extension = extension(source.getName());
        if ("txt".equals(extension) || "md".equals(extension) || "csv".equals(extension)
                || "json".equals(extension)) {
            return extractUtf8(source);
        }
        if ("docx".equals(extension)) return extractDocx(source);
        if ("pdf".equals(extension)) return extractPdf(source);
        if ("doc".equals(extension)) {
            return Result.unsupported("Legacy binary .doc is unsupported; convert it to DOCX or PDF");
        }
        return Result.unsupported("Unsupported document type: ." + extension);
    }

    /**
     * Atomically writes {@code <source-name>.txt} beside the source. Failed or textless
     * extraction removes a stale sidecar, so callers cannot mistake yesterday's text for today's.
     */
    public static Result extractToSidecar(File source) {
        File sidecar = new File(source.getParentFile(), source.getName() + ".txt");
        Result result = extract(source);
        if (!result.ok()) {
            deleteQuietly(sidecar);
            return result;
        }
        File tmp = new File(source.getParentFile(),
                source.getName() + ".txt.tmp-" + Long.toHexString(System.nanoTime()));
        try {
            byte[] bytes = result.text.getBytes(StandardCharsets.UTF_8);
            if (bytes.length > MAX_TEXT_BYTES) {
                // Defensive: the bounded builder should already guarantee this.
                result = Result.ok(new String(bytes, 0, MAX_TEXT_BYTES, StandardCharsets.UTF_8),
                        true, result.pages);
            }
            writeAtomic(tmp, sidecar, result.text.getBytes(StandardCharsets.UTF_8));
            return result;
        } catch (IOException error) {
            deleteQuietly(tmp);
            deleteQuietly(sidecar);
            return Result.error("Could not write text sidecar: " + safeMessage(error));
        }
    }

    /** Visible for tests and for callers that need the deterministic sidecar name. */
    static String sidecarName(String sourceName) {
        return safeName(sourceName) + ".txt";
    }

    private static Result extractUtf8(File source) {
        long size = source.length();
        if (size > MAX_TEXT_BYTES + 3L) {
            // Read only the cap plus three bytes (a possible UTF-8 BOM), not a huge text file.
            try {
                byte[] bytes = readPrefix(source, MAX_TEXT_BYTES + 3);
                String value = decodePrefix(bytes);
                if (value == null) return Result.corrupt("Text document is not valid UTF-8");
                BoundedText text = new BoundedText();
                text.append(value);
                text.truncated = true;
                return text.result(0);
            } catch (IOException error) {
                return Result.corrupt("Could not read text document: " + safeMessage(error));
            }
        }
        try {
            byte[] bytes = readAll(source, (int) size);
            String value = decodeStrict(bytes);
            if (value == null) return Result.corrupt("Text document is not valid UTF-8");
            BoundedText text = new BoundedText();
            text.append(value);
            return text.result(0);
        } catch (CharacterCodingException error) {
            return Result.corrupt("Text document is not valid UTF-8");
        } catch (IOException error) {
            return Result.corrupt("Could not read text document: " + safeMessage(error));
        }
    }

    private static Result extractDocx(File source) {
        if (source.length() > MAX_DOCX_ARCHIVE_BYTES) {
            return Result.corrupt("DOCX exceeds the 64 MiB archive safety limit");
        }
        ZipFile zip = null;
        try {
            zip = new ZipFile(source);
            ZipEntry document = zip.getEntry("word/document.xml");
            if (document == null) {
                return Result.unsupported("DOCX has no word/document.xml body");
            }
            if (document.getSize() < 0 || document.getSize() > MAX_DOCX_XML_BYTES) {
                return Result.corrupt("DOCX document.xml exceeds the decompression safety limit");
            }
            try (InputStream input = zip.getInputStream(document)) {
                DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
                factory.setNamespaceAware(true);
                setXmlFeature(factory, "http://apache.org/xml/features/disallow-doctype-decl", true);
                setXmlFeature(factory, "http://xml.org/sax/features/external-general-entities", false);
                setXmlFeature(factory, "http://xml.org/sax/features/external-parameter-entities", false);
                DocumentBuilder builder = factory.newDocumentBuilder();
                builder.setEntityResolver((publicId, systemId) ->
                        new InputSource(new java.io.StringReader("")));
                Document xml = builder.parse(input);
                BoundedText text = new BoundedText();
                appendDocxText(xml.getDocumentElement(), text, false);
                String value = text.value.toString().trim();
                if (value.isEmpty()) {
                    return Result.unsupported("DOCX contains no extractable text");
                }
                return text.result(0);
            }
        } catch (IOException | javax.xml.parsers.ParserConfigurationException
                | org.xml.sax.SAXException error) {
            return Result.corrupt("Invalid or unreadable DOCX: " + safeMessage(error));
        } catch (RuntimeException error) {
            return Result.corrupt("Invalid DOCX XML: " + safeMessage(error));
        } finally {
            if (zip != null) {
                try { zip.close(); } catch (IOException ignored) {}
            }
        }
    }

    private static void setXmlFeature(DocumentBuilderFactory factory, String name, boolean value) {
        try {
            factory.setFeature(name, value);
        } catch (ParserConfigurationException unsupported) {
            // Android's XML implementation exposes a smaller feature set; the empty
            // EntityResolver below remains the final external-entity boundary.
        }
    }

    private static void appendDocxText(Node node, BoundedText text, boolean inCell) {
        if (node == null) return;
        String local = node.getLocalName() == null ? node.getNodeName() : node.getLocalName();
        if ("t".equals(local)) {
            text.append(node.getTextContent());
            return;
        }
        boolean cellContext = inCell || "tc".equals(local);
        if ("tab".equals(local) || "tc".equals(local)) text.append("\t");
        if ("br".equals(local)) text.lineBreak();
        NodeList children = node.getChildNodes();
        for (int i = 0; i < children.getLength(); i++) {
            appendDocxText(children.item(i), text, cellContext);
        }
        if ("tr".equals(local) || ("p".equals(local) && !inCell)) text.lineBreak();
    }

    private static Result extractPdf(File source) {
        Result header = validatePdfHeader(source);
        if (header.status() == STATUS_CORRUPT) return header;
        return OverlayPdfOcrExtractor.extract(source);
    }

    static Result validatePdfHeader(File source) {
        try (InputStream header = new FileInputStream(source)) {
            byte[] prefix = new byte[5];
            int count = header.read(prefix);
            if (count != 5 || prefix[0] != '%' || prefix[1] != 'P' || prefix[2] != 'D'
                    || prefix[3] != 'F' || prefix[4] != '-') {
                return Result.corrupt("Invalid PDF header");
            }
            return Result.ok("", false, 0);
        } catch (IOException error) {
            return Result.corrupt("Could not read PDF: " + safeMessage(error));
        }
    }

    private static byte[] readAll(File source, int expected) throws IOException {
        try (InputStream input = new FileInputStream(source)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream(Math.max(32, expected));
            byte[] buffer = new byte[8192];
            int count;
            while ((count = input.read(buffer)) >= 0) {
                out.write(buffer, 0, count);
                if (out.size() > MAX_TEXT_BYTES + 3L) {
                    throw new IOException("Text file grew beyond the read limit");
                }
            }
            return out.toByteArray();
        }
    }

    private static byte[] readPrefix(File source, int length) throws IOException {
        try (InputStream input = new FileInputStream(source)) {
            byte[] bytes = new byte[length];
            int offset = 0;
            while (offset < length) {
                int count = input.read(bytes, offset, length - offset);
                if (count < 0) break;
                offset += count;
            }
            if (offset == length) return bytes;
            byte[] exact = new byte[offset];
            System.arraycopy(bytes, 0, exact, 0, offset);
            return exact;
        }
    }

    private static String decodeStrict(byte[] bytes) throws CharacterCodingException {
        boolean hasBom = startsWithBom(bytes);
        CharsetDecoder decoder = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT);
        return decoder.decode(ByteBuffer.wrap(bytes, hasBom ? 3 : 0,
                bytes.length - (hasBom ? 3 : 0))).toString();
    }

    /** Decodes a prefix that may stop inside a code point, without accepting earlier bad UTF-8. */
    private static String decodePrefix(byte[] bytes) {
        boolean hasBom = startsWithBom(bytes);
        int start = hasBom ? 3 : 0;
        for (int trim = 0; trim <= 3 && start + trim <= bytes.length; trim++) {
            try {
                return decodeStrict(Arrays.copyOfRange(bytes, 0, bytes.length - trim));
            } catch (CharacterCodingException ignored) {
                // Only up to three trailing bytes can belong to an incomplete UTF-8 code point.
            }
        }
        return null;
    }

    private static boolean startsWithBom(byte[] bytes) {
        return bytes.length >= 3 && (bytes[0] & 0xff) == 0xef
                && (bytes[1] & 0xff) == 0xbb && (bytes[2] & 0xff) == 0xbf;
    }

    private static void writeAtomic(File tmp, File target, byte[] bytes) throws IOException {
        try (OutputStream output = new FileOutputStream(tmp)) {
            output.write(bytes);
            output.flush();
            ((FileOutputStream) output).getFD().sync();
        }
        try {
            Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException atomicUnsupported) {
            Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists() && !file.delete()) file.deleteOnExit();
    }

    private static String safeMessage(Throwable error) {
        String message = error.getMessage();
        return message == null || message.length() > 240
                ? error.getClass().getSimpleName() : message;
    }

    private static String extension(String name) {
        int dot = name.lastIndexOf('.');
        return dot < 0 ? "" : name.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    private static String safeName(String name) {
        if (name == null) return "document";
        String safe = name.replaceAll("[^A-Za-z0-9._-]", "_");
        return safe.isEmpty() ? "document" : safe;
    }

    /** UTF-8 byte-bounded builder; never splits a code point at the output cap. */
    static final class BoundedText {
        final StringBuilder value = new StringBuilder();
        boolean truncated;
        int utf8Bytes;

        void append(String text) {
            if (text == null || text.isEmpty() || truncated) return;
            for (int offset = 0; offset < text.length();) {
                int codePoint = text.codePointAt(offset);
                int width;
                if (codePoint <= 0x7f) width = 1;
                else if (codePoint <= 0x7ff) width = 2;
                else if (codePoint <= 0xffff) width = 3;
                else width = 4;
                if (utf8Bytes + width > MAX_TEXT_BYTES) {
                    truncated = true;
                    return;
                }
                value.appendCodePoint(codePoint);
                utf8Bytes += width;
                offset += Character.charCount(codePoint);
            }
        }

        void lineBreak() {
            int length = value.length();
            if (length == 0 || value.charAt(length - 1) == '\n') return;
            append("\n");
        }

        Result result(int pages) {
            // Trailing layout whitespace is not document content.
            while (value.length() > 0) {
                char last = value.charAt(value.length() - 1);
                if (last != '\n' && last != '\r' && last != '\t' && last != ' ') break;
                value.setLength(value.length() - 1);
            }
            return Result.ok(value.toString(), truncated, pages);
        }
    }
}
