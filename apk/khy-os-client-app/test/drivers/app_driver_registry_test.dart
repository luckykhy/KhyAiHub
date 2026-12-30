import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/config/app_config.dart';
import 'package:khy_os_client/core/drivers/app_driver_registry.dart';
import 'package:khy_os_client/core/drivers/driver.dart';
import 'package:khy_os_client/core/drivers/driver_event.dart';
import 'package:khy_os_client/core/drivers/driver_registry.dart';
import 'package:khy_os_client/core/gateway/khyos_api.dart';
import 'package:khy_os_client/core/toolhost/tool_host_client.dart';
import 'package:khy_os_client/core/tools/tool_engine.dart';

class _FakeKhyOsApi extends KhyOsApi {
  _FakeKhyOsApi(this.events);

  final List<Map<String, dynamic>> events;
  Map<String, Object?>? lastRequest;

  @override
  Stream<Map<String, dynamic>> streamChat({
    required String question,
    required List<Map<String, String>> history,
    String? sessionId,
    String? profileId,
  }) async* {
    lastRequest = <String, Object?>{
      'question': question,
      'history': history,
      'sessionId': sessionId,
      'profileId': profileId,
    };
    yield* Stream<Map<String, dynamic>>.fromIterable(events);
  }
}

void main() {
  // registryFor 是「UI 与判定脚本读同一份 driver 清单」的机制面：
  // 禁用一个 driver，UI 的 driver 组与 registry 的出场名单必须同时变。
  group('AppDriverRegistry', () {
    ToolHostClient host() => ToolEngineHostClient(ToolEngine());

    setUp(() {
      FlutterSecureStorage.setMockInitialValues(<String, String>{});
    });

    test('真实注册表把宿主 KhyOsApi 注入电脑桥', () async {
      final api = _FakeKhyOsApi(const [
        {'type': 'chunk', 'content': '电脑已收到'},
        {'type': 'done', 'content': '电脑已收到'},
      ]);
      final reg = AppDriverRegistry.instance.registryFor(
        const AppConfigData(baseUrl: '', apiKey: '', model: 'm'),
        host(),
        api: api,
      );

      final events = await reg
          .safeSend(
            'pc-bridge',
            const UserTurn(
              sessionId: 'session-1',
              turnId: 'turn-1',
              text: '你好',
            ),
          )
          .toList();

      expect(api.lastRequest?['question'], '你好');
      expect(api.lastRequest?['sessionId'], 'session-1');
      expect(
        events.whereType<DriverDelta>().map((event) => event.text).join(),
        '电脑已收到',
      );
      expect(events.last, isA<DriverFinished>());
      expect(
        events.whereType<DriverFailed>(),
        isEmpty,
        reason: '真实装配不能再走「未接网关」的失败分支',
      );
    });

    test('宿主连接实例变化会重建注册表', () {
      final config = const AppConfigData(baseUrl: '', apiKey: '', model: 'm');
      final firstApi = _FakeKhyOsApi(const []);
      final secondApi = _FakeKhyOsApi(const []);
      final first = AppDriverRegistry.instance.registryFor(
        config,
        host(),
        api: firstApi,
      );
      final same = AppDriverRegistry.instance.registryFor(
        config,
        host(),
        api: firstApi,
      );
      final changed = AppDriverRegistry.instance.registryFor(
        config,
        host(),
        api: secondApi,
      );

      expect(identical(first, same), isTrue);
      expect(identical(first, changed), isFalse);
    });

    test('默认四 driver 全部出场', () {
      final reg = AppDriverRegistry.instance.registryFor(
        const AppConfigData(baseUrl: '', apiKey: '', model: 'm'),
        host(),
      );
      expect(reg.enabledIds.toSet(), {'amoo', 'local', 'pc-bridge', 'script'});
      expect(reg.selectableDrivers.map((d) => d.id).toSet(), {
        'local',
        'pc-bridge',
        'script',
      });
      expect(reg.get('amoo'), isNotNull, reason: '高级原生工具仍需要 Amoo driver 留在册上');
    });

    test('Amoo 不再是聊天目的地，也没有独立状态卡', () {
      final reg = AppDriverRegistry.instance.registryFor(
        const AppConfigData(baseUrl: '', apiKey: '', model: 'm'),
        host(),
      );
      expect(reg.enabledIds, contains('amoo'));
      expect(reg.selectableDrivers.map((d) => d.id), isNot(contains('amoo')));
      expect(AppDriverRegistry.hasStatusCard('amoo'), isFalse);

      // Read through the Driver interface, matching selectableDrivers dispatch.
      final Driver amoo = reg.get('amoo')!;
      expect(amoo.selectableAsDestination, isFalse);
      for (final id in const ['local', 'pc-bridge', 'script']) {
        final Driver driver = reg.get(id)!;
        expect(driver.selectableAsDestination, isTrue, reason: id);
      }
    });

    test('禁用一个只少一个，其余照常', () {
      final reg = AppDriverRegistry.instance.registryFor(
        const AppConfigData(
          baseUrl: '',
          apiKey: '',
          model: 'm',
        ).copyWith(disabledDrivers: const ['amoo']),
        host(),
      );
      expect(reg.enabledIds.contains('amoo'), false);
      expect(reg.enabledIds.toSet(), {'local', 'pc-bridge', 'script'});
      // 在册才能重新启用（禁用不是删除）。
      expect(reg.get('amoo'), isNotNull);
    });

    test('同一禁用位复用缓存；禁用位变化才重建', () {
      final a = AppDriverRegistry.instance.registryFor(
        const AppConfigData(baseUrl: '', apiKey: '', model: 'm'),
        host(),
      );
      final b = AppDriverRegistry.instance.registryFor(
        const AppConfigData(baseUrl: '', apiKey: '', model: 'm'),
        host(),
      );
      expect(identical(a, b), true, reason: '禁用位没变就该复用，重建会丢健康态');
      final c = AppDriverRegistry.instance.registryFor(
        const AppConfigData(
          baseUrl: '',
          apiKey: '',
          model: 'm',
        ).copyWith(disabledDrivers: const ['amoo']),
        host(),
      );
      expect(identical(a, c), false);
      expect(c.enabledIds.contains('amoo'), false);
    });

    test('displayName 有全部四个 driver 的展示名', () {
      expect(AppDriverRegistry.displayName('amoo'), isNotEmpty);
      expect(AppDriverRegistry.displayName('local'), isNotEmpty);
      expect(AppDriverRegistry.displayName('pc-bridge'), isNotEmpty);
      expect(AppDriverRegistry.displayName('script'), isNotEmpty);
    });

    test('registry 实例本身仍是 DriverRegistry（隔离语义不变）', () {
      final reg = AppDriverRegistry.instance.registryFor(
        const AppConfigData(baseUrl: '', apiKey: '', model: 'm'),
        host(),
      );
      expect(reg, isA<DriverRegistry>());
    });
  });
}
