package com.khyos.khy_os_client.apex;

/** A single decision point for direct-channel capability and fallback. */
public final class ApexFallback {
    public static final String ERROR_UNAVAILABLE = "apex-unavailable";
    public static final String ERROR_TIMEOUT = "apex-call-timeout";
    public static final String ERROR_TARGET = "apex-target-failed";

    private ApexFallback() {}

    public static boolean shouldFallback(ApexHiddenApiGate.Status status) {
        return status != ApexHiddenApiGate.Status.AVAILABLE;
    }

    public static String unavailableError(ApexHiddenApiGate.Status status) {
        return status == ApexHiddenApiGate.Status.HIDDEN_API_DENIED
                ? ERROR_UNAVAILABLE + ": hidden-api-denied"
                : ERROR_UNAVAILABLE + ": hidden-api-unavailable";
    }

    public static boolean isTransportFailure(String error) {
        return error != null && (error.startsWith(ERROR_UNAVAILABLE)
                || error.startsWith(ERROR_TIMEOUT) || error.startsWith(ERROR_TARGET));
    }
}
