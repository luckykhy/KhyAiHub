// Device-link contract mirror tests (F-01).
//
// Mirrors the PC truth sources: `@khy/core/contracts/device-link.js` and
// `core/runtime/node/backend/src/constants/serviceDefaults.js`. The Dart-side
// constants always run; the JS comparison reads the files when present (a
// fresh clone before the PC contract lands skips the comparison explicitly
// rather than pretending it passed).
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/bridge_link_tls.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';

void main() {
  final serviceDefaults = File(
    '../../../../core/runtime/node/backend/src/constants/serviceDefaults.js',
  );
  final contractFile = File(
    '../../../../core/runtime/substrate/platform/packages/core/src/contracts/device-link.js',
  );

  group('DeviceLinkProtocol constants', () {
    test('protocol version and pin mirror the PC truth sources', () {
      expect(DeviceLinkProtocol.protocolVersion, 2);
      expect(DeviceLinkProtocol.certFingerprintPin, kPcLinkCertSha256);
      expect(RegExp(r'^[0-9a-f]{64}$').hasMatch(kPcLinkCertSha256), isTrue);
    });

    test('ports mirror serviceDefaults (8792/8793/8896/9413/9417/8794)', () {
      expect(DeviceLinkPorts.wssPort, 8792);
      expect(DeviceLinkPorts.adminPort, 8793);
      expect(DeviceLinkPorts.phoneBridgePort, 8896);
      expect(DeviceLinkPorts.remoteDefaultPort, 9413);
      expect(DeviceLinkPorts.remoteTlsDefaultPort, 9417);
      expect(DeviceLinkLimits.discoveryPort, 8794);
    });

    test('discovery constants mirror the contract (8794 fixed, no env)', () {
      expect(DeviceLinkLimits.discoveryPort, 8794);
      expect(DeviceLinkLimits.discoveryIntervalMs, 1000);
      expect(DeviceLinkLimits.discoveryTtlMs, 6000);
      expect(DeviceLinkLimits.discoveryProtocol, 1);
    });

    test('limits mirror the contract caps', () {
      expect(DeviceLinkLimits.pairWindowTtlMs, 120000);
      expect(DeviceLinkLimits.fileChunk, 65536);
      expect(DeviceLinkLimits.fileMaxChunk, 262144);
      expect(DeviceLinkLimits.fileMaxConcurrent, 2);
      expect(DeviceLinkLimits.fileIdleMs, 60000);
      expect(DeviceLinkLimits.manifestMaxEntries, 500);
      expect(DeviceLinkLimits.manifestMaxBytes, 262144);
      expect(DeviceLinkLimits.manifestMaxTotalEntries, 5000);
      expect(DeviceLinkLimits.clipboardMaxChars, 16384);
      expect(DeviceLinkLimits.clipboardMinIntervalMs, 800);
      expect(DeviceLinkLimits.clipboardMaxPerMin, 30);
      expect(DeviceLinkLimits.notificationMaxItems, 200);
      expect(DeviceLinkLimits.notificationBatchMax, 15);
      expect(DeviceLinkLimits.notificationBatchWindowMs, 1200);
      expect(DeviceLinkLimits.notificationTextMax, 2000);
    });

    test('frame list includes enroll:ok and never enroll:error', () {
      expect(DeviceLinkFrames.all, contains(DeviceLinkFrames.enrollOk));
      expect(DeviceLinkFrames.all, isNot(contains('enroll:error')));
      expect(DeviceLinkFrames.preAuthWhitelist, isNot(contains('enroll:error')));
      expect(
        DeviceLinkFrames.preAuthWhitelist,
        containsAll(<String>[
          DeviceLinkFrames.authOk,
          DeviceLinkFrames.authError,
          DeviceLinkFrames.enrollOk,
          DeviceLinkFrames.pong,
          DeviceLinkFrames.error,
        ]),
      );
      expect(DeviceLinkFrames.preAuthWhitelist, isNot(contains(DeviceLinkFrames.command)));
      expect(DeviceLinkFrames.preAuthWhitelist, isNot(contains(DeviceLinkFrames.sessionJoin)));
    });

    test('error codes include the contract names', () {
      const required = <String>[
        DeviceLinkErrorCodes.manifestTooLarge,
        DeviceLinkErrorCodes.fileManifestPageInvalid,
        DeviceLinkErrorCodes.pairWindowClosed,
        DeviceLinkErrorCodes.pairTicketInvalid,
        DeviceLinkErrorCodes.pairTicketExpired,
        DeviceLinkErrorCodes.signatureInvalid,
        DeviceLinkErrorCodes.deviceIdMismatch,
        DeviceLinkErrorCodes.keyConflict,
        DeviceLinkErrorCodes.slotsFull,
        DeviceLinkErrorCodes.transferForbidden,
      ];
      expect(required, everyElement(isNotEmpty));
      expect(DeviceLinkErrorCodes.manifestTooLarge, 'MANIFEST_TOO_LARGE');
      expect(DeviceLinkErrorCodes.pairTicketExpired, 'PAIR_TICKET_EXPIRED');
    });

    test('file flow vectors mirror both directions with sender/receiver roles', () {
      expect(kFileFlowVectors.keys.toSet(), {'pc2phone', 'phone2pc'});
      expect(kFileFlowVectors['phone2pc']!['direction'], DeviceLinkDirections.phoneToPc);
      expect(kFileFlowVectors['pc2phone']!['direction'], DeviceLinkDirections.pcToPhone);
      for (final entry in kFileFlowVectors.entries) {
        final manifest = entry.value['manifest'] as Map<String, dynamic>;
        final chunk = entry.value['chunk'] as Map<String, dynamic>;
        expect(manifest['type'], DeviceLinkFrames.fileManifest);
        expect(chunk['type'], DeviceLinkFrames.fileChunk);
        expect(manifest['direction'], entry.value['direction']);
        expect(chunk['direction'], entry.value['direction']);
        expect(manifest['page'], 1);
        expect(manifest['page_count'], 1);
        expect(manifest['total_bytes'], 5);
        expect(chunk['data_b64'], 'aGVsbG8=');
        expect((manifest['entries'] as List).single['size'], 5);
        expect(manifest['msg_id'], isNotEmpty);
        expect(chunk['msg_id'], isNotEmpty);
      }
      expect(kFileFlowVectors['phone2pc']!['manifest']!['msg_id'], 'v-p2p-1');
      expect(kFileFlowVectors['pc2phone']!['manifest']!['msg_id'], 'v-p2c-1');
      expect(
        kFileFrameRoles.values.toSet(),
        {'sender', 'receiver'},
      );
      expect(kFileFrameRoles[DeviceLinkFrames.fileManifest], 'sender');
      expect(kFileFrameRoles[DeviceLinkFrames.fileManifestAck], 'receiver');
      expect(kFileFrameRoles[DeviceLinkFrames.fileChunk], 'sender');
      expect(kFileFrameRoles[DeviceLinkFrames.fileAck], 'receiver');
    });
  });

  group('enrollSigningPayload vectors', () {
    test('matches the Node crypto fixture byte for byte', () {
      final fixtureFile = File(
        'android/app/src/test/resources/device_identity_enroll_fixture.json',
      );
      expect(fixtureFile.existsSync(), isTrue,
          reason: 'Node fixture for the Android JVM test must be committed');
      final fixture = jsonDecode(fixtureFile.readAsStringSync()) as Map<String, dynamic>;
      final payload = DeviceLinkProtocol.enrollSigningPayload(
        fixture['deviceId'] as String,
        (fixture['ts'] as num).toInt(),
        fixture['sha256HexTicket'] as String,
      );
      expect(payload, fixture['payload']);
      expect(
        DeviceLinkProtocol.sha256Hex(fixture['ticket'] as String),
        fixture['sha256HexTicket'],
      );
      expect(fixture['payload'], startsWith('enroll|${fixture['deviceId']}|${fixture['ts']}|'));
    });

    test('hashes the ticket separately and never embeds the raw ticket', () {
      const ticket = 'KHY-PAIR-2026-12-23-ABCD1234';
      final hash = DeviceLinkProtocol.sha256Hex(ticket);
      final payload =
          DeviceLinkProtocol.enrollSigningPayload('d8e32686bbefd39f', 1766500000000, hash);
      expect(payload, isNot(contains(ticket)));
      expect(payload, endsWith('|$hash'));
      expect(payload.split('|'), hasLength(4));
    });
  });

  group('normalizeClipboardText', () {
    test('normalizes CRLF/CR to LF and drops at most one trailing LF', () {
      expect(DeviceLinkProtocol.normalizeClipboardText('a\r\nb\r\n'), 'a\nb');
      expect(DeviceLinkProtocol.normalizeClipboardText('a\rb\r'), 'a\nb');
      expect(DeviceLinkProtocol.normalizeClipboardText('a\n\n'), 'a\n');
      expect(DeviceLinkProtocol.normalizeClipboardText('a\n'), 'a');
      expect(DeviceLinkProtocol.normalizeClipboardText(''), '');
      expect(DeviceLinkProtocol.normalizeClipboardText('中文\r\n第二行\n'), '中文\n第二行');
    });
  });

  group('PC truth-source cross-check (skipped when PC file is absent)', () {
    test(
      'serviceDefaults.js carries the shared ports and pin',
      () {
        final source = serviceDefaults.readAsStringSync();
        for (final port in <String>['8792', '8793', '8896', '9413']) {
          expect(source.contains("'$port'"), isTrue, reason: 'serviceDefaults 缺端口 $port');
        }
        final pinMatch = RegExp(
          r"""DEVICE_LINK_CERT_FINGERPRINT_PIN[^;\n]*?['"]([0-9a-f]{64})['"]""",
        ).firstMatch(source);
        if (pinMatch != null) {
          expect(pinMatch.group(1), kPcLinkCertSha256);
        }
      },
      skip: !serviceDefaults.existsSync(),
    );

    test(
      'DISCOVERY_PORT is fixed 8794 with no env override (F-02)',
      () {
        final source = serviceDefaults.readAsStringSync();
        expect(
          RegExp(r'const\s+DISCOVERY_PORT\s*=\s*8794\s*;').hasMatch(source),
          isTrue,
          reason: 'serviceDefaults 的 DISCOVERY_PORT 必须是固定字面量 8794（无 env）',
        );
        expect(
          source.contains('KHY_DEVICE_LINK_DISCOVERY_PORT'),
          isFalse,
          reason: '发现端口不得有 env 注入开关',
        );
        expect(
          RegExp(r'DISCOVERY_PORT[^;\n]*process\.env').hasMatch(source),
          isFalse,
          reason: 'DISCOVERY_PORT 不得由 process.env 覆盖',
        );
        final contract = contractFile.readAsStringSync();
        expect(RegExp(r'DISCOVERY_PORT:\s*8794').hasMatch(contract), isTrue);
        expect(RegExp(r'DISCOVERY_INTERVAL_MS:\s*1000').hasMatch(contract), isTrue);
        expect(RegExp(r'DISCOVERY_TTL_MS:\s*6000').hasMatch(contract), isTrue);
        expect(RegExp(r'DISCOVERY_PROTOCOL:\s*1').hasMatch(contract), isTrue);
      },
      skip: !serviceDefaults.existsSync() || !contractFile.existsSync(),
    );

    test(
      'device-link.js contract agrees on enroll frames, errors, caps and roles',
      () {
        final source = contractFile.readAsStringSync();
        final lower = source.toLowerCase();
        expect(source.contains('enroll:ok'), isTrue, reason: '契约缺 enroll:ok');
        expect(lower.contains("'enroll:error'") || lower.contains('"enroll:error"'), isFalse,
            reason: '契约不得定义 enroll:error（所有失败统一 error）');
        for (final code in <String>[
          'MANIFEST_TOO_LARGE',
          'FILE_MANIFEST_PAGE_INVALID',
          'PAIR_WINDOW_CLOSED',
          'PAIR_TICKET_INVALID',
          'PAIR_TICKET_EXPIRED',
          'SIGNATURE_INVALID',
          'DEVICE_ID_MISMATCH',
          'KEY_CONFLICT',
          'SLOTS_FULL',
          'TRANSFER_FORBIDDEN',
        ]) {
          expect(source.contains(code), isTrue, reason: '契约缺错误码 $code');
        }
        for (final token in <String>['manifest:ack', 'accept', 'reject', 'chunk', 'complete', 'cancel', 'done']) {
          expect(source.contains(token), isTrue, reason: '契约缺 file 帧角色 $token');
        }
        for (final cap in <String>['262144', '5000', '120000', '16384', '2000']) {
          expect(source.contains(cap), isTrue, reason: '契约缺上限 $cap');
        }
        for (final vectorToken in <String>['v-p2p-1', 'v-p2p-2', 'v-p2c-1', 'v-p2c-2', 'hello.txt', 'note.txt', 'aGVsbG8=']) {
          expect(source.contains(vectorToken), isTrue, reason: '契约缺文件流向向量 $vectorToken');
        }
      },
      skip: !contractFile.existsSync(),
    );
  });

  group('Dart protocol mirror has no enroll:error frame type', () {
    test('device_link_protocol.dart declares no enroll:error constant', () {
      final dartSource = File('lib/core/services/device_link_protocol.dart').readAsStringSync();
      expect(dartSource.contains('static const String enrollError'), isFalse);
      expect(DeviceLinkFrames.all.where((t) => t == 'enroll:error'), isEmpty);
      expect(DeviceLinkFrames.preAuthWhitelist.where((t) => t == 'enroll:error'), isEmpty);
      // 所有未鉴权失败共享统一 error；以 reply_to 关联待决 enroll。
      expect(DeviceLinkFrames.error, 'error');
      expect(DeviceLinkFrames.preAuthWhitelist, contains(DeviceLinkFrames.error));
    });
  });
}
