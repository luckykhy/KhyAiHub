// khy-canary: Khy-20261101-019-RHYC1GSF
package com.khyos.khy_os_client.bridge;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Base64;

/**
 * ShellSidecarClient — the app-side half of the elevated exec path.
 *
 * WHY a sidecar at all. An app-uid process cannot grant itself shell; only a
 * process that already holds shell authority can start one. {@code adb shell
 * dalvikvm} is that authority, and it runs a class that ships inside this very
 * APK — so the phone needs exactly one APK, no third-party elevation app, and one adb
 * command to activate. See {@code ShellSidecar} for the mechanism, the security
 * gates, and the honest reboot limitation.
 *
 * WHY the readiness cache is a plain volatile read. The overlay refreshes every
 * two seconds on a path that must stay free of IO — reading the disk or opening
 * a socket there would reintroduce exactly the class of stall that made the old
 * token handling deadlock the whole bridge. So {@link #ready()} and
 * {@link #why()} only read memory; the cache is refreshed solely by
 * {@link #exec(String, String, int)} and {@link #probe()}, both of which are
 * called off that path.
 *
 * HOW THE SIDECAR KNOWS IT IS US (measured 2026-11-17). It used to be a shared
 * token read from {@code /sdcard/bridge-amoobridge/token.txt}; the bridge
 * stopped writing that file on purpose, so the sidecar failed closed on every
 * connection and the elevated path was silently dead. It now signs a challenge
 * with the device key — see {@code ShellSidecar} for the gate and why that
 * shape was chosen over putting a secret back on /sdcard.
 *
 * Called from request-handling or startup threads.
 *
 * Contract: every method is total. A missing sidecar returns null / reports
 * not-ready and never throws — the caller falls back to the app-uid path, which
 * is the normal state after a reboot.
 */
public final class ShellSidecarClient {

    /**
     * Adjacent to the HTTP bridge's 8896. Kept in one place, not scattered.
     *
     * Public because the self-bootstrap starts the sidecar on this port
     * (see ElevationBootstrap): two sources of truth for the port would be
     * one source of "the sidecar is on 8896 but we look on 8897".
     */
    public static final int PORT = 8897;

    /** How long to wait for the loopback connect. A dead sidecar must fail fast. */
    private static final int CONNECT_TIMEOUT_MS = 2000;

    private static volatile boolean ready = false;
    private static volatile boolean staleVersion = false;
    private static volatile int sidecarVersion = 0;
    private static volatile String why = "未探测";
    /** PING succeeded at least once. See {@link #online()}. */
    private static volatile boolean online = false;

    private ShellSidecarClient() {}

    /** Cached readiness. Zero IO — safe on the overlay ticker path. */
    public static boolean ready() {
        return ready;
    }

    /** True only while the last PONG came from a sidecar without DISPLAY support. */
    public static boolean staleVersion() {
        return staleVersion;
    }

    /** Cached reason. Zero IO — safe on the overlay ticker path. */
    public static String why() {
        return why;
    }

    /**
     * Run one command through the sidecar.
     *
     * @return the result envelope carrying {@code via:"sidecar"}, or null when
     *         the sidecar is absent, unreachable, unauthenticated or timed out.
     *         A null return is the expected outcome on an unprovisioned device
     *         and must not be surfaced to the user as an error.
     */
    public static JSONObject exec(String cmd, String cwd, int timeoutSec) {
        return exec(cmd, cwd, timeoutSec, false);
    }

