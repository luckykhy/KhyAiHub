package com.khyos.khy_os_client.bridge;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Date;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.zip.ZipEntry;
import java.util.zip.ZipException;
import java.util.zip.ZipFile;

/**
 * Read-only APK inspection using only java.*. No Android framework, org.json,
 * external executables, network, extraction, or decompilation.
 */
public final class ApkAnalyzer {
    private static final int CHUNK_XML_TREE = 0x0003;
    private static final int CHUNK_STRING_POOL = 0x0001;
    private static final int CHUNK_START_NAMESPACE = 0x0100;
    private static final int CHUNK_START_ELEMENT = 0x0102;
    private static final int CHUNK_END_ELEMENT = 0x0103;
    private static final int CHUNK_CDATA = 0x0104;
    private static final int V2_SIGNER = 0x7109871a;
    private static final int V3_SIGNER = 0xf05368c0;
    private static final int V3_1_SIGNER = 0x1b93ad61;
    private static final int MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
    private static final int ASSET_SAMPLE_LIMIT = 20;

    private ApkAnalyzer() {
    }

    public static final class Report {
        public final Map<String, Object> data;
        public final String markdown;

        Report(Map<String, Object> data, String markdown) {
            this.data = data;
            this.markdown = markdown;
        }
    }

    public static final class AnalyzeException extends Exception {
        public AnalyzeException(String message) {
            super(message);
        }

        public AnalyzeException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    public static Report analyze(File apk) throws IOException, AnalyzeException {
        if (apk == null) throw new AnalyzeException("APK 路径为空");
        if (!apk.exists()) throw new AnalyzeException("APK 不存在");
        if (!apk.isFile()) throw new AnalyzeException("路径不是普通文件");
        if (!apk.canRead()) throw new AnalyzeException("APK 不可读");

        Map<String, Object> report = new LinkedHashMap<String, Object>();
        Map<String, Object> zip = new LinkedHashMap<String, Object>();
        Map<String, Object> topLevel = new LinkedHashMap<String, Object>();
        List<Map<String, Object>> dexFiles = new ArrayList<Map<String, Object>>();
        List<Map<String, Object>> nativeLibs = new ArrayList<Map<String, Object>>();
        List<String> assetSamples = new ArrayList<String>();
        Set<String> abis = new TreeSet<String>();
        Set<String> metaInfSigning = new LinkedHashSet<String>();
        long entryCount = 0;
        long storedCount = 0;
        long compressedBytes = 0;
        long uncompressedBytes = 0;
        long resCount = 0;
        long assetCount = 0;
        long resourcesArscSize = 0;
        byte[] manifestBytes = null;

        try (ZipFile zf = new ZipFile(apk)) {
            List<? extends ZipEntry> entries = Collections.list(zf.entries());
            for (ZipEntry entry : entries) {
                entryCount++;
                long compressed = Math.max(0L, entry.getCompressedSize());
                long uncompressed = Math.max(0L, entry.getSize());
                compressedBytes += compressed;
                uncompressedBytes += uncompressed;
                if (entry.getMethod() == ZipEntry.STORED) storedCount++;
                String name = entry.getName();
                String top = name.indexOf('/') >= 0 ? name.substring(0, name.indexOf('/')) : "(root)";
                Map<String, Object> bucket = topLevelBucket(topLevel, top);
                increment(bucket, "entries");
                addLong(bucket, "compressed_bytes", compressed);
                addLong(bucket, "uncompressed_bytes", uncompressed);

                if (name.startsWith("res/")) resCount++;
                if (name.startsWith("assets/")) {
                    assetCount++;
                    if (!entry.isDirectory() && assetSamples.size() < ASSET_SAMPLE_LIMIT) {
                        assetSamples.add(name);
                    }
                }
                if ("resources.arsc".equals(name)) resourcesArscSize = uncompressed;
                if (name.startsWith("lib/") && name.endsWith(".so")) {
                    String[] parts = name.split("/");
                    String abi = parts.length >= 3 ? parts[1] : "unknown";
                    abis.add(abi);
                    Map<String, Object> lib = new LinkedHashMap<String, Object>();
                    lib.put("path", name);
                    lib.put("abi", abi);
                    lib.put("size", uncompressed);
                    lib.put("compressed_size", compressed);
                    lib.put("stored", entry.getMethod() == ZipEntry.STORED);
                    nativeLibs.add(lib);
                }
                if (name.matches("classes(?:[0-9]+)?\\.dex")) {
                    dexFiles.add(readDexHeader(zf, entry));
                }
                if (name.startsWith("META-INF/") && !entry.isDirectory()
                        && (name.endsWith(".RSA") || name.endsWith(".DSA") || name.endsWith(".EC"))) {
                    metaInfSigning.add(name);
                }
                if ("AndroidManifest.xml".equals(name)) {
                    manifestBytes = readEntry(zf, entry, MAX_MANIFEST_BYTES);
                }
            }
        } catch (ZipException e) {
            throw new AnalyzeException("不是可读取的 APK/ZIP：" + e.getMessage(), e);
        }

        if (manifestBytes == null) {
            throw new AnalyzeException("APK 缺少 AndroidManifest.xml");
        }

        XmlNode manifestRoot;
        try {
            manifestRoot = parseXml(manifestBytes);
        } catch (Exception e) {
            throw new AnalyzeException("AndroidManifest.xml 二进制解码失败：" + e.getMessage(), e);
        }
        if (manifestRoot == null || !"manifest".equals(manifestRoot.name)) {
            throw new AnalyzeException("AndroidManifest.xml 根节点不是 manifest");
        }

        Map<String, Object> manifest = extractManifest(manifestRoot);
        Map<String, Object> signing = parseSigningBlock(apk, metaInfSigning);
        String apkSha256 = sha256File(apk);

        zip.put("path", apk.getAbsolutePath());
        zip.put("size", apk.length());
        zip.put("sha256", apkSha256);
        zip.put("entry_count", entryCount);
        zip.put("stored_entry_count", storedCount);
        zip.put("compressed_bytes", compressedBytes);
        zip.put("uncompressed_bytes", uncompressedBytes);
        zip.put("top_level", topLevel);

        Map<String, Object> resources = new LinkedHashMap<String, Object>();
        resources.put("res_entry_count", resCount);
        resources.put("resources_arsc_present", resourcesArscSize > 0);
        resources.put("resources_arsc_size", resourcesArscSize);
        resources.put("references_unresolved", true);

        Map<String, Object> assets = new LinkedHashMap<String, Object>();
        assets.put("entry_count", assetCount);
        assets.put("sample", assetSamples);
        assets.put("sample_truncated", assetCount > assetSamples.size());

        Map<String, Object> nativeInfo = new LinkedHashMap<String, Object>();
        nativeInfo.put("count", nativeLibs.size());
        nativeInfo.put("abis", new ArrayList<String>(abis));
        nativeInfo.put("libraries", nativeLibs);

        report.put("apk", zip);
        report.put("manifest", manifest);
        report.put("dex", dexFiles);
        report.put("native", nativeInfo);
        report.put("resources", resources);
        report.put("assets", assets);
        report.put("signing", signing);
        report.put("limitations", Arrays.asList(
                "resources.arsc 不做反解；引用值保持 @0x... / ?0x...，不猜测资源内容。",
                "不做反编译，不还原 Java/Kotlin 源码。",
                "v2/v3/v3.1 签名块只读取签名者证书与算法元数据，不验证 APK 内容签名。"
        ));

        return new Report(report, renderMarkdown(report));
    }

