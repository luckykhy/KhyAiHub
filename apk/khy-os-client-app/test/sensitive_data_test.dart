// F-12 sensitive data policy + runtime tests.
import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/sensitive_data.dart';

Map<String, dynamic> _copy(Map<String, dynamic> frame) =>
    jsonDecode(jsonEncode(frame)) as Map<String, dynamic>;

typedef _Handler = Map<String, dynamic>? Function(Map<String, dynamic> args);

class _Harness {
  _Harness({Map<String, bool>? initialToggles})
      : store = InMemorySensitiveDataToggleStore(initial: initialToggles) {
    runtime = SensitiveDataRuntime(
      invoker: (method, args) async {
        invocations.add(<String, dynamic>{
          'method': method,
          'args': _copy(args),
        });
        final handler = handlers[method];
        if (handler == null) return null;
        final reply = handler(_copy(args));
        return reply == null ? null : _copy(reply);
      },
      sender: (frame) {
        sent.add(_copy(frame));
        return sendOk;
      },
      store: store,
      nowMs: () => nowMs,
    );
  }

  final InMemorySensitiveDataToggleStore store;
  late final SensitiveDataRuntime runtime;
  final Map<String, _Handler> handlers = <String, _Handler>{};
  final List<Map<String, dynamic>> invocations = <Map<String, dynamic>>[];
  final List<Map<String, dynamic>> sent = <Map<String, dynamic>>[];
  bool sendOk = true;
  int nowMs = 1700000000000;

  List<Map<String, dynamic>> get results =>
      sent.where((f) => f['type'] == DeviceLinkFrames.dataResult).toList();
  List<Map<String, dynamic>> get states =>
      sent.where((f) => f['type'] == DeviceLinkFrames.dataState).toList();

  List<String> get invokedMethods =>
      invocations.map((i) => i['method'] as String).toList();

  Map<String, dynamic>? argsOfLast(String method) {
    for (final item in invocations.reversed) {
      if (item['method'] == method) {
        return item['args'] as Map<String, dynamic>;
      }
    }
    return null;
  }
}

Map<String, dynamic> _queryFrame({
  String queryId = 'q-1',
  String kind = 'sms',
  Object? limit,
  Object? sinceMs,
  Object? search,
  Object? package,
  String? msgId,
}) =>
    <String, dynamic>{
      'type': DeviceLinkFrames.dataQuery,
      'query_id': queryId,
      'kind': kind,
      if (limit != null) 'limit': limit,
      if (sinceMs != null) 'since_ms': sinceMs,
      if (search != null) 'search': search,
      if (package != null) 'package': package,
      if (msgId != null) 'msg_id': msgId,
    };

