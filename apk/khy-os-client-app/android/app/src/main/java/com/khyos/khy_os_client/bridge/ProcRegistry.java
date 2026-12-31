package com.khyos.khy_os_client.bridge;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

public final class ProcRegistry {
    public static final int MAX_JOBS = 8;

    public static final class Job {
        public final String id;
        public final String cmd;
        public final long startedAt;
        public volatile Process process;
        public volatile int exitCode = -1;
        public volatile boolean running = true;
        public volatile boolean killed = false;
        public final StringBuilder stdout = new StringBuilder();
        public final StringBuilder stderr = new StringBuilder();
        public final Object lock = new Object();

        Job(String id, String cmd) {
            this.id = id;
            this.cmd = cmd;
            this.startedAt = System.currentTimeMillis();
        }
    }

    private static final Map<String, Job> JOBS = new ConcurrentHashMap<>();
    private static final ExecutorService POOL = Executors.newCachedThreadPool();
    private static int counter = 0;

    private ProcRegistry() {}

    public static synchronized String nextId() {
        return "job-" + (++counter);
    }

    public static int activeCount() {
        int n = 0;
        for (Job j : JOBS.values()) if (j.running) n++;
        return n;
    }

    public static Job get(String id) { return JOBS.get(id); }

    public static List<Job> list() { return new ArrayList<>(JOBS.values()); }

    public static Job start(String cmd, int timeoutSec) {
        if (activeCount() >= MAX_JOBS) return null;
        String id = nextId();
        Job job = new Job(id, cmd);
        JOBS.put(id, job);
        POOL.submit(() -> runJob(job, timeoutSec));
        return job;
    }

    private static void runJob(Job job, int timeoutSec) {
        Process p = null;
        try {
            p = new ProcessBuilder("sh", "-c", job.cmd).redirectErrorStream(false).start();
            job.process = p;
            final Process proc = p;
            Thread t1 = new Thread(() -> {
                try (BufferedReader r = new BufferedReader(new InputStreamReader(proc.getInputStream()))) {
                    String line;
                    while ((line = r.readLine()) != null) {
                        synchronized (job.lock) { job.stdout.append(line).append('\n'); }
                    }
                } catch (Exception ignored) {}
            });
            Thread t2 = new Thread(() -> {
                try (BufferedReader r = new BufferedReader(new InputStreamReader(proc.getErrorStream()))) {
                    String line;
                    while ((line = r.readLine()) != null) {
                        synchronized (job.lock) { job.stderr.append(line).append('\n'); }
                    }
                } catch (Exception ignored) {}
            });
            t1.start(); t2.start();
            boolean finished = p.waitFor(timeoutSec > 0 ? timeoutSec : 3600, TimeUnit.SECONDS);
            if (!finished) {
                p.destroyForcibly();
                job.killed = true;
            }
            job.exitCode = p.exitValue();
        } catch (Exception e) {
            synchronized (job.lock) { job.stderr.append(e.getMessage()).append('\n'); }
            job.exitCode = -1;
        } finally {
            job.running = false;
            if (p != null) try { p.destroy(); } catch (Exception ignored) {}
        }
    }

    public static boolean kill(String id) {
        Job job = JOBS.get(id);
        if (job == null) return false;
        if (job.process != null && job.running) {
            job.process.destroyForcibly();
            job.killed = true;
            job.running = false;
            return true;
        }
        return false;
    }

    public static String tail(Job job, int bytes, boolean stdout) {
        StringBuilder sb = stdout ? job.stdout : job.stderr;
        synchronized (job.lock) {
            String s = sb.toString();
            if (s.length() <= bytes) return s;
            return s.substring(s.length() - bytes);
        }
    }
}