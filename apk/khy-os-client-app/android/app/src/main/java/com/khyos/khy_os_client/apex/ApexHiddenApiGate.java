package com.khyos.khy_os_client.apex;

import android.content.Context;
import android.os.Build;
import android.util.Log;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;

/**
 * Reflection-only admission for the OEM view bridge. No hidden framework type is
 * linked at compile time: targetSdk 36 hosts are denied unless the OEM exempts
 * this API. A denial is a normal capability result, never a reason to crash.
 */
public final class ApexHiddenApiGate {
    public enum Status { AVAILABLE, HIDDEN_API_DENIED, UNAVAILABLE }

    private static final String TAG = "ApexHiddenApiGate";
    private static volatile Status cached;

    private ApexHiddenApiGate() {}

    public static Status status() {
        Status value = cached;
        if (value != null) return value;
        value = probe();
        cached = value;
        return value;
    }

    public static boolean isAvailable() {
        return status() == Status.AVAILABLE;
    }

    /** Reset only for tests or an explicitly refreshed capability probe. */
    public static synchronized void refresh() {
        cached = null;
    }

    public static Status classify(Throwable error) {
        if (error == null) return Status.UNAVAILABLE;
        Throwable cause = error;
        for (int depth = 0; depth < 8 && cause != null; depth++) {
            String message = String.valueOf(cause.getMessage());
            String type = cause.getClass().getName();
            if (cause instanceof SecurityException
                    || type.contains("HiddenApi")
                    || message.contains("hidden API")
                    || message.contains("Hidden API")
                    || message.contains("greylist")
                    || message.contains("blocked")) {
                return Status.HIDDEN_API_DENIED;
            }
            if (cause instanceof InvocationTargetException) {
                Throwable target = ((InvocationTargetException) cause).getTargetException();
                if (target != null && target != cause) {
                    cause = target;
                    continue;
                }
            }
            cause = cause.getCause();
        }
        return Status.UNAVAILABLE;
    }

    private static Status probe() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return Status.UNAVAILABLE;
        try {
            Class<?> utility = Class.forName("android.view.StepOSViewContentUtils");
            Method method = utility.getMethod("apexRequest", android.content.Intent.class);
            if (!Modifier.isStatic(method.getModifiers())) return Status.UNAVAILABLE;
            return Status.AVAILABLE;
        } catch (ClassNotFoundException | NoSuchMethodException | LinkageError e) {
            Log.i(TAG, "Apex hidden API unavailable: " + e);
            return Status.UNAVAILABLE;
        } catch (Throwable denied) {
            Status status = classify(denied);
            Log.i(TAG, "Apex hidden API denied: " + denied);
            return status == Status.HIDDEN_API_DENIED ? status : Status.UNAVAILABLE;
        }
    }

    /** Invocation boundary used by ApexHost; reflection exceptions stay typed. */
    public static Object invoke(Object receiver, Method method, Object... args) throws Throwable {
        try {
            return method.invoke(receiver, args);
        } catch (InvocationTargetException e) {
            throw e.getTargetException();
        }
    }

    public static Status applicationStatus(Context context) {
        // Keep the Context in the API so callers need not special-case a probe
        // overload; the OEM utility is process-global and takes no Context.
        return context == null ? Status.UNAVAILABLE : status();
    }
}
