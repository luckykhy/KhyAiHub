import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/projects/project_preview.dart';
import 'package:khy_os_client/core/projects/project_scope.dart';
import 'package:khy_os_client/core/projects/project_store.dart';
import 'package:khy_os_client/core/projects/project_tools.dart';
import 'package:khy_os_client/core/tools/tool_engine.dart';
import 'package:path/path.dart' as p;

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory tmp;
  late ProjectStore store;
  late List<ToolDef> tools;

  ToolDef tool(String name) => tools.firstWhere((t) => t.name == name);

  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('khy_project_tools_test_');
    var seq = 0;
    store = ProjectStore(
      projectsRoot: Directory(p.join(tmp.path, 'projects')),
      stateRoot: Directory(p.join(tmp.path, 'state')),
      idGenerator: () => 'p${seq++}',
    );
    tools = createProjectTools(store: store);
    ProjectScope.resetForTest();
  });

  tearDown(() async {
    ProjectScope.resetForTest();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel(ProjectPreview.channelName), null);
    if (tmp.existsSync()) await tmp.delete(recursive: true);
  });

  test('project tools refuse when no project is active', () async {
    final r = await tool('project_read_file').execute({'path': 'index.html'});
    expect(r.success, isFalse);
    expect(r.output, contains('请先打开一个项目'));
  });

  test('create, read, apply edits, snapshot, restore through tool API', () async {
    final created = await tool('project_create').execute({'name': 'demo'});
    expect(created.success, isTrue);
    final id = created.metadata!['project_id'] as String;
    expect(ProjectScope.current?.id, id);

    final files = await tool('project_list_files').execute({});
    expect(files.success, isTrue);
    expect(files.output, contains('index.html'));

    final read = await tool('project_read_file').execute({'path': 'index.html'});
    expect(read.success, isTrue);
    final hash = read.metadata!['sha256'] as String;

    final edited = await tool('project_apply_edits').execute({
      'summary': 'change heading',
      'files': {'index.html': '<h1>changed</h1>'},
      'base': {'index.html': hash},
    });
    expect(edited.success, isTrue);
    expect(edited.metadata!['changed'], ['index.html']);
    final snapId = edited.metadata!['snapshot_id'] as String;

    final restored = await tool('project_restore_snapshot').execute({
      'snapshot_id': snapId,
    });
    expect(restored.success, isTrue);
    final after = await tool('project_read_file').execute({'path': 'index.html'});
    expect(after.output, contains('demo'));

    final listed = await tool('project_list').execute({});
    expect(listed.success, isTrue);
    expect(listed.output, contains('demo'));
    expect((await tool('project_list_snapshots').execute({})).success, isTrue);
  });

  test('apply edits rejects invalid base and writes nothing', () async {
    await tool('project_create').execute({'name': 'base'});
    final r = await tool('project_apply_edits').execute({
      'summary': 'stale',
      'files': {'index.html': '<h1>x</h1>', 'new.js': 'x'},
      'base': {'index.html': 'deadbeef', 'new.js': null},
    });
    expect(r.success, isFalse);
    expect(r.output, contains('文件已变化'));
    final files = await tool('project_list_files').execute({});
    expect(files.output, isNot(contains('new.js')));
  });

  test('preview tool invokes the native preview channel with active project', () async {
    final calls = <MethodCall>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel(ProjectPreview.channelName), (call) async {
      calls.add(call);
      return true;
    });
    final created = await tool('project_create').execute({'name': 'preview'});
    expect(created.success, isTrue);
    final r = await tool('project_preview_start').execute({'allow_network': false});
    expect(r.success, isTrue);
    expect(calls.single.method, 'open');
    final args = (calls.single.arguments as Map).cast<String, Object?>();
    expect(args['entry'], 'index.html');
    expect(args['allowNetwork'], isFalse);
    expect((args['rootPath'] as String).endsWith('p0'), isTrue);
  });
}
