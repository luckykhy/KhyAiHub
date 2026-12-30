// Shared native → Dart event stream for `com.khyos.khy_os_client/link_events`.
//
// Flutter's EventChannel allows one listener per channel name per engine. Both
// LAN discovery (`discoveryUpdate`) and file transfer (`fileProgress`) publish
// on this channel, so every Dart consumer subscribes through this single bus
// instead of calling `receiveBroadcastStream()` independently (which replaces
// the other consumer's handler and silently drops its events).
import 'dart:async';

import 'package:flutter/services.dart';

abstract final class LinkEvents {
  static const String channelName = 'com.khyos.khy_os_client/link_events';

  static final StreamController<Map<String, dynamic>> _controller =
      StreamController<Map<String, dynamic>>.broadcast();
  static StreamSubscription<dynamic>? _subscription;

  static Stream<Map<String, dynamic>> get stream {
    ensureListening();
    return _controller.stream;
  }

  /// Idempotent single native subscription; survives consumers coming and going.
  static void ensureListening() {
    if (_subscription != null) return;
    try {
      _subscription = const EventChannel(channelName).receiveBroadcastStream().listen(
        (dynamic event) {
          if (event is! Map) return;
          final map = <String, dynamic>{};
          for (final entry in event.entries) {
            map[entry.key.toString()] = entry.value;
          }
          _controller.add(map);
        },
        onError: (Object _) {
          // Native engine absent: consumers fail-soft on their own.
        },
      );
    } catch (_) {
      _subscription = null;
    }
  }

  /// Test hook: drop the native subscription (e.g. between widget tests).
  static Future<void> resetForTest() async {
    final sub = _subscription;
    _subscription = null;
    try {
      await sub?.cancel();
    } catch (_) {}
  }

  /// Test hook: inject a synthetic event without a native channel.
  static void emitForTest(Map<String, dynamic> event) {
    _controller.add(event);
  }
}
