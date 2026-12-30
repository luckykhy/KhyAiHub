import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/market/plugin_runtime_service.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  test('plugin tool runtime lists and invokes installed plugins', () async {
    MethodCall? seen;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
      seen = call;
      if (call.method == 'pluginList') {
        return <String, dynamic>{
          'ok': true,
          'plugins': <Map<String, dynamic>>[
            <String, dynamic>{'id': 'com.example.plugin', 'name': 'Example'},
          ],
        };
      }
      return <String, dynamic>{'ok': true, 'value': '{"answer":42}'};
    });
    const runtime = PluginRuntimeService();
    final plugins = await runtime.list();
    expect(plugins.single['id'], 'com.example.plugin');
    final result = await runtime.invoke(id: 'com.example.plugin', action: 'answer');
    expect(result.ok, true);
    expect(result.value, '{"answer":42}');
    expect(seen?.method, 'pluginInvoke');
    expect(seen?.arguments['id'], 'com.example.plugin');
  });
}
