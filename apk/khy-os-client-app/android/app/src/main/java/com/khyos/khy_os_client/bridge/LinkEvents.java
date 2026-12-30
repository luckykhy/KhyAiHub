package com.khyos.khy_os_client.bridge;

import android.os.Handler;
import android.os.Looper;

import io.flutter.plugin.common.BinaryMessenger;
import io.flutter.plugin.common.EventChannel;

import java.util.ArrayList;
import java.util.List;

/**
 * Single EventChannel owner for `com.khyos.khy_os_client/link_events`.
 *
 * <p>Flutter's EventChannel allows one stream handler per channel name on a
 * messenger. LAN discovery (`discoveryUpdate`), file transfer (`fileProgress`)
 * and future features all publish here, so they register callbacks/emit
 * through this hub instead of overwriting each other's handlers.
 */
public final class LinkEvents {
    public static final String CHANNEL = "com.khyos.khy_os_client/link_events";

    private static final Object LOCK = new Object();
    private static final List<Registration> REGISTRATIONS = new ArrayList<>();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private LinkEvents() {}

    private static final class Registration {
        final BinaryMessenger messenger;
        final List<Runnable> onListen = new ArrayList<>();
        EventChannel.EventSink sink;

        Registration(BinaryMessenger messenger) {
            this.messenger = messenger;
        }
    }

    /** Register a callback fired whenever a Dart listener starts listening. */
    public static void register(BinaryMessenger messenger, Runnable onListenCallback) {
        if (messenger == null) return;
        Registration registration;
        boolean created = false;
        synchronized (LOCK) {
            Registration existing = null;
            for (Registration item : REGISTRATIONS) {
                if (item.messenger == messenger) {
                    existing = item;
                    break;
                }
            }
            if (existing != null) {
                if (onListenCallback != null) existing.onListen.add(onListenCallback);
                return;
            }
            registration = new Registration(messenger);
            if (onListenCallback != null) registration.onListen.add(onListenCallback);
            REGISTRATIONS.add(registration);
            created = true;
        }
        if (!created) return;
        final Registration target = registration;
        EventChannel channel = new EventChannel(messenger, CHANNEL);
        channel.setStreamHandler(new EventChannel.StreamHandler() {
            @Override
            public void onListen(Object arguments, EventChannel.EventSink events) {
                List<Runnable> callbacks;
                synchronized (LOCK) {
                    target.sink = events;
                    callbacks = new ArrayList<>(target.onListen);
                }
                for (Runnable callback : callbacks) {
                    try {
                        callback.run();
                    } catch (Throwable ignored) {}
                }
            }

            @Override
            public void onCancel(Object arguments) {
                synchronized (LOCK) {
                    target.sink = null;
                }
            }
        });
    }

    /** Fan a payload out to every active Dart listener (main thread). */
    public static void emit(Object payload) {
        if (payload == null) return;
        final List<EventChannel.EventSink> sinks = new ArrayList<>();
        synchronized (LOCK) {
            for (Registration item : REGISTRATIONS) {
                if (item.sink != null) sinks.add(item.sink);
            }
        }
        if (sinks.isEmpty()) return;
        MAIN.post(() -> {
            for (EventChannel.EventSink sink : sinks) {
                try {
                    sink.success(payload);
                } catch (Throwable ignored) {}
            }
        });
    }
}
