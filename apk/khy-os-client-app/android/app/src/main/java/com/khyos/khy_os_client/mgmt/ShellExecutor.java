package com.khyos.khy_os_client.mgmt;

/**
 * The one privileged execution surface this module is allowed to use.
 *
 * Android shell control runs through the existing uid-2000 shell sidecar
 * (ShellSidecarClient). Wrapping it behind an interface keeps every policy,
 * command shape and result mapping testable on a bare JVM: the unit tests
 * inject a fake executor instead of pretending a phone is attached.
 *
 * A null sidecar is not "empty output". It is a result with available=false
 * and errorCode needs_shell, and callers must refuse rather than fall back to
 * the app uid: pm, settings, appops and dpm either fail or exit 0 while doing
 * nothing as the app uid, and the second shape looks like success.
 */
public interface ShellExecutor {

    final class Result {
        /** True when the uid-2000 sidecar actually accepted the command. */
        public final boolean available;
        public final int exitCode;
        public final String stdout;
        public final String stderr;
        public final boolean timedOut;
        /** Machine-readable reason when the command never reached a shell. */
        public final String errorCode;
        /** Chinese explanation for the unavailable/timeout case. */
        public final String error;

        public Result(boolean available, int exitCode, String stdout, String stderr,
                      boolean timedOut, String errorCode, String error) {
            this.available = available;
            this.exitCode = exitCode;
            this.stdout = stdout == null ? "" : stdout;
            this.stderr = stderr == null ? "" : stderr;
            this.timedOut = timedOut;
            this.errorCode = errorCode == null ? "" : errorCode;
            this.error = error == null ? "" : error;
        }

        public boolean ok() {
            return available && exitCode == 0 && !timedOut && errorCode.isEmpty();
        }

        public boolean reachedShell() {
            return available && errorCode.isEmpty();
        }

        public static Result of(int exitCode, String stdout, String stderr, boolean timedOut) {
            return new Result(true, exitCode, stdout, stderr, timedOut, "", "");
        }

        public static Result unavailable(String errorCode, String error) {
            return new Result(false, -1, "", "", false, errorCode, error);
        }
    }

    Result exec(String command, int timeoutSec);

    /**
     * Run a command and feed {@code stdin} to its standard input.
     * {@code stdin} is UTF-8 text; the upload path passes base64 so binary
     * APK bytes never travel through a String as raw bytes.
     */
    Result execWithInput(String command, String stdin, int timeoutSec);
}
