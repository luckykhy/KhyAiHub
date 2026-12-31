package com.khyos.khy_os_client.bridge;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

public final class AskUserStore {
    public static final class Inquiry {
        public final String id;
        public final String[] questions;
        public final String[][] choices;
        public volatile String[] answers;
        public volatile boolean done;
        public volatile boolean timeout;
        public final CountDownLatch latch = new CountDownLatch(1);
        public Inquiry(String id, String[] questions, String[][] choices) {
            this.id = id;
            this.questions = questions;
            this.choices = choices;
        }
    }

    private static final Map<String, Inquiry> INQUIRIES = new ConcurrentHashMap<>();
    private static int counter = 0;

    private AskUserStore() {}

    public static synchronized String newId() { return "inquiry-" + (++counter); }

    public static Inquiry create(String[] questions, String[][] choices) {
        String id = newId();
        Inquiry inq = new Inquiry(id, questions, choices);
        INQUIRIES.put(id, inq);
        return inq;
    }

    public static Inquiry get(String id) { return INQUIRIES.get(id); }

    public static void complete(String id, String[] answers) {
        Inquiry inq = INQUIRIES.get(id);
        if (inq == null) return;
        inq.answers = answers;
        inq.done = true;
        inq.latch.countDown();
    }

    public static void timeout(String id) {
        Inquiry inq = INQUIRIES.get(id);
        if (inq == null) return;
        inq.timeout = true;
        inq.latch.countDown();
    }

    public static boolean await(Inquiry inq, long timeoutMs) {
        try {
            return inq.latch.await(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }
}