package com.khyos.khy_os_client.mgmt;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;

/**
 * App-side read access for APKs the shell cannot read directly.
 *
 * Split installs from an app-private directory need the bytes streamed into
 * /data/local/tmp because passing the private path to pm fails: system_server
 * cannot traverse another app's data directory. This interface is what the
 * upload path uses; bare-JVM tests supply a fake without touching disk.
 */
public interface LocalFileReader {

    boolean exists(String path);

    /** Returns -1 when the app cannot read the file or it is not a regular file. */
    long length(String path);

    /** Reads up to maxBytes from offset, returning bytes actually read (0 at EOF). */
    byte[] read(String path, long offset, int maxBytes) throws IOException;

    final class FileReader implements LocalFileReader {
        @Override
        public boolean exists(String path) {
            try {
                File f = new File(path);
                return f.isFile() && f.canRead();
            } catch (Throwable ignored) {
                return false;
            }
        }

        @Override
        public long length(String path) {
            try {
                File f = new File(path);
                if (!f.isFile() || !f.canRead()) return -1;
                return f.length();
            } catch (Throwable ignored) {
                return -1;
            }
        }

        @Override
        public byte[] read(String path, long offset, int maxBytes) throws IOException {
            RandomAccessFile raf = new RandomAccessFile(new File(path), "r");
            try {
                raf.seek(offset);
                byte[] buf = new byte[maxBytes];
                int total = 0;
                while (total < maxBytes) {
                    int n = raf.read(buf, total, maxBytes - total);
                    if (n < 0) break;
                    total += n;
                }
                if (total == maxBytes) {
                    return buf;
                }
                byte[] exact = new byte[total];
                System.arraycopy(buf, 0, exact, 0, total);
                return exact;
            } finally {
                try { raf.close(); } catch (IOException ignored) {}
            }
        }
    }
}
