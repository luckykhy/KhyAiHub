import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/desktop_mirror.dart';
import 'package:khy_os_client/ui/screens/desktop_mirror_screen.dart';

void main() {
  test('relative input policy accepts touchpad move and coordinate-less click', () {
    final move = DesktopMirrorPolicy.normalizeInputWithError({
      'kind': 'move',
      'mode': 'relative',
      'source': 'touchpad',
      'dx': 12,
      'dy': -8,
    });
    expect(move.input, {
      'kind': 'move',
      'mode': 'relative',
      'source': 'touchpad',
      'dx': 12.0,
      'dy': -8.0,
    });

    final click = DesktopMirrorPolicy.normalizeInputWithError({
      'kind': 'click',
      'mode': 'relative',
      'button': 'right',
    });
    expect(click.input, {
      'kind': 'click',
      'mode': 'relative',
      'button': 'right',
    });

    final scroll = DesktopMirrorPolicy.normalizeInputWithError({
      'kind': 'scroll',
      'mode': 'relative',
      'delta_y': 2,
    });
    expect(scroll.input, {
      'kind': 'scroll',
      'mode': 'relative',
      'delta_y': 2,
      'delta_x': 0,
    });
  });

  test('relative input policy rejects missing or non-finite deltas', () {
    expect(
      DesktopMirrorPolicy.normalizeInputWithError({
        'kind': 'move',
        'mode': 'relative',
        'dx': 1,
      }).input,
      isNull,
    );
    expect(
      DesktopMirrorPolicy.normalizeInputWithError({
        'kind': 'move',
        'mode': 'relative',
        'dx': double.nan,
        'dy': 1,
      }).input,
      isNull,
    );
  });

  test('coalescer sums moves and flushes before discrete events', () async {
    final sent = <Map<String, dynamic>>[];
    final coalescer = DesktopInputCoalescer(
      send: sent.add,
      windowMs: 5,
    );
    coalescer.move(3, 4);
    coalescer.move(5, -2);
    coalescer.event({'kind': 'click', 'mode': 'relative'});

    expect(sent, hasLength(2));
    expect(sent.first, {
      'kind': 'move',
      'mode': 'relative',
      'source': 'touchpad',
      'dx': 8.0,
      'dy': 2.0,
    });
    expect(sent.last, {'kind': 'click', 'mode': 'relative'});
    coalescer.dispose();
  });

  test('engine sends relative touchpad fields and tracks input RTT ack', () async {
    final frames = <Map<String, dynamic>>[];
    final engine = DesktopMirrorEngine(sendFrame: (frame) {
      frames.add(frame);
      return true;
    });
    final started = await engine.startMirror(
      confirmed: true,
      allowControl: true,
      fps: 15,
      quality: 60,
    );
    engine.handleInboundFrame({
      'type': 'desktop:state',
      'session_id': started.sessionId,
      'state': 'active',
      'capabilities': {'relative_input': true},
      'width': 1280,
      'height': 720,
    });

    final result = engine.sendInput(
      kind: 'move',
      mode: 'relative',
      source: 'touchpad',
      dx: 10,
      dy: -5,
    );
    expect(result.ok, isTrue);
    final input = frames.lastWhere((frame) => frame['type'] == 'desktop:input');
    expect(input['mode'], 'relative');
    expect(input['source'], 'touchpad');
    expect(input['dx'], 10.0);
    expect(input['dy'], -5.0);

    engine.handleInboundFrame({
      'type': 'desktop:input:ack',
      'session_id': started.sessionId,
      'seq': input['seq'],
      'ok': true,
      'cursor_x': 640,
      'cursor_y': 360,
    });
    expect(engine.state.inputRttMs, greaterThanOrEqualTo(0));
    expect(engine.state.cursorX, closeTo(0.5, 0.001));
    expect(engine.state.cursorY, closeTo(0.5, 0.001));
    engine.dispose();
  });

  testWidgets('touchpad and keyboard controls emit relative input', (tester) async {
    tester.view.physicalSize = const Size(1200, 2670);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final frames = <Map<String, dynamic>>[];
    final engine = DesktopMirrorEngine(sendFrame: (frame) {
      frames.add(frame);
      return true;
    });
    await tester.pumpWidget(
      MaterialApp(home: DesktopMirrorScreen(controller: engine)),
    );
    await tester.tap(find.byKey(const Key('desktop-mirror-start')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('desktop-mirror-allow-control')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('desktop-mirror-confirm')));
    await tester.pump();
    final start = frames.firstWhere((frame) => frame['type'] == 'desktop:start');
    engine.handleInboundFrame({
      'type': 'desktop:state',
      'session_id': start['session_id'],
      'state': 'active',
      'capabilities': {'relative_input': true},
      'width': 1280,
      'height': 720,
    });
    final binary = Uint8List(20);
    binary.setRange(0, 4, 'KHYB'.codeUnits);
    binary[4] = 1;
    binary[5] = 4;
    binary[8] = 1;
    binary.setRange(16, 20, [0xff, 0xd8, 0xff, 0xd9]);
    expect(engine.handleBinary(binary), isTrue);
    expect(engine.state.relativeInputSupported, isTrue);
    await tester.pumpAndSettle();

    final surface = find.byKey(const Key('desktop-mirror-surface'));
    final gestures = find.byKey(const Key('desktop-mirror-gesture-layer'));
    await tester.ensureVisible(surface);
    await tester.tap(gestures);
    await tester.pump(const Duration(milliseconds: 500));
    final tap = frames.lastWhere((frame) => frame['type'] == 'desktop:input');
    expect(tap['kind'], 'tap');
    expect(tap['mode'], 'relative');

    await tester.drag(gestures, const Offset(80, 40));
    await tester.pump(const Duration(milliseconds: 30));
    final move = frames.lastWhere((frame) => frame['type'] == 'desktop:input');
    expect(move['kind'], 'move');
    expect(move['mode'], 'relative');

    await tester.tap(find.byKey(const Key('desktop-mirror-keyboard-toggle')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('desktop-mirror-text-input')), 'hello desktop');
    await tester.tap(find.byKey(const Key('desktop-mirror-text-send')));
    await tester.pump();
    final text = frames.lastWhere((frame) => frame['type'] == 'desktop:input');
    expect(text['kind'], 'text');
    expect(text['text'], 'hello desktop');

    await tester.tap(find.text('Enter'));
    await tester.pump();
    final key = frames.lastWhere((frame) => frame['type'] == 'desktop:input');
    expect(key['kind'], 'key');
    expect(key['key'], 'enter');
    engine.dispose();
  });
}
