package com.khyos.khy_os_client.bridge;

import android.content.Context;

import com.khyos.khy_os_client.shell.AdbClient;
import com.khyos.khy_os_client.shell.ElevationBootstrap;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/** APK-local adbd service transport to @agentbus, without a desktop adb server. */
public final class AgentBusAdbTransport {
    private AgentBusAdbTransport() {}

    public static final class Connection implements Closeable {
        private final AdbClient.AdbStream stream;

        private Connection(AdbClient.AdbStream stream) {
            this.stream = stream;
        }

        public InputStream input() throws IOException { return stream.input(); }
        public OutputStream output() throws IOException { return stream.output(); }
        @Override public void close() throws IOException { stream.close(); }
    }

    public static Connection connect(Context context) throws IOException {
        AdbClient.AdbStream stream = ElevationBootstrap.ensureAgentBusStream(context);
        if (stream == null) {
            throw new IOException("adb_agentbus_unavailable:" + ElevationBootstrap.lastAgentBusForwardError());
        }
        return new Connection(stream);
    }
}