    /** fullOutput=true 请求 sidecar 关闭输出钳制；旧入口保持原协议记录形状。 */
    public static JSONObject exec(String cmd, String cwd, int timeoutSec, boolean fullOutput) {
        try {
            final String[] box = new String[] {null};
            final boolean[] dispatched = new boolean[] {false};
            Thread t = new Thread(new Runnable() {
                public void run() {
                    String request = com.khyos.khy_os_client.shell.ShellSidecarProtocol
                            .execRecord(cmd, cwd, timeoutSec) + (fullOutput ? "\t1" : "");
                    box[0] = roundTrip(request,
                            Math.max(1, timeoutSec) * 1000L + 10000L, true, dispatched);
                }
            }, "sidecar-exec");
            t.setDaemon(true);
            t.start();
            t.join(Math.max(1, timeoutSec) * 1000L + 12000L);
            String record = box[0];
            if (record == null) {
                if (dispatched[0]) return unknownOutcome("sidecar 请求已发出但回执未知");
                if ("".equals(why)) {
                    why = "sidecar 无响应";
                }
                ready = false;
                return null;
            }
            return handleResult(record, fullOutput);
        } catch (Throwable bad) {
            ready = false;
            why = "sidecar 不可达";
            return unknownOutcome("sidecar 请求已发出但回执未知");
        }
    }

    /**
     * Build the record for the stdin-carrying exec command.
     *
     * <p>The framing lives in {@code ShellSidecarProtocol} — a pure class — so
     * that it can be asserted in a unit test without the Android SDK. The whole
     * point of base64 here is that no command output (or any input) can forge a
     * field separator.
     */
    static String buildExecInRecord(String cmd, String cwd, String stdin, int timeoutSec) {
        return com.khyos.khy_os_client.shell.ShellSidecarProtocol.execInRecord(cmd, cwd, stdin, timeoutSec);
    }

    /**
     * Run one command through the sidecar, feeding it {@code stdin}.
     *
     * <p>Mirrors {@link #exec} but uses the EXEC_IN command, which is the
     * sidecar's equivalent of an IRemoteProcess input pipe. Returns
     * null when the sidecar is absent, unreachable or unauthenticated — the
     * same contract as {@link #exec}.
     */
    public static JSONObject execWithInput(String cmd, String cwd, String stdin, int timeoutSec) {
        try {
            final String[] box = new String[] {null};
            final boolean[] dispatched = new boolean[] {false};
            Thread t = new Thread(new Runnable() {
                public void run() {
                    box[0] = roundTrip(buildExecInRecord(cmd, cwd, stdin, timeoutSec),
                            Math.max(1, timeoutSec) * 1000L + 10000L, true, dispatched);
                }
            }, "sidecar-exec-in");
            t.setDaemon(true);
            t.start();
            t.join(Math.max(1, timeoutSec) * 1000L + 12000L);
            String record = box[0];
            if (record == null) {
                if (dispatched[0]) return unknownOutcome("sidecar 请求已发出但回执未知");
                if ("".equals(why)) {
                    why = "sidecar 无响应";
                }
                ready = false;
                return null;
            }
            return handleResult(record);
        } catch (Throwable bad) {
            ready = false;
            why = "sidecar 不可达";
            return unknownOutcome("sidecar 请求已发出但回执未知");
        }
    }

    /** Run Amoo native chat through the authenticated UID-2000 sidecar. */
    public static JSONObject agentBusChat(String prompt, int timeoutSec) {
        try {
            if (!agentBusSupported()) probe();
            if (!agentBusSupported()) {
                why = "sidecar 不支持 Amoo AgentBus（需要 v3；当前 v" + sidecarVersion + "）";
                return null;
            }
            String record = roundTrip(
                    com.khyos.khy_os_client.shell.ShellSidecarProtocol.agentBusRecord(prompt, timeoutSec),
                    Math.max(1, timeoutSec) * 1000L + 10000L, true);
            if (record == null) return null;
            if (!record.startsWith("AGENTBUS_RESULT\t")) {
                why = "sidecar AgentBus 协议异常";
                return null;
            }
            String json = com.khyos.khy_os_client.shell.ShellSidecarProtocol
                    .unb64(record.substring("AGENTBUS_RESULT\t".length()));
            JSONObject result = new JSONObject(json);
            if (!result.optBoolean("ok", false)) {
                why = result.optString("error", result.optString("code", "amoo_agentbus_failed"));
                return null;
            }
            ready = true;
            why = "";
            return result;
        } catch (Throwable bad) {
            why = "sidecar AgentBus 调用失败：" + bad.getClass().getSimpleName();
            return null;
        }
    }

