// F-11 phone desktop mirror tests: engine state machine, KHYB binary decode,
// input validation/normalized mapping, confirmation/control gates, and a screen
// widget smoke test driven through an injected engine.
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image/image.dart' as img;
import 'package:khy_os_client/core/services/desktop_mirror.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/ui/screens/desktop_mirror_screen.dart';
import 'package:khy_os_client/ui/theme/app_theme.dart';

Map<String, dynamic> _copyFrame(Map<String, dynamic> frame) =>
    jsonDecode(jsonEncode(frame)) as Map<String, dynamic>;

class _Harness {
  _Harness() {
    engine = DesktopMirrorEngine(
      sendFrame: (frame) {
        sent.add(_copyFrame(frame));
        return sendOk;
      },
      nowMs: () => nowMs,
    );
  }

  int nowMs = 1700000000000;
  bool sendOk = true;
  late final DesktopMirrorEngine engine;
  final List<Map<String, dynamic>> sent = <Map<String, dynamic>>[];

  List<Map<String, dynamic>> get starts =>
      sent.where((f) => f['type'] == DesktopMirrorFrames.start).toList(growable: false);
  List<Map<String, dynamic>> get stops =>
      sent.where((f) => f['type'] == DesktopMirrorFrames.stop).toList(growable: false);
  List<Map<String, dynamic>> get inputs =>
      sent.where((f) => f['type'] == DesktopMirrorFrames.input).toList(growable: false);

  Future<String> activate({bool allowControl = false}) async {
    final res = await engine.startMirror(confirmed: true, allowControl: allowControl);
    expect(res.ok, isTrue, reason: res.failureText);
    final sessionId = res.sessionId;
    engine.handleInboundFrame(<String, dynamic>{
      'type': DesktopMirrorFrames.state,
      'session_id': sessionId,
      'state': 'active',
      'reason': 'streaming',
      'fps': 5,
      'width': 1280,
      'height': 720,
      'format': 'jpeg',
    });
    return sessionId;
  }
}

