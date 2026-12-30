import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/remote_control.dart';

void main() {
  group('RemoteControlPolicy', () {
    test('validates normalized coordinates, text and keys', () {
      expect(RemoteControlPolicy.validateInput({'kind': 'tap', 'x': 0.5, 'y': 0.25})!['x'], 0.5);
      expect(RemoteControlPolicy.validateInput({'kind': 'tap', 'x': 1.5, 'y': 0.2}), isNull);
      expect(RemoteControlPolicy.validateInput({'kind': 'swipe', 'x': 0, 'y': 0, 'x2': 1, 'y2': 1})!['duration_ms'], 300);
      expect(RemoteControlPolicy.validateInput({'kind': 'scroll', 'x': 0.5, 'y': 0.5, 'delta_y': 0})!['delta_y'], 1.0);
      expect(RemoteControlPolicy.validateInput({'kind': 'text', 'text': ''}), isNull);
      expect(RemoteControlPolicy.validateInput({'kind': 'text', 'text': '你好'})!['text'], '你好');
      expect(RemoteControlPolicy.validateInput({'kind': 'key', 'key': 'back'})!['key'], 'back');
      expect(RemoteControlPolicy.validateInput({'kind': 'key', 'key': 'bogus'}), isNull);
      expect(RemoteControlPolicy.validateInput({'kind': 'unknown'}), isNull);
    });

    test('rate limiter counts only last 1000ms', () {
      expect(RemoteControlPolicy.allowRate([1500, 1600], 2000, 3), isTrue);
      expect(RemoteControlPolicy.allowRate([1500, 1600, 1700], 2000, 3), isFalse);
      expect(RemoteControlPolicy.allowRate([1500, 1600, 1700], 3000, 3), isTrue);
    });
  });

  group('RemoteControlEngine', () {
    test('operator start -> native start -> active state; viewer rejected', () async {
      final sent = <Map<String, dynamic>>[];
      final nativeCalls = <String>[];
      final engine = RemoteControlEngine(
        sendJson: (frame) { sent.add(frame); return true; },
        nativeInvoke: (method, args) async { nativeCalls.add(method); return <String, dynamic>{'ok': true}; },
      );
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteControlStart, 'session_id': 's1', 'role': 'viewer',
      });
      expect(sent.last['state'], 'error');
      expect(sent.last['code'], DeviceLinkErrorCodes.controlForbidden);
      expect(nativeCalls, isEmpty);

      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteControlStart, 'session_id': 's1', 'role': 'operator',
      });
      expect(nativeCalls, ['remoteControlStart']);
      expect(sent.last['type'], DeviceLinkFrames.remoteControlState);
      expect(sent.last['state'], 'active');
      expect(engine.active, isTrue);
      await engine.dispose();
    });

    test('disabled phone setting rejects start with actionable message', () async {
      final sent = <Map<String, dynamic>>[];
      final engine = RemoteControlEngine(
        sendJson: (frame) { sent.add(frame); return true; },
        nativeInvoke: (method, args) async => <String, dynamic>{'ok': true},
        phoneEnabled: false,
      );
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteControlStart, 'session_id': 's2', 'role': 'operator',
      });
      expect(sent.last['state'], 'error');
      expect(sent.last['code'], DeviceLinkErrorCodes.controlDisabled);
      expect(sent.last['message'].toString(), contains('允许电脑控制'));
    });

    test('input dispatch -> native invoke + ack; audit stores no raw text', () async {
      final sent = <Map<String, dynamic>>[];
      final nativeCalls = <Map<String, dynamic>>[];
      var now = 500000;
      final engine = RemoteControlEngine(
        sendJson: (frame) { sent.add(frame); return true; },
        nativeInvoke: (method, args) async {
          nativeCalls.add(<String, dynamic>{'method': method, ...args});
          return <String, dynamic>{'ok': true};
        },
        clock: () => now,
      );
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteControlStart, 'session_id': 's3', 'role': 'operator',
      });
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteInput, 'session_id': 's3', 'seq': 7, 'kind': 'tap', 'x': 0.2, 'y': 0.8,
      });
      final lastNative = nativeCalls.last;
      expect(lastNative['method'], 'remoteControlInput');
      expect(lastNative['kind'], 'tap');
      expect(lastNative['x'], 0.2);
      expect(sent.last['type'], DeviceLinkFrames.remoteInputAck);
      expect(sent.last['seq'], 7);
      expect(sent.last['ok'], isTrue);

      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteInput, 'session_id': 's3', 'seq': 8, 'kind': 'text', 'text': 'secret text',
      });
      expect(sent.last['ok'], isTrue);
      final audit = engine.audit;
      expect(audit.any((e) => e['kind'] == 'text' && e['text_length'] == 11), isTrue);
      expect(engine.audit.toString().contains('secret text'), isFalse);
      now += 100;
      await engine.dispose();
    });

    test('invalid input and rate limiting return ack failures', () async {
      final sent = <Map<String, dynamic>>[];
      final engine = RemoteControlEngine(
        sendJson: (frame) { sent.add(frame); return true; },
        nativeInvoke: (method, args) async => <String, dynamic>{'ok': true},
        maxPerSec: 2,
      );
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteControlStart, 'session_id': 's4', 'role': 'operator',
      });
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteInput, 'session_id': 's4', 'seq': 1, 'kind': 'tap', 'x': 9, 'y': 0,
      });
      expect(sent.last['ok'], isFalse);
      expect(sent.last['code'], DeviceLinkErrorCodes.controlBadInput);
      await engine.handleFrame(<String, dynamic>{'type': DeviceLinkFrames.remoteInput, 'session_id': 's4', 'seq': 2, 'kind': 'back'});
      await engine.handleFrame(<String, dynamic>{'type': DeviceLinkFrames.remoteInput, 'session_id': 's4', 'seq': 3, 'kind': 'back'});
      await engine.handleFrame(<String, dynamic>{'type': DeviceLinkFrames.remoteInput, 'session_id': 's4', 'seq': 4, 'kind': 'back'});
      expect(sent.last['ok'], isFalse);
      expect(sent.last['code'], DeviceLinkErrorCodes.controlRateLimited);
      await engine.dispose();
    });

    test('stop frame and native indicator stop both end the session', () async {
      final sent = <Map<String, dynamic>>[];
      final engine = RemoteControlEngine(
        sendJson: (frame) { sent.add(frame); return true; },
        nativeInvoke: (method, args) async => <String, dynamic>{'ok': true},
      );
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteControlStart, 'session_id': 's5', 'role': 'operator',
      });
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteControlStop, 'session_id': 's5', 'reason': 'viewer_stop',
      });
      expect(engine.active, isFalse);
      expect(sent.last['state'], 'stopped');

      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.remoteControlStart, 'session_id': 's6', 'role': 'operator',
      });
      await engine.handleNativeEvent(<String, dynamic>{'kind': 'stopped', 'session_id': 's6', 'reason': 'phone_stop'});
      expect(engine.active, isFalse);
      expect(sent.last['state'], 'stopped');
      await engine.dispose();
    });
  });
}
