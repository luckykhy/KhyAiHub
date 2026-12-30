package com.khyos.khy_os_client.mgmt;

import java.util.regex.Pattern;

/**
 * Input validation and POSIX quoting for the Android control command builders.
 *
 * The shell 2000 surface executes strings through /system/bin/sh -c. Every
 * user-supplied token (package name, permission, setting key, appops op, path)
 * is validated first AND quoted when placed on a command line: validation is
 * one barrier, quoting is the second, and a single missed character here would
 * turn "uninstall one package" into "run arbitrary shell".
 */
public final class ShellText {

    private ShellText() {}

    private static final Pattern PACKAGE =
            Pattern.compile("^[A-Za-z0-9_][A-Za-z0-9_.]*$");
    private static final Pattern TOKEN =
            Pattern.compile("^[A-Za-z0-9_][A-Za-z0-9_.:\\-]*$");
    private static final Pattern SETTING_KEY =
            Pattern.compile("^[A-Za-z0-9_.\\-]+$");
    private static final Pattern RESTRICTION_KEY =
            Pattern.compile("^[a-z][a-z0-9_]*$");

    /** POSIX single-quote escaping: 'it\'s' becomes 'it'\''s'. */
    public static String quote(String value) {
        String s = value == null ? "" : value;
        StringBuilder sb = new StringBuilder(s.length() + 2);
        sb.append('\'');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '\'') {
                sb.append("'\\''");
            } else {
                sb.append(c);
            }
        }
        sb.append('\'');
        return sb.toString();
    }

    public static boolean isSafePackage(String value) {
        return value != null && value.length() > 0 && value.length() <= 255
                && PACKAGE.matcher(value).matches();
    }

    public static boolean isSafePermission(String value) {
        return value != null && value.length() > 0 && value.length() <= 255
                && TOKEN.matcher(value).matches();
    }

    public static boolean isSafeToken(String value) {
        return value != null && value.length() > 0 && value.length() <= 128
                && TOKEN.matcher(value).matches();
    }

    /** Namespace is one of the three Settings providers. */
    public static boolean isSafeNamespace(String value) {
        return "system".equals(value) || "secure".equals(value) || "global".equals(value);
    }

    public static boolean isSafeSettingKey(String value) {
        return value != null && value.length() > 0 && value.length() <= 200
                && SETTING_KEY.matcher(value).matches();
    }

    /**
     * Settings values can be arbitrary text, but newlines and NUL would let
     * one quoted argument span lines or break the sidecar's line-oriented
     * protocol. Values are capped to keep a single command bounded.
     */
    public static boolean isSafeSettingValue(String value) {
        if (value == null || value.length() > 4096) {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '\n' || c == '\r' || c == '\0') {
                return false;
            }
        }
        return true;
    }

    public static boolean isSafeRestrictionKey(String value) {
        return value != null && value.length() > 0 && value.length() <= 128
                && RESTRICTION_KEY.matcher(value).matches();
    }

    /** Absolute .apk path without traversal segments. */
    public static boolean isValidApkPath(String path) {
        if (path == null || path.isEmpty() || path.length() > 1024) {
            return false;
        }
        if (!path.startsWith("/") || !path.toLowerCase().endsWith(".apk")) {
            return false;
        }
        if (path.indexOf('\0') >= 0 || path.indexOf('\n') >= 0 || path.indexOf('\r') >= 0) {
            return false;
        }
        for (String part : path.split("/")) {
            if ("..".equals(part)) {
                return false;
            }
        }
        return true;
    }

    /**
     * Locations a uid-2000 shell can read directly. Files elsewhere (e.g. the
     * app's private data dir) are uploaded chunk by chunk into /data/local/tmp;
     * the shell never reads those source paths itself.
     */
    public static boolean isShellReadablePath(String path) {
        if (path == null) return false;
        return path.startsWith("/sdcard/")
                || path.startsWith("/storage/emulated/0/")
                || path.startsWith("/storage/self/primary/")
                || path.startsWith("/data/local/tmp/");
    }

    public static String baseName(String path) {
        if (path == null || path.isEmpty()) {
            return "";
        }
        int slash = path.lastIndexOf('/');
        return slash >= 0 ? path.substring(slash + 1) : path;
    }

    /** Safe split filename: letters/digits/dot/underscore/dash, ending .apk. */
    public static String splitNameFromPath(String path) {
        String base = baseName(path);
        if (!base.toLowerCase().endsWith(".apk")) {
            return "";
        }
        String stem = base.substring(0, base.length() - 4);
        stem = stem.replaceAll("[^A-Za-z0-9._-]", "_");
        if (stem.isEmpty()) {
            return "";
        }
        return stem + ".apk";
    }

    public static String clip(String value, int max) {
        if (value == null) {
            return "";
        }
        if (value.length() <= max) {
            return value;
        }
        return value.substring(0, max) + "\n…(已截断)";
    }
}