    /**
     * Cheap liveness probe: one PING, no auth, no command.
     *
     * Used at bridge startup so the overlay can show the real elevation state
     * before the first command runs. Distinguishes "not started" from "started
     * but the token does not match", which are very different problems for
     * whoever is looking at the phone.
     */
    /**
     * 探测 sidecar 是否在线。
     *
     * 两处修正，都来自实测：
     *
     * 1. **要重试**。sidecar 是 dalvikvm 拉的 JVM，冷启动不止 3 秒。原来的单次
     *    3 秒 PING 在刚提权完的那一刻必然失败，于是 `info` 报"未提权"——而紧接着
     *    的 exec 明明走了 sidecar 并返回 Success。同一个进程里两个矛盾的答案。
     *    （实测三次都是这个形态。）
     *
     * 2. **失败时只说观察到的，不说处方**。原来失败时写"未提权（重启后需重跑 adb
     *    提权命令）"——那是猜的。PING 没应答只说明"没应答"，可能是没提权、可能是
     *    冷启动慢、可能是令牌没就绪。让用户按一个错误的原因去重跑提权命令，
     *    比没有提示更糟。
     *
     * 仍然不在这里证明"能执行"：那要令牌 + 一次真 exec。所以 PING 通但没 exec 过，
     * 一律说"待首次执行确认"——乐观的猜测比悲观的猜测更难查。
     *
     * Public because the self-bootstrap (ElevationBootstrap) lives in another
     * package and has to ask "is it up yet?" after it starts the sidecar.
     */
    public static void probe() {
        // 冷启动的 JVM 需要时间：3 秒不够就再给，累计约 6 秒。
        final int[] waits = {3000, 3000};
        staleVersion = false;
        String record = null;
        for (int w : waits) {
            record = roundTrip("PING", w, false);
            if (record != null && record.startsWith("PONG")) break;
        }
        if (record == null || !record.startsWith("PONG")) {
            // online means "answered just now", not "has ever answered". It
            // used to stay true forever once set, so a sidecar that died kept
            // reporting itself as online — and the caller then told the user
            // they were elevated while every exec was falling back to the app.
            online = false;
            // 只在"曾经通过"的情况下才翻成 false。从未通过就报 false 是对的，
            // 但不该覆盖掉 exec 已经建立的 true——那个是更强的证据。
            if (ready) {
                // exec 成功过而 PING 现在不通：sidecar 可能刚被杀。
                why = "PING 未应答（此前执行成功过，sidecar 可能已退出）";
                return;
            }
            why = "PING 未应答（未提权，或 sidecar 仍在启动中）";
            return;
        }
        int version = 0;
        try { version = Integer.parseInt(record.substring("PONG\t".length()).trim()); }
        catch (Throwable ignored) {}
        if (version < 2) {
            online = false;
            ready = false;
            staleVersion = true;
            sidecarVersion = version;
            why = "SIDECAR_STALE_VERSION: sidecar 版本过旧，请重启 sidecar";
            return;
        }
        sidecarVersion = version;
        // PING 通了。这与 ready 是两件事，2026-10-26 在真机上被这个区别咬到：
        // ready 刻意悲观（"能不能真执行要令牌 + 一次真 exec 才能证明"），所以
        // 刚 provision 完、一次 exec 都没跑时，ready 仍是 false 而 sidecar 其实
        // 通着。调用方只看 ready 就会对用户（以及对助手）说「exec 改不动系统」——
        // 而那是假的，紧接着第一次 exec 明明成功了。online 记的就是 PING 这层，
        // 让调用方能区分"不通"和"通了但还没证实"。
        online = true;
        // Alive. Whether it will actually run anything depends on the token,
        // which only a real exec can prove — so stay pessimistic until then.
        if (!ready) {
            why = version >= 3
                    ? "sidecar 在线，待首次执行确认"
                    : "sidecar v" + version + " 在线；Amoo AgentBus 需要重启到 v3";
        } else {
            why = "";
        }
    }

