// F-02 LAN discovery: announcement validation, token rejection, dedupe/TTL,
// discovery selection and restricted enrollment ticket shape.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/bridge_link_tls.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/lan_discovery.dart';

const String _publicKey =
    'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEsQ2nzi4Z8UKVZWfWF+dzyNst6o0EHIgGFLNQggARGnlyN0MUG7s7FAL9UOE304MTb5Ikq1uU0DA0GMhwj/BVXA==';
const String _deviceId = 'd8e32686bbefd39f';

Map<String, dynamic> _announcement([Map<String, dynamic> overrides = const {}]) {
  return <String, dynamic>{
    'type': 'khy:discovery:announce',
    'protocol': DeviceLinkLimits.discoveryProtocol,
    'apiBaseUrl': 'http://192.168.1.9:3000',
    'deviceLinkUrl': 'wss://192.168.1.9:8792',
    'wssPort': 8792,
    'certFingerprint': kPcLinkCertSha256,
    'publicKey': _publicKey,
    'deviceId': _deviceId,
    'deviceName': 'DESKTOP-KHY',
    ...overrides,
  };
}

String _json([Map<String, dynamic> overrides = const {}]) =>
    jsonEncode(_announcement(overrides));

void main() {
  group('LanDiscoveryAnnouncement.parse accepts canonical broadcast', () {
    test('parses apiBaseUrl / wss endpoint / fingerprint / publicKey / protocol', () {
      final pc = LanDiscoveryAnnouncement.parse(
        _json(),
        fromIp: '192.168.1.9',
        nowMs: 1000,
      );
      expect(pc.apiBaseUrl, 'http://192.168.1.9:3000');
      expect(pc.endpoint, 'wss://192.168.1.9:8792');
      expect(pc.certFingerprint, kPcLinkCertSha256);
      expect(pc.publicKey, _publicKey);
      expect(pc.deviceName, 'DESKTOP-KHY');
      expect(pc.host, '192.168.1.9');
      expect(pc.displayName, 'DESKTOP-KHY');
      expect(pc.fingerprintMatchesPin, isTrue);
      expect(pc.payload.discoveryProtocol, 1);
      expect(pc.lastSeenMs, 1000);
    });

    test('normalizes colon/uppercase fingerprint and derives endpoint from wssPort', () {
      final colonFp = kPcLinkCertSha256
          .toUpperCase()
          .replaceAllMapped(RegExp(r'(.{2})(?=.)'), (m) => '${m[1]}:');
      final raw = jsonEncode({
        'protocol': 1,
        'apiBaseUrl': 'http://192.168.1.9:3000',
        'wssPort': 8792,
        'certFingerprint': colonFp,
        'publicKey': _publicKey,
        'deviceName': 'PC-2',
      });
      final pc = LanDiscoveryAnnouncement.parse(raw);
      expect(pc.certFingerprint, kPcLinkCertSha256);
      expect(pc.endpoint, 'wss://192.168.1.9:8792');
      expect(pc.displayName, 'PC-2');
    });

    test('attaches wssPort when deviceLinkUrl omitted its port', () {
      final raw = jsonEncode({
        'protocol': 1,
        'apiBaseUrl': 'http://192.168.1.9:3000',
        'deviceLinkUrl': 'wss://192.168.1.9',
        'wssPort': 8792,
        'certFingerprint': kPcLinkCertSha256,
        'publicKey': _publicKey,
      });
      final pc = LanDiscoveryAnnouncement.parse(raw);
      expect(pc.endpoint, 'wss://192.168.1.9:8792');
    });

    test('accepts private hostname / .local targets too', () {
      final pc = LanDiscoveryAnnouncement.parse(_json({
        'apiBaseUrl': 'http://my-pc.local:3000',
        'deviceLinkUrl': 'wss://my-pc.local:8792',
      }));
      expect(pc.endpoint, 'wss://my-pc.local:8792');
      expect(pc.displayName, 'DESKTOP-KHY');
    });
  });

  group('LanDiscoveryAnnouncement rejects unsafe/forged broadcasts', () {
    void rejects(Map<String, dynamic> overrides, String code, {String? fromIp}) {
      expect(
        () => LanDiscoveryAnnouncement.parse(_json(overrides), fromIp: fromIp),
        throwsA(isA<LanDiscoveryReject>()
            .having((e) => e.code, 'code', code)
            .having((e) => e.message, 'message', isNotEmpty)),
        reason: '$code expected for $overrides',
      );
    }

    test('rejects any token field at top-level or nested', () {
      rejects({'token': 'secret'}, 'contains_token');
      rejects({
        'deviceLink': {'token': 'secret'},
      }, 'contains_token');
      rejects({'enrollTicket': 'a' * 32}, 'contains_token');
    });

    test('rejects public/loopback sender and targets', () {
      rejects({}, 'non_private_source', fromIp: '8.8.8.8');
      rejects({'apiBaseUrl': 'http://8.8.8.8:3000'}, 'non_private_target');
      rejects({'deviceLinkUrl': 'wss://10.0.0.5.example.com:8792'}, 'non_private_target');
      rejects({'apiBaseUrl': 'http://127.0.0.1:3000'}, 'non_private_target');
    });

    test('rejects protocol mismatch / missing protocol', () {
      rejects({'protocol': 2}, 'protocol_mismatch');
      final without = Map<String, dynamic>.from(_announcement())..remove('protocol');
      expect(
        () => LanDiscoveryAnnouncement.parse(jsonEncode(without)),
        throwsA(isA<LanDiscoveryReject>().having((e) => e.code, 'code', 'protocol_mismatch')),
      );
    });

    test('rejects ws downgrade, missing port and mismatched wssPort', () {
      rejects({'deviceLinkUrl': 'ws://192.168.1.9:8792'}, 'insecure_endpoint');
      final portless = Map<String, dynamic>.from(_announcement())
        ..remove('wssPort')
        ..['deviceLinkUrl'] = 'wss://192.168.1.9';
      expect(
        () => LanDiscoveryAnnouncement.parse(jsonEncode(portless)),
        throwsA(isA<LanDiscoveryReject>().having((e) => e.code, 'code', 'missing_port')),
      );
      rejects({'wssPort': 9999}, 'port_mismatch');
    });

    test('rejects forged/missing/malformed fingerprints', () {
      rejects({'certFingerprint': '00' * 32}, 'fingerprint_mismatch');
      final noFp = Map<String, dynamic>.from(_announcement())..remove('certFingerprint');
      expect(
        () => LanDiscoveryAnnouncement.parse(jsonEncode(noFp)),
        throwsA(isA<LanDiscoveryReject>().having((e) => e.code, 'code', 'missing_fingerprint')),
      );
      rejects({'certFingerprint': 'abc'}, 'invalid_announcement');
    });

    test('rejects missing/invalid publicKey and invalid deviceId', () {
      final noKey = Map<String, dynamic>.from(_announcement())..remove('publicKey');
      expect(
        () => LanDiscoveryAnnouncement.parse(jsonEncode(noKey)),
        throwsA(isA<LanDiscoveryReject>().having((e) => e.code, 'code', 'missing_public_key')),
      );
      rejects({'publicKey': 'not base64!'}, 'invalid_public_key');
      rejects({'deviceId': 'bad id with spaces'}, 'invalid_device_id');
    });

    test('ignores probe requests and non-JSON packets', () {
      expect(
        () => LanDiscoveryAnnouncement.parse(
          jsonEncode({'type': 'khy:discovery:probe', 'protocol': 1}),
        ),
        throwsA(isA<LanDiscoveryReject>().having((e) => e.code, 'code', 'not_announcement')),
      );
      expect(
        () => LanDiscoveryAnnouncement.parse('not json'),
        throwsA(isA<LanDiscoveryReject>().having((e) => e.code, 'code', 'malformed')),
      );
    });
  });

  group('isPrivateLanHost', () {
    test('accepts RFC1918 / link-local / LAN-local hostnames only', () {
      for (final host in ['10.0.0.5', '172.16.0.1', '172.31.255.254', '192.168.1.9', '169.254.1.2', 'fd00::1', 'pc.local', 'my-pc']) {
        expect(LanDiscoveryAnnouncement.isPrivateLanHost(host), isTrue, reason: host);
      }
      for (final host in ['8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.1.1', '127.0.0.1', 'localhost', 'pc.example.com', '']) {
        expect(LanDiscoveryAnnouncement.isPrivateLanHost(host), isFalse, reason: host);
      }
    });
  });

  group('LanDiscoveryStore dedupe + TTL', () {
    DiscoveredPc pcAt(String raw, int nowMs) =>
        LanDiscoveryAnnouncement.parse(raw, nowMs: nowMs);

    test('dedupes by deviceId/publicKey, updates lastSeen, expires after TTL', () {
      final store = LanDiscoveryStore(ttlMs: DeviceLinkLimits.discoveryTtlMs);
      final raw = _json();
      expect(DeviceLinkLimits.discoveryTtlMs, 6000);
      store.apply(pcAt(raw, 1000), nowMs: 1000);
      store.apply(pcAt(raw, 3000), nowMs: 3000);
      expect(store.length, 1, reason: '同一 deviceId/publicKey 只保留一条');
      expect(store.snapshot(7000).single.lastSeenMs, 3000);
      // 6000ms TTL: exactly 6000ms old is still alive, >6000ms is gone.
      expect(store.snapshot(9000), hasLength(1));
      expect(store.snapshot(9001), isEmpty);
    });

    test('keeps two different PCs and expires each independently', () {
      final store = LanDiscoveryStore(ttlMs: DeviceLinkLimits.discoveryTtlMs);
      final pcA = pcAt(_json(), 1000);
      final pcB = pcAt(
        _json({
          'deviceId': '0011223344556677',
          'deviceName': 'DESKTOP-B',
          'apiBaseUrl': 'http://192.168.1.20:3000',
          'deviceLinkUrl': 'wss://192.168.1.20:8792',
        }),
        1000,
      );
      store.apply(pcA, nowMs: 1000);
      store.apply(pcB, nowMs: 1000);
      expect(store.snapshot(2000), hasLength(2));
      store.apply(pcAt(_json(), 5000), nowMs: 5000);
      final afterA = store.snapshot(7001);
      expect(afterA, hasLength(1));
      expect(afterA.single.displayName, 'DESKTOP-KHY');
      expect(store.snapshot(8001), hasLength(1), reason: 'A 刚刷新过仍在 TTL 内');
      expect(store.snapshot(11001), isEmpty, reason: '关广播 10s 内必须全部消失');
    });
  });

  group('DiscoveryTargetSelection (tap = target only, pending registration)', () {
    test('valid discovery result saves only the wss target and says pending scan', () {
      final pc = LanDiscoveryAnnouncement.parse(_json(), nowMs: 1000);
      final selection = DiscoveryTargetSelection.select(pc);
      expect(selection.ok, isTrue);
      expect(selection.endpoint, 'wss://192.168.1.9:8792');
      expect(selection.certFingerprint, kPcLinkCertSha256);
      expect(selection.source, 'discovery');
      expect(selection.message, contains('已保存出向链路目标'));
      expect(selection.message, contains('待登记'));
      expect(selection.message, contains('khy mobile app'));
      expect(selection.message, isNot(contains('ticket=')));
    });

    test('rejects a tampered fingerprint before any save', () {
      final pc = DiscoveredPc(
        payload: LanDiscoveryAnnouncement.parse(_json()).payload,
        raw: _json(),
        lastSeenMs: 1,
      );
      final forged = DiscoveredPc(
        payload: pc.payload,
        raw: pc.raw,
        lastSeenMs: 1,
      );
      // Directly exercise the selection pin check with a non-matching pin.
      final selection = DiscoveryTargetSelection.select(
        forged,
        pinnedFingerprint: '00' * 32,
      );
      expect(selection.ok, isFalse);
      expect(selection.message, contains('已拒绝'));
      expect(selection.message, contains('pin'));
    });
  });

  group('LanDiscoveryService ingest + TTL prune (no socket)', () {
    test('ingests announcements, dedupes and removes after TTL', () {
      final service = LanDiscoveryService(
        store: LanDiscoveryStore(ttlMs: DeviceLinkLimits.discoveryTtlMs),
      );
      var notifications = 0;
      void listener() => notifications++;
      service.addListener(listener);
      service.ingestAnnouncement(_json(), fromIp: '192.168.1.9', nowMs: 1000);
      expect(service.devices, hasLength(1));
      service.ingestAnnouncement(_json(), fromIp: '192.168.1.9', nowMs: 2000);
      expect(service.devices, hasLength(1));
      expect(notifications, 1, reason: '同一设备刷新不重复通知 UI');
      expect(service.pruneAt(8001), isEmpty);
      expect(service.devices, isEmpty);
      expect(notifications, 2);
      service.removeListener(listener);
    });

    test('rejects token-containing announcement without adding it', () {
      final service = LanDiscoveryService(
        store: LanDiscoveryStore(ttlMs: DeviceLinkLimits.discoveryTtlMs),
      );
      expect(
        () => service.ingestAnnouncement(_json({'token': 'nope'}), nowMs: 1000),
        throwsA(isA<LanDiscoveryReject>()),
      );
      expect(service.devices, isEmpty);
    });
  });

  group('restricted enroll ticket / timestamp helpers', () {
    test('accepts 32-64 hex and 32-char base64url tickets', () {
      expect(DeviceLinkProtocol.isValidEnrollTicket('a' * 32), isTrue);
      expect(DeviceLinkProtocol.isValidEnrollTicket('A1' * 24), isTrue);
      expect(DeviceLinkProtocol.isValidEnrollTicket('x' * 64), isTrue);
      // PC openPairWindow: randomBytes(24).toString('base64url') = 32 chars.
      expect(DeviceLinkProtocol.isValidEnrollTicket('AbCdEfGhIjKlMnOpQrStUvWxYz012345'), isTrue);
    });

    test('rejects short, oversized, whitespace and arbitrary text tickets', () {
      for (final bad in <String>[
        '',
        'a' * 31,
        'a' * 65,
        'ticket-abc',
        'KHY-PAIR-2026-12-23-ABCD1234',
        'a' * 31 + ' ',
        'a' * 31 + '+',
        'a' * 31 + '/',
      ]) {
        expect(DeviceLinkProtocol.isValidEnrollTicket(bad), isFalse, reason: bad);
      }
      expect(DeviceLinkProtocol.isValidEnrollTicket(null), isFalse);
    });

    test('enroll timestamp must stay within ±5 minutes', () {
      const now = 1766500000000;
      expect(DeviceLinkProtocol.resolveEnrollTs(null, now), now);
      expect(DeviceLinkProtocol.resolveEnrollTs(now - 5 * 60 * 1000, now), now - 5 * 60 * 1000);
      expect(DeviceLinkProtocol.resolveEnrollTs(now + 5 * 60 * 1000, now), now + 5 * 60 * 1000);
      expect(DeviceLinkProtocol.resolveEnrollTs(now - 5 * 60 * 1000 - 1, now), -1);
      expect(DeviceLinkProtocol.resolveEnrollTs(now + 5 * 60 * 1000 + 1, now), -1);
      expect(DeviceLinkProtocol.resolveEnrollTs(-1, now), -1);
    });
  });
}
