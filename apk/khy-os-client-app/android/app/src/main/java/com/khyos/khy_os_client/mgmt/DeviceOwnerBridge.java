package com.khyos.khy_os_client.mgmt;

/**
 * Device Owner capability boundary.
 *
 * User restrictions are only real when this process is the Device Owner.
 * There is no shell-2000 equivalent for addUserRestriction, so the bridge
 * either has the policy authority or reports device_owner_required — it never
 * simulates the restriction with a settings toggle and never claims success.
 */
public interface DeviceOwnerBridge {

    String packageName();

    /** Fully-qualified component string for dpm set-device-owner. */
    String componentString();

    /** Live DevicePolicyManager state in this app process. */
    boolean isDeviceOwner();

    boolean isAdminActive();

    /**
     * Applies one UserManager restriction key (already normalized, e.g.
     * no_camera / no_screenshot / no_usb_file_transfer).
     *
     * Returns a JSON object: {ok, key, enabled, verified, message,
     * error_code, warnings?}. Callers must check ok rather than assuming.
     */
    org.json.JSONObject applyRestriction(String key, boolean enabled);

    /** Current restriction state map: {ok, restrictions:{alias:boolean}, ...}. */
    org.json.JSONObject restrictionStates();
}