Uint8List _jpegBytes() => Uint8List.fromList(<int>[0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

Uint8List _realJpeg() {
  final image = img.Image(width: 8, height: 8);
  img.fill(image, color: img.ColorRgb8(255, 255, 255));
  return Uint8List.fromList(img.encodeJpg(image, quality: 80));
}

Uint8List _binaryFrame({
  required int seq,
  required List<int> payload,
  int kind = DeviceLinkBinary.desktopJpeg,
  int timestampMs = 123456,
}) =>
    DeviceLinkBinary.encode(
      kind: kind,
      seq: seq,
      timestampMs: timestampMs,
      payload: payload,
    );

void main() {
  group('DesktopMirrorGeometry (normalized mapping)', () {
    test('fits image inside viewport and rejects letterbox taps', () {
      // viewport 1000x500, image 1280x720 -> draw 888.89x500, left 55.56.
      final center = DesktopMirrorGeometry.normalizePoint(
        localX: 500,
        localY: 250,
        viewportWidth: 1000,
        viewportHeight: 500,
        imageWidth: 1280,
        imageHeight: 720,
      );
      expect(center, isNotNull);
      expect(center!.x, closeTo(0.5, 0.001));
      expect(center.y, closeTo(0.5, 0.001));

      final inBar = DesktopMirrorGeometry.normalizePoint(
        localX: 10,
        localY: 250,
        viewportWidth: 1000,
        viewportHeight: 500,
        imageWidth: 1280,
        imageHeight: 720,
      );
      expect(inBar, isNull, reason: '画面外黑边点击应被忽略');

      final topLeft = DesktopMirrorGeometry.normalizePoint(
        localX: 55.56,
        localY: 0,
        viewportWidth: 1000,
        viewportHeight: 500,
        imageWidth: 1280,
        imageHeight: 720,
      );
      expect(topLeft, isNotNull);
      expect(topLeft!.x, closeTo(0, 0.001));
      expect(topLeft.y, closeTo(0, 0.001));

      final plain = DesktopMirrorGeometry.normalizePoint(
        localX: 250,
        localY: 100,
        viewportWidth: 1000,
        viewportHeight: 500,
      );
      expect(plain!.x, closeTo(0.25, 0.001));
      expect(plain.y, closeTo(0.2, 0.001));
      expect(
        DesktopMirrorGeometry.normalizePoint(
          localX: 1,
          localY: 1,
          viewportWidth: 0,
          viewportHeight: 500,
        ),
        isNull,
      );
    });
  });

  group('DesktopMirrorPolicy input validation', () {
    test('accepts valid kinds and rejects out-of-range coords / oversized text', () {
      expect(DesktopMirrorPolicy.validateInput({'kind': 'tap', 'x': 0.5, 'y': 0.5}), isNotNull);
      expect(DesktopMirrorPolicy.validateInput({'kind': 'tap', 'x': 1, 'y': 0}), isNotNull);
      expect(DesktopMirrorPolicy.validateInput({'kind': 'tap', 'x': 1.2, 'y': 0.5}), isNull);
      expect(DesktopMirrorPolicy.validateInput({'kind': 'tap', 'x': 0.5}), isNull);
      expect(DesktopMirrorPolicy.validateInput({'kind': 'drag', 'x': 0.5, 'y': 0.5}), isNull);
      expect(DesktopMirrorPolicy.validateInput({'kind': 'click', 'x': 0.1, 'y': 0.9, 'button': 'right'}),
          isNotNull);
      expect(
        DesktopMirrorPolicy.validateInput(
            {'kind': 'click', 'x': 0.1, 'y': 0.9, 'button': 'side'}),
        isNull,
      );
      expect(DesktopMirrorPolicy.validateInput({'kind': 'text', 'text': ''}), isNull);
      expect(
        DesktopMirrorPolicy.validateInput(
            {'kind': 'text', 'text': 'x' * (DeviceLinkLimits.desktopMaxText + 1)}),
        isNull,
      );
      expect(
        DesktopMirrorPolicy.validateInput(
            {'kind': 'text', 'text': 'x' * DeviceLinkLimits.desktopMaxText}),
        isNotNull,
      );
      expect(DesktopMirrorPolicy.validateInput({'kind': 'key', 'key': ''}), isNull);
      expect(DesktopMirrorPolicy.validateInput({'kind': 'key', 'key': 'Enter'})!['key'], 'enter');
      expect(DesktopMirrorPolicy.validateInput({'kind': 'back'}), isNotNull);
      expect(DesktopMirrorPolicy.validateInput({'kind': 'home'}), isNotNull);

      final scroll = DesktopMirrorPolicy.validateInput(
        {'kind': 'scroll', 'x': 0.5, 'y': 0.5, 'delta_y': -3, 'delta_x': 99},
      )!;
      expect(scroll['delta_y'], -3);
      expect(scroll['delta_x'], 10);
      final scrollDefault = DesktopMirrorPolicy.validateInput({'kind': 'scroll', 'x': 0.5, 'y': 0.5})!;
      expect(scrollDefault['delta_y'], 1);
    });
  });

  group('engine state machine + binary frames', () {
    test('default off: confirmation required sends nothing; confirmed start sends desktop:start', () async {
      final h = _Harness();
      expect(h.engine.state.isIdle, isTrue);
      final denied = await h.engine.startMirror();
      expect(denied.ok, isFalse);
      expect(denied.code, 'confirmation_required');
      expect(h.sent, isEmpty);
      expect(h.engine.state.isIdle, isTrue);

      final res = await h.engine.startMirror(confirmed: true, allowControl: true);
      expect(res.ok, isTrue);
      expect(res.sessionId, isNotEmpty);
      expect(h.starts, hasLength(1));
      final frame = h.starts.single;
      expect(frame['type'], 'desktop:start');
      expect(frame['protocol'], 2);
      expect(frame['session_id'], res.sessionId);
      expect(frame['fps'], DeviceLinkLimits.desktopDefaultFps);
      expect(frame['quality'], 60);
      expect(frame['max_width'], 1280);
      expect(frame['allow_input'], isTrue);
      expect(frame['role'], 'operator');
      expect(h.engine.state.isPending, isTrue);
      expect(h.engine.state.noticeText, contains('等待电脑端开始采集'));

      // Starting again while pending is idempotent and sends no second start.
      final again = await h.engine.startMirror(confirmed: true, allowControl: true);
      expect(again.ok, isTrue);
      expect(h.starts, hasLength(1));
    });

    test('binary KHYB kind 4 decode, seq ordering, wrong kind and oversize rejection', () async {
      final h = _Harness();
      final sessionId = await h.activate(allowControl: true);
      expect(h.engine.state.isActive, isTrue);

      final frames = <DesktopMirrorFrame>[];
      final sub = h.engine.frames.listen(frames.add);
      addTearDown(sub.cancel);

      final first = _binaryFrame(seq: 1, payload: _jpegBytes(), timestampMs: 4242);
      expect(h.engine.handleBinary(first), isTrue);
      expect(h.engine.latestFrame, isNotNull);
      expect(h.engine.latestFrame!.seq, 1);
      expect(h.engine.latestFrame!.timestampMs, 4242);
      expect(h.engine.latestFrame!.bytes, _jpegBytes());
      expect(h.engine.state.lastSeq, 1);
      expect(h.engine.state.frames, 1);
      expect(h.engine.state.frameBytes, _jpegBytes().length);
      expect(h.engine.state.isActive, isTrue);
      expect(h.engine.state.noticeText, contains('seq=1'));

      // Stale duplicate seq is ignored.
      expect(h.engine.handleBinary(_binaryFrame(seq: 1, payload: _jpegBytes())), isFalse);
      expect(h.engine.state.frames, 1);

      // Wrong binary kind is ignored.
      expect(
        h.engine.handleBinary(_binaryFrame(seq: 2, payload: _jpegBytes(), kind: DeviceLinkBinary.screenMjpeg)),
        isFalse,
      );
      expect(h.engine.state.frames, 1);

      // Next ordered frame is accepted and emitted.
      expect(h.engine.handleBinary(_binaryFrame(seq: 2, payload: _jpegBytes())), isTrue);
      await Future<void>.delayed(Duration.zero);
      expect(frames.map((f) => f.seq).toList(), <int>[1, 2]);
      expect(h.engine.state.lastSeq, 2);

      // Oversize payload is rejected with explicit error.
      final huge = Uint8List(DeviceLinkLimits.desktopMaxFrameBytes + 1);
      expect(h.engine.handleBinary(_binaryFrame(seq: 3, payload: huge)), isFalse);
      expect(h.engine.state.lastErrorCode, 'SCREEN_FRAME_TOO_LARGE');
      expect(h.engine.state.frames, 2);

      // Stop clears the frame buffer and sends desktop:stop.
      final stop = await h.engine.stopMirror(reason: 'user_stop');
      expect(stop.ok, isTrue);
      expect(h.stops, hasLength(1));
      expect(h.stops.single['session_id'], sessionId);
      expect(h.stops.single['reason'], 'user_stop');
      expect(h.engine.latestFrame, isNull);
      expect(h.engine.latestJpeg, isNull);
      expect(h.engine.state.isStopped, isTrue);
      expect(h.engine.state.frames, 0);
      expect(h.engine.state.frameBytes, 0);
      expect(h.engine.state.noticeText, contains('缓冲已清空'));
      expect(h.engine.state.noticeText, contains('user_stop'));
      // Binary frames after stop are ignored.
      expect(h.engine.handleBinary(_binaryFrame(seq: 3, payload: _jpegBytes())), isFalse);
    });

    test('unsolicited frames/state ignored; desktop error reply_to start transitions to error', () async {
      final unsolicited = _Harness();
      // Phone never started: active state and binary frames must be ignored.
      unsolicited.engine.handleInboundFrame(<String, dynamic>{
        'type': DesktopMirrorFrames.state,
        'session_id': 'other',
        'state': 'active',
      });
      expect(unsolicited.engine.state.isIdle, isTrue);
      expect(unsolicited.engine.handleBinary(_binaryFrame(seq: 1, payload: _jpegBytes())), isFalse);
      expect(unsolicited.engine.latestFrame, isNull);

      final h = _Harness();
      final res = await h.engine.startMirror(confirmed: true);
      expect(res.ok, isTrue);
      final startMsgId = h.starts.single['msg_id'] as String;
      // State for a different session is ignored.
      h.engine.handleInboundFrame(<String, dynamic>{
        'type': DesktopMirrorFrames.state,
        'session_id': 'someone-else',
        'state': 'active',
      });
      expect(h.engine.state.isPending, isTrue);

      h.engine.handleInboundFrame(<String, dynamic>{
        'type': DeviceLinkFrames.error,
        'msg_id': 'err-1',
        'reply_to': startMsgId,
        'code': 'CONTROL_DISABLED',
        'message': '电脑桌面投屏未启用（DESKTOP_UNAVAILABLE）：请在电脑端开启后重试',
      });
      expect(h.engine.state.isError, isTrue);
      expect(h.engine.state.code, 'CONTROL_DISABLED');
      expect(h.engine.state.noticeText, contains('未启用'));

      // Fresh session: server-initiated desktop:stop clears buffer.
      final h2 = _Harness();
      final sid2 = await h2.activate(allowControl: true);
      expect(h2.engine.handleBinary(_binaryFrame(seq: 1, payload: _jpegBytes())), isTrue);
      h2.engine.handleInboundFrame(<String, dynamic>{
        'type': DesktopMirrorFrames.stop,
        'session_id': sid2,
        'reason': 'idle_timeout',
      });
      expect(h2.engine.state.isStopped, isTrue);
      expect(h2.engine.state.reason, 'idle_timeout');
      expect(h2.engine.latestFrame, isNull);
    });

    test('JSON fallback desktop:frame decodes base64; desktop:input:ack updates snapshot', () async {
      final h = _Harness();
      final sessionId = await h.activate(allowControl: true);
      h.engine.handleInboundFrame(<String, dynamic>{
        'type': DesktopMirrorFrames.frame,
        'session_id': sessionId,
        'seq': 7,
        'data_b64': base64Encode(_jpegBytes()),
        'timestamp': 1700000000123,
      });
      expect(h.engine.latestFrame, isNotNull);
      expect(h.engine.latestFrame!.seq, 7);
      expect(h.engine.latestFrame!.bytes, _jpegBytes());

      h.engine.handleInboundFrame(<String, dynamic>{
        'type': DesktopMirrorFrames.inputAck,
        'session_id': sessionId,
        'seq': 3,
        'ok': true,
        'state': 'applied',
      });
      expect(h.engine.state.lastAckSeq, 3);
      expect(h.engine.state.lastAckOk, isTrue);

      h.engine.handleInboundFrame(<String, dynamic>{
        'type': DesktopMirrorFrames.inputAck,
        'session_id': sessionId,
        'seq': 4,
        'ok': false,
        'code': 'CONTROL_RATE_LIMITED',
        'message': '桌面输入过快（超过 60/秒）：请稍慢一点后重试',
      });
      expect(h.engine.state.lastAckSeq, 4);
      expect(h.engine.state.lastAckOk, isFalse);
      expect(h.engine.state.lastErrorCode, 'CONTROL_RATE_LIMITED');
      expect(h.engine.state.lastErrorMessage, contains('输入过快'));

      // Mismatched session ack ignored.
      h.engine.handleInboundFrame(<String, dynamic>{
        'type': DesktopMirrorFrames.inputAck,
        'session_id': 'other-session',
        'seq': 9,
        'ok': true,
      });
      expect(h.engine.state.lastAckSeq, 4);
    });
  });

  group('engine input gates and sendInput frames', () {
    test('control confirmation gate and inactive state reject without sending', () async {
      final h = _Harness();
      expect(h.engine.controlConfirmed, isFalse);
      var result = h.engine.sendInput(kind: 'tap', x: 0.5, y: 0.5);
      expect(result.ok, isFalse);
      expect(result.code, 'CONTROL_FORBIDDEN');
      expect(h.inputs, isEmpty);

      await h.engine.startMirror(confirmed: true); // viewer, allowControl false
      expect(h.engine.controlConfirmed, isFalse);
      // Pending + no control -> forbidden.
      result = h.engine.sendInput(kind: 'tap', x: 0.5, y: 0.5);
      expect(result.ok, isFalse);
      expect(result.code, 'CONTROL_FORBIDDEN');
      expect(h.inputs, isEmpty);

      // Confirmed control but still pending -> invalid state.
      h.engine.setControlConfirmed(true);
      result = h.engine.sendInput(kind: 'tap', x: 0.5, y: 0.5);
      expect(result.ok, isFalse);
      expect(result.code, 'INVALID_STATE');
      expect(h.inputs, isEmpty);

      // Link unavailable on start is fail-soft.
      final offline = _Harness()..sendOk = false;
      final failed = await offline.engine.startMirror(confirmed: true);
      expect(failed.ok, isFalse);
      expect(failed.code, 'link_unavailable');
      expect(offline.engine.state.isError, isTrue);
      expect(offline.starts, hasLength(1));
    });

    test('sendInput validates fields and emits desktop:input with incrementing seq', () async {
      final h = _Harness();
      final sessionId = await h.activate(allowControl: true);
      expect(h.engine.controlConfirmed, isTrue);

      final tap = h.engine.sendInput(kind: 'tap', x: 0.25, y: 0.75);
      expect(tap.ok, isTrue);
      expect(tap.seq, 1);
      final frame1 = h.inputs[0];
      expect(frame1['type'], 'desktop:input');
      expect(frame1['session_id'], sessionId);
      expect(frame1['seq'], 1);
      expect(frame1['kind'], 'tap');
      expect(frame1['x'], 0.25);
      expect(frame1['y'], 0.75);
      expect(frame1['direction'], DeviceLinkDirections.phoneToPc);

      final badCoord = h.engine.sendInput(kind: 'tap', x: 1.5, y: 0.5);
      expect(badCoord.ok, isFalse);
      expect(badCoord.code, 'CONTROL_BAD_INPUT');
      expect(h.inputs, hasLength(1));

      final badKind = h.engine.sendInput(kind: 'drag', x: 0.5, y: 0.5);
      expect(badKind.ok, isFalse);
      expect(badKind.code, 'CONTROL_BAD_INPUT');

      final longText = h.engine.sendInput(
        kind: 'text',
        text: 'x' * (DeviceLinkLimits.desktopMaxText + 1),
      );
      expect(longText.ok, isFalse);
      expect(longText.code, 'CONTROL_BAD_INPUT');

      final text = h.engine.sendInput(kind: 'text', text: '你好 desktop');
      expect(text.ok, isTrue);
      expect(text.seq, 2);
      expect(h.inputs[1]['text'], '你好 desktop');

      final key = h.engine.sendInput(kind: 'key', key: 'Enter');
      expect(key.ok, isTrue);
      expect(key.seq, 3);
      expect(h.inputs[2]['key'], 'enter');

      final scroll = h.engine.sendInput(kind: 'scroll', x: 0.5, y: 0.5, deltaY: -2);
      expect(scroll.ok, isTrue);
      expect(h.inputs[3]['delta_y'], -2);

      final back = h.engine.sendInput(kind: 'back');
      expect(back.ok, isTrue);
      expect(back.seq, 5);
      expect(h.inputs[4]['kind'], 'back');
      expect(h.inputs.map((f) => f['seq']).toList(), <int>[1, 2, 3, 4, 5]);

      // Turning control off rejects without sending.
      h.engine.setControlConfirmed(false);
      final denied = h.engine.sendInput(kind: 'home');
      expect(denied.ok, isFalse);
      expect(denied.code, 'CONTROL_FORBIDDEN');
      expect(h.inputs, hasLength(5));

      // Link failure on input is reported, never throws.
      final offline = _Harness();
      await offline.activate(allowControl: true);
      offline.sendOk = false;
      final failed = offline.engine.sendInput(kind: 'tap', x: 0.5, y: 0.5);
      expect(failed.ok, isFalse);
      expect(failed.code, 'link_unavailable');
    });
  });

  group('DesktopMirrorScreen widget smoke', () {
    testWidgets('confirmation dialog, start, active frame render, gestures, stop', (tester) async {
      tester.view.physicalSize = const Size(1200, 2670);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final h = _Harness();
      await tester.pumpWidget(
        MaterialApp(theme: AppTheme.dark(), home: DesktopMirrorScreen(controller: h.engine)),
      );
      await tester.pumpAndSettle();

      expect(find.text('电脑投屏到手机'), findsOneWidget);
      expect(find.byKey(const Key('desktop-mirror-state')), findsOneWidget);
      expect(find.textContaining('默认关闭'), findsWidgets);
      expect(find.byKey(const Key('desktop-mirror-placeholder')), findsOneWidget);
      expect(find.byKey(const Key('desktop-mirror-image')), findsNothing);

      // Cancel keeps defaults and sends nothing.
      await tester.tap(find.byKey(const Key('desktop-mirror-start')));
      await tester.pumpAndSettle();
      expect(find.text('确认开始投屏'), findsOneWidget);
      await tester.tap(find.byKey(const Key('desktop-mirror-cancel')));
      await tester.pumpAndSettle();
      expect(h.sent, isEmpty);

      // Confirm with control opt-in checked -> desktop:start with operator role.
      await tester.tap(find.byKey(const Key('desktop-mirror-start')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('desktop-mirror-allow-control')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('desktop-mirror-confirm')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(h.starts, hasLength(1));
      expect(h.starts.single['role'], 'operator');
      expect(h.starts.single['allow_input'], isTrue);
      expect(h.engine.controlConfirmed, isTrue);
      expect(find.textContaining('等待电脑端开始采集'), findsWidgets);

      // Server state active + binary KHYB frame -> image renders, metrics show seq.
      final sessionId = h.starts.single['session_id'] as String;
      h.engine.handleInboundFrame(<String, dynamic>{
        'type': DesktopMirrorFrames.state,
        'session_id': sessionId,
        'state': 'active',
        'reason': 'streaming',
        'width': 1280,
        'height': 720,
        'format': 'jpeg',
      });
      expect(h.engine.handleBinary(_binaryFrame(seq: 1, payload: _realJpeg())), isTrue);
      await tester.runAsync(() async {
        await Future<void>.delayed(const Duration(milliseconds: 500));
      });
      await tester.pump();
      expect(find.byKey(const Key('desktop-mirror-image')), findsOneWidget);
      expect(find.byKey(const Key('desktop-mirror-placeholder')), findsNothing);
      final metrics = tester.widget<Text>(find.byKey(const Key('desktop-mirror-metrics'))).data ?? '';
      expect(metrics, contains('seq=1'));
      expect(metrics, contains('1280x720'));

      await tester.tap(find.text('点按'));
      await tester.pumpAndSettle();
      // Single tap in the center maps to normalized desktop:input tap.
      final surface = find.byKey(const Key('desktop-mirror-surface'));
      await tester.ensureVisible(surface);
      final rect = tester.getRect(surface);
      await tester.tapAt(rect.center);
      await tester.pump(const Duration(milliseconds: 500));
      expect(h.inputs, hasLength(1));
      final tap = h.inputs.single;
      expect(tap['kind'], 'tap');
      expect((tap['x'] as num).toDouble(), closeTo(0.5, 0.05));
      expect((tap['y'] as num).toDouble(), closeTo(0.5, 0.05));

      // Stop clears the image and sends desktop:stop.
      await tester.tap(find.byKey(const Key('desktop-mirror-stop')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(h.stops, hasLength(1));
      expect(h.stops.single['reason'], 'user_stop');
      expect(find.byKey(const Key('desktop-mirror-image')), findsNothing);
      expect(find.byKey(const Key('desktop-mirror-placeholder')), findsOneWidget);
      expect(find.textContaining('缓冲已清空'), findsWidgets);
      expect(
        tester.widget<Text>(find.byKey(const Key('desktop-mirror-last-error'))).data ?? '',
        contains('无'),
      );
    });

    testWidgets('without control opt-in gestures are blocked and show explicit permission message', (tester) async {
      tester.view.physicalSize = const Size(1200, 2670);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final h = _Harness();
      await tester.pumpWidget(
        MaterialApp(theme: AppTheme.dark(), home: DesktopMirrorScreen(controller: h.engine)),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('desktop-mirror-start')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('desktop-mirror-confirm')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(h.starts.single['role'], 'viewer');
      expect(h.starts.single['allow_input'], isFalse);
      expect(h.engine.controlConfirmed, isFalse);

      final sessionId = h.starts.single['session_id'] as String;
      h.engine.handleInboundFrame(<String, dynamic>{
        'type': DesktopMirrorFrames.state,
        'session_id': sessionId,
        'state': 'active',
        'width': 1280,
        'height': 720,
      });
      expect(h.engine.handleBinary(_binaryFrame(seq: 1, payload: _realJpeg())), isTrue);
      await tester.runAsync(() async {
        await Future<void>.delayed(const Duration(milliseconds: 500));
      });
      await tester.pump();

      final surface = find.byKey(const Key('desktop-mirror-surface'));
      await tester.ensureVisible(surface);
      await tester.tapAt(tester.getRect(surface).center);
      await tester.pump(const Duration(milliseconds: 500));
      expect(h.inputs, isEmpty);
      final errorText = tester.widget<Text>(find.byKey(const Key('desktop-mirror-last-error'))).data ?? '';
      expect(errorText, contains('未确认允许反向操控'));
    });
  });
}
