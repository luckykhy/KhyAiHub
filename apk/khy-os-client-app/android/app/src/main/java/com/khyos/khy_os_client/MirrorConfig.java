package com.khyos.khy_os_client;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Pure notification-mirror preferences. Defaults are deliberately private:
 * mirroring is off until the user turns it on, the package whitelist starts
 * empty (empty means "all packages" once enabled), and verification-code /
 * banking notifications stay blocked by default.
 */
public final class MirrorConfig {
    public static final boolean DEFAULT_ENABLED = false;
    public static final boolean DEFAULT_BLOCK_SENSITIVE = true;
    public static final int MAX_WHITELIST = 500;

    public final boolean enabled;
    public final Set<String> whitelist;
    public final boolean blockSensitive;

    public MirrorConfig(boolean enabled, Set<String> whitelist, boolean blockSensitive) {
        this.enabled = enabled;
        this.whitelist = Collections.unmodifiableSet(
                whitelist == null ? Collections.<String>emptySet() : new LinkedHashSet<>(whitelist));
        this.blockSensitive = blockSensitive;
    }

    public static MirrorConfig defaults() {
        return new MirrorConfig(DEFAULT_ENABLED, Collections.<String>emptySet(), DEFAULT_BLOCK_SENSITIVE);
    }

    public MirrorConfig withEnabled(boolean value) {
        return new MirrorConfig(value, whitelist, blockSensitive);
    }

    public MirrorConfig withWhitelist(Set<String> value) {
        return new MirrorConfig(enabled, value, blockSensitive);
    }

    public MirrorConfig withBlockSensitive(boolean value) {
        return new MirrorConfig(enabled, whitelist, value);
    }

    public List<String> whitelistList() {
        return new ArrayList<>(whitelist);
    }

    public int whitelistCount() {
        return whitelist.size();
    }

    /** Trim, drop blanks, dedupe case-insensitively, and cap the list. */
    public static Set<String> normalizeWhitelist(List<String> raw) {
        LinkedHashSet<String> seenLower = new LinkedHashSet<>();
        LinkedHashSet<String> out = new LinkedHashSet<>();
        if (raw != null) {
            for (String item : raw) {
                if (item == null) continue;
                String trimmed = item.trim();
                if (trimmed.isEmpty()) continue;
                String key = trimmed.toLowerCase(Locale.US);
                if (seenLower.contains(key)) continue;
                seenLower.add(key);
                out.add(trimmed);
                if (out.size() >= MAX_WHITELIST) break;
            }
        }
        return out;
    }
}
