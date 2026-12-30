# proguard-rules.pro — khy-os client app
#
# WHY this file exists. The release build runs R8 (AGP 9.x enables it by
# default), which renames and strips classes by reachability from the app's
# entry points. One class in this app is deliberately NOT reachable from any
# entry point: the shell sidecar is started from outside the app, by adb, as
#
#   adb shell dalvikvm -cp <dex> com.khyos.khy_os_client.shell.ShellSidecar
#
# R8 has no way to know that. Without the keep rule below it would rename the
# class (dalvikvm resolves it by name, so the sidecar would simply never start)
# or strip it outright (nothing in the app references it). Either failure is
# silent from the app's side: exec just falls back to the app's own uid and the
# overlay says "未提权", which looks exactly like "nobody provisioned it".
#
# Keep the rule narrow. A blanket -keep for the whole bridge package would
# throw away R8's size work for the sake of one entry point.

# The sidecar entry point: name and members must survive.
-keep class com.khyos.khy_os_client.shell.ShellSidecar { *; }

# Its one dependency. Referenced by compiled bytecode so renaming it would be
# consistent — but it is the token shape rule, and a rename here buys nothing
# while making the dex harder to read when debugging a provisioning failure.
-keep class com.khyos.khy_os_client.bridge.BridgeToken { *; }

# Loaded reflectively by the pure-Java sidecar for typed VirtualDisplay RPC.
# R8 cannot see the Class.forName dispatch, so keep the bridge entry point.
-keep class com.khyos.khy_os_client.shell.ShellDisplayBridge { *; }

# Loaded reflectively by the pure-Java sidecar for Amoo AgentBus RPC.
-keep class com.khyos.khy_os_client.shell.ShellAgentBusBridge { *; }
-keep class com.khyos.khy_os_client.bridge.AmooAgentBusClient { *; }

# The Flutter embedding instantiates the generated registrant by class name
# when it creates a FlutterEngine. Nothing in this app calls it directly, so
# R8 is free to rename or strip it; the only symptom is a release build that
# hangs on the splash screen with ClassNotFoundException in logcat (seen once
# on the 2026-12-03 22:12 install, not reproduced after rebuilding). Keep this
# one entry point; Flutter's own bundled rules cover the rest of io.flutter.
-keep class io.flutter.plugins.GeneratedPluginRegistrant { *; }

# JNI resolves PluginHost.invoke by name. R8 renamed it in release, causing
# NoSuchMethodError during KhyJs.setHost; keep only this JNI-visible signature.
-keepclassmembers class com.khyos.khy_os_client.plugin.PluginHost {
    public java.lang.String invoke(java.lang.String, java.lang.String, java.lang.String);
}

# KhyJs is the JNI bridge class — RegisterNatives registers native methods against
# it by FindClass("com/khyos/khy_os_client/engine/KhyJs"). R8 renames the class
# and inlines its methods (setHost → d), which breaks the Kotlin→native call path.
# Keep the entire class: JNI needs the class name to match FindClass, and the
# Kotlin methods that call nativeSetHost/nativeLoad/nativeRun/nativeUnload must
# not be inlined or renamed.
-keep class com.khyos.khy_os_client.engine.KhyJs { *; }

# PluginHost implementations may be inlined by R8; keep the interface so
# GetObjectClass + GetMethodID resolve correctly at JNI time.
-keep class com.khyos.khy_os_client.plugin.PluginHost { *; }
