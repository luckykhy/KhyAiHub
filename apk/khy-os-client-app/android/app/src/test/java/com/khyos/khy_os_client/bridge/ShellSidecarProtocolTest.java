// khy-canary: Khy-20261101-052-73NYMVKN
package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.khyos.khy_os_client.shell.ShellSidecar;
import com.khyos.khy_os_client.shell.ShellSidecarProtocol;

import org.json.JSONObject;
import org.junit.Test;

import java.util.Arrays;
import java.util.Base64;

/**
 * ShellSidecarProtocolTest — the record grammar of the elevated exec path.
 *
 * WHY only the grammar. The socket, the token file and the uid-2000 process
 * cannot run on a bare JVM, so what is testable here is exactly the part a
 * malformed or hostile peer speaks: the RESULT record, and the base64 framing
 * that keeps a payload from forging one. Everything else in this path is
 * verified on the device (see the phone bridge facts record).
 *
 * The framing invariant under test is the one that matters: every variable
 * field is base64, so no command output can contain a tab or a newline and
 * therefore cannot inject an extra field or a whole extra record.
 */
public class ShellSidecarProtocolTest {

    private static final String TOKEN = "5500fae8db41cd054f45ea8834198d30";

    /** Build a RESULT record the way the sidecar does. */
    private static String record(int exit, String out, String err) {
        return "RESULT\t" + exit + "\t"
                + Base64.getEncoder().encodeToString(out.getBytes(java.nio.charset.StandardCharsets.UTF_8))
                + "\t"
                + Base64.getEncoder().encodeToString(err.getBytes(java.nio.charset.StandardCharsets.UTF_8));
    }

    @Test
    public void aGoodResultIsParsedIntoTheSharedEnvelope() throws Exception {
        JSONObject r = ShellSidecarClient.parseResult(record(0, "hello\nworld", ""));
        assertNotNull(r);
        assertEquals(0, r.getInt("exit"));
        assertTrue(r.getBoolean("ok"));
        assertEquals("hello\nworld", r.getString("out"));
        // Empty stderr is always present as a field now, alongside its raw bytes.
        assertEquals("", r.getString("err"));
        assertEquals("", r.getString("err_b64"));
        assertEquals(0, r.getInt("err_bytes"));
        assertEquals("sidecar", r.getString("via"));
    }

    @Test
    public void aNonZeroExitIsOkFalseButStillParsed() throws Exception {
        JSONObject r = ShellSidecarClient.parseResult(record(127, "", "sh: nope: not found"));
        assertNotNull(r);
        assertEquals(127, r.getInt("exit"));
        assertFalse(r.getBoolean("ok"));
        assertEquals("sh: nope: not found", r.getString("err"));
    }

    @Test
    public void aTimeoutRecordCarriesItsOwnExitCode() throws Exception {
        // 124 is the shell's convention for "killed by timeout"; the client must
        // not treat a non-zero code as a protocol failure.
        JSONObject r = ShellSidecarClient.parseResult(record(124, "partial", "timeout 20s"));
        assertNotNull(r);
        assertEquals(124, r.getInt("exit"));
        assertFalse(r.getBoolean("ok"));
        assertEquals("timeout 20s", r.getString("err"));
        assertEquals("timeout 20s", unb64(r.getString("err_b64")));
        assertEquals(11, r.getInt("err_bytes"));
        assertFalse(r.getBoolean("timed_out")); // 旧记录没有元数据，不猜测。

        JSONObject timed = ShellSidecarClient.parseResult(record(124, "partial", "real stderr")
                + "\t7\t11\t0\t0\t1");
        assertNotNull(timed);
        assertEquals(124, timed.getInt("exit"));
        assertEquals("real stderr", unb64(timed.getString("err_b64")));
        assertTrue(timed.getBoolean("timed_out"));
        assertEquals(7, timed.getInt("out_bytes"));
        assertEquals(11, timed.getInt("err_bytes"));
        assertFalse(timed.getBoolean("truncated"));
    }

