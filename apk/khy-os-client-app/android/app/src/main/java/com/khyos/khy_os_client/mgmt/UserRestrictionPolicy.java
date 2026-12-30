package com.khyos.khy_os_client.mgmt;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Alias -> UserManager restriction key table for the Device Owner layer.
 *
 * Camera and screenshot use DPM's dedicated setters in addition to the hidden
 * restriction keys. The dedicated setters are the public API on Android; the
 * keys "no_camera" / "no_screenshot" are what AOSP actually stores underneath.
 * Calling both covers devices where only one of the two paths is accepted.
 */
public final class UserRestrictionPolicy {

    private UserRestrictionPolicy() {}

    public static final String NO_CAMERA = "no_camera";
    public static final String NO_SCREENSHOT = "no_screenshot";
    public static final String NO_USB_FILE_TRANSFER = "no_usb_file_transfer";
    public static final String NO_BLUETOOTH = "no_bluetooth";
    public static final String NO_NFC = "no_near_field_communication_radio";
    public static final String NO_SMS = "no_sms";
    public static final String NO_OUTGOING_CALLS = "no_outgoing_calls";

    private static final Map<String, String> ALIASES = new LinkedHashMap<>();
    static {
        ALIASES.put("camera", NO_CAMERA);
        ALIASES.put("screenshot", NO_SCREENSHOT);
        ALIASES.put("screen_capture", NO_SCREENSHOT);
        ALIASES.put("usb", NO_USB_FILE_TRANSFER);
        ALIASES.put("usb_file_transfer", NO_USB_FILE_TRANSFER);
        ALIASES.put("usb_transfer", NO_USB_FILE_TRANSFER);
        ALIASES.put("bluetooth", NO_BLUETOOTH);
        ALIASES.put("nfc", NO_NFC);
        ALIASES.put("sms", NO_SMS);
        ALIASES.put("outgoing_calls", NO_OUTGOING_CALLS);
        ALIASES.put("calls", NO_OUTGOING_CALLS);
    }

    /**
     * Resolve a friendly alias or raw restriction key. Returns "" when the
     * input cannot be turned into a safe key, which the engine reports as
     * invalid_restriction instead of passing nonsense into DPM.
     */
    public static String resolveKey(String input) {
        if (input == null) {
            return "";
        }
        String lower = input.trim().toLowerCase();
        if (lower.isEmpty()) {
            return "";
        }
        String alias = ALIASES.get(lower);
        if (alias != null) {
            return alias;
        }
        if (ShellText.isSafeRestrictionKey(lower)) {
            return lower;
        }
        return "";
    }

    public static String keyForAlias(String alias) {
        return ALIASES.get(alias);
    }

    public static String[] listedAliases() {
        return new String[]{
                "camera", "screenshot", "usb_file_transfer",
                "bluetooth", "nfc", "sms", "outgoing_calls"
        };
    }

    public static Map<String, String> aliases() {
        return java.util.Collections.unmodifiableMap(ALIASES);
    }
}