void main() {
  group('policy validation', () {
    test('supported kinds and permission names mirror the contract', () {
      expect(SensitiveDataKinds.all, <String>[
        'sms',
        'contacts',
        'calls',
        'calendar',
      ]);
      expect(SensitiveDataPolicy.isSupportedKind('SMS'), isTrue);
      expect(SensitiveDataPolicy.isSupportedKind('camera'), isFalse);
      expect(SensitiveDataPolicy.permissionFor('sms'),
          'android.permission.READ_SMS');
      expect(SensitiveDataPolicy.permissionFor('contacts'),
          'android.permission.READ_CONTACTS');
      expect(SensitiveDataPolicy.permissionFor('calls'),
          'android.permission.READ_CALL_LOG');
      expect(SensitiveDataPolicy.permissionFor('calendar'),
          'android.permission.READ_CALENDAR');
      expect(SensitiveDataPolicy.defaultEnabled, isFalse);
      expect(SensitiveDataPolicy.defaultLimit, 50);
      expect(SensitiveDataPolicy.maxLimit, 200);
    });

    test('limit defaults to 50, accepts 1..200, rejects bad values', () {
      final base = SensitiveDataPolicy.validateQuery(_queryFrame());
      expect(base.ok, isTrue);
      expect(base.query!.limit, 50);
      expect(
        SensitiveDataPolicy.validateQuery(_queryFrame(limit: 1)).query!.limit,
        1,
      );
      expect(
        SensitiveDataPolicy.validateQuery(_queryFrame(limit: 200)).query!.limit,
        200,
      );
      expect(
        SensitiveDataPolicy.validateQuery(_queryFrame(limit: '12')).query!.limit,
        12,
      );
      for (final bad in <Object>[0, 201, -1, 1.5, 'abc']) {
        final result = SensitiveDataPolicy.validateQuery(_queryFrame(limit: bad));
        expect(result.ok, isFalse, reason: 'limit=$bad should fail');
        expect(result.code, SensitiveDataErrorCodes.validationError);
        expect(result.reason, 'limit_out_of_range');
        expect(result.message, contains('1..200'));
        expect(result.message, contains('重试'));
      }
      final unsupported =
          SensitiveDataPolicy.validateQuery(_queryFrame(kind: 'camera'));
      expect(unsupported.ok, isFalse);
      expect(unsupported.code, SensitiveDataErrorCodes.dataKindUnsupported);
      expect(unsupported.message, contains('仅支持 sms/contacts/calls/calendar'));
    });

    test('query_id required on data:query and length capped', () {
      final missing = SensitiveDataPolicy.validateQuery(
        _queryFrame(queryId: ''),
        requireQueryId: true,
      );
      expect(missing.ok, isFalse);
      expect(missing.reason, 'query_id_required');
      expect(missing.message, contains('query_id'));
      final tooLong = SensitiveDataPolicy.validateQuery(
        _queryFrame(queryId: 'q' * 129),
        requireQueryId: true,
      );
      expect(tooLong.ok, isFalse);
      expect(tooLong.reason, 'query_id_invalid');
    });

    test('since_ms must be a non-negative integer', () {
      final ok = SensitiveDataPolicy.validateQuery(
        _queryFrame(sinceMs: 1700000000000),
      );
      expect(ok.ok, isTrue);
      expect(ok.query!.sinceMs, 1700000000000);
      for (final bad in <Object>[-1, 1.5, 'yesterday']) {
        final result =
            SensitiveDataPolicy.validateQuery(_queryFrame(sinceMs: bad));
        expect(result.ok, isFalse, reason: 'since_ms=$bad should fail');
        expect(result.reason, 'since_ms_invalid');
        expect(result.message, contains('since_ms'));
      }
    });

    test('search and package are length/format validated with whitelist', () {
      final tooLong = SensitiveDataPolicy.validateQuery(
        _queryFrame(search: 'a' * 101),
      );
      expect(tooLong.ok, isFalse);
      expect(tooLong.reason, 'search_too_long');
      expect(tooLong.message, contains('100'));
      expect(
        SensitiveDataPolicy.validateQuery(_queryFrame(search: 'a' * 100)).ok,
        isTrue,
      );
      final nul = SensitiveDataPolicy.validateQuery(_queryFrame(search: 'a\u0000b'));
      expect(nul.ok, isFalse);
      expect(nul.reason, 'search_invalid');

      final badPackage =
          SensitiveDataPolicy.validateQuery(_queryFrame(package: 'com.bad pkg'));
      expect(badPackage.ok, isFalse);
      expect(badPackage.reason, 'package_invalid');
      final notAllowed = SensitiveDataPolicy.validateQuery(
        _queryFrame(package: 'com.evil.app'),
        allowedPackages: const <String>['com.example.chat'],
      );
      expect(notAllowed.ok, isFalse);
      expect(notAllowed.reason, 'package_not_allowed');
      final allowed = SensitiveDataPolicy.validateQuery(
        _queryFrame(package: 'com.example.chat'),
        allowedPackages: const <String>['com.example.chat'],
      );
      expect(allowed.ok, isTrue);
      expect(allowed.query!.package, 'com.example.chat');
    });

    test('clear requires strict boolean confirm', () {
      expect(SensitiveDataPolicy.validateClear('sms', true).ok, isTrue);
      for (final bad in <Object?>[null, false, 'true', 1]) {
        final result = SensitiveDataPolicy.validateClear('sms', bad);
        expect(result.ok, isFalse, reason: 'confirm=$bad must fail');
        expect(result.code, SensitiveDataErrorCodes.validationError);
        expect(result.reason, 'confirm_required');
        expect(result.message, contains('不会删除系统短信'));
      }
      final badKind = SensitiveDataPolicy.validateClear('camera', true);
      expect(badKind.ok, isFalse);
      expect(badKind.code, SensitiveDataErrorCodes.dataKindUnsupported);
    });
  });

  group('redaction/mask', () {
    test('masks verification codes and bank cards, flags sensitive', () {
      final otp = SensitiveDataPolicy.redactSmsBody(
        '您的验证码是 123456，5 分钟内有效',
        '10690000',
      );
      expect(otp.sensitive, isTrue);
      expect(otp.redacted, isTrue);
      expect(otp.text, '您的验证码是 ******，5 分钟内有效');
      expect(otp.reasons, contains('verification_code'));

      final bank = SensitiveDataPolicy.redactSmsBody(
        '工商银行提醒：卡号 6222021234567890123 消费 100.00 元',
        '95588',
      );
      expect(bank.sensitive, isTrue);
      expect(bank.redacted, isTrue);
      expect(bank.text.contains('6222021234567890123'), isFalse);
      expect(bank.text, contains('0123'));
      expect(bank.reasons, contains('bank_card'));

      final addressOnly = SensitiveDataPolicy.redactSmsBody(
        '卡号 6222021234567890123 已处理',
        'Bank',
      );
      expect(addressOnly.sensitive, isTrue);
      expect(addressOnly.text.contains('6222021234567890123'), isFalse);

      final flaggedOnly =
          SensitiveDataPolicy.redactText('您的验证码已发送');
      expect(flaggedOnly.sensitive, isTrue);
      expect(flaggedOnly.redacted, isFalse);
      expect(flaggedOnly.text, '您的验证码已发送');

      final plain = SensitiveDataPolicy.redactText('今晚八点一起吃饭', address: '13800138000');
      expect(plain.sensitive, isFalse);
      expect(plain.redacted, isFalse);
      expect(plain.text, '今晚八点一起吃饭');
    });

    test('redaction is idempotent and redactItem updates sms fields', () {
      final once =
          SensitiveDataPolicy.redactSmsBody('验证码 987654，请勿泄露', '');
      final twice = SensitiveDataPolicy.redactSmsBody(once.text, '');
      expect(twice.text, once.text);
      expect(twice.sensitive, isTrue);

      final item = SensitiveDataPolicy.redactItem('sms', <String, dynamic>{
        'id': 1,
        'address': '1069',
        'body': '验证码 123456',
      });
      expect(item['body'], '验证码 ******');
      expect(item['sensitive'], isTrue);
      expect(item['redacted'], isTrue);
      expect(item['redaction_reasons'], contains('verification_code'));
    });
  });

  group('per-kind toggles default off', () {
    test('defaults off and persists through injected store', () async {
      final store = InMemorySensitiveDataToggleStore();
      final runtime = SensitiveDataRuntime(store: store);
      await runtime.loadToggles();
      for (final kind in SensitiveDataKinds.all) {
        expect(runtime.isKindEnabled(kind), isFalse);
      }
      expect(await runtime.setKindEnabled('sms', true), isTrue);
      expect(runtime.isKindEnabled('sms'), isTrue);
      expect(store.snapshot()['sms'], isTrue);
      expect(await runtime.setKindEnabled('camera', true), isFalse);
      expect(runtime.isKindEnabled('camera'), isFalse);

      final seeded = InMemorySensitiveDataToggleStore(
        initial: <String, bool>{'contacts': true},
      );
      final runtime2 = SensitiveDataRuntime(store: seeded);
      await runtime2.loadToggles();
      expect(runtime2.isKindEnabled('contacts'), isTrue);
      expect(runtime2.isKindEnabled('sms'), isFalse);
    });

    test('native store reads state and writes setEnabled through invoker', () async {
      final calls = <Map<String, dynamic>>[];
      final store = NativeSensitiveDataToggleStore(
        invoker: (method, args) async {
          calls.add(<String, dynamic>{'method': method, 'args': args});
          if (method == 'sensitiveDataState') {
            return <String, dynamic>{
              'ok': true,
              'kinds': <String, dynamic>{
                'sms': <String, dynamic>{'enabled': true},
                'contacts': <String, dynamic>{'enabled': false},
              },
            };
          }
          if (method == 'sensitiveDataSetEnabled') {
            return <String, dynamic>{'ok': true};
          }
          return null;
        },
      );
      final loaded = await store.load();
      expect(loaded['sms'], isTrue);
      expect(loaded['contacts'], isFalse);
      expect(loaded['calendar'], isNull);
      await store.setEnabled('calls', true);
      expect(calls.last['method'], 'sensitiveDataSetEnabled');
      expect(calls.last['args'], <String, dynamic>{
        'kind': 'calls',
        'enabled': true,
      });
    });
  });

  group('runtime frame handling', () {
    test('default off rejects data:query without invoking native', () async {
      final h = _Harness();
      await h.runtime.handleFrame(_queryFrame(queryId: 'q-off'));

      expect(h.invocations, isEmpty);
      expect(h.results, hasLength(1));
      final result = h.results.single;
      expect(result['query_id'], 'q-off');
      expect(result['kind'], 'sms');
      expect(result['items'], isEmpty);
      expect(result['total'], 0);
      expect(result['code'], SensitiveDataErrorCodes.forbidden);
      expect(result['message'], contains('未开启'));
    });

    test('enabled data:query invokes native, redacts and replies data:result',
        () async {
      final h = _Harness(initialToggles: <String, bool>{'sms': true});
      await h.runtime.loadToggles();
      h.handlers['sensitiveDataQuery'] = (args) => <String, dynamic>{
            'ok': true,
            'kind': 'sms',
            'items': <Map<String, dynamic>>[
              <String, dynamic>{
                'id': 7,
                'address': '95588',
                'body': '验证码 123456',
                'date': 1700000000000,
              },
            ],
            'total': 3,
            'truncated': true,
            'permission': 'granted',
            'permission_granted': true,
          };

      await h.runtime.handleFrame(_queryFrame(
        queryId: 'q-sms',
        kind: 'sms',
        limit: 5,
        sinceMs: 1700000000000,
        search: '验证',
        msgId: 'm-query-1',
      ));

      expect(h.invokedMethods, contains('sensitiveDataQuery'));
      final args = h.argsOfLast('sensitiveDataQuery')!;
      expect(args['kind'], 'sms');
      expect(args['limit'], 5);
      expect(args['since_ms'], 1700000000000);
      expect(args['search'], '验证');

      expect(h.results, hasLength(1));
      final result = h.results.single;
      expect(result['type'], DeviceLinkFrames.dataResult);
      expect(result['query_id'], 'q-sms');
      expect(result['kind'], 'sms');
      expect(result['total'], 3);
      expect(result['truncated'], isTrue);
      expect(result['permission'], 'granted');
      expect(result['reply_to'], 'm-query-1');
      final items = result['items'] as List<dynamic>;
      expect(items, hasLength(1));
      final item = items.single as Map<String, dynamic>;
      expect(item['body'], '验证码 ******');
      expect(item['sensitive'], isTrue);
      expect(item['redacted'], isTrue);
    });

    test('invalid limit is rejected before invoking native', () async {
      final h = _Harness(initialToggles: <String, bool>{'sms': true});
      await h.runtime.loadToggles();
      await h.runtime.handleFrame(_queryFrame(limit: 0));

      expect(h.invocations, isEmpty);
      final result = h.results.single;
      expect(result['code'], SensitiveDataErrorCodes.validationError);
      expect(result['message'], contains('1..200'));
      expect(result['items'], isEmpty);
    });

    test('permission denied from native becomes error data:result', () async {
      final h = _Harness(initialToggles: <String, bool>{'calls': true});
      await h.runtime.loadToggles();
      h.handlers['sensitiveDataQuery'] = (args) => <String, dynamic>{
            'ok': false,
            'code': SensitiveDataErrorCodes.dataPermissionDenied,
            'reason': 'permission_denied',
            'message': '读取通话记录失败：未授予 android.permission.READ_CALL_LOG 权限'
                '（permission_denied）；请在手机权限中心点击「授权」或到系统设置开启该权限后重试',
            'permission': 'denied',
            'permission_granted': false,
            'items': <dynamic>[],
            'total': 0,
          };

      await h.runtime.handleFrame(
        _queryFrame(queryId: 'q-calls', kind: 'calls'),
      );

      final result = h.results.single;
      expect(result['query_id'], 'q-calls');
      expect(result['kind'], 'calls');
      expect(result['code'], SensitiveDataErrorCodes.dataPermissionDenied);
      expect(result['permission'], 'denied');
      expect(result['items'], isEmpty);
      expect(result['message'], contains('READ_CALL_LOG'));
    });

    test('native unavailable becomes INTERNAL error', () async {
      final h = _Harness(initialToggles: <String, bool>{'calendar': true});
      await h.runtime.loadToggles();
      await h.runtime.handleFrame(
        _queryFrame(queryId: 'q-cal', kind: 'calendar'),
      );
      expect(h.results.single['code'], SensitiveDataErrorCodes.internal);
      expect(h.results.single['message'], contains('native_unavailable'));
    });

    test('data:clear requires confirm and emits state on success', () async {
      final h = _Harness(initialToggles: <String, bool>{'sms': true});
      await h.runtime.loadToggles();

      await h.runtime.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.dataClear,
        'kind': 'sms',
        'msg_id': 'm-clear-denied',
      });
      expect(h.invokedMethods, isNot(contains('sensitiveDataClear')));
      final rejected = h.states.single;
      expect(rejected['kind'], 'sms');
      expect(rejected['ok'], isFalse);
      expect(rejected['code'], SensitiveDataErrorCodes.validationError);
      expect(rejected['reason'], 'confirm_required');

      h.handlers['sensitiveDataClear'] = (args) => <String, dynamic>{
            'ok': true,
            'kind': 'sms',
            'permission': 'granted',
            'permission_granted': true,
            'enabled': true,
            'item_count': 0,
            'cleared_count': 3,
            'message': '已清除短信本机缓存：仅清理 App 本地缓存/镜像（3 项），'
                '未删除系统短信/联系人/通话记录/日历',
          };
      await h.runtime.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.dataClear,
        'kind': 'sms',
        'confirm': true,
        'msg_id': 'm-clear-1',
      });

      final args = h.argsOfLast('sensitiveDataClear')!;
      expect(args['kind'], 'sms');
      expect(args['confirm'], isTrue);
      final state = h.states.last;
      expect(state['type'], DeviceLinkFrames.dataState);
      expect(state['kind'], 'sms');
      expect(state['permission'], 'granted');
      expect(state['enabled'], isTrue);
      expect(state['item_count'], 0);
      expect(state['ok'], isTrue);
      expect(state['cleared_count'], 3);
      expect(state['reply_to'], 'm-clear-1');
    });

    test('data:clear native failure emits DATA_CLEAR_FAILED state', () async {
      final h = _Harness(initialToggles: <String, bool>{'sms': true});
      await h.runtime.loadToggles();
      await h.runtime.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.dataClear,
        'kind': 'sms',
        'confirm': true,
      });
      final state = h.states.single;
      expect(state['ok'], isFalse);
      expect(state['code'], SensitiveDataErrorCodes.dataClearFailed);
      expect(state['permission'], isNot(isEmpty));
    });

    test('data:state request for one kind replies with permission/enabled', () async {
      final h = _Harness(initialToggles: <String, bool>{'sms': true});
      await h.runtime.loadToggles();
      h.handlers['sensitiveDataState'] = (args) => <String, dynamic>{
            'ok': true,
            'kind': 'sms',
            'permission': 'granted',
            'permission_granted': true,
            'enabled': true,
            'item_count': 2,
            'message': '已开启：可读取短信',
          };
      await h.runtime.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.dataState,
        'kind': 'sms',
        'msg_id': 'm-state-1',
      });
      expect(h.argsOfLast('sensitiveDataState'), <String, dynamic>{
        'kind': 'sms',
      });
      final state = h.states.single;
      expect(state['type'], DeviceLinkFrames.dataState);
      expect(state['kind'], 'sms');
      expect(state['permission'], 'granted');
      expect(state['permission_granted'], isTrue);
      expect(state['enabled'], isTrue);
      expect(state['item_count'], 2);
      expect(state['reply_to'], 'm-state-1');
    });

    test('data:state request without kind replies one state per kind', () async {
      final h = _Harness(initialToggles: <String, bool>{'sms': true});
      await h.runtime.loadToggles();
      h.handlers['sensitiveDataState'] = (args) => <String, dynamic>{
            'ok': true,
            'kinds': <String, dynamic>{
              'sms': <String, dynamic>{
                'permission': 'granted',
                'permission_granted': true,
                'enabled': false,
                'item_count': 1,
              },
              'contacts': <String, dynamic>{
                'permission': 'denied',
                'permission_granted': false,
                'enabled': false,
              },
              'calls': <String, dynamic>{
                'permission': 'denied',
                'permission_granted': false,
                'enabled': false,
              },
              'calendar': <String, dynamic>{
                'permission': 'granted',
                'permission_granted': true,
                'enabled': false,
              },
            },
          };
      await h.runtime.handleFrame(<String, dynamic>{
        'type': DeviceLinkFrames.dataState,
        'msg_id': 'm-state-all',
      });
      expect(h.states, hasLength(4));
      expect(h.states.map((s) => s['kind']).toSet(), <String>{
        'sms',
        'contacts',
        'calls',
        'calendar',
      });
      for (final state in h.states) {
        expect(state['permission'], isNotEmpty);
        expect(state['reply_to'], 'm-state-all');
        expect(state['type'], DeviceLinkFrames.dataState);
      }
      final sms = h.states.firstWhere((s) => s['kind'] == 'sms');
      expect(sms['enabled'], isTrue, reason: 'local toggle sms=true wins');
    });

    test('attached dataEvents stream dispatches frames', () async {
      final controller = StreamController<Map<String, dynamic>>.broadcast();
      addTearDown(controller.close);
      final h = _Harness(initialToggles: <String, bool>{'sms': true});
      await h.runtime.loadToggles();
      h.runtime.attach(controller.stream);
      h.handlers['sensitiveDataQuery'] = (args) => <String, dynamic>{
            'ok': true,
            'kind': 'sms',
            'items': <dynamic>[],
            'total': 0,
            'truncated': false,
            'permission': 'granted',
          };
      controller.add(_queryFrame(queryId: 'q-stream', kind: 'sms'));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(h.results, hasLength(1));
      expect(h.results.single['query_id'], 'q-stream');
      await h.runtime.disposeForTest();
    });
  });

  group('local UI API', () {
    test('loadStates merges native permission with local toggles', () async {
      final h = _Harness(initialToggles: <String, bool>{'sms': true});
      h.handlers['sensitiveDataState'] = (args) => <String, dynamic>{
            'ok': true,
            'kinds': <String, dynamic>{
              'sms': <String, dynamic>{
                'permission': 'granted',
                'permission_granted': true,
                'enabled': false,
                'item_count': 4,
              },
              'contacts': <String, dynamic>{
                'permission': 'denied',
                'permission_granted': false,
                'enabled': false,
              },
            },
          };
      final states = await h.runtime.loadStates();
      expect(states['sms']!.permissionGranted, isTrue);
      expect(states['sms']!.permissionLabel, '已授予');
      expect(states['sms']!.enabled, isTrue);
      expect(states['sms']!.itemCount, 4);
      expect(states['contacts']!.permissionGranted, isFalse);
      expect(states['contacts']!.permissionLabel, '未授予');
      expect(states['calls']!.permission, 'unknown');
      expect(states['calls']!.enabled, isFalse);
    });

    test('loadStates fails soft when native channel returns null', () async {
      final h = _Harness();
      final states = await h.runtime.loadStates();
      expect(states.keys.toSet(), SensitiveDataKinds.all.toSet());
      for (final state in states.values) {
        expect(state.permission, 'unknown');
        expect(state.enabled, isFalse);
        expect(state.permissionGranted, isFalse);
      }
    });

    test('requestPermission invokes native method and returns message', () async {
      final h = _Harness();
      h.handlers['sensitiveDataRequestPermission'] = (args) => <String, dynamic>{
            'ok': true,
            'kind': 'sms',
            'permission': 'denied',
            'requested': true,
            'message': '已发起 android.permission.READ_SMS 系统权限请求：请在系统弹窗中允许后返回权限中心重试',
          };
      final reply = await h.runtime.requestPermission('sms');
      expect(h.argsOfLast('sensitiveDataRequestPermission'),
          <String, dynamic>{'kind': 'sms'});
      expect(reply['ok'], isTrue);
      expect(reply['requested'], isTrue);
      expect(reply['message'], contains('READ_SMS'));
    });

    test('clearLocal and clearAllCache require confirm and call native', () async {
      final h = _Harness(initialToggles: <String, bool>{'sms': true});
      await h.runtime.loadToggles();
      final denied = await h.runtime.clearLocal('sms');
      expect(denied.ok, isFalse);
      expect(denied.code, SensitiveDataErrorCodes.validationError);
      expect(h.invokedMethods, isNot(contains('sensitiveDataClear')));

      h.handlers['sensitiveDataClear'] = (args) => <String, dynamic>{
            'ok': true,
            'kind': args['kind'],
            'permission': 'granted',
            'permission_granted': true,
            'enabled': true,
            'cleared_count': 2,
            'message': '已清除本机缓存（2 项）',
          };
      final one = await h.runtime.clearLocal('sms', confirm: true);
      expect(one.ok, isTrue);
      expect(one.cleared, 2);
      expect(one.state!.itemCount, 0);

      final summary = await h.runtime.clearAllCache(confirm: true);
      expect(summary.ok, isTrue);
      expect(summary.cleared, 8);
      expect(h.invocations.where((i) => i['method'] == 'sensitiveDataClear').length,
          5);

      final summaryDenied = await h.runtime.clearAllCache();
      expect(summaryDenied.ok, isFalse);
      expect(summaryDenied.message, contains('confirm=true'));
    });
  });
}
