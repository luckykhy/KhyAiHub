import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/agent/agent_loop.dart';
import 'package:khy_os_client/core/agent/execution_log.dart';
import 'package:khy_os_client/core/tools/tool_engine.dart';
import 'package:khy_os_client/core/config/app_config.dart';

void main() {
  group('AgentPhase / AgentStep', () {
    test('AgentPhase has 5 values', () {
      expect(AgentPhase.values.length, 5);
      expect(AgentPhase.values, [
        AgentPhase.planning,
        AgentPhase.executing,
        AgentPhase.reflecting,
        AgentPhase.complete,
        AgentPhase.error,
      ]);
    });

    test('AgentStep stores all fields', () {
      final step = AgentStep(
        step: 1,
        phase: AgentPhase.executing,
        thought: 'thinking',
        toolName: 'calc',
      );
      expect(step.step, 1);
      expect(step.phase, AgentPhase.executing);
      expect(step.thought, 'thinking');
      expect(step.toolName, 'calc');
    });
  });

  group('AgentLoop config', () {
    test('stepTimeout is 30s (declared but unused)', () {
      expect(AgentLoop.stepTimeout, const Duration(seconds: 30));
    });

    test('constructor requires engine and config', () {
      final engine = ToolEngine();
      final config = AppConfigData(
        baseUrl: 'https://x.com',
        apiKey: 'k',
        model: 'm',
      );
      final loop = AgentLoop(engine: engine, config: config);
      expect(loop, isNotNull);
    });
  });

  group('AgentLoop continuous execution', () {
    test('complex task continues beyond fifteen tool steps', () async {
      var calls = 0;
      final engine = ToolEngine()
        ..register(
          ToolDef(
            name: 'tick',
            description: 'test tick',
            inputSchema: const {'type': 'object', 'properties': {}},
            execute: (_) async => ToolResult.ok('ok'),
          ),
        );
      final loop = AgentLoop(
        engine: engine,
        config: AppConfigData(
          baseUrl: 'https://x.com',
          apiKey: 'k',
          model: 'gpt-4o',
        ),
        transport: (_, _, _, _) async {
          calls++;
          return calls <= 20
              ? _toolResponse(calls)
              : _finalResponse('finished');
        },
      );

      final steps = await loop
          .run('创建一个网页项目，首先搭建页面，然后编写脚本，接着补充样式，最后验证输出')
          .toList();
      final toolSteps = steps
          .where((s) => s.phase == AgentPhase.executing)
          .length;
      expect(calls, 21);
      expect(toolSteps, 20);
      expect(steps.last.phase, AgentPhase.complete);
      expect(steps.last.thought, 'finished');
    });

    test('productive run has no fixed step ceiling', () async {
      var calls = 0;
      final engine = ToolEngine()
        ..register(
          ToolDef(
            name: 'tick',
            description: 'test tick',
            inputSchema: const {'type': 'object', 'properties': {}},
            execute: (_) async => ToolResult.ok('ok'),
          ),
        );
      final loop = AgentLoop(
        engine: engine,
        config: AppConfigData(
          baseUrl: 'https://x.com',
          apiKey: 'k',
          model: 'gpt-4o',
        ),
        transport: (_, _, _, _) async {
          calls++;
          return calls <= 130
              ? _toolResponse(calls)
              : _finalResponse('finished');
        },
      );

      final steps = await loop.run('持续执行直到完成').toList();
      final toolSteps = steps
          .where((s) => s.phase == AgentPhase.executing)
          .length;
      expect(calls, 131);
      expect(toolSteps, 130);
      expect(steps.last.phase, AgentPhase.complete);
      expect(steps.last.thought, 'finished');
    });

    test('simple task finishes on the first no-tool response', () async {
      final loop = AgentLoop(
        engine: ToolEngine(),
        config: AppConfigData(
          baseUrl: 'https://x.com',
          apiKey: 'k',
          model: 'gpt-4o',
        ),
        transport: (_, _, _, _) async => _finalResponse('你好'),
      );
      final steps = await loop.run('你好').toList();
      expect(steps.where((s) => s.phase == AgentPhase.executing), isEmpty);
      expect(steps.last.thought, '你好');
    });

    test('repeated identical failure stops the run early', () async {
      var calls = 0;
      final engine = ToolEngine()
        ..register(
          ToolDef(
            name: 'fail_tick',
            description: 'always fails',
            inputSchema: const {'type': 'object', 'properties': {}},
            execute: (_) async => ToolResult.fail('boom'),
          ),
        );
      final loop = AgentLoop(
        engine: engine,
        config: AppConfigData(
          baseUrl: 'https://x.com',
          apiKey: 'k',
          model: 'gpt-4o',
        ),
        transport: (_, _, _, _) async {
          calls++;
          return _toolResponse(calls, tool: 'fail_tick', arguments: '{}');
        },
      );
      final steps = await loop.run('执行一个复杂项目任务').toList();
      expect(calls, 2);
      expect(steps.last.phase, AgentPhase.error);
      expect(steps.last.error, contains('同一工具'));
    });
  });

  group('ExecutionLog (extended)', () {
    test('addStep increments index', () {
      final log = ExecutionLog(conversationId: 'test', userMessage: 'hi');
      final i1 = log.addStep('tool_a', {});
      final i2 = log.addStep('tool_b', {'x': 1});
      expect(i1, 0);
      expect(i2, 1);
      expect(log.steps[0].index, 1);
      expect(log.steps[1].index, 2);
    });

    test('finish sets complete and finalResult', () {
      final log = ExecutionLog(conversationId: 'test', userMessage: 'hi');
      expect(log.complete, false);
      log.finish('done');
      expect(log.complete, true);
      expect(log.finalResult, 'done');
      expect(log.finishedAt, isNotNull);
    });

    test('fail sets complete with reason', () {
      final log = ExecutionLog(conversationId: 'test', userMessage: 'hi');
      log.fail('network error');
      expect(log.complete, true);
      expect(log.finalResult, contains('network error'));
    });

    test('successCount / failCount', () {
      final log = ExecutionLog(conversationId: 'test', userMessage: 'hi');
      final i0 = log.addStep('a', {});
      final i1 = log.addStep('b', {});
      log.steps[i0].complete('ok');
      log.steps[i1].fail('err');
      expect(log.successCount, 1);
      expect(log.failCount, 1);
    });

    test('progressText when running', () {
      final log = ExecutionLog(conversationId: 'test', userMessage: 'hi');
      log.addStep('my_tool', {});
      expect(log.progressText, contains('my_tool'));
    });

    test('progressText when complete', () {
      final log = ExecutionLog(conversationId: 'test', userMessage: 'hi');
      final i = log.addStep('tool', {});
      log.steps[i].complete('result');
      log.finish('all done');
      expect(log.progressText, contains('1'));
    });

    test('toJson includes all steps', () {
      final log = ExecutionLog(
        conversationId: 'conv1',
        userMessage: 'do stuff',
      );
      final i = log.addStep('calc', {'expr': '1+1'});
      log.steps[i].complete('2');
      log.finish('2');

      final json = log.toJson();
      expect(json['conversation_id'], 'conv1');
      expect(json['user_message'], 'do stuff');
      expect(json['complete'], true);
      expect(json['steps'].length, 1);
      expect(json['steps'][0]['tool'], 'calc');
      expect(json['steps'][0]['state'], 'success');
    });

    test('toText produces readable output', () {
      final log = ExecutionLog(conversationId: 'c1', userMessage: 'test');
      final i = log.addStep('echo', {'msg': 'hi'});
      log.steps[i].complete('hi');
      log.finish('done');

      final text = log.toText();
      expect(text, contains('c1'));
      expect(text, contains('test'));
      expect(text, contains('echo'));
    });
  });
}

Map<String, dynamic> _toolResponse(
  int call, {
  String tool = 'tick',
  String? arguments,
}) => {
  'choices': [
    {
      'message': {
        'role': 'assistant',
        'content': '',
        'tool_calls': [
          {
            'id': 'call_$call',
            'type': 'function',
            'function': {'name': tool, 'arguments': arguments ?? '{"n":$call}'},
          },
        ],
      },
    },
  ],
};

Map<String, dynamic> _finalResponse(String text) => {
  'choices': [
    {
      'message': {'role': 'assistant', 'content': text},
    },
  ],
};
