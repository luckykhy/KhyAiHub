import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/screen_stream.dart';

void main() {
  group('ScreenStreamPolicy', () {
    test('parseStart clamps values and defaults to mjpeg', () {
      final cfg = ScreenStreamPolicy.parseStart(<String, dynamic>{
        'session_id': 'sess-1',
        'format': 'H264',
        'fps': 99,
        'quality': 1,
        'bitrate': 99999999,
      });
      expect(cfg, isNotNull);
      expect(cfg!.format, 'h264');
      expect(cfg.fps, DeviceLinkLimits.screenMaxFps);
      expect(cfg.quality, DeviceLinkLimits.screenMinQuality);
      expect(cfg.bitrate, DeviceLinkLimits.screenMaxBitrate);
      expect(ScreenStreamPolicy.parseStart(<String, dynamic>{'format': 'mjpeg'}), isNull);
      final fallback = ScreenStreamPolicy.parseStart(<String, dynamic>{'session_id': 's2'});
      expect(fallback!.format, 'mjpeg');
      expect(fallback.fps, DeviceLinkLimits.screenDefaultFps);
    });

    test('idle window stops only after no ack exceeds limit', () {
      expect(ScreenStreamPolicy.shouldStopIdle(10000, 1000, 5000), isTrue);
      expect(ScreenStreamPolicy.shouldStopIdle(5000, 1000, 5000), isFalse);
      expect(ScreenStreamPolicy.shouldStopIdle(10000, 0, 5000), isFalse);
    });
  });

  group('ScreenStreamEngine', () {
    test('start -> native start, started state, binary KHYB frame forwarding', () async {
      final sentJson = <Map<String, dynamic>>[];
      final sentBinary = <List<int>>[];
      final nativeCalls = <MapEntry<String, Map<String, dynamic>>>[];
      var now = 1000000;
      final engine = ScreenStreamEngine(
        sendJson: (frame) { sentJson.add(frame); return true; },
        sendBinary: (bytes) { sentBinary.add(bytes); return true; },
        nativeInvoke: (method, args) async {
          nativeCalls.add(MapEntry(method, args));
          return <String, dynamic>{'ok': true};
        },
        clock: () => now,
      );
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.screenStart,
        'session_id': 'sess-a',
        'format': 'mjpeg',
        'fps': 12,
        'quality': 65,
      });
      expect(nativeCalls.single.key, 'screenStreamStart');
      expect(nativeCalls.single.value['session_id'], 'sess-a');
      expect(nativeCalls.single.value['fps'], 12);
      expect(engine.streaming, isTrue);

      await engine.handleNativeEvent(<String, dynamic>{
        'kind': 'state',
        'session_id': 'sess-a',
        'state': 'started',
        'format': 'mjpeg',
        'width': 720,
        'height': 1280,
        'fps': 12,
        'encoder': 'jpeg',
      });
      final started = sentJson.lastWhere((f) => f['type'] == DeviceLinkFrames.screenState);
      expect(started['state'], 'started');
      expect(started['width'], 720);

      final payload = Uint8List.fromList(<int>[0xff, 0xd8, 0xff, 0xd9]);
      await engine.handleNativeEvent(<String, dynamic>{
        'kind': 'frame',
        'session_id': 'sess-a',
        'frame_kind': DeviceLinkBinary.screenMjpeg,
        'seq': 1,
        'ts': 12345,
        'bytes': payload,
      });
      expect(sentBinary.length, 1);
      final parsed = DeviceLinkBinary.parse(sentBinary.single);
      expect(parsed['ok'], isTrue);
      expect(parsed['kind'], DeviceLinkBinary.screenMjpeg);
      expect(parsed['seq'], 1);
      expect((parsed['payload'] as Uint8List).toList(), <int>[0xff, 0xd8, 0xff, 0xd9]);

      // duplicate/old seq is ignored
      await engine.handleNativeEvent(<String, dynamic>{
        'kind': 'frame', 'session_id': 'sess-a', 'frame_kind': 1, 'seq': 1, 'ts': 12346, 'bytes': payload,
      });
      expect(sentBinary.length, 1);
      await engine.dispose();
    });

    test('ack keepalive watchdog stops native stream after idle window', () async {
      final sentJson = <Map<String, dynamic>>[];
      final nativeCalls = <String>[];
      var now = 2000000;
      final engine = ScreenStreamEngine(
        sendJson: (frame) { sentJson.add(frame); return true; },
        sendBinary: (_) => true,
        nativeInvoke: (method, args) async { nativeCalls.add(method); return <String, dynamic>{'ok': true}; },
        clock: () => now,
      );
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.screenStart, 'session_id': 'sess-b',
      });
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.screenAck, 'session_id': 'sess-b', 'seq': 1,
      });
      now += 3000;
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.screenAck, 'session_id': 'sess-b', 'seq': 2,
      });
      engine.checkIdle(now + 3000);
      expect(engine.streaming, isTrue);
      now += 5000;
      engine.checkIdle(now);
      await Future<void>.delayed(Duration.zero);
      expect(engine.streaming, isFalse);
      expect(nativeCalls.contains('screenStreamStop'), isTrue);
      final stopped = sentJson.lastWhere((f) => f['type'] == DeviceLinkFrames.screenState);
      expect(stopped['state'], 'stopped');
      expect(stopped['message'], 'no_viewer');
      await engine.dispose();
    });

    test('native error and explicit stop emit terminal states', () async {
      final sentJson = <Map<String, dynamic>>[];
      final nativeCalls = <String>[];
      final engine = ScreenStreamEngine(
        sendJson: (frame) { sentJson.add(frame); return true; },
        sendBinary: (_) => true,
        nativeInvoke: (method, args) async {
          nativeCalls.add(method);
          if (method == 'screenStreamStart' && args['session_id'] == 'denied') {
            return <String, dynamic>{'ok': false, 'code': 'SCREEN_PERMISSION_DENIED', 'message': '未授权画面采集'};
          }
          return <String, dynamic>{'ok': true};
        },
      );
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.screenStart, 'session_id': 'denied',
      });
      final denied = sentJson.lastWhere((f) => f['type'] == DeviceLinkFrames.screenState);
      expect(denied['state'], 'error');
      expect(denied['code'], 'SCREEN_PERMISSION_DENIED');
      expect(engine.streaming, isFalse);

      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.screenStart, 'session_id': 'sess-c',
      });
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.screenStop, 'session_id': 'sess-c', 'reason': 'viewer_stopped',
      });
      expect(nativeCalls.contains('screenStreamStop'), isTrue);
      final stopped = sentJson.lastWhere((f) => f['type'] == DeviceLinkFrames.screenState);
      expect(stopped['state'], 'stopped');
      expect(engine.streaming, isFalse);
      await engine.dispose();
    });

    test('invalid start frame returns unified error with reply_to', () async {
      final sentJson = <Map<String, dynamic>>[];
      final engine = ScreenStreamEngine(
        sendJson: (frame) { sentJson.add(frame); return true; },
        sendBinary: (_) => true,
        nativeInvoke: (method, args) async => <String, dynamic>{'ok': true},
      );
      await engine.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.screenStart, 'msg_id': 'm1', 'format': 'mjpeg',
      });
      final err = sentJson.single;
      expect(err['type'], DeviceLinkFrames.error);
      expect(err['reply_to'], 'm1');
      expect(err['code'], DeviceLinkErrorCodes.validationError);
      await engine.dispose();
    });
  });
}
