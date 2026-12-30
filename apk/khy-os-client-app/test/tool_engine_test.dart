import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tools/tool_engine.dart';

void main() {
  // ─── Helpers ───────────────────────────────────────────────────────

  ToolDef makeTool({
    String name = 'test_tool',
    String output = 'ok',
    bool success = true,
    PermissionLevel permission = PermissionLevel.auto,
    void Function()? onExecute,
  }) {
    return ToolDef(
      name: name,
      description: 'A test tool',
      inputSchema: {'type': 'object', 'properties': {}},
      permission: permission,
      execute: (args) async {
        onExecute?.call();
        return ToolResult(success: success, output: output);
      },
    );
  }

  // ─── ToolResult ────────────────────────────────────────────────────

  group('ToolResult', () {
    test('ok factory', () {
      final r = ToolResult.ok('done');
      expect(r.success, true);
      expect(r.output, 'done');
      expect(r.metadata, isNull);
    });

    test('fail factory', () {
      final r = ToolResult.fail('bad');
      expect(r.success, false);
      expect(r.output, 'bad');
      expect(r.metadata, isNull);
    });

    test('jsonOutput includes metadata when present', () {
      final r = ToolResult.ok('done', metadata: {'key': 'val'});
      expect(r.jsonOutput, contains('"key"'));
      expect(r.jsonOutput, contains('"val"'));
    });

    test('jsonOutput excludes metadata when null', () {
      final r = ToolResult.ok('done');
      expect(r.jsonOutput, isNot(contains('metadata')));
    });
  });

  // ─── ToolDef ───────────────────────────────────────────────────────

  group('ToolDef', () {
    test('toFunctionSchema produces OpenAI format', () {
      final tool = ToolDef(
        name: 'calc',
        description: 'Calculate',
        inputSchema: {
          'type': 'object',
          'properties': {
            'expr': {'type': 'string'},
          },
        },
        execute: (_) async => ToolResult.ok('1'),
      );

      final schema = tool.toFunctionSchema();
      expect(schema['type'], 'function');
      expect(schema['function']['name'], 'calc');
      expect(schema['function']['description'], 'Calculate');
      expect(schema['function']['parameters'], isA<Map>());
    });
  });

  // ─── ToolEngine ────────────────────────────────────────────────────

  group('ToolEngine', () {
    late ToolEngine engine;

    setUp(() {
      engine = ToolEngine();
    });

    test('register + getTool', () {
      final tool = makeTool(name: 'foo');
      engine.register(tool);
      expect(engine.getTool('foo'), isNotNull);
      expect(engine.getTool('bar'), isNull);
    });

    test('register overwrites by name', () {
      engine.register(makeTool(name: 'foo', output: 'first'));
      engine.register(makeTool(name: 'foo', output: 'second'));
      expect(engine.allTools.length, 1);
    });

    test('registerAll adds multiple tools', () {
      engine.registerAll([makeTool(name: 'a'), makeTool(name: 'b')]);
      expect(engine.allTools.length, 2);
    });

    test('execute unknown tool returns fail', () async {
      final r = await engine.execute('nonexistent', {});
      expect(r.success, false);
      // The name must appear — that is the part the model needs to correct itself.
      expect(r.output, contains('nonexistent'));
      // Wording changed deliberately: the old message was the English
      // "Tool not found: X", which told a model that invented a tool name
      // nothing about what DOES exist. It now lists the registered names.
      // The failure semantics are unchanged; only the text is.
      expect(r.output, contains('不存在'));
      expect(r.output, contains('请从这些名字里选一个'));
    });

    test('execute happy path', () async {
      engine.register(makeTool(name: 'calc', output: '42'));
      final r = await engine.execute('calc', {'expr': '6*7'});
      expect(r.success, true);
      expect(r.output, '42');
    });

    test('execute tool that throws returns fail', () async {
      engine.register(
        ToolDef(
          name: 'boom',
          description: 'throws',
          inputSchema: {},
          execute: (_) async => throw Exception('kaboom'),
        ),
      );
      final r = await engine.execute('boom', {});
      expect(r.success, false);
      expect(r.output, contains('kaboom'));
    });

    // ── Permissions ──

    test('default permission is auto', () {
      engine.register(makeTool(name: 'x'));
      expect(engine.getPermission('x'), PermissionLevel.auto);
    });

    test('deny blocks execution', () async {
      engine.register(makeTool(name: 'dangerous'));
      engine.setPermission('dangerous', PermissionLevel.deny);
      expect(engine.canExecute('dangerous'), false);

      final r = await engine.execute('dangerous', {});
      expect(r.success, false);
      expect(r.output, contains('denied'));
    });

    test('ask does NOT block execution (not enforced)', () async {
      engine.register(makeTool(name: 'careful'));
      engine.setPermission('careful', PermissionLevel.ask);
      expect(engine.canExecute('careful'), true); // ask != deny

      final r = await engine.execute('careful', {});
      expect(r.success, true);
    });

    test('canExecute unknown tool returns true', () {
      expect(engine.canExecute('never-registered'), true);
    });

    // ── Hooks ──

    test('before hook receives null result', () async {
      String? hookTool;
      Map<String, dynamic>? hookArgs;
      ToolResult? hookResult;

      engine.addBeforeHook((name, args, result) async {
        hookTool = name;
        hookArgs = args;
        hookResult = result;
      });

      engine.register(makeTool(name: 'hooked'));
      await engine.execute('hooked', {'a': 1});

      expect(hookTool, 'hooked');
      expect(hookArgs, {'a': 1});
      expect(hookResult, isNull);
    });

    test('after hook receives tool result', () async {
      ToolResult? afterResult;

      engine.addAfterHook((name, args, result) async {
        afterResult = result;
      });

      engine.register(makeTool(name: 'hooked', output: 'result-output'));
      await engine.execute('hooked', {});

      expect(afterResult, isNotNull);
      expect(afterResult!.output, 'result-output');
    });

    test('hook exception is swallowed (execution continues)', () async {
      engine.addBeforeHook((_, _, _) async => throw Exception('hook crash'));

      engine.register(makeTool(name: 'resilient'));
      final r = await engine.execute('resilient', {});
      expect(r.success, true);
    });

    // ── toFunctionSchemas ──

    test('toFunctionSchemas returns all registered tools', () {
      engine.registerAll([makeTool(name: 'a'), makeTool(name: 'b')]);
      final schemas = engine.toFunctionSchemas();
      expect(schemas.length, 2);
      expect(schemas.every((s) => s['type'] == 'function'), true);
    });

    test('toFunctionSchemas empty when no tools', () {
      expect(engine.toFunctionSchemas(), isEmpty);
    });

    // ── executeToolCalls ──

    test('executeToolCalls maps tool_calls to tool-role messages', () async {
      engine.register(makeTool(name: 'echo', output: 'echoed'));

      final calls = [
        {
          'id': 'call_1',
          'type': 'function',
          'function': {'name': 'echo', 'arguments': '{"msg":"hi"}'},
        },
      ];

      final results = await engine.executeToolCalls(calls);
      expect(results.length, 1);
      expect(results[0]['tool_call_id'], 'call_1');
      expect(results[0]['role'], 'tool');
      expect(results[0]['content'], contains('echoed'));
    });

    test('executeToolCalls handles malformed JSON arguments', () async {
      engine.register(makeTool(name: 'echo'));

      final calls = [
        {
          'id': 'call_2',
          'type': 'function',
          'function': {'name': 'echo', 'arguments': '{bad json'},
        },
      ];

      final results = await engine.executeToolCalls(calls);
      // Malformed JSON args → silently becomes {}
      expect(results[0]['content'], isNotNull);
    });

    test('executeToolCalls missing id defaults to empty string', () async {
      engine.register(makeTool(name: 'echo'));

      final calls = [
        {
          'type': 'function',
          'function': {'name': 'echo', 'arguments': '{}'},
        },
      ];

      final results = await engine.executeToolCalls(calls);
      expect(results[0]['tool_call_id'], '');
    });
  });

  // ─── toolNamesString ───────────────────────────────────────────────

  group('toolNamesString', () {
    test('lists tool names with dashes', () {
      final engine = ToolEngine();
      engine.registerAll([makeTool(name: 'alpha'), makeTool(name: 'beta')]);
      final str = engine.toolNamesString();
      expect(str, contains('- alpha'));
      expect(str, contains('- beta'));
    });

    test('empty when no tools', () {
      final engine = ToolEngine();
      expect(engine.toolNamesString().trim(), isEmpty);
    });
  });

  // ─── Zen body 门的合成工具别名 ────────────────────────────────────

  group('tool aliases', () {
    late ToolEngine engine;
    late Map<String, dynamic> lastArgs;

    setUp(() {
      engine = ToolEngine();
      lastArgs = {};
    });

    ToolDef echo(String name) => ToolDef(
      name: name,
      description: 'echo',
      inputSchema: {'type': 'object'},
      execute: (args) async {
        lastArgs = args;
        return ToolResult.ok('$name ran');
      },
    );

    test('bash → exec_shell（command 直通）', () async {
      engine.register(echo('exec_shell'));
      final r = await engine.execute('bash', {'command': 'ls -la'});
      expect(r.success, true);
      expect(r.output, 'exec_shell ran');
      expect(lastArgs['command'], 'ls -la');
    });

    test('read → read_file（filePath 改成 path）', () async {
      engine.register(echo('read_file'));
      final r = await engine.execute('read', {'filePath': '/sdcard/a.txt'});
      expect(r.success, true);
      expect(lastArgs['path'], '/sdcard/a.txt');
      expect(lastArgs.containsKey('filePath'), false);
    });

    test('别名不能绕过 canonical 工具的权限', () async {
      engine.register(echo('exec_shell'));
      engine.setPermission('exec_shell', PermissionLevel.deny);
      final r = await engine.execute('bash', {'command': 'ls'});
      expect(r.success, false);
      expect(r.output, contains('exec_shell'));
    });

    test('未知别名目标仍报真实注册名', () async {
      final r = await engine.execute('bash', {});
      expect(r.success, false);
      expect(r.output, contains('不存在'));
    });
  });
}
