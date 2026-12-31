import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/gateway/pairing.dart';

/// Contract tests for the consumer half of the pairing payload.
///
/// The canonical input is exactly what
/// `services/backend/src/cli/handlers/mobile.js#buildPairingPayload` emits:
///   `JSON.stringify({ apiBaseUrl: 'http://&lt;lan-ipv4&gt;:&lt;port&gt;' })`
///
/// The three cases below are the ones that regressed in the field: JSON was fed
/// to `Uri.splitQueryString` (which splits on `&` and `=`, not on JSON), so the
/// envelope was handed to `verifyAndSave` verbatim and every connection failed
/// with a malformed-URL error.
void main() {
  group('PairingPayloadParser.parse — JSON envelope', () {
    test('parses the canonical payload the CLI actually emits', () {
      final p = PairingPayloadParser.parse(
        '{"apiBaseUrl":"http://192.168.1.9:3000"}',
      );
      expect(p.apiBaseUrl, 'http://192.168.1.9:3000');
    });

    test('tolerates whitespace and newlines inside and around the JSON', () {
      const raw = '''
      {
        "apiBaseUrl": "http://192.168.1.9:3000"
      }''';
      expect(
        PairingPayloadParser.parse(raw).apiBaseUrl,
        'http://192.168.1.9:3000',
      );
    });

    test(
      'accepts a JSON envelope wrapped in quotes (paste from a terminal)',
      () {
        final p = PairingPayloadParser.parse(
          '\'{"apiBaseUrl":"http://10.0.0.5:8080"}\'',
        );
        expect(p.apiBaseUrl, 'http://10.0.0.5:8080');
      },
    );

    test('accepts the legacy alternate keys', () {
      expect(
        PairingPayloadParser.parse('{"apiUrl":"http://10.0.0.5:8080"}')
            .apiBaseUrl,
        'http://10.0.0.5:8080',
      );
      expect(
        PairingPayloadParser.parse('{"url":"http://10.0.0.5:8080"}').apiBaseUrl,
        'http://10.0.0.5:8080',
      );
    });

    test('parses an optional API token without putting it in toString', () {
      final p = PairingPayloadParser.parse(
        '{"apiBaseUrl":"http://192.168.1.9:3000","accessToken":"local-test-token"}',
      );
      expect(p.token, 'local-test-token');
      expect(p.toString(), isNot(contains('local-test-token')));
    });

    test('strips a trailing slash so <base>/api/health never doubles it', () {
      expect(
        PairingPayloadParser.parse('{"apiBaseUrl":"http://192.168.1.9:3000/"}')
            .apiBaseUrl,
        'http://192.168.1.9:3000',
      );
    });

    test('keeps a non-root path (reverse-proxied deployments)', () {
      expect(
        PairingPayloadParser.parse('{"apiBaseUrl":"https://my.host/khy"}')
            .apiBaseUrl,
        'https://my.host/khy',
      );
    });

    test('coerces a scheme-less address to http', () {
      expect(
        PairingPayloadParser.parse('{"apiBaseUrl":"192.168.1.9:3000"}')
            .apiBaseUrl,
        'http://192.168.1.9:3000',
      );
    });
  });

  group('PairingPayloadParser.parse — bare forms', () {
    test('accepts a bare http URL', () {
      expect(
        PairingPayloadParser.parse('http://192.168.1.9:3000').apiBaseUrl,
        'http://192.168.1.9:3000',
      );
    });

    test('accepts a bare https URL', () {
      expect(
        PairingPayloadParser.parse('https://khy.example.com').apiBaseUrl,
        'https://khy.example.com',
      );
    });

    test('accepts a bare host:port and assumes http', () {
      expect(
        PairingPayloadParser.parse('192.168.1.9:3000').apiBaseUrl,
        'http://192.168.1.9:3000',
      );
    });

    test('drops zero-width characters injected by some QR keyboards', () {
      expect(
        PairingPayloadParser.parse('http://192.168.1.9:3000\u200B').apiBaseUrl,
        'http://192.168.1.9:3000',
      );
    });

    test('uses the first non-empty line of a multi-line paste', () {
      expect(
        PairingPayloadParser.parse('\n\n192.168.1.9:3000\n豆瓣酱\n').apiBaseUrl,
        'http://192.168.1.9:3000',
      );
    });
  });

  group('PairingPayloadParser.parse — rejects with an actionable message', () {
    test(
      'rejects the management-page QR (`khy mobile`, not `khy mobile app`)',
      () {
        expect(
          () => PairingPayloadParser.parse(
            'http://192.168.1.9:9090/admin/ai-gateway',
          ),
          throwsA(
            isA<PairingParseException>().having(
              (e) => e.message,
              'message',
              allOf(contains('管理页二维码'), contains('khy mobile app')),
            ),
          ),
        );
      },
    );

    test(
      'rejects the management page even when it arrives in a JSON envelope',
      () {
        expect(
          () => PairingPayloadParser.parse(
            '{"apiBaseUrl":"http://192.168.1.9:9090/admin/ai-gateway"}',
          ),
          throwsA(isA<PairingParseException>()),
        );
      },
    );

    test(
      'does not mistake a similarly-prefixed API path for the management page',
      () {
        expect(
          PairingPayloadParser.parse('http://h:1/admin/ai-gateway-api')
              .apiBaseUrl,
          'http://h:1/admin/ai-gateway-api',
        );
      },
    );

    test(
      'rejects the desktop Web remote-control link and keeps it openable',
      () {
        // The desktop panel renders `http://<lan-ip>:9413/r#p=CODE` for the
        // phone's *browser*. Taken as an API root it 404s everything, so the
        // parser must hand the link back untouched for the caller to open.
        expect(
          () => PairingPayloadParser.parse(
            'http://192.168.1.9:9413/r#p=ABCD1234',
          ),
          throwsA(
            isA<PairingRemoteControlException>()
                .having(
                  (e) => e.message,
                  'message',
                  allOf(contains('Web 远控'), contains('khy mobile app')),
                )
                .having(
                  (e) => e.remoteControlUrl,
                  'remoteControlUrl',
                  'http://192.168.1.9:9413/r#p=ABCD1234',
                ),
          ),
        );
      },
    );

    test('rejects the remote-control page without a pair code too', () {
      expect(
        () => PairingPayloadParser.parse('192.168.1.9:9413/r'),
        throwsA(
          isA<PairingRemoteControlException>().having(
            (e) => e.remoteControlUrl,
            'remoteControlUrl',
            'http://192.168.1.9:9413/r',
          ),
        ),
      );
    });

    test('does not swallow a reverse-proxied API root that starts with /r', () {
      expect(
        PairingPayloadParser.parse('http://my.host/relay').apiBaseUrl,
        'http://my.host/relay',
      );
    });

    test('rejects empty input', () {
      expect(
        () => PairingPayloadParser.parse('   '),
        throwsA(
          isA<PairingParseException>().having(
            (e) => e.message,
            'message',
            contains('配对内容为空'),
          ),
        ),
      );
    });

    test('rejects malformed JSON with a fix suggestion', () {
      expect(
        () => PairingPayloadParser.parse('{"apiBaseUrl":'),
        throwsA(
          isA<PairingParseException>().having(
            (e) => e.message,
            'message',
            contains('不是合法 JSON'),
          ),
        ),
      );
    });

    test('rejects a JSON envelope with no usable key, naming what it saw', () {
      expect(
        () => PairingPayloadParser.parse('{"host":"192.168.1.9","port":3000}'),
        throwsA(
          isA<PairingParseException>().having(
            (e) => e.message,
            'message',
            allOf(contains('apiBaseUrl'), contains('host')),
          ),
        ),
      );
    });

    test('rejects a JSON array (not an object)', () {
      expect(
        () => PairingPayloadParser.parse('["http://192.168.1.9:3000"]'),
        throwsA(isA<PairingParseException>()),
      );
    });

    test('rejects a non-http scheme', () {
      expect(
        () => PairingPayloadParser.parse('ftp://192.168.1.9:3000'),
        throwsA(
          isA<PairingParseException>().having(
            (e) => e.message,
            'message',
            contains('协议不支持'),
          ),
        ),
      );
    });

    test('rejects a scheme with no host', () {
      expect(
        () => PairingPayloadParser.parse('http://'),
        throwsA(isA<PairingParseException>()),
      );
    });

    test('rejects an undialable host instead of failing later in dio', () {
      // Dart's Uri is permissive: it happily keeps stray brackets or a space
      // from a mis-scanned QR. The parser must reject them, otherwise the
      // failure resurfaces later as an opaque network error.
      expect(
        () => PairingPayloadParser.parse('[1,2,3]'),
        throwsA(isA<PairingParseException>()),
      );
      expect(
        () => PairingPayloadParser.parse('http://192.168.1"9:3000'),
        throwsA(isA<PairingParseException>()),
      );
      expect(
        () => PairingPayloadParser.parse('http://bad host'),
        throwsA(isA<PairingParseException>()),
      );
    });

    test('rejects a non-numeric port instead of crashing on Uri.port', () {
      // `Uri.port` throws ArgumentError on a non-numeric port. The parser reads
      // the raw port text first so this degrades to a message, not a crash.
      expect(
        () => PairingPayloadParser.parse('http://192.168.1.9:abc'),
        throwsA(
          isA<PairingParseException>().having(
            (e) => e.message,
            'message',
            anyOf(contains('端口越界'), contains('不是有效地址')),
          ),
        ),
      );
    });

    test('rejects out-of-range ports', () {
      for (final bad in ['http://192.168.1.9:0', 'http://192.168.1.9:70000']) {
        expect(
          () => PairingPayloadParser.parse(bad),
          throwsA(
            isA<PairingParseException>().having(
              (e) => e.message,
              'message',
              contains('端口越界'),
            ),
          ),
          reason: bad,
        );
      }
    });

    test('accepts an IPv6 literal, with and without a port', () {
      expect(
        PairingPayloadParser.parse('http://[::1]').apiBaseUrl,
        contains('::1'),
      );
      expect(
        PairingPayloadParser.parse('[::1]:3000').apiBaseUrl,
        contains('::1'),
      );
    });
  });

  group('PairingPayloadParser.tryParse', () {
    test('returns null instead of throwing on bad input', () {
      expect(PairingPayloadParser.tryParse('not an address at all'), isNull);
      expect(PairingPayloadParser.tryParse(''), isNull);
    });

    test('returns the payload on good input', () {
      expect(
        PairingPayloadParser.tryParse('192.168.1.9:3000')?.apiBaseUrl,
        'http://192.168.1.9:3000',
      );
    });
  });

  group('PairingPayloadParser.parse — optional device-link fields (F-01)', () {
    const validFp =
        '6653449d3fb9a286a22458757f2433e3aa158803eb30178ee69779c7294e318a';

    test('parses enrollTicket, deviceLinkUrl, certFingerprint and deviceId', () {
      final p = PairingPayloadParser.parse(
        '{"apiBaseUrl":"http://192.168.1.9:3000","deviceId":"d8e32686bbefd39f",'
        '"deviceLinkUrl":"wss://192.168.1.9:8792/","enrollTicket":"ticket-abc",'
        '"certFingerprint":"66:53:44:9D:3F:B9:A2:86:A2:24:58:75:7F:24:33:E3:'
        'AA:15:88:03:EB:30:17:8E:E6:97:79:C7:29:4E:31:8A"}',
      );
      expect(p.apiBaseUrl, 'http://192.168.1.9:3000');
      expect(p.deviceId, 'd8e32686bbefd39f');
      expect(p.deviceLinkUrl, 'wss://192.168.1.9:8792');
      expect(p.enrollTicket, 'ticket-abc');
      expect(p.certFingerprint, validFp);
      expect(p.hasDeviceLink, isTrue);
      expect(p.hasEnrollTicket, isTrue);
    });

    test('keeps the old payload shape valid with optional fields absent', () {
      final p = PairingPayloadParser.parse(
        '{"apiBaseUrl":"http://192.168.1.9:3000"}',
      );
      expect(p.deviceLinkUrl, isNull);
      expect(p.enrollTicket, isNull);
      expect(p.certFingerprint, isNull);
      expect(p.hasDeviceLink, isFalse);
      expect(p.hasEnrollTicket, isFalse);
    });

    test('derives the wss endpoint from apiBaseUrl + wssPort (khy mobile app shape)', () {
      final p = PairingPayloadParser.parse(
        '{"apiBaseUrl":"http://192.168.1.9:3000","enrollTicket":"ticket-xyz",'
        '"certFingerprint":"$validFp","wssPort":8792}',
      );
      expect(p.deviceLinkUrl, 'wss://192.168.1.9:8792');
      expect(p.wssPort, 8792);
      expect(p.enrollTicket, 'ticket-xyz');
      expect(p.certFingerprint, validFp);
      expect(p.hasDeviceLink, isTrue);
    });

    test('rejects an out-of-range wssPort with a fix suggestion', () {
      expect(
        () => PairingPayloadParser.parse(
          '{"apiBaseUrl":"http://192.168.1.9:3000","wssPort":70000}',
        ),
        throwsA(
          isA<PairingParseException>().having(
            (e) => e.message,
            'message',
            allOf(contains('wssPort'), contains('越界')),
          ),
        ),
      );
    });

    test('tolerates alternate keys and nested deviceLink object', () {
      final flat = PairingPayloadParser.parse(
        '{"apiBaseUrl":"http://h:1","wssUrl":"wss://h:8792","enroll_ticket":"t-2"}',
      );
      expect(flat.deviceLinkUrl, 'wss://h:8792');
      expect(flat.enrollTicket, 't-2');

      final nested = PairingPayloadParser.parse(
        '{"apiBaseUrl":"http://h:1","deviceLink":{"url":"wss://h:8792/link",'
        '"ticket":"t-3","certFingerprint":"$validFp"}}',
      );
      expect(nested.deviceLinkUrl, 'wss://h:8792/link');
      expect(nested.enrollTicket, 't-3');
      expect(nested.certFingerprint, validFp);
    });

    test('rejects a non ws/wss device-link scheme with a fix suggestion', () {
      expect(
        () => PairingPayloadParser.parse(
          '{"apiBaseUrl":"http://h:1","deviceLinkUrl":"https://h:8792"}',
        ),
        throwsA(
          isA<PairingParseException>().having(
            (e) => e.message,
            'message',
            allOf(contains('协议不支持'), contains('wss://')),
          ),
        ),
      );
    });

    test(
      'rejects a malformed cert fingerprint instead of passing it through',
      () {
        expect(
          () => PairingPayloadParser.parse(
            '{"apiBaseUrl":"http://h:1","deviceLinkUrl":"wss://h:8792","certFingerprint":"abc"}',
          ),
          throwsA(
            isA<PairingParseException>().having(
              (e) => e.message,
              'message',
              allOf(contains('指纹格式不对'), contains('64 位十六进制')),
            ),
          ),
        );
      },
    );
  });

  group('PairingRemoteControlException.remotePairCode', () {
    test('carries the p= code from the /r fragment', () {
      expect(
        () =>
            PairingPayloadParser.parse('http://192.168.1.9:9413/r#p=ABCD1234'),
        throwsA(
          isA<PairingRemoteControlException>()
              .having(
                (e) => e.remoteControlUrl,
                'remoteControlUrl',
                'http://192.168.1.9:9413/r#p=ABCD1234',
              )
              .having((e) => e.remotePairCode, 'remotePairCode', 'ABCD1234'),
        ),
      );
    });

    test('is null when the link carries no pair code', () {
      expect(
        () => PairingPayloadParser.parse('http://192.168.1.9:9413/r'),
        throwsA(
          isA<PairingRemoteControlException>().having(
            (e) => e.remotePairCode,
            'remotePairCode',
            isNull,
          ),
        ),
      );
    });

    test('accepts the TLS /r link (F-03) and preserves the pair code', () {
      expect(
        () =>
            PairingPayloadParser.parse('https://192.168.1.9:9417/r#p=ZXCV9876'),
        throwsA(
          isA<PairingRemoteControlException>()
              .having(
                (e) => e.remoteControlUrl,
                'remoteControlUrl',
                'https://192.168.1.9:9417/r#p=ZXCV9876',
              )
              .having((e) => e.remotePairCode, 'remotePairCode', 'ZXCV9876')
              .having((e) => e.message, 'message', contains('App 内打开')),
        ),
      );
    });
  });

  group('PairingPayloadParser — discovery fields (F-02)', () {
    test('parses publicKey, discovery protocol and deviceName', () {
      final p = PairingPayloadParser.parse(
        '{"apiBaseUrl":"http://192.168.1.9:3000",'
        '"deviceLinkUrl":"wss://192.168.1.9:8792",'
        '"certFingerprint":"6653449d3fb9a286a22458757f2433e3aa158803eb30178ee69779c7294e318a",'
        '"wssPort":8792,"protocol":1,"deviceId":"d8e32686bbefd39f",'
        '"deviceName":"DESKTOP-KHY","publicKey":"MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE"}',
      );
      expect(p.discoveryProtocol, 1);
      expect(p.deviceName, 'DESKTOP-KHY');
      expect(p.publicKey, 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE');
      expect(p.hasPublicKey, isTrue);
      expect(p.deviceId, 'd8e32686bbefd39f');
    });

    test('keeps discovery fields null for a legacy pairing payload', () {
      final p = PairingPayloadParser.parse(
        '{"apiBaseUrl":"http://192.168.1.9:3000"}',
      );
      expect(p.publicKey, isNull);
      expect(p.discoveryProtocol, isNull);
      expect(p.deviceName, isNull);
      expect(p.hasPublicKey, isFalse);
    });

    test('attaches wssPort when deviceLinkUrl omitted its port', () {
      final p = PairingPayloadParser.parse(
        '{"apiBaseUrl":"http://192.168.1.9:3000","deviceLinkUrl":"wss://192.168.1.9",'
        '"wssPort":8792}',
      );
      expect(p.deviceLinkUrl, 'wss://192.168.1.9:8792');
      expect(p.wssPort, 8792);
    });
  });
}
