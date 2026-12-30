import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/market/plugin_runtime_service.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('production QuickJS loader installs and invokes a plugin', (tester) async {
    final root = await getApplicationSupportDirectory();
    final pluginDir = Directory(p.join(root.path, 'plugins', 'com.example.runtime_test'));
    await pluginDir.create(recursive: true);
    await File(p.join(pluginDir.path, 'plugin.json')).writeAsString('''
{
  "id": "com.example.runtime_test",
  "name": "Runtime Test",
  "version": "1.0.0",
  "description": "integration test",
  "entry": "index.js",
  "permissions": ["log", "ui.toast"]
}
''');
    await File(p.join(pluginDir.path, 'index.js')).writeAsString('''
globalThis.khyPlugin = {
  invoke: function (action, args) {
    if (action === 'add') return { sum: args.a + args.b };
    if (action === 'toast') {
      ui.toast('plugin runtime ok');
      return { shown: true };
    }
    return { echo: args };
  }
};
''');

    const runtime = PluginRuntimeService();
    final installed = await runtime.install(pluginDir.path);
    expect(installed.ok, true, reason: installed.error);
    final added = await runtime.invoke(
      id: 'com.example.runtime_test',
      action: 'add',
      arguments: {'a': 20, 'b': 22},
    );
    expect(added.ok, true, reason: added.error);
    expect(added.value, contains('42'));
    final toast = await runtime.invoke(id: 'com.example.runtime_test', action: 'toast');
    expect(toast.ok, true, reason: toast.error);
    final unloaded = await runtime.unload('com.example.runtime_test');
    expect(unloaded.ok, true);
  });
}