    @Test
    public void optionalMetadataAndExceptionStackAreRetained() throws Exception {
        JSONObject r = ShellSidecarClient.parseResult(record(1, "abc", "bad")
                + "\t3\t3\t1\t0\t0\t" + b64("java.io.IOException: boom\n\tat run"));
        assertNotNull(r);
        assertTrue(r.getBoolean("out_truncated"));
        assertFalse(r.getBoolean("err_truncated"));
        assertTrue(r.getBoolean("truncated"));
        assertFalse(r.getBoolean("timed_out"));
        assertEquals("java.io.IOException: boom\n\tat run", r.getString("error_stack"));
        assertEquals(r.getString("error_stack"), unb64(r.getString("error_stack_b64")));
        // 原始字节不被文本长度或可选元数据改写。
        assertEquals(b64("abc"), r.getString("out_b64"));
        assertEquals(b64("bad"), r.getString("err_b64"));
    }

    @Test
    public void rawBytesSurviveWithoutSyntheticNewlines() throws Exception {
        byte[] raw = new byte[] {'a', '\r', '\n', (byte) 0xff, 0, 'z'};
        String encoded = Base64.getEncoder().encodeToString(raw);
        JSONObject r = ShellSidecarClient.parseResult("RESULT\t0\t" + encoded + "\t"
                + Base64.getEncoder().encodeToString(new byte[] {(byte) 0xc3, 0x28}));
        assertNotNull(r);
        assertArrayEquals(raw, Base64.getDecoder().decode(r.getString("out_b64")));
        assertEquals(encoded, r.getString("out_b64"));
        assertEquals(raw.length, r.getInt("out_bytes"));
    }

    @Test
    public void malformedBase64AndMetadataFailClosed() throws Exception {
        assertNull(ShellSidecarClient.parseResult("RESULT\t0\t%%%\t"));
        assertNull(ShellSidecarClient.parseResult(record(0, "ok", "bad") + "\t2\t3\t0\t0\t2"));
        assertNull(ShellSidecarClient.parseResult(record(0, "ok", "bad") + "\t-1\t3\t0\t0\t0"));
        assertNull(ShellSidecarClient.parseResult(record(0, "ok", "bad") + "\t2\t3\t0\t0"));
        assertNull(ShellSidecarClient.parseResult(record(0, "ok", "bad") + "\t2\t3\t0\t0\t0\t%%%"));

        JSONObject envelope = ShellSidecarClient.handleResult("RESULT\t0\t%%%\t");
        assertNotNull(envelope);
        assertFalse(envelope.getBoolean("ok"));
        assertTrue(envelope.getBoolean("unknownOutcome"));
        assertEquals("protocol-error", envelope.getString("code"));
        assertEquals("sidecar", envelope.getString("via"));
        JSONObject nonResult = ShellSidecarClient.handleResult("OK");
        assertNotNull(nonResult);
        assertTrue(nonResult.getBoolean("unknownOutcome"));
    }

    @Test
    public void fullOutputRejectsLegacyCappedResult() throws Exception {
        assertNull(ShellSidecarClient.parseResult(record(0, "old", "shape"), true));
        JSONObject envelope = ShellSidecarClient.handleResult(record(0, "old", "shape"), true);
        assertNotNull(envelope);
        assertTrue(envelope.getBoolean("unknownOutcome"));
    }

    @Test
    public void inconsistentMetadataIsRejected() throws Exception {
        String out = b64("ok");
        String err = b64("bad");
        assertNull(ShellSidecarClient.parseResult(
                "RESULT\t0\t" + out + "\t" + err + "\t1\t3\t0\t0\t0"));
        assertNull(ShellSidecarClient.parseResult(
                "RESULT\t0\t" + out + "\t" + err + "\t2\t3\t0\t0\t1"));
    }

    @Test
    public void oldFourFieldResultRemainsCompatible() throws Exception {
        JSONObject r = ShellSidecarClient.parseResult(record(0, "old", "shape"));
        assertNotNull(r);
        assertEquals("old", r.getString("out"));
        assertEquals("shape", r.getString("err"));
        assertEquals("sidecar", r.getString("via"));
        assertEquals(3, r.getInt("out_bytes"));
        assertEquals(5, r.getInt("err_bytes"));
        assertFalse(r.getBoolean("truncated"));
    }

