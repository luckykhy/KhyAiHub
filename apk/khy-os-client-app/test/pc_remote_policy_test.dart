// F-03 remote-control link/origin/state policy tests.
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/bridge_link_tls.dart';
import 'package:khy_os_client/core/services/pc_remote_policy.dart';

void main() {
  group('PcRemotePolicy.parse — accepted private LAN links', () {
    test('accepts TLS 9417 and dynamic ports for private IPv4 / 127.0.0.1', () {
      final tls = PcRemotePolicy.parse('https://192.168.1.9:9417/r#p=ZXCV9876');
      expect(tls.isHttps, isTrue);
      expect(tls.origin, 'https://192.168.1.9:9417');
      expect(tls.pairCode, 'ZXCV9876');
      expect(tls.url, 'https://192.168.1.9:9417/r#p=ZXCV9876');
      expect(tls.healthUri.toString(), 'https://192.168.1.9:9417/r/health');

      final dynamicPort = PcRemotePolicy.parse('https://127.0.0.1:9500/r#p=ab12cd34');
      expect(dynamicPort.origin, 'https://127.0.0.1:9500');
      expect(dynamicPort.pairCode, 'AB12CD34');
      expect(dynamicPort.url, 'https://127.0.0.1:9500/r#p=AB12CD34');

      expect(PcRemotePolicy.parse('https://172.16.5.4:9417/r').origin, 'https://172.16.5.4:9417');
      expect(PcRemotePolicy.parse('https://172.31.255.254:9417/r').origin, 'https://172.31.255.254:9417');
    });

    test('rejects legacy cleartext http links with HTTPS-only guidance', () {
      for (final raw in [
        'http://192.168.1.9:9413/r#p=ABCD1234',
        'http://10.0.0.7:9414/r',
        'http://172.16.5.4:9413/r',
        'http://192.168.1.9:80/r#p=ABCD1234',
      ]) {
        expect(
          () => PcRemotePolicy.parse(raw),
          throwsA(
            isA<PcRemotePolicyException>().having(
              (e) => e.message,
              'message',
              allOf(contains('协议不支持'), contains('HTTPS'), contains('http://'), contains('二维码')),
            ),
          ),
          reason: raw,
        );
      }
      expect(PcRemotePolicy.tryParse('http://192.168.1.9:9413/r#p=ABCD1234'), isNull);
    });
  });

  group('PcRemotePolicy.parse — rejects unsafe links with actionable copy', () {
    test('rejects public IPv4, non-private ranges and DNS names', () {
      for (final raw in [
        'https://8.8.8.8:9417/r#p=ABCD1234',
        'https://1.1.1.1:9417/r',
        'https://172.32.0.1:9417/r',
        'https://khy.example.com:9417/r#p=ABCD1234',
        'https://localhost:9417/r#p=ABCD1234',
      ]) {
        expect(
          () => PcRemotePolicy.parse(raw),
          throwsA(
            isA<PcRemotePolicyException>().having(
              (e) => e.message,
              'message',
              allOf(contains('非私网'), contains('私网'), contains('二维码')),
            ),
          ),
          reason: raw,
        );
      }
    });

    test('rejects non-/r paths and trailing subpaths', () {
      for (final raw in [
        'https://192.168.1.9:9417/admin',
        'https://192.168.1.9:9417/r/extra',
        'https://192.168.1.9:9417/r/',
        'https://192.168.1.9:9417/',
      ]) {
        expect(
          () => PcRemotePolicy.parse(raw),
          throwsA(
            isA<PcRemotePolicyException>().having(
              (e) => e.message,
              'message',
              contains('路径不是 /r'),
            ),
          ),
          reason: raw,
        );
      }
    });

    test('rejects token query strings and token/extra fragment params', () {
      expect(
        () => PcRemotePolicy.parse('https://192.168.1.9:9417/r?token=leak'),
        throwsA(
          isA<PcRemotePolicyException>().having(
            (e) => e.message,
            'message',
            allOf(contains('查询参数'), contains('token'), contains('URL')),
          ),
        ),
      );
      expect(
        () => PcRemotePolicy.parse('https://192.168.1.9:9417/r#token=leak'),
        throwsA(
          isA<PcRemotePolicyException>().having(
            (e) => e.message,
            'message',
            allOf(contains('片段'), contains('token'), contains('不允许')),
          ),
        ),
      );
      expect(
        () => PcRemotePolicy.parse('https://192.168.1.9:9417/r#p=ABCD1234&token=leak'),
        throwsA(isA<PcRemotePolicyException>()),
      );
    });

    test('rejects missing port, userinfo, IPv6 and malformed codes', () {
      expect(
        () => PcRemotePolicy.parse('https://192.168.1.9/r#p=ABCD1234'),
        throwsA(
          isA<PcRemotePolicyException>().having(
            (e) => e.message,
            'message',
            contains('缺少实际端口'),
          ),
        ),
      );
      expect(
        () => PcRemotePolicy.parse('https://user:pass@192.168.1.9:9417/r'),
        throwsA(isA<PcRemotePolicyException>().having((e) => e.message, 'message', contains('userinfo'))),
      );
      expect(
        () => PcRemotePolicy.parse('https://[fe80::1]:9417/r'),
        throwsA(isA<PcRemotePolicyException>()),
      );
      expect(
        () => PcRemotePolicy.parse('https://192.168.1.9:9417/r#p=AB'),
        throwsA(isA<PcRemotePolicyException>().having((e) => e.message, 'message', contains('配对码格式非法'))),
      );
      expect(
        () => PcRemotePolicy.parse('https://192.168.1.9:9417/r#p=ABCD-EFGH'),
        throwsA(isA<PcRemotePolicyException>()),
      );
    });
  });

  group('PcRemotePolicy origin normalization', () {
    test('drops default ports and normalizes https origins only', () {
      expect(PcRemotePolicy.tryNormalizeOrigin('HTTP://192.168.1.9:80/r#p=ABCD1234'), isNull);
      expect(PcRemotePolicy.tryNormalizeOrigin('http://192.168.1.9:9413/r'), isNull);
      expect(PcRemotePolicy.tryNormalizeOrigin('https://192.168.1.9:443/r'),
          'https://192.168.1.9');
      expect(PcRemotePolicy.tryNormalizeOrigin('https://192.168.1.9:9417/r#p=ABCD1234'),
          'https://192.168.1.9:9417');
      expect(PcRemotePolicy.tryNormalizeOrigin('https://192.168.1.9:9417'), 'https://192.168.1.9:9417');
      expect(PcRemotePolicy.tryNormalizeOrigin('HTTPS://192.168.1.9:9417/r'), 'https://192.168.1.9:9417');
    });

    test('returns null for invalid origins and parse throws with action', () {
      expect(PcRemotePolicy.tryNormalizeOrigin(''), isNull);
      expect(PcRemotePolicy.tryNormalizeOrigin('file:///tmp/x'), isNull);
      expect(PcRemotePolicy.tryNormalizeOrigin('http://user@192.168.1.9:9413'), isNull);
      expect(PcRemotePolicy.tryNormalizeOrigin('https://user@192.168.1.9:9417'), isNull);
      expect(
        () => PcRemotePolicy.parse('https://192.168.1.9:9417/r#p=ABCD1234'),
        returnsNormally,
      );
      expect(
        () => PcRemotePolicy.parse('http://192.168.1.9:80/r#p=ABCD1234'),
        throwsA(isA<PcRemotePolicyException>()),
      );
      final parsed = PcRemotePolicy.parse('https://192.168.1.9:443/r#p=ABCD1234');
      expect(parsed.origin, 'https://192.168.1.9');
      expect(parsed.url, 'https://192.168.1.9:443/r#p=ABCD1234');
    });
  });

  group('PcRemotePolicy.describeRemoteState', () {
    test('offline state names problem, cause and next step', () {
      final text = PcRemotePolicy.describeRemoteState(
        state: PcRemoteStates.offline,
        origin: 'https://192.168.1.9:9417',
        message: '连接超时',
      );
      expect(text, allOf(contains('电脑远控离线'), contains('连接超时'), contains('重试')));
    });

    test('expired/session errors require rescan and mention token clearing', () {
      for (final code in ['SESSION_EXPIRED', 'SESSION_NOT_FOUND', 'UNAUTHORIZED']) {
        final text = PcRemotePolicy.describeRemoteState(
          state: '',
          code: code,
          origin: 'https://192.168.1.9:9417',
        );
        expect(text, allOf(contains('远控会话已失效'), contains(code), contains('重新扫描'), contains('token 已清除')),
            reason: code);
      }
      expect(PcRemotePolicy.isExpiredState('', 'SESSION_EXPIRED'), isTrue);
      expect(PcRemotePolicy.isExpiredState('', 'NOT_FOUND'), isTrue);
      expect(PcRemotePolicy.isExpiredState('expired', ''), isTrue);
      expect(PcRemotePolicy.isExpiredState('', 'UNAUTHORIZED'), isTrue);
      expect(PcRemotePolicy.isExpiredState('active', ''), isFalse);
    });

    test('viewer role downgrade explains read-only limit and fix', () {
      final text = PcRemotePolicy.describeRemoteState(
        state: PcRemoteStates.active,
        role: 'viewer',
        origin: 'https://192.168.1.9:9417',
      );
      expect(text, allOf(contains('viewer'), contains('只读'), contains('operator')));
    });

    test('operator active state confirms capabilities with target', () {
      final text = PcRemotePolicy.describeRemoteState(
        state: PcRemoteStates.active,
        role: 'operator',
        origin: 'https://192.168.1.9:9417',
      );
      expect(text, allOf(contains('operator'), contains('发送消息'), contains('https://192.168.1.9:9417')));
    });

    test('ssl pin mismatch rejects and names both fingerprints', () {
      final text = PcRemotePolicy.describeRemoteState(
        state: PcRemoteStates.error,
        code: PcRemoteErrorCodes.sslPinMismatch,
        pinnedFingerprint: kPcLinkCertSha256,
        observedFingerprint: '00' * 32,
      );
      expect(text, allOf(contains('HTTPS 证书'), contains('pin'), contains('不一致'), contains('拒绝')));
    });
  });
}
