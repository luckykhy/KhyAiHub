import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tools/builtin_tools.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  test('plugin tool lists and invokes through native runtime', () async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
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
    final tool = createBuiltinTools().firstWhere((tool) => tool.name == 'plugin');
    final listed = await tool.execute({'op': 'list'});
    expect(listed.success, true);
    expect(listed.output, contains('com.example.plugin'));
    final invoked = await tool.execute({
      'op': 'invoke',
      'id': 'com.example.plugin',
      'action': 'answer',
      'arguments': {'question': 'life'},
    });
    expect(invoked.success, true);
    expect(invoked.output, contains('42'));
  });

  test('plugin tool rejects incomplete invoke', () async {
    final tool = createBuiltinTools().firstWhere((tool) => tool.name == 'plugin');
    final result = await tool.execute({'op': 'invoke'});
    expect(result.success, false);
    expect(result.output, contains('id'));
  });
}