    private static Map<String, Object> topLevelBucket(Map<String, Object> topLevel, String key) {
        Object value = topLevel.get(key);
        if (value instanceof Map) return (Map<String, Object>) value;
        Map<String, Object> bucket = new LinkedHashMap<String, Object>();
        bucket.put("entries", 0L);
        bucket.put("compressed_bytes", 0L);
        bucket.put("uncompressed_bytes", 0L);
        topLevel.put(key, bucket);
        return bucket;
    }

    private static void increment(Map<String, Object> map, String key) {
        map.put(key, longValue(map.get(key)) + 1L);
    }

    private static void addLong(Map<String, Object> map, String key, long value) {
        map.put(key, longValue(map.get(key)) + value);
    }

    private static long longValue(Object value) {
        return value instanceof Number ? ((Number) value).longValue() : 0L;
    }

    private static byte[] readEntry(ZipFile zf, ZipEntry entry, int maxBytes) throws IOException {
        long size = entry.getSize();
        if (size > maxBytes) throw new IOException("条目超过读取上限：" + entry.getName());
        try (InputStream in = zf.getInputStream(entry); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            int total = 0;
            while ((read = in.read(buffer)) >= 0) {
                total += read;
                if (total > maxBytes) throw new IOException("条目超过读取上限：" + entry.getName());
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        }
    }

    private static Map<String, Object> readDexHeader(ZipFile zf, ZipEntry entry) throws IOException {
        byte[] header = new byte[112];
        try (InputStream in = zf.getInputStream(entry)) {
            int offset = 0;
            while (offset < header.length) {
                int read = in.read(header, offset, header.length - offset);
                if (read < 0) break;
                offset += read;
            }
            if (offset < 112) throw new IOException("DEX 头过短：" + entry.getName());
        }
        Map<String, Object> dex = new LinkedHashMap<String, Object>();
        dex.put("name", entry.getName());
        dex.put("size", entry.getSize());
        dex.put("version", dexVersion(header));
        dex.put("class_count", u32(header, 96));
        dex.put("string_count", u32(header, 56));
        dex.put("method_count", u32(header, 88));
        dex.put("header_file_size", u32(header, 32));
        return dex;
    }

    private static String dexVersion(byte[] header) {
        if (header.length < 8 || header[0] != 'd' || header[1] != 'e' || header[2] != 'x'
                || header[3] != '\n' || header[7] != 0) return "unknown";
        return new String(header, 4, 3, StandardCharsets.US_ASCII);
    }

    private static Map<String, Object> extractManifest(XmlNode root) {
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        String packageName = attr(root, "package");
        out.put("package", packageName);
        out.put("version_code", attr(root, "versionCode"));
        out.put("version_name", attr(root, "versionName"));
        out.put("compile_sdk_version", attr(root, "compileSdkVersion"));

        XmlNode usesSdk = firstChild(root, "uses-sdk");
        Map<String, Object> sdk = new LinkedHashMap<String, Object>();
        sdk.put("min", usesSdk == null ? "" : attr(usesSdk, "minSdkVersion"));
        sdk.put("target", usesSdk == null ? "" : attr(usesSdk, "targetSdkVersion"));
        sdk.put("max", usesSdk == null ? "" : attr(usesSdk, "maxSdkVersion"));
        out.put("sdk", sdk);

        List<String> permissions = new ArrayList<String>();
        for (XmlNode child : root.children) {
            if ("uses-permission".equals(child.name) || "uses-permission-sdk-23".equals(child.name)) {
                String name = attr(child, "name");
                if (!name.isEmpty() && !permissions.contains(name)) permissions.add(name);
            }
        }
        out.put("permission_count", permissions.size());
        out.put("permissions", permissions);

        List<Map<String, Object>> features = new ArrayList<Map<String, Object>>();
        for (XmlNode child : root.children) {
            if (!"uses-feature".equals(child.name)) continue;
            Map<String, Object> feature = new LinkedHashMap<String, Object>();
            feature.put("name", attr(child, "name"));
            feature.put("required", attr(child, "required"));
            feature.put("gl_es_version", attr(child, "glEsVersion"));
            features.add(feature);
        }
        out.put("uses_features", features);

        XmlNode application = firstChild(root, "application");
        Map<String, Object> app = new LinkedHashMap<String, Object>();
        if (application != null) {
            for (String key : Arrays.asList(
                    "name", "label", "icon", "theme", "debuggable", "allowBackup",
                    "usesCleartextTraffic", "networkSecurityConfig", "extractNativeLibs",
                    "requestLegacyExternalStorage", "foregroundServiceType", "permission")) {
                if (application.attrs.containsKey(key)) app.put(key, application.attrs.get(key));
            }
            app.put("attributes", application.attrs);
            Map<String, List<Map<String, Object>>> components = componentGroups(application, packageName);
            app.put("component_counts", componentCounts(components));
            app.put("components", components);
        }
        out.put("application", app);
        out.put("unresolved_reference_count", countUnresolvedReferences(root));
        return out;
    }

    private static Map<String, List<Map<String, Object>>> componentGroups(XmlNode app, String packageName) {
        Map<String, List<Map<String, Object>>> groups = new LinkedHashMap<String, List<Map<String, Object>>>();
        groups.put("activities", new ArrayList<Map<String, Object>>());
        groups.put("services", new ArrayList<Map<String, Object>>());
        groups.put("receivers", new ArrayList<Map<String, Object>>());
        groups.put("providers", new ArrayList<Map<String, Object>>());
        for (XmlNode node : app.children) {
            String group;
            if ("activity".equals(node.name) || "activity-alias".equals(node.name)) group = "activities";
            else if ("service".equals(node.name)) group = "services";
            else if ("receiver".equals(node.name)) group = "receivers";
            else if ("provider".equals(node.name)) group = "providers";
            else continue;
            groups.get(group).add(component(node, packageName));
        }
        return groups;
    }

    private static Map<String, Object> componentCounts(Map<String, List<Map<String, Object>>> groups) {
        Map<String, Object> counts = new LinkedHashMap<String, Object>();
        for (Map.Entry<String, List<Map<String, Object>>> entry : groups.entrySet()) {
            counts.put(entry.getKey(), entry.getValue().size());
        }
        return counts;
    }

    private static Map<String, Object> component(XmlNode node, String packageName) {
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        out.put("type", node.name);
        out.put("name", resolveComponentName(attr(node, "name"), packageName));
        for (String key : Arrays.asList("exported", "enabled", "permission", "label", "authorities", "directBootAware")) {
            if (node.attrs.containsKey(key)) out.put(key, node.attrs.get(key));
        }
        List<Map<String, Object>> filters = new ArrayList<Map<String, Object>>();
        for (XmlNode filter : node.children) {
            if (!"intent-filter".equals(filter.name)) continue;
            Map<String, Object> item = new LinkedHashMap<String, Object>();
            List<String> actions = new ArrayList<String>();
            List<String> categories = new ArrayList<String>();
            List<Map<String, Object>> data = new ArrayList<Map<String, Object>>();
            for (XmlNode part : filter.children) {
                if ("action".equals(part.name)) actions.add(attr(part, "name"));
                else if ("category".equals(part.name)) categories.add(attr(part, "name"));
                else if ("data".equals(part.name)) {
                    Map<String, Object> datum = new LinkedHashMap<String, Object>();
                    for (String key : Arrays.asList("scheme", "host", "port", "path", "pathPrefix", "pathPattern", "mimeType")) {
                        if (part.attrs.containsKey(key)) datum.put(key, part.attrs.get(key));
                    }
                    data.add(datum);
                }
            }
            item.put("actions", actions);
            item.put("categories", categories);
            item.put("data", data);
            filters.add(item);
        }
        out.put("intent_filters", filters);
        return out;
    }

    private static String resolveComponentName(String name, String packageName) {
        if (name.isEmpty()) return "";
        if (name.startsWith(".")) return packageName + name;
        if (name.indexOf('.') < 0) return packageName + "." + name;
        return name;
    }

    private static int countUnresolvedReferences(XmlNode node) {
        int count = 0;
        for (String value : node.attrs.values()) {
            if (value.startsWith("@0x") || value.startsWith("?0x")) count++;
        }
        for (XmlNode child : node.children) count += countUnresolvedReferences(child);
        return count;
    }

    private static XmlNode firstChild(XmlNode node, String name) {
        for (XmlNode child : node.children) if (name.equals(child.name)) return child;
        return null;
    }

    private static String attr(XmlNode node, String name) {
        if (node == null) return "";
        String value = node.attrs.get(name);
        if (value == null) value = node.attrs.get("android:" + name);
        return value == null ? "" : value;
    }

    private static final class XmlNode {
        final String name;
        final Map<String, String> attrs = new LinkedHashMap<String, String>();
        final List<XmlNode> children = new ArrayList<XmlNode>();
        final StringBuilder text = new StringBuilder();

        XmlNode(String name) {
            this.name = name == null ? "" : name;
        }
    }

    private static XmlNode parseXml(byte[] data) throws IOException {
        StringPool pool = null;
        Map<String, String> namespaces = new LinkedHashMap<String, String>();
        Deque<XmlNode> stack = new ArrayDeque<XmlNode>();
        XmlNode root = null;
        int offset = 0;
        while (offset + 8 <= data.length) {
            int type = u16(data, offset);
            int headerSize = u16(data, offset + 2);
            long chunkSizeLong = u32(data, offset + 4);
            if (headerSize < 8 || chunkSizeLong < headerSize || chunkSizeLong > data.length - offset) {
                throw new IOException("AXML chunk 长度非法");
            }
            int chunkSize = (int) chunkSizeLong;
            int chunkStart = offset;
            if (type == CHUNK_XML_TREE) {
                offset += headerSize;
                continue;
            }
            if (type == CHUNK_STRING_POOL) {
                pool = new StringPool(data, chunkStart);
            } else if (type == CHUNK_START_NAMESPACE && pool != null) {
                String prefix = pool.get(i32(data, chunkStart + 16));
                String uri = pool.get(i32(data, chunkStart + 20));
                namespaces.put(uri == null ? "" : uri, prefix == null ? "" : prefix);
            } else if (type == CHUNK_START_ELEMENT && pool != null) {
                int nameIndex = i32(data, chunkStart + 20);
                String name = pool.get(nameIndex);
                XmlNode node = new XmlNode(name == null ? "" : name);
                int attributeStart = u16(data, chunkStart + 24);
                int attributeSize = u16(data, chunkStart + 26);
                int attributeCount = (int) u32(data, chunkStart + 28);
                int attributePos = chunkStart + headerSize + attributeStart;
                if (attributeSize < 4) attributeSize = 20;
                for (int i = 0; i < attributeCount; i++) {
                    if (attributePos + 20 > chunkStart + chunkSize) break;
                    int nsIndex = i32(data, attributePos);
                    int attrNameIndex = i32(data, attributePos + 4);
                    int rawIndex = i32(data, attributePos + 8);
                    int dataType = data[attributePos + 15] & 0xff;
                    int typedData = i32(data, attributePos + 16);
                    String attrName = pool.get(attrNameIndex);
                    if (attrName == null) attrName = "attr_" + i;
                    if (nsIndex != -1) {
                        String uri = pool.get(nsIndex);
                        String prefix = namespaces.get(uri == null ? "" : uri);
                        if (prefix != null && !prefix.isEmpty()) attrName = prefix + ":" + attrName;
                    }
                    String value = rawIndex != -1 ? pool.get(rawIndex) : formatTypedValue(pool, dataType, typedData);
                    node.attrs.put(attrName, value == null ? "" : value);
                    attributePos += attributeSize;
                }
                if (stack.isEmpty()) root = node;
                else stack.peek().children.add(node);
                stack.push(node);
            } else if (type == CHUNK_END_ELEMENT) {
                if (!stack.isEmpty()) stack.pop();
            } else if (type == CHUNK_CDATA && pool != null && !stack.isEmpty()) {
                String text = pool.get(i32(data, chunkStart + 16));
                if (text != null) stack.peek().text.append(text);
            }
            offset += chunkSize;
        }
        return root;
    }

    private static String formatTypedValue(StringPool pool, int dataType, int data) {
        switch (dataType) {
            case 0x00:
                return "";
            case 0x01:
                return String.format(Locale.ROOT, "@0x%08x", data);
            case 0x02:
                return String.format(Locale.ROOT, "?0x%08x", data);
            case 0x03:
                String string = pool.get(data);
                return string == null ? "" : string;
            case 0x04:
                return Float.toString(Float.intBitsToFloat(data));
            case 0x10:
                return Integer.toString(data);
            case 0x11:
                return String.format(Locale.ROOT, "0x%x", data);
            case 0x12:
                return data != 0 ? "true" : "false";
            default:
                return String.format(Locale.ROOT, "0x%08x", data);
        }
    }

    private static final class StringPool {
        private final String[] values;

        StringPool(byte[] data, int chunkStart) throws IOException {
            int count = (int) u32(data, chunkStart + 8);
            if (count < 0 || count > data.length / 4) throw new IOException("字符串池条目数非法");
            long flags = u32(data, chunkStart + 16);
            int stringsStart = (int) u32(data, chunkStart + 20);
            int headerSize = u16(data, chunkStart + 2);
            boolean utf8 = (flags & 0x100L) != 0;
            values = new String[count];
            int offsetsStart = chunkStart + headerSize;
            int stringsBase = chunkStart + stringsStart;
            for (int i = 0; i < count; i++) {
                int p = offsetsStart + i * 4;
                if (p + 4 > data.length) break;
                int relative = i32(data, p);
                int[] cursor = {stringsBase + relative};
                if (utf8) values[i] = readUtf8(data, cursor);
                else values[i] = readUtf16(data, cursor);
            }
        }

        String get(int index) {
            if (index < 0 || index >= values.length) return null;
            return values[index];
        }
    }

    private static String readUtf8(byte[] data, int[] cursor) throws IOException {
        int chars = readVarint8(data, cursor);
        int bytes = readVarint8(data, cursor);
        if (chars < 0 || bytes < 0 || cursor[0] + bytes > data.length) throw new IOException("UTF-8 字符串长度非法");
        String value = new String(data, cursor[0], bytes, StandardCharsets.UTF_8);
        cursor[0] += bytes;
        return value;
    }

    private static int readVarint8(byte[] data, int[] cursor) {
        int first = data[cursor[0]++] & 0xff;
        if ((first & 0x80) == 0) return first;
        if (cursor[0] >= data.length) return -1;
        int second = data[cursor[0]++] & 0xff;
        return ((first & 0x7f) << 8) | second;
    }

    private static String readUtf16(byte[] data, int[] cursor) throws IOException {
        int first = u16(data, cursor[0]);
        cursor[0] += 2;
        int length = first;
        if ((first & 0x8000) != 0) {
            if (cursor[0] + 2 > data.length) throw new IOException("UTF-16 字符串续长缺失");
            int second = u16(data, cursor[0]);
            cursor[0] += 2;
            length = ((first & 0x7fff) << 16) | second;
        }
        int bytes = length * 2;
        if (length < 0 || cursor[0] + bytes > data.length) throw new IOException("UTF-16 字符串长度非法");
        String value = new String(data, cursor[0], bytes, StandardCharsets.UTF_16LE);
        cursor[0] += bytes;
        return value;
    }

    private static Map<String, Object> parseSigningBlock(File apk, Set<String> metaInfSigning) throws IOException {
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        Map<String, Object> v2 = schemeMap(false);
        Map<String, Object> v3 = schemeMap(false);
        Map<String, Object> v31 = schemeMap(false);
        out.put("v2", v2);
        out.put("v3", v3);
        out.put("v3_1", v31);
        out.put("v1_entries", new ArrayList<String>(metaInfSigning));

        try (RandomAccessFile raf = new RandomAccessFile(apk, "r")) {
            long fileLength = raf.length();
            int tailLength = (int) Math.min(fileLength, 65557L);
            if (tailLength < 22) return out;
            byte[] tail = new byte[tailLength];
            raf.seek(fileLength - tailLength);
            raf.readFully(tail);
            int eocd = findEocd(tail);
            if (eocd < 0) return out;
            long centralDirOffset = u32(tail, eocd + 16) & 0xffffffffL;
            if (centralDirOffset < 24 || centralDirOffset > fileLength) return out;
            raf.seek(centralDirOffset - 16);
            byte[] magic = new byte[16];
            raf.readFully(magic);
            if (!isApkSigBlockMagic(magic)) return out;
            raf.seek(centralDirOffset - 24);
            long blockSize = readUint64(raf);
            long blockStart = centralDirOffset - blockSize - 8L;
            if (blockSize < 24 || blockStart < 0) return out;
            long position = blockStart + 8L;
            long pairsEnd = centralDirOffset - 24L;
            while (position + 12L <= pairsEnd) {
                raf.seek(position);
                long pairLength = readUint64(raf);
                if (pairLength < 4L || position + 8L + pairLength > pairsEnd) break;
                int id = (int) readUint32Le(raf);
                byte[] value = new byte[(int) (pairLength - 4L)];
                raf.readFully(value);
                if (id == V2_SIGNER) parseScheme(value, 2, v2);
                else if (id == V3_SIGNER) parseScheme(value, 3, v3);
                else if (id == V3_1_SIGNER) parseScheme(value, 31, v31);
                position += 8L + pairLength;
            }
        }
        return out;
    }

    private static Map<String, Object> schemeMap(boolean present) {
        Map<String, Object> map = new LinkedHashMap<String, Object>();
        map.put("present", present);
        map.put("signer_count", 0);
        map.put("certificates", new ArrayList<Map<String, Object>>());
        map.put("algorithms", new ArrayList<String>());
        return map;
    }

    private static void parseScheme(byte[] value, int version, Map<String, Object> target) {
        target.put("present", true);
        try {
            List<byte[]> signers = readSequence(value, 0);
            target.put("signer_count", signers.size());
            List<Map<String, Object>> certificates = new ArrayList<Map<String, Object>>();
            for (byte[] signer : signers) {
                int[] offset = {0};
                byte[] signedData = readLengthPrefixed(signer, offset);
                int[] signedOffset = {0};
                readLengthPrefixed(signedData, signedOffset); // digests sequence
                byte[] certificatesSequence = readLengthPrefixed(signedData, signedOffset);
                for (byte[] der : readItems(certificatesSequence)) certificates.add(certificateInfo(der));
            }
            target.put("certificates", certificates);
        } catch (Exception e) {
            target.put("parse_error", String.valueOf(e.getMessage()));
            return;
        }

        List<String> algorithms = new ArrayList<String>();
        try {
            for (byte[] signer : readSequence(value, 0)) {
                int[] offset = {0};
                readLengthPrefixed(signer, offset); // signed data
                if (version >= 3) {
                    offset[0] += 8; // minSdk/maxSdk are raw little-endian uint32 values
                }
                byte[] signatures = readLengthPrefixed(signer, offset);
                for (byte[] signature : readItems(signatures)) {
                    if (signature.length < 4) continue;
                    int algorithm = (int) u32(signature, 0);
                    if (!algorithms.contains(algorithmName(algorithm))) algorithms.add(algorithmName(algorithm));
                }
            }
        } catch (Exception e) {
            target.put("signature_parse_error", String.valueOf(e.getMessage()));
        }
        target.put("algorithms", algorithms);
    }

    private static Map<String, Object> certificateInfo(byte[] der) throws Exception {
        CertificateFactory factory = CertificateFactory.getInstance("X.509");
        X509Certificate cert = (X509Certificate) factory.generateCertificate(new ByteArrayInputStream(der));
        Map<String, Object> out = new LinkedHashMap<String, Object>();
        out.put("sha256", sha256(der));
        out.put("subject", cert.getSubjectX500Principal().getName());
        out.put("issuer", cert.getIssuerX500Principal().getName());
        out.put("serial", cert.getSerialNumber().toString());
        out.put("not_before", formatDate(cert.getNotBefore()));
        out.put("not_after", formatDate(cert.getNotAfter()));
        out.put("signature_algorithm", cert.getSigAlgName());
        out.put("public_key_algorithm", cert.getPublicKey().getAlgorithm());
        return out;
    }

    private static String formatDate(Date date) {
        if (date == null) return "";
        SimpleDateFormat format = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss Z", Locale.ROOT);
        return format.format(date);
    }

    private static String algorithmName(int id) {
        switch (id) {
            case 0x0101: return "RSASSA-PKCS1-v1_5-SHA2-256";
            case 0x0102: return "RSASSA-PKCS1-v1_5-SHA2-512";
            case 0x0103: return "RSASSA-PSS-SHA2-256";
            case 0x0104: return "RSASSA-PSS-SHA2-512";
            case 0x0201: return "ECDSA-SHA2-256";
            case 0x0202: return "ECDSA-SHA2-512";
            case 0x0301: return "DSA-SHA2-256";
            default: return String.format(Locale.ROOT, "0x%08x", id);
        }
    }

    private static List<byte[]> readSequence(byte[] data, int start) throws IOException {
        int[] offset = {start};
        byte[] sequence = readLengthPrefixed(data, offset);
        List<byte[]> items = new ArrayList<byte[]>();
        int[] inner = {0};
        while (inner[0] < sequence.length) {
            byte[] item = readLengthPrefixed(sequence, inner);
            items.add(item);
        }
        return items;
    }

    private static List<byte[]> readItems(byte[] data) throws IOException {
        List<byte[]> items = new ArrayList<byte[]>();
        int[] offset = {0};
        while (offset[0] < data.length) items.add(readLengthPrefixed(data, offset));
        return items;
    }

    private static byte[] readLengthPrefixed(byte[] data, int[] offset) throws IOException {
        if (offset[0] + 4 > data.length) throw new IOException("APK 签名长度前缀越界");
        long length = u32(data, offset[0]) & 0xffffffffL;
        offset[0] += 4;
        if (length > data.length - offset[0]) throw new IOException("APK 签名条目越界");
        byte[] value = Arrays.copyOfRange(data, offset[0], offset[0] + (int) length);
        offset[0] += (int) length;
        return value;
    }

    private static int findEocd(byte[] tail) {
        for (int i = tail.length - 22; i >= 0; i--) {
            if (u32(tail, i) == 0x06054b50L) {
                int comment = u16(tail, i + 20);
                if (i + 22 + comment == tail.length) return i;
            }
        }
        return -1;
    }

    private static boolean isApkSigBlockMagic(byte[] magic) {
        return magic.length == 16
                && u32(magic, 0) == 0x204b5041L
                && u32(magic, 4) == 0x20676953L
                && u32(magic, 8) == 0x636f6c42L
                && u32(magic, 12) == 0x3234206bL;
    }

    private static long readUint64(RandomAccessFile raf) throws IOException {
        long low = readUint32Le(raf);
        long high = readUint32Le(raf);
        return (high << 32) | low;
    }

    private static long readUint32Le(RandomAccessFile raf) throws IOException {
        byte[] bytes = new byte[4];
        raf.readFully(bytes);
        return u32(bytes, 0);
    }

    private static int u16(byte[] data, int offset) {
        return (data[offset] & 0xff) | ((data[offset + 1] & 0xff) << 8);
    }

    private static long u32(byte[] data, int offset) {
        return (data[offset] & 0xffL)
                | ((data[offset + 1] & 0xffL) << 8)
                | ((data[offset + 2] & 0xffL) << 16)
                | ((data[offset + 3] & 0xffL) << 24);
    }

    private static int i32(byte[] data, int offset) {
        return (int) u32(data, offset);
    }

    private static String sha256File(File file) throws IOException {
        try (InputStream in = new java.io.FileInputStream(file)) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) >= 0) digest.update(buffer, 0, read);
            return hex(digest.digest());
        } catch (NoSuchAlgorithmException e) {
            throw new IOException("SHA-256 不可用", e);
        }
    }

    private static String sha256(byte[] data) throws NoSuchAlgorithmException {
        return hex(MessageDigest.getInstance("SHA-256").digest(data));
    }

    private static String hex(byte[] data) {
        StringBuilder out = new StringBuilder(data.length * 2);
        for (byte value : data) out.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        return out.toString();
    }

    public static String toJson(Object value) {
        StringBuilder out = new StringBuilder();
        writeJson(value, out, 0);
        return out.toString();
    }

    private static void writeJson(Object value, StringBuilder out, int indent) {
        if (value == null) {
            out.append("null");
        } else if (value instanceof String) {
            quoteJson((String) value, out);
        } else if (value instanceof Boolean) {
            out.append(value.toString());
        } else if (value instanceof Number) {
            if ((value instanceof Double || value instanceof Float)
                    && (Double.isNaN(((Number) value).doubleValue())
                    || Double.isInfinite(((Number) value).doubleValue()))) {
                throw new IllegalArgumentException("JSON number must be finite");
            }
            out.append(value.toString());
        } else if (value instanceof Map) {
            Map<?, ?> map = (Map<?, ?>) value;
            if (map.isEmpty()) {
                out.append("{}");
                return;
            }
            out.append("{\n");
            int index = 0;
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                out.append(spaces(indent + 2));
                quoteJson(String.valueOf(entry.getKey()), out);
                out.append(": ");
                writeJson(entry.getValue(), out, indent + 2);
                if (++index < map.size()) out.append(',');
                out.append('\n');
            }
            out.append(spaces(indent)).append('}');
        } else if (value instanceof Iterable) {
            List<Object> list = new ArrayList<Object>();
            for (Object item : (Iterable<?>) value) list.add(item);
            if (list.isEmpty()) {
                out.append("[]");
                return;
            }
            out.append("[\n");
            for (int i = 0; i < list.size(); i++) {
                out.append(spaces(indent + 2));
                writeJson(list.get(i), out, indent + 2);
                if (i + 1 < list.size()) out.append(',');
                out.append('\n');
            }
            out.append(spaces(indent)).append(']');
        } else {
            quoteJson(String.valueOf(value), out);
        }
    }

    private static void quoteJson(String value, StringBuilder out) {
        out.append('"');
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"': out.append("\\\""); break;
                case '\\': out.append("\\\\"); break;
                case '\b': out.append("\\b"); break;
                case '\f': out.append("\\f"); break;
                case '\n': out.append("\\n"); break;
                case '\r': out.append("\\r"); break;
                case '\t': out.append("\\t"); break;
                default:
                    if (c < 0x20) out.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
                    else out.append(c);
            }
        }
        out.append('"');
    }

    public static String renderMarkdown(Map<String, Object> report) {
        Map<String, Object> apk = map(report.get("apk"));
        Map<String, Object> manifest = map(report.get("manifest"));
        Map<String, Object> signing = map(report.get("signing"));
        StringBuilder md = new StringBuilder();
        md.append("# APK 分析报告\n\n");
        md.append("- 路径：").append(mdCell(string(apk.get("path")))).append('\n');
        md.append("- 大小：").append(number(apk.get("size"))).append(" bytes\n");
        md.append("- 整包 SHA-256：`").append(string(apk.get("sha256"))).append("`\n");
        md.append("- ZIP 条目：").append(number(apk.get("entry_count")))
                .append("（STORED ").append(number(apk.get("stored_entry_count"))).append("）\n");
        md.append("- 压缩 / 解压字节：").append(number(apk.get("compressed_bytes")))
                .append(" / ").append(number(apk.get("uncompressed_bytes"))).append("\n\n");

        md.append("## 包与 SDK\n\n");
        md.append("| 字段 | 值 |\n|---|---|\n");
        md.append("| 包名 | ").append(mdCell(string(manifest.get("package")))).append(" |\n");
        md.append("| versionCode | ").append(mdCell(string(manifest.get("version_code")))).append(" |\n");
        md.append("| versionName | ").append(mdCell(string(manifest.get("version_name")))).append(" |\n");
        Map<String, Object> sdk = map(manifest.get("sdk"));
        md.append("| minSdk / targetSdk | ").append(mdCell(string(sdk.get("min"))))
                .append(" / ").append(mdCell(string(sdk.get("target")))).append(" |\n");
        md.append("| 未解析资源引用 | ").append(number(manifest.get("unresolved_reference_count"))).append(" |\n\n");

        List<String> permissions = strings(manifest.get("permissions"));
        md.append("## 权限（").append(number(manifest.get("permission_count"))).append("）\n\n");
        if (permissions.isEmpty()) md.append("无。\n\n");
        else for (String permission : permissions) md.append("- `").append(permission).append("`\n");
        md.append('\n');

        List<Map<String, Object>> features = maps(manifest.get("uses_features"));
        md.append("## uses-feature（").append(features.size()).append("）\n\n");
        if (features.isEmpty()) md.append("无。\n\n");
        else {
            md.append("| name | required | glEsVersion |\n|---|---|---|\n");
            for (Map<String, Object> feature : features) {
                md.append("| ").append(mdCell(string(feature.get("name"))))
                        .append(" | ").append(mdCell(string(feature.get("required"))))
                        .append(" | ").append(mdCell(string(feature.get("gl_es_version")))).append(" |\n");
            }
            md.append('\n');
        }

        Map<String, Object> app = map(manifest.get("application"));
        md.append("## Application\n\n");
        Map<String, Object> appAttrs = map(app.get("attributes"));
        if (appAttrs.isEmpty()) md.append("无 application 节点。\n\n");
        else {
            md.append("| 属性 | 值 |\n|---|---|\n");
            for (Map.Entry<String, Object> entry : appAttrs.entrySet()) {
                md.append("| ").append(mdCell(entry.getKey())).append(" | ")
                        .append(mdCell(String.valueOf(entry.getValue()))).append(" |\n");
            }
            md.append('\n');
        }

        Map<String, List<Map<String, Object>>> groups = components(app.get("components"));
        String[] labels = {"activities", "services", "receivers", "providers"};
        String[] titles = {"Activities", "Services", "Receivers", "Providers"};
        for (int i = 0; i < labels.length; i++) {
            List<Map<String, Object>> components = groups.get(labels[i]);
            md.append("## ").append(titles[i]).append("（")
                    .append(components == null ? 0 : components.size()).append("）\n\n");
            if (components == null || components.isEmpty()) {
                md.append("无。\n\n");
                continue;
            }
            for (Map<String, Object> component : components) {
                md.append("### ").append(mdCell(string(component.get("name")))).append('\n');
                md.append("- type：`").append(string(component.get("type"))).append("`\n");
                for (String key : Arrays.asList("exported", "enabled", "permission", "authorities")) {
                    if (component.containsKey(key)) md.append("- ").append(key).append("：`")
                            .append(string(component.get(key))).append("`\n");
                }
                List<Map<String, Object>> filters = maps(component.get("intent_filters"));
                if (!filters.isEmpty()) {
                    md.append("- intent-filter：\n");
                    for (Map<String, Object> filter : filters) {
                        md.append("  - action：").append(joinCode(strings(filter.get("actions")))).append('\n');
                        md.append("  - category：").append(joinCode(strings(filter.get("categories")))).append('\n');
                        List<Map<String, Object>> data = maps(filter.get("data"));
                        if (!data.isEmpty()) {
                            md.append("  - data：");
                            List<String> values = new ArrayList<String>();
                            for (Map<String, Object> datum : data) {
                                StringBuilder item = new StringBuilder();
                                for (Map.Entry<String, Object> entry : datum.entrySet()) {
                                    if (item.length() > 0) item.append(", ");
                                    item.append(entry.getKey()).append('=').append(entry.getValue());
                                }
                                values.add(item.toString());
                            }
                            md.append(joinCode(values)).append('\n');
                        }
                    }
                }
                md.append('\n');
            }
        }

        List<Map<String, Object>> dex = maps(report.get("dex"));
        md.append("## DEX\n\n");
        if (dex.isEmpty()) md.append("无 classesN.dex。\n\n");
        else {
            md.append("| 文件 | 版本 | 大小 | 类数 | 字符串数 | 方法数 |\n|---|---|---:|---:|---:|---:|\n");
            for (Map<String, Object> item : dex) {
                md.append("| ").append(mdCell(string(item.get("name"))))
                        .append(" | ").append(mdCell(string(item.get("version"))))
                        .append(" | ").append(number(item.get("size")))
                        .append(" | ").append(number(item.get("class_count")))
                        .append(" | ").append(number(item.get("string_count")))
                        .append(" | ").append(number(item.get("method_count"))).append(" |\n");
            }
            md.append('\n');
        }

        Map<String, Object> nativeInfo = map(report.get("native"));
        List<Map<String, Object>> libraries = maps(nativeInfo.get("libraries"));
        md.append("## 原生库（").append(number(nativeInfo.get("count"))).append("）\n\n");
        md.append("- ABI：").append(joinCode(strings(nativeInfo.get("abis")))).append('\n');
        if (libraries.isEmpty()) md.append("无 .so。\n\n");
        else {
            md.append("| 路径 | ABI | 大小 | STORED |\n|---|---|---:|---|\n");
            for (Map<String, Object> lib : libraries) {
                md.append("| ").append(mdCell(string(lib.get("path"))))
                        .append(" | ").append(mdCell(string(lib.get("abi"))))
                        .append(" | ").append(number(lib.get("size")))
                        .append(" | ").append(booleanValue(lib.get("stored"))).append(" |\n");
            }
            md.append('\n');
        }

        Map<String, Object> resources = map(report.get("resources"));
        Map<String, Object> assets = map(report.get("assets"));
        md.append("## res / assets\n\n");
        md.append("- res 条目：").append(number(resources.get("res_entry_count"))).append('\n');
        md.append("- resources.arsc：").append(resources.get("resources_arsc_present").equals(true) ? "存在" : "不存在")
                .append("（").append(number(resources.get("resources_arsc_size"))).append(" bytes，未反解）\n");
        md.append("- assets 条目：").append(number(assets.get("entry_count"))).append('\n');
        List<String> samples = strings(assets.get("sample"));
        if (!samples.isEmpty()) {
            md.append("- assets 抽样：\n");
            for (String sample : samples) md.append("  - `").append(sample).append("`\n");
        }
        md.append('\n');

        md.append("## APK 签名\n\n");
        md.append("| Scheme | 存在 | 签名者数 | 算法 |\n|---|---:|---:|---|\n");
        appendSchemeRow(md, "v2", signing.get("v2"));
        appendSchemeRow(md, "v3", signing.get("v3"));
        appendSchemeRow(md, "v3.1", signing.get("v3_1"));
        md.append('\n');
        for (String scheme : Arrays.asList("v2", "v3", "v3_1")) {
            Map<String, Object> info = map(signing.get(scheme));
            if (!info.get("present").equals(true)) continue;
            List<Map<String, Object>> certs = maps(info.get("certificates"));
            for (int i = 0; i < certs.size(); i++) {
                Map<String, Object> cert = certs.get(i);
                md.append("### ").append(scheme).append(" 证书 ").append(i + 1).append("\n\n");
                md.append("- SHA-256：`").append(string(cert.get("sha256"))).append("`\n");
                md.append("- Subject：`").append(mdCell(string(cert.get("subject")))).append("`\n");
                md.append("- 有效期：").append(string(cert.get("not_before")))
                        .append(" → ").append(string(cert.get("not_after"))).append('\n');
                md.append("- 签名算法：`").append(mdCell(string(cert.get("signature_algorithm")))).append("`\n\n");
            }
        }

        md.append("## 明确不做\n\n");
        for (Object item : (Iterable<?>) report.get("limitations")) md.append("- ").append(item).append('\n');
        return md.toString();
    }

    private static void appendSchemeRow(StringBuilder md, String name, Object value) {
        Map<String, Object> scheme = map(value);
        md.append("| ").append(name).append(" | ").append(booleanValue(scheme.get("present")))
                .append(" | ").append(number(scheme.get("signer_count")))
                .append(" | ").append(joinCode(strings(scheme.get("algorithms")))).append(" |\n");
    }

    @SuppressWarnings("unchecked")
    private static Map<String, List<Map<String, Object>>> components(Object value) {
        Map<String, List<Map<String, Object>>> out = new LinkedHashMap<String, List<Map<String, Object>>>();
        if (!(value instanceof Map)) return out;
        for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) {
            out.put(String.valueOf(entry.getKey()), maps(entry.getValue()));
        }
        return out;
    }

    private static List<Map<String, Object>> maps(Object value) {
        List<Map<String, Object>> out = new ArrayList<Map<String, Object>>();
        if (!(value instanceof Iterable)) return out;
        for (Object item : (Iterable<?>) value) if (item instanceof Map) out.add((Map<String, Object>) item);
        return out;
    }

    private static List<String> strings(Object value) {
        List<String> out = new ArrayList<String>();
        if (!(value instanceof Iterable)) return out;
        for (Object item : (Iterable<?>) value) out.add(String.valueOf(item));
        return out;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object value) {
        return value instanceof Map ? (Map<String, Object>) value : Collections.emptyMap();
    }

    private static String string(Object value) {
        return value == null ? "" : String.valueOf(value);
    }

    private static String number(Object value) {
        return value instanceof Number ? value.toString() : "0";
    }

    private static String booleanValue(Object value) {
        return Boolean.TRUE.equals(value) ? "true" : "false";
    }

    private static String joinCode(List<String> values) {
        if (values == null || values.isEmpty()) return "—";
        List<String> quoted = new ArrayList<String>();
        for (String value : values) quoted.add("`" + value + "`");
        return joinList(", ", quoted);
    }

    private static String joinList(String separator, List<String> values) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < values.size(); i++) {
            if (i > 0) out.append(separator);
            out.append(values.get(i));
        }
        return out.toString();
    }

    private static String spaces(int count) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < count; i++) out.append(' ');
        return out.toString();
    }

    private static String mdCell(String value) {
        return value.replace("|", "\\|").replace("\n", " ");
    }
}
