import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/agent/amoo_artifact_importer.dart';
import 'package:khy_os_client/core/agent/amoo_native_turn_runner.dart';
import 'package:khy_os_client/core/agent/task_completion_guard.dart';
import 'package:khy_os_client/core/agent/tool_verdict.dart';
import 'package:khy_os_client/core/services/amoo_stream_client.dart';

void main() {
  late Directory root;
  late Directory artifacts;
  late Directory workspace;

  setUp(() async {
    root = await Directory.systemTemp.createTemp('amoo-runner-test-');
    artifacts = await Directory('${root.path}/artifacts')
        .create(recursive: true);
    workspace = await Directory('${root.path}/workspace')
        .create(recursive: true);
  });

  tearDown(() async {
    if (await root.exists()) await root.delete(recursive: true);
  });

  test('计划回复触发一次回核，工件验证后 done', () async {
    final bytes = utf8.encode('<html>snake</html>');
    await File('${artifacts.path}/snake.html').writeAsBytes(bytes);
    var calls = 0;
    var resets = 0;
    final runner = AmooNativeTurnRunner(
      transport:
          ({
            required baseUrl,
            required apiKey,
            required body,
            required cancelToken,
            onEvent,
          }) async {
            calls++;
            expect(body['amoo_execution_mode'], 'native_agent');
            expect(body.containsKey('tools'), isFalse);
            if (calls == 1) return _response('我来做一个贪吃蛇网页文件。');
            return _response(
              '已完成贪吃蛇网页。',
              artifacts: [
                {
                  'path': 'snake.html',
                  'size': bytes.length,
                  'sha256': sha256.convert(bytes).toString(),
                },
              ],
              tools: ['write'],
              completion: {
                'unresolved_tool_calls': 0,
                'tool_failures': 0,
                'unverified_tool_calls': 0,
              },
              toolCallCount: 1,
            );
          },
      importer: AmooArtifactImporter(
        artifactRoot: artifacts,
        workspaceRoot: workspace,
      ),
    );
    final result = await runner.run(
      baseUrl: 'http://127.0.0.1:8899/v1',
      apiKey: '',
      model: 'openclaw/default',
      userText: '帮我做一个贪吃蛇小游戏。',
      history: const [],
      cancelToken: CancelToken(),
      onTextReset: () => resets++,
    );
    expect(calls, 2);
    expect(resets, 1);
    expect(result.decision.verdict, TaskCompletionVerdict.done);
    expect(result.artifacts.single.verified, isTrue);
  });

  test('原生工具三态：有回执/只有话术/明确报错', () async {
    final runner = AmooNativeTurnRunner(
      transport: ({required baseUrl, required apiKey, required body, required cancelToken, onEvent}) async =>
          _response('结果如下', receipts: [
        {'id': 'c1', 'name': 'text_to_image', 'status': 'succeeded', 'summary': 'image ready'},
        {'id': 'c2', 'name': 'task_create', 'status': 'pending', 'summary': ''},
        {'id': 'c3', 'name': 'native_fail', 'status': 'failed', 'summary': 'upstream rejected'},
      ]),
      importer: AmooArtifactImporter(artifactRoot: artifacts, workspaceRoot: workspace),
    );
    final result = await runner.run(
      baseUrl: 'http://127.0.0.1:8899/v1',
      apiKey: '',
      model: 'openclaw/default',
      userText: '生成图片并创建任务',
      history: const [],
      cancelToken: CancelToken(),
    );
    expect(result.tools.map((tool) => tool.evidence.verdict), [
      NativeToolVerdict.verified,
      NativeToolVerdict.pending,
      NativeToolVerdict.failed,
    ]);
    expect(result.tools.where((tool) => tool.evidence.verdict == NativeToolVerdict.failed).length, 1);
    expect(result.tools[1].evidence.userDetail, contains('待确认'));
  });

  test('产物落盘把 pending 自动翻成 verified', () async {
    final bytes = base64Decode(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nKsAAAAASUVORK5CYII=',
    );
    await File('${artifacts.path}/native.png').writeAsBytes(bytes);
    final runner = AmooNativeTurnRunner(
      transport: ({required baseUrl, required apiKey, required body, required cancelToken, onEvent}) async =>
          _response('图片已生成', artifacts: [
        {'path': 'native.png', 'size': bytes.length, 'sha256': sha256.convert(bytes).toString()},
      ], receipts: [
        {'id': 'c1', 'name': 'text_to_image', 'status': 'pending', 'summary': ''},
      ]),
      importer: AmooArtifactImporter(artifactRoot: artifacts, workspaceRoot: workspace),
    );
    final result = await runner.run(
      baseUrl: 'http://127.0.0.1:8899/v1',
      apiKey: '',
      model: 'openclaw/default',
      userText: '生成一张图片',
      history: const [],
      cancelToken: CancelToken(),
    );
    expect(result.tools.single.evidence.verdict, NativeToolVerdict.verified);
    expect(result.artifacts.single.verified, isTrue);
  });

  test('native 模式违规 tool_calls 直接拒绝', () async {
    final runner = AmooNativeTurnRunner(
      transport:
          ({
            required baseUrl,
            required apiKey,
            required body,
            required cancelToken,
            onEvent,
          }) async => {
            'choices': [
              {
                'message': {
                  'role': 'assistant',
                  'content': '',
                  'tool_calls': [
                    {
                      'id': 'c1',
                      'type': 'function',
                      'function': {'name': 'write_file', 'arguments': '{}'},
                    },
                  ],
                },
              },
            ],
          },
      importer: AmooArtifactImporter(
        artifactRoot: artifacts,
        workspaceRoot: workspace,
      ),
    );
    await expectLater(
      runner.run(
        baseUrl: 'http://127.0.0.1:8899/v1',
        apiKey: '',
        model: 'openclaw/default',
        userText: '帮我做一个贪吃蛇小游戏。',
        history: const [],
        cancelToken: CancelToken(),
      ),
      throwsA(isA<AmooStreamException>()),
    );
  });
}

Map<String, dynamic> _response(
  String text, {
  List<Map<String, dynamic>> artifacts = const [],
  List<String> tools = const [],
  Map<String, dynamic> completion = const {},
  int toolCallCount = 0,
  List<Map<String, dynamic>> receipts = const [],
}) {
  return {
    'choices': [
      {
        'message': {'role': 'assistant', 'content': text},
        'finish_reason': 'stop',
      },
    ],
    'amoo_artifacts': artifacts,
    'amoo_tools': tools,
    'amoo_completion': completion,
    'amoo_tool_call_count': toolCallCount,
    'amoo_tool_receipts': receipts,
  };
}
