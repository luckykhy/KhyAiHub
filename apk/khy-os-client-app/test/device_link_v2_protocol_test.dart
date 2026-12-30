import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';

void main() {
  test('F-07..F-12 frame names are mirrored from the PC contract', () {
    const expected = <String>[
      DeviceLinkFrames.screenStart,
      DeviceLinkFrames.screenStop,
      DeviceLinkFrames.screenState,
      DeviceLinkFrames.screenFrame,
      DeviceLinkFrames.screenAck,
      DeviceLinkFrames.remoteControlStart,
      DeviceLinkFrames.remoteControlStop,
      DeviceLinkFrames.remoteControlState,
      DeviceLinkFrames.remoteInput,
      DeviceLinkFrames.remoteInputAck,
      DeviceLinkFrames.terminalSubscribe,
      DeviceLinkFrames.terminalUnsubscribe,
      DeviceLinkFrames.terminalOutput,
      DeviceLinkFrames.terminalState,
      DeviceLinkFrames.terminalInput,
      DeviceLinkFrames.terminalInterrupt,
      DeviceLinkFrames.desktopStart,
      DeviceLinkFrames.desktopStop,
      DeviceLinkFrames.desktopState,
      DeviceLinkFrames.desktopFrame,
      DeviceLinkFrames.desktopInput,
      DeviceLinkFrames.desktopInputAck,
      DeviceLinkFrames.dataQuery,
      DeviceLinkFrames.dataResult,
      DeviceLinkFrames.dataClear,
      DeviceLinkFrames.dataState,
    ];
    for (final type in expected) {
      expect(DeviceLinkFrames.all, contains(type));
      expect(type, isNotEmpty);
    }
    expect(DeviceLinkFrames.all, isNot(contains('enroll:error')));
  });

  test('DeviceLinkBinary encode/parse mirrors the KHYB header byte for byte', () {
    final payload = Uint8List.fromList(<int>[0xff, 0xd8, 0xff, 0xd9]);
    final bytes = DeviceLinkBinary.encode(
      kind: DeviceLinkBinary.screenMjpeg,
      seq: 42,
      timestampMs: 0x12345678,
      payload: payload,
    );
    expect(bytes.length, DeviceLinkBinary.headerBytes + payload.length);
    expect(bytes.sublist(0, 4), <int>[0x4b, 0x48, 0x59, 0x42]);
    final parsed = DeviceLinkBinary.parse(bytes);
    expect(parsed['ok'], isTrue);
    expect(parsed['kind'], DeviceLinkBinary.screenMjpeg);
    expect(parsed['seq'], 42);
    expect(parsed['ts32'], 0x12345678);
    expect((parsed['payload'] as Uint8List).toList(), <int>[0xff, 0xd8, 0xff, 0xd9]);
    expect(DeviceLinkBinary.parse(<int>[1, 2, 3])['ok'], isFalse);
    final badMagic = Uint8List.fromList(bytes);
    badMagic[0] = 0x58;
    expect(DeviceLinkBinary.parse(badMagic)['code'], 'BINARY_FRAME_BAD_MAGIC');
    final badVersion = Uint8List.fromList(bytes);
    badVersion[4] = 9;
    expect(DeviceLinkBinary.parse(badVersion)['code'], 'BINARY_FRAME_UNSUPPORTED_VERSION');
  });
}