    /**
     * Whether the sidecar answered a PING on the last probe.
     *
     * Distinct from {@link #ready()}: ready is deliberately pessimistic and only
     * turns true after a real exec succeeds, so on a freshly provisioned device
     * ready is false while the sidecar is in fact listening. Callers that need
     * to tell "not elevated" from "elevated but unconfirmed" — the capability
     * description does, because it must not tell an assistant that exec cannot
     * change the system when it can — read this instead.
     *
     * Reset to false by a failed probe (measured 2026-11-17: it used to latch
     * true, so a sidecar that had been stopped kept reporting itself online).
     */
    public static boolean online() {
        return online;
    }

    /** True only after a PONG from sidecar v3, which adds AGENTBUS. */
    public static boolean agentBusSupported() {
        return sidecarVersion >= 3;
    }

    public static int sidecarVersion() {
        return sidecarVersion;
    }

    /**
     * Open one connection, prove who we are, send one record, read one line.
     *
     * The proof is the same claim the HTTP bridge makes of a PC caller: sign a
     * fresh challenge with the device private key. The sidecar verifies it with
     * the public key it was started with, so no secret ever travels and nothing
     * is written to shared storage to make the exchange possible.
     *
     * @param authenticate false for the bare PING probe, which the sidecar
     *        answers without a proof (it reveals liveness only).
     */
    static String roundTrip(String request, long readTimeoutMs, boolean authenticate) {
        return roundTrip(request, readTimeoutMs, authenticate, null);
    }

    private static String roundTrip(String request, long readTimeoutMs, boolean authenticate,
                                    boolean[] dispatched) {
        Socket s = null;
        try {
            s = connectLoopback();
            s.setSoTimeout((int) Math.max(1000L, Math.min(readTimeoutMs, 180000L)));
            s.setTcpNoDelay(true);
            PrintWriter out = new PrintWriter(new OutputStreamWriter(
                    s.getOutputStream(), StandardCharsets.UTF_8), false);
            if (authenticate) {
                out.print("HELLO\n");
                out.flush();
                BufferedReader ai = reader(s);
                String challenge = ai.readLine();
                if (challenge == null || !challenge.startsWith("CHALLENGE\t")) {
                    ready = false;
                    why = "sidecar 没有发挑战";
                    return null;
                }
                String nonce = challenge.substring("CHALLENGE\t".length()).trim();
                android.content.Context app = Tools.ctxRef();
                if (app == null) {
                    // No context means no device identity, and without one
                    // there is nothing to prove. Failing here is the same
                    // direction as failing to prove: closed.
                    ready = false;
                    why = "桥上下文未就绪，无法向 sidecar 证明是谁";
                    return null;
                }
                String sig = DeviceIdentity.signB64(app, nonce);
                if (sig.isEmpty()) {
                    ready = false;
                    why = "设备身份不可用，无法向 sidecar 证明是谁";
                    return null;
                }
                if (!selfChecks(nonce, sig)) {
                    // The sidecar said DENY while the same bytes verified here
                    // (measured 2026-11-17), which means one of the two sides
                    // is not signing what the other is verifying. Check our own
                    // signature before blaming the other end — a local failure
                    // is a bug in this process, not a protocol disagreement.
                    ready = false;
                    why = "本 App 自己都验不过刚签的这条（nonce/sig 哈希见日志）";
                    return null;
                }
                // The signature is ALREADY base64 (DeviceIdentity.signB64
                // returns base64(DER)). It used to be wrapped in b64() again
                // here — a leftover from the token path, where the value really
                // was raw text — and the sidecar then decoded one layer and
                // verified the base64 TEXT instead of the DER bytes. Measured
                // 2026-11-17 by hashing both sides: the nonce matched
                // byte-for-byte and the signature did not, which is what a
                // double encode looks like.
                out.print("AUTH\t" + sig + "\n");
                out.flush();
                String ack = ai.readLine();
                if (ack == null || !"OK".equals(ack.trim())) {
                    ready = false;
                    why = "sidecar 拒绝了本 App 的身份证明";
                    return null;
                }
            }
            if (dispatched != null) dispatched[0] = true;
            out.print(request + "\n");
            out.flush();
            return reader(s).readLine();
        } catch (Throwable bad) {
            why = "sidecar 连接异常：" + bad.getClass().getSimpleName();
            android.util.Log.w("ShellSidecarClient", "roundTrip failed", bad);
            return null;
        } finally {
            if (s != null) {
                try { s.close(); } catch (Throwable ignored) {}
            }
        }
    }