    @Test
    public void malformedRecordsAreRejectedNotTrusted() throws Exception {
        assertNull(ShellSidecarClient.parseResult("RESULT"));
        assertNull(ShellSidecarClient.parseResult("RESULT\tnotanumber\t\t"));
        assertNull(ShellSidecarClient.parseResult("OK"));
        assertNull(ShellSidecarClient.parseResult(""));
        assertNull(ShellSidecarClient.parseResult(null));
    }

    @Test
    public void aMissingStderrFieldIsTolerated() throws Exception {
        // The sidecar always emits four fields, but a shorter record must not
        // throw its way out to the bridge's error handler.
        JSONObject r = ShellSidecarClient.parseResult("RESULT\t0\t" + b64("out only"));
        assertNotNull(r);
        assertEquals("out only", r.getString("out"));
        assertEquals("", r.getString("err"));
        assertEquals("", r.getString("err_b64"));
        assertEquals(0, r.getInt("err_bytes"));
    }

    /**
     * The framing invariant, stated as a test.
     *
     * This is the whole reason the protocol base64s its fields: a command whose
     * output contains a newline or a tab would otherwise split into extra fields
     * or an extra record, and the client would silently read the wrong bytes as
     * the exit code. Base64 output is [A-Za-z0-9+/=], so none of that is possible.
     */
    @Test
    public void noPayloadCanForgeARecordSeparator() throws Exception {
        String[] nasty = {
            "line1\nRESULT\t0\t\t\n",
            "a\tb\tc",
            "RESULT\t0\t\t",
            "PING\nQUIT\n",
            "\n\n\n",
            "tab\tand\nnewline\ttogether"
        };
        for (String s : nasty) {
            String encoded = b64(s);
            assertFalse("payload leaked a tab: " + s, encoded.contains("\t"));
            assertFalse("payload leaked a newline: " + s, encoded.contains("\n"));
            // And it still round-trips, so the gate costs nothing in fidelity.
            assertEquals(s, unb64(encoded));
        }
    }

    @Test
    public void theSidecarKeepsNoSecretOnDisk() throws Exception {
        // The old gate read a shared token from /sdcard, and that file is gone
        // from the bridge on purpose. Pinned as "the constant does not come
        // back": a TOKEN_PATH field here is how a second copy of a shared
        // secret starts, and the failure it produces (a sidecar that binds the
        // port and denies everything) looks exactly like "the phone is fine".
        boolean hasTokenPath = false;
        for (java.lang.reflect.Field f : ShellSidecar.class.getDeclaredFields()) {
            if ("TOKEN_PATH".equals(f.getName())) {
                hasTokenPath = true;
            }
        }
        assertFalse("the sidecar must authenticate by proof, not by a file on /sdcard",
                hasTokenPath);
    }

    @Test
    public void thePortsAreAdjacentAndDistinct() throws Exception {
        // 8896 is the HTTP bridge. A collision here would be invisible until
        // someone tried to run both at once.
        assertEquals(8896, HttpBridge.DEFAULT_PORT);
        assertEquals(8897, ShellSidecarClient.PORT);
    }

    /**
     * The stdin-carrying exec command's record shape.
     *
     * <p>This is the sidecar's move toward IRemoteProcess-style parity:
     * before this, a command could not be handed any data. The framing has to
     * keep the same invariant as the rest of the protocol — every variable
     * field base64, so no input can forge a field separator or a whole extra
     * record.
     */
    @Test
    public void theStdinExecRecordBase64sEveryVariableField() throws Exception {
        String record = ShellSidecarProtocol.execInRecord(
                "cat", "/tmp", "line1\nline2\twith-tabs", 20);
        String[] fields = record.split("\t", -1);
        assertEquals(5, fields.length);
        assertEquals("EXEC_IN", fields[0]);
        assertEquals("cat", unb64(fields[1]));
        assertEquals("/tmp", unb64(fields[2]));
        assertEquals("line1\nline2\twith-tabs", unb64(fields[3]));
        assertEquals("20", fields[4]);

        // The payload cannot leak a separator, which is the whole reason the
        // fields are base64.
        assertFalse(record.substring(fields[0].length() + 1).contains("\n"));
        for (int i = 1; i < 4; i++) {
            assertFalse("field " + i + " leaked a tab", fields[i].contains("\t"));
        }
    }

