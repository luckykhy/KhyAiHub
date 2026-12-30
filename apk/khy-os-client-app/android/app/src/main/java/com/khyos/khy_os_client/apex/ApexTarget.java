package com.khyos.khy_os_client.apex;

import android.content.Intent;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Parcel;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Queue;
import java.util.Set;

/** Executed by the OEM view bridge, inside the Khy host process. */
public final class ApexTarget {
    public static final String CALLBACK_DESCRIPTOR = "com.khyos.khy_os_client.apex.IApexCallback";
    public static final int CALLBACK_TRANSACTION = 1;
    private static final int MAX_NODES = 2000;
    private static final String TAG = "ApexTarget";

    private ApexTarget() {}

    public static void handleApexRequest(View root, Intent intent) {
        JSONObject response = new JSONObject();
        String pkg = root == null || root.getContext() == null ? "" : root.getContext().getPackageName();
        try {
            response.put("pkg", pkg);
            if (root == null || intent == null || intent.getExtras() == null) return;
            Bundle extras = intent.getExtras();
            IBinder callback = extras.getBinder("targetDexBinder");
            if (callback == null) return;
            String op = extras.getString("stepxOp", "amoo_read");
            if ("amoo_send".equals(op)) {
                String text = extras.getString("stepxText", "");
                View input = findView(root, ChatText.ID_INPUT);
                View send = findView(root, ChatText.ID_SEND);
                response.put("ok", true).put("hasInput", input != null).put("hasSend", send != null);
                response.put("sent", doSend(input, send, text));
            } else {
                int[] emitted = new int[]{0};
                boolean[] truncated = new boolean[]{false};
                String xml = renderTree(root, emitted, truncated);
                response.put("ok", true).put("xml", xml).put("nodes", emitted[0]).put("truncated", truncated[0]);
            }
        } catch (Throwable error) {
            try {
                response.put("ok", false).put("pkg", pkg)
                        .put("error", error.getClass().getSimpleName() + ": " + error.getMessage());
            } catch (Throwable ignored) {
                Log.e(TAG, "cannot build Apex error response", error);
            }
        } finally {
            deliver(intent, response);
        }
    }

    private static boolean doSend(View input, View send, String text) {
        if (!(input instanceof TextView) || send == null || text == null || text.isEmpty()) return false;
        try {
            ((TextView) input).setText(text);
            return send.performClick();
        } catch (Throwable error) {
            Log.w(TAG, "Apex send failed", error);
            return false;
        }
    }

    static View findView(View root, String resourceEntryName) {
        if (root == null) return null;
        try {
            int id = root.getResources().getIdentifier(resourceEntryName, "id", root.getContext().getPackageName());
            if (id == 0) return null;
            Queue<View> queue = new ArrayDeque<View>();
            Set<View> seen = Collections.newSetFromMap(new IdentityHashMap<View, Boolean>());
            queue.add(root);
            seen.add(root);
            while (!queue.isEmpty()) {
                View view = queue.remove();
                if (view.getId() == id && view.getVisibility() == View.VISIBLE) return view;
                if (view instanceof ViewGroup) {
                    ViewGroup group = (ViewGroup) view;
                    for (int i = 0; i < group.getChildCount(); i++) {
                        View child = group.getChildAt(i);
                        if (child != null && seen.add(child)) queue.add(child);
                    }
                }
            }
        } catch (Throwable error) {
            Log.w(TAG, "Apex findView failed", error);
        }
        return null;
    }

    private static String renderTree(View root, int[] emitted, boolean[] truncated) {
        StringBuilder xml = new StringBuilder();
        Queue<View> queue = new ArrayDeque<View>();
        Set<View> seen = Collections.newSetFromMap(new IdentityHashMap<View, Boolean>());
        queue.add(root);
        seen.add(root);
        while (!queue.isEmpty()) {
            View view = queue.remove();
            if (view == null || view.getVisibility() != View.VISIBLE) continue;
            if (emitted[0] >= MAX_NODES) { truncated[0] = true; return xml.toString(); }
            String id = resourceIdOf(view);
            String text = textOf(view);
            if (!id.isEmpty() || !text.isEmpty()) {
                int[] location = new int[2];
                view.getLocationOnScreen(location);
                xml.append("<node resource-id=\"").append(escapeAttr(id))
                        .append("\" text=\"").append(escapeAttr(text))
                        .append("\" content-desc=\"").append(escapeAttr(text))
                        .append("\" bounds=\"[").append(location[0]).append(',').append(location[1])
                        .append("][").append(location[0] + view.getWidth()).append(',').append(location[1] + view.getHeight())
                        .append("]\" />");
                emitted[0]++;
            }
            if (view instanceof ViewGroup) {
                ViewGroup group = (ViewGroup) view;
                for (int i = 0; i < group.getChildCount(); i++) {
                    View child = group.getChildAt(i);
                    if (child != null && seen.add(child)) queue.add(child);
                }
            }
        }
        return xml.toString();
    }

    private static String resourceIdOf(View view) {
        try {
            return view.getId() == View.NO_ID ? "" : view.getResources().getResourceName(view.getId());
        } catch (Throwable error) {
            return "";
        }
    }

    private static String textOf(View view) {
        try {
            if (view instanceof TextView) {
                CharSequence value = ((TextView) view).getText();
                if (value != null && value.length() > 0) return value.toString();
            }
            CharSequence description = view.getContentDescription();
            return description == null ? "" : description.toString();
        } catch (Throwable error) {
            return "";
        }
    }

    private static String escapeAttr(String value) {
        if (value == null) return "";
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '&': out.append("&amp;"); break;
                case '<': out.append("&lt;"); break;
                case '>': out.append("&gt;"); break;
                case '"': out.append("&quot;"); break;
                case '\'': out.append("&#39;"); break;
                default:
                    if (c < ' ') out.append('&').append((int) c).append(';');
                    else out.append(c);
            }
        }
        return out.toString();
    }

    private static void deliver(Intent intent, JSONObject response) {
        Bundle extras = intent.getExtras();
        if (extras == null) return;
        IBinder callback = extras.getBinder("targetDexBinder");
        if (callback == null) return;
        Parcel data = Parcel.obtain();
        try {
            data.writeInterfaceToken(CALLBACK_DESCRIPTOR);
            data.writeString(response.toString());
            callback.transact(CALLBACK_TRANSACTION, data, null, 0);
        } catch (Throwable error) {
            Log.w(TAG, "Apex callback failed", error);
        } finally {
            data.recycle();
        }
    }
}