    private static Socket connectLoopback() throws IOException {
        // The shell JVM publishes a dual-stack listener as
        // ::ffff:127.0.0.1. Some StepOS app stacks time out on plain IPv4 even
        // though the mapped listener is present, so try the mapped loopback first.
        String[] hosts = {"::ffff:127.0.0.1", "127.0.0.1"};
        IOException last = null;
        for (String host : hosts) {
            Socket candidate = new Socket();
            try {
                candidate.connect(new InetSocketAddress(host, PORT), CONNECT_TIMEOUT_MS);
                return candidate;
            } catch (IOException bad) {
                last = bad;
                try { candidate.close(); } catch (IOException ignored) {}
            }
        }
        throw last == null ? new IOException("no loopback address") : last;
    }

    private static BufferedReader reader(Socket s) throws Exception {
        return new BufferedReader(new InputStreamReader(
                s.getInputStream(), StandardCharsets.UTF_8));
    }

    /**
     * Verify our own signature over the challenge, in this process.
     *
     * WHY (measured 2026-11-17): the sidecar answered DENY to a proof that
     * looked right from both ends — the key was the one we launched it with,
     * ECDSA worked under app_process, the signature decoded. A local check
     * separates "we signed the wrong thing" from "the two sides disagree about
     * the bytes", and only one of those is fixable here.
     *
     * @return true when this process can verify what it just signed
     */
    private static boolean selfChecks(String nonce, String sigB64) {
        try {
            String pub = DeviceIdentity.publicKeyB64(Tools.ctxRef());
            if (pub.isEmpty()) {
                return false;
            }
            java.security.PublicKey key = java.security.KeyFactory.getInstance("EC")
                    .generatePublic(new java.security.spec.X509EncodedKeySpec(
                            Base64.getDecoder().decode(pub)));
            java.security.Signature s = java.security.Signature.getInstance("SHA256withECDSA");
            s.initVerify(key);
            s.update(nonce.getBytes(StandardCharsets.UTF_8));
            boolean ok = s.verify(Base64.getDecoder().decode(sigB64));
            android.util.Log.w("ShellSidecarClient", "self-check nonce sha256="
                    + prefix(nonce) + " sig sha256=" + prefix(sigB64) + " -> " + ok);
            return ok;
        } catch (Throwable bad) {
            android.util.Log.w("ShellSidecarClient", "self-check threw: " + bad);
            return false;
        }
    }