    @Test
    public void theStdinExecRecordClampsTheTimeoutAndToleratesEmptyInput() throws Exception {
        // A zero or negative timeout must not become "no timeout" downstream:
        // the sidecar clamps to at least one second, and so must the record.
        assertTrue(ShellSidecarProtocol.execInRecord("cat", "", "", 0).endsWith("\t1"));
        assertTrue(ShellSidecarProtocol.execInRecord("cat", "", "", -5).endsWith("\t1"));
        assertTrue(ShellSidecarProtocol.execInRecord("cat", "", "", 9999).endsWith("\t120"));
        // An empty stdin is a legal value, not an absent field.
        String[] fields = ShellSidecarProtocol.execInRecord("cat", "", "", 20).split("\t", -1);
        assertEquals(5, fields.length);
        assertEquals("", unb64(fields[3]));
    }

    @Test
    public void displayRecordsBase64ActionAndJsonWithoutShellText() throws Exception {
        String json = "{\"token\":\"a\\tb\\n\",\"component\":\"com.tencent.mm/.ui.LauncherUI\"}";
        String record = ShellSidecarProtocol.displayRecord(
                ShellSidecarProtocol.ACTION_LAUNCH, json);
        String[] fields = record.split("\t", -1);
        assertEquals(3, fields.length);
        assertEquals("DISPLAY", fields[0]);
        assertEquals(ShellSidecarProtocol.ACTION_LAUNCH, unb64(fields[1]));
        assertEquals(json, unb64(fields[2]));
        assertFalse(record.contains("\n"));
        assertFalse(fields[1].contains("\t"));
        assertFalse(fields[2].contains("\t"));
        assertFalse(record.contains("am start"));
        assertFalse(record.contains("sh -c"));
    }

    @Test
    public void displayReplyKeepsTheTypedResultEnvelope() {
        String json = "{\"ok\":true,\"code\":\"created\",\"displayId\":42}";
        String record = ShellSidecarProtocol.displayResultRecord(json);
        String[] fields = record.split("\t", -1);
        assertEquals(2, fields.length);
        assertEquals("DISPLAY_RESULT", fields[0]);
        assertEquals(json, unb64(fields[1]));
    }

    @Test
    public void agentBusRecordBase64sPromptAndClampsTimeout() throws Exception {
        String prompt = "User: hello\nwith\ttabs";
        String[] fields = ShellSidecarProtocol.agentBusRecord(prompt, 9999).split("\t", -1);
        assertEquals(3, fields.length);
        assertEquals("AGENTBUS", fields[0]);
        assertEquals(prompt, unb64(fields[1]));
        assertEquals("120", fields[2]);
        assertFalse(fields[1].contains("\n"));
        assertFalse(fields[1].contains("\t"));
    }

    @Test
    public void agentBusResultKeepsJsonEnvelope() {
        String json = "{\"ok\":true,\"text\":\"hi\"}";
        String[] fields = ShellSidecarProtocol.agentBusResultRecord(json).split("\t", -1);
        assertEquals(2, fields.length);
        assertEquals("AGENTBUS_RESULT", fields[0]);
        assertEquals(json, unb64(fields[1]));
    }

    private static String b64(String s) {
        return Base64.getEncoder().encodeToString(
                s.getBytes(java.nio.charset.StandardCharsets.UTF_8));
    }

    private static String unb64(String s) {
        return new String(Base64.getDecoder().decode(s), java.nio.charset.StandardCharsets.UTF_8);
    }
}
