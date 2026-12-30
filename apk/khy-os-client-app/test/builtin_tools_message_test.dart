import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/conversation_db.dart';
import 'package:khy_os_client/core/tools/builtin_tools.dart';
import 'package:khy_os_client/core/tools/tool_engine.dart';
import 'package:khy_os_client/core/vfs/vfs_archive.dart';
import 'package:khy_os_client/data/models/models.dart';
import 'package:khy_os_client/ui/render/envelope_render.dart';
import 'package:khy_os_client/ui/widgets/chat_message_row.dart';
import 'package:khy_os_client/ui/widgets/tool_card.dart';

/// Regression tests for user-facing tool messages.
///
/// Guards against the "手机未安装匹配 "" 的应用" bug: Dart string
/// interpolation (`$query`) was silently stripped, leaving literal empty
/// quotes/parentheses in tool output shown to the LLM and the user.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const channel = MethodChannel('com.khyos.khy_os_client/device');
  const vfsChannel = MethodChannel('com.khyos.khy_os_client/vfs');

  void mockChannel(Object? Function(MethodCall call) handler) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          return handler(call);
        });
  }

  void mockVfsChannel(Object? Function(MethodCall call) handler) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(vfsChannel, (call) async {
          return handler(call);
        });
  }

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(vfsChannel, null);
  });

  /// Grab a tool definition by name from the builtin set.
  ToolDef tool(String name) =>
      createBuiltinTools().firstWhere((t) => t.name == name);

  String envelope(Object? payload) => jsonEncode(<String, dynamic>{
    'proto_v': '1.0',
    'session_id': 's1',
    'msg_id': 'm1',
    'seq': 1,
    'from': 'pc',
    'to': 'device',
    'kind': '结果',
    'payload': payload,
    'trace_id': 't1',
    'parent_span': null,
    'depth': 0,
    'idempotency_key': 'i1',
  });

  test('产物写工具默认不进入只读注册表', () {
    final names = createBuiltinTools().map((t) => t.name).toSet();
    expect(names, isNot(contains('create_archive')));
    expect(names, isNot(contains('create_image')));
  });

  test('聊天 opt-in 后产物工具注册且每次要求审批', () {
    final tools = createBuiltinTools(includeArtifactWrites: true);
    final archive = tools.firstWhere((t) => t.name == 'create_archive');
    final image = tools.firstWhere((t) => t.name == 'create_image');
    expect(archive.permission, PermissionLevel.ask);
    expect(image.permission, PermissionLevel.ask);
    expect(archive.inputSchema['required'], contains('targetPath'));
    expect(image.inputSchema['required'], contains('elements'));
  });

  test('既有写工具也声明 ask', () {
    for (final name in ['write_file', 'edit_file', 'create_dir']) {
      expect(tool(name).permission, PermissionLevel.ask, reason: name);
    }
  });

  test('产物预检拒绝相对路径和 .. 逃逸', () async {
    expect(
      (await preflightArtifactTool('create_image', {
        'targetPath': 'relative/a.png',
        'elements': [
          {
            'kind': 'rect',
            'x': 0,
            'y': 0,
            'width': 1,
            'height': 1,
            'color': '#FFFFFF',
          },
        ],
      }))['ok'],
      false,
    );
    expect(
      (await preflightArtifactTool('create_archive', {
        'targetPath': '/sdcard/../escape.zip',
        'sourcePaths': ['/sdcard/a'],
      }))['ok'],
      false,
    );
  });

  test('WeChat sender is not exposed through the generic builtin registry', () {
    expect(
      createBuiltinTools().any((t) => t.name == 'wechat_send_file_transfer'),
      isFalse,
      reason: 'generic AgentLoop/driver paths must not gain an ungated sender',
    );
  });

  test('amoo_ask is described as approval-gated advanced automation only', () {
    final description = tool('amoo_ask').description;
    expect(description, contains('高级设备自动化'));
    expect(description, contains('前台'));
    expect(description, contains('唤醒屏幕'));
    expect(description, contains('数分钟'));
    expect(description, contains('用户审批'));
    expect(description, contains('不用于普通对话'));
  });

  group('search_apps messages', () {
    test('no match interpolates the query (not empty quotes)', () async {
      mockChannel((call) {
        if (call.method == 'searchApps') {
          return {'success': true, 'apps': <Object?>[], 'total': 0};
        }
        return <Object?>{};
      });
      final result = await tool('search_apps').execute({'query': '微信'});
      expect(result.success, false);
      expect(result.output, contains('微信'));
      expect(result.output, isNot(contains('匹配 ""')));
      expect(result.output, contains('未找到匹配'));
    });

    test('empty query lists all apps without failing', () async {
      mockChannel((call) {
        if (call.method == 'listApps') {
          return {
            'success': true,
            'apps': [
              {'label': 'Chrome', 'package': 'com.android.chrome'},
            ],
          };
        }
        return <Object?>{};
      });
      final result = await tool('search_apps').execute({});
      expect(result.success, true);
      expect(result.output, contains('Chrome'));
    });
  });

  group('open_app messages', () {
    test(
      'not installed error names the app and gives a concrete next step',
      () async {
        mockChannel((call) {
          switch (call.method) {
            case 'listApps':
              return {'success': true, 'apps': <Object?>[]};
            case 'searchApps':
              return {'success': true, 'apps': <Object?>[], 'total': 0};
            default:
              return <Object?>{};
          }
        });
        final result = await tool('open_app').execute({'query': '微信'});
        expect(result.success, false);
        expect(result.output, contains('微信'));
        expect(result.output, contains('未安装'));
        // No stripped-interpolation leftovers
        expect(result.output, isNot(contains('未找到应用: ，')));
      },
    );

    test('opens a semantically-mapped installed app', () async {
      var opened = '';
      mockChannel((call) {
        switch (call.method) {
          case 'listApps':
            return {
              'success': true,
              'apps': [
                {'label': '微信', 'package': 'com.tencent.mm'},
              ],
            };
          case 'openApp':
            opened = call.arguments['packageName'] as String;
            return {'success': true};
          default:
            return <Object?>{};
        }
      });
      final result = await tool('open_app').execute({'query': '微信'});
      expect(result.success, true);
      expect(opened, 'com.tencent.mm');
      expect(result.output, contains('已打开 微信'));
    });
  });

  group('file tools messages', () {
    test('edit_file success names the file and replacement count', () async {
      mockChannel((call) {
        if (call.method == 'fileEdit') {
          return {'success': true, 'replacements': 2, 'size': 10};
        }
        return <Object?>{};
      });
      final result = await tool('edit_file')
          .execute({'path': 'a.txt', 'oldText': 'x', 'newText': 'y'});
      expect(result.success, true);
      expect(result.output, contains('a.txt'));
      expect(result.output, contains('2'));
      expect(result.output, isNot(contains('replaced  occurrence')));
    });

    test('grep_files success formats file:line matches', () async {
      mockChannel((call) {
        if (call.method == 'fileGrep') {
          return {
            'success': true,
            'matches': [
              {'file': 'a.txt', 'line': 3, 'text': 'match me'},
            ],
          };
        }
        return <Object?>{};
      });
      final result = await tool('grep_files').execute({'regex': 'match me'});
      expect(result.success, true);
      expect(result.output, contains('a.txt:3'));
      expect(result.output, contains('match me'));
      // No stripped-interpolation leftovers (a placeholder line was ' :: ')
      expect(result.output, isNot(contains(':: ::')));
    });
  });

  group('产物契约与渲染', () {
    test('助手产物独立持久化，不会被当成用户图片附件', () {
      final artifact = MessageAttachment(
        id: 'artifact-1',
        type: AttachmentType.image,
        path: '/sdcard/a.png',
        mimeType: 'image/png',
        size: 70,
        width: 1,
        height: 1,
        sha256: 'abc',
        sourceTool: 'create_image',
        origin: 'ai',
        createdAt: '2026-12-03T00:00:00.000Z',
        verified: true,
      );
      final message = ChatMessage(
        id: 'a',
        conversationId: 'c1',
        role: MessageRole.assistant,
        content: '已生成',
        artifacts: [artifact],
        timestamp: DateTime.fromMillisecondsSinceEpoch(0),
      );
      final back = ChatMessage.fromJson(message.toJson());
      expect(back.attachments, isNull);
      expect(back.imageAttachments, isEmpty);
      expect(back.artifacts, hasLength(1));
      expect(back.artifacts!.single.width, 1);
      expect(back.artifacts!.single.sourceTool, 'create_image');
      expect(back.copyWith(content: 'done').artifacts, hasLength(1));
    });

    test('ChatMsg 产物进 JSON，读回来不丢', () {
      final message = ChatMsg(
        role: 'assistant',
        content: '已生成',
        artifacts: [
          {
            'id': 'artifact-1',
            'type': 'archive',
            'path': '/storage/emulated/0/Download/a.zip',
            'name': 'a.zip',
            'size': 123,
            'itemCount': 4,
            'sha256': 'abc',
            'sourceTool': 'create_archive',
            'origin': 'ai',
            'createdAt': '2026-12-03T00:00:00.000Z',
            'verified': true,
          },
        ],
      );
      final back = ChatMsg.fromJson(message.toJson());
      expect(back.artifacts, hasLength(1));
      expect(back.artifacts!.single['type'], 'archive');
      expect(back.artifacts!.single['itemCount'], 4);
      expect(back.artifacts!.single['sourceTool'], 'create_archive');
      expect(
        ChatMsg.fromJson({'role': 'assistant', 'content': 'old'}).artifacts,
        isNull,
      );
    });

    test('工具产物解析拒绝相对路径并按 id+path 去重', () {
      final artifacts = toolArtifactsFromMetadata({
        'artifacts': [
          {'id': 'a', 'type': 'archive', 'path': '/sdcard/a.zip'},
          {'id': 'a', 'type': 'archive', 'path': '/sdcard/a.zip'},
          {'id': 'b', 'type': 'image', 'path': 'https://example.invalid/a.png'},
          {'id': 'c', 'type': 'file', 'path': 'relative/a.txt'},
          {'id': 'broken', 'type': 'file'},
        ],
      });
      expect(artifacts, hasLength(2));
      expect(artifacts.first.type, AttachmentType.archive);
      expect(artifacts.last.path, 'https://example.invalid/a.png');
      expect(toolArtifactsFromMetadata(null), isEmpty);
    });

    test('信封 file 块可带 artifact，旧 path/size 仍兼容', () {
      final plan = StructuredReply.tryParseText(
        envelope({
          'blocks': [
            {
              'type': 'file',
              'path': '/sdcard/a.zip',
              'size': 123,
              'artifact': {
                'id': 'artifact-1',
                'type': 'archive',
                'path': '/sdcard/a.zip',
                'size': 123,
                'itemCount': 4,
                'sourceTool': 'create_archive',
              },
            },
            {'type': 'image', 'path': '/sdcard/a.png'},
          ],
        }),
      )!.plan();
      final file = plan.blocks.first as ReplyFileBlock;
      expect(file.artifact, isNotNull);
      expect(file.artifact!.itemCount, 4);
      expect(file.artifact!.sourceTool, 'create_archive');
      final image = plan.blocks.last as ReplyImageBlock;
      expect(image.artifact, isNull);
      expect(image.path, '/sdcard/a.png');
    });

    test('归档创建保留路径、条目数与显式预算', () async {
      mockVfsChannel((call) {
        expect(call.method, 'archiveCreate');
        final args = call.arguments as Map;
        expect(args['targetPath'], '/out/a.zip');
        expect(args['sourcePaths'], ['/src']);
        expect(args['maxEntries'], 5000);
        expect(args['maxBytes'], 536870912);
        return {'ok': true, 'path': '/out/a.zip', 'count': 42};
      });
      final result = await VfsArchive.createWithResult(
        '/out/a.zip',
        ['/src'],
        maxEntries: 5000,
        maxBytes: 536870912,
      );
      expect(result.path, '/out/a.zip');
      expect(result.count, 42);
      mockVfsChannel((call) => {'ok': true, 'path': '/out/a.zip', 'count': 1});
      expect(await VfsArchive.create('/out/a.zip', ['/src']), '/out/a.zip');
    });

    testWidgets('产物卡显示保存与分享操作', (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ArtifactTile(
              artifact: MessageAttachment(
                id: 'artifact-1',
                type: AttachmentType.archive,
                path: '/sdcard/a.zip',
                name: 'a.zip',
                size: 123,
                itemCount: 4,
              ),
            ),
          ),
        ),
      );
      expect(find.text('a.zip'), findsOneWidget);
      expect(find.textContaining('4 项'), findsOneWidget);
      expect(find.text('保存'), findsOneWidget);
      expect(find.text('分享'), findsOneWidget);
    });

    testWidgets('控制台内嵌时 driver 品牌中性化', (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ChatBubbleRow(
              message: ChatMessage(
                id: 'driver',
                conversationId: 'c1',
                role: MessageRole.assistant,
                content: '完成',
                source: 'amoo',
                timestamp: DateTime.fromMillisecondsSinceEpoch(0),
              ),
              busy: false,
              action: '',
              neutralizeDriverBrands: true,
            ),
          ),
        ),
      );
      expect(find.text('本地助手'), findsOneWidget);
      expect(find.text('amoo'), findsNothing);
    });
  });
}