    private static String prefix(String s) {
        try {
            byte[] d = java.security.MessageDigest.getInstance("SHA-256")
                    .digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < 4; i++) {
                sb.append(String.format("%02x", d[i]));
            }
            return sb.toString();
        } catch (Throwable bad) {
            return "?";
        }
    }

    static JSONObject handleResult(String record) {
        return handleResult(record, false);
    }

    static JSONObject handleResult(String record, boolean requireMetadata) {
        if (record == null) return null;
        if (!record.startsWith("RESULT")) return unknownOutcome("sidecar 返回了无法解析的回执");
        JSONObject r = parseResult(record, requireMetadata);
        if (r != null) {
            ready = true;
            why = "";
            return r;
        }
        ready = false;
        why = "sidecar 协议异常";
        return unknownOutcome("sidecar 返回了无法解析的 RESULT；为避免重复执行，未回落 App 层");
    }

    private static JSONObject unknownOutcome(String message) {
        try {
            return new JSONObject()
                    .put("ok", false)
                    .put("code", "protocol-error")
                    .put("error", message)
                    .put("via", "sidecar")
                    .put("unknownOutcome", true);
        } catch (org.json.JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    /**
     * Parse RESULT, retaining base64 as the lossless representation.
     * Four-field legacy records remain valid; metadata is additive and strict.
     */
    static JSONObject parseResult(String record) {
        return parseResult(record, false);
    }

    static JSONObject parseResult(String record, boolean requireMetadata) {
        try {
            if (record == null) return null;
            String[] f = record.split("\t", -1);
            if (f.length < 3 || !"RESULT".equals(f[0])) {
                return null;
            }
            if (requireMetadata && f.length < 9) return null;
            int code = Integer.parseInt(f[1].trim());
            byte[] outBytes = decodeStrict(f[2]);
            byte[] errBytes = f.length > 3 ? decodeStrict(f[3]) : new byte[0];
            if (outBytes == null || errBytes == null) return null;
            if (f.length != 3 && f.length != 4 && f.length != 9 && f.length != 10) return null;
            String out = new String(outBytes, StandardCharsets.UTF_8);
            String err = new String(errBytes, StandardCharsets.UTF_8);
            JSONObject r = new JSONObject();
            r.put("out", out);
            r.put("err", err);
            r.put("out_b64", f[2]);
            r.put("err_b64", f.length > 3 ? f[3] : "");
            r.put("out_bytes", outBytes.length);
            r.put("err_bytes", errBytes.length);
            r.put("out_truncated", false);
            r.put("err_truncated", false);
            r.put("truncated", false);
            r.put("timed_out", false);
            if (f.length >= 9) {
                int declaredOut = parseNonNegative(f[4]);
                int declaredErr = parseNonNegative(f[5]);
                boolean outTrunc = parseFlag(f[6]);
                boolean errTrunc = parseFlag(f[7]);
                boolean timedOut = parseFlag(f[8]);
                if (declaredOut < 0 || declaredErr < 0) return null;
                if (!outTrunc && declaredOut != outBytes.length) return null;
                if (!errTrunc && declaredErr != errBytes.length) return null;
                if (outTrunc && declaredOut < outBytes.length) return null;
                if (errTrunc && declaredErr < errBytes.length) return null;
                if (timedOut && code == 0) return null;
                r.put("out_bytes", declaredOut);
                r.put("err_bytes", declaredErr);
                r.put("out_truncated", outTrunc);
                r.put("err_truncated", errTrunc);
                r.put("truncated", outTrunc || errTrunc);
                r.put("timed_out", timedOut);
            }
            if (f.length == 10) {
                byte[] stack = decodeStrict(f[9]);
                if (stack == null) return null;
                r.put("error_stack_b64", f[9]);
                r.put("error_stack", new String(stack, StandardCharsets.UTF_8));
            }
            r.put("exit", code);
            r.put("ok", code == 0 && !r.optBoolean("timed_out", false));
            r.put("via", "sidecar");
            return r;
        } catch (Throwable bad) {
            return null;
        }
    }

    private static byte[] decodeStrict(String s) {
        if (s == null || s.isEmpty()) return new byte[0];
        try {
            byte[] bytes = Base64.getDecoder().decode(s);
            // Java's decoder accepts omitted padding; the wire grammar does not.
            if (!Base64.getEncoder().encodeToString(bytes).equals(s)) return null;
            return bytes;
        } catch (Throwable bad) {
            return null;
        }
    }

    private static int parseNonNegative(String s) {
        try {
            int n = Integer.parseInt(s.trim());
            return n >= 0 ? n : -1;
        } catch (Throwable bad) {
            return -1;
        }
    }

    private static boolean parseFlag(String s) {
        if ("0".equals(s)) return false;
        if ("1".equals(s)) return true;
        throw new IllegalArgumentException("bad RESULT flag");
    }

    private static String b64(String s) {
        return Base64.getEncoder().encodeToString(
                (s == null ? "" : s).getBytes(StandardCharsets.UTF_8));
    }

    private static String unb64(String s) {
        try {
            return new String(Base64.getDecoder().decode(s), StandardCharsets.UTF_8);
        } catch (Throwable bad) {
            return "";
        }
    }
}
