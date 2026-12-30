import 'dart:convert';

import 'package:crypto/crypto.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/console_service.dart';

/// 控制台 Dart 侧的状态映射。
///
/// 为什么要单独测这一层：三类失败的真源在原生（KhyConsole 的 status 字段），
/// 但用户最终读到的字是这里翻出来的。原生分得再清，Dart 把三个 status 映成
/// 同一个词，前面就全白做了——而这是纯粹的打字错误就能造成的事故。
Map<String, dynamic> validIntentMap() => <String, dynamic>{
  'version': 1,
  'intent': 'qa',
  'target': <String, dynamic>{
    'conversationId': 'conv-1',
    'workspace': '/sdcard/khy',
    'selection': <String>['/sdcard/khy/a.txt'],
    'entryIds': <String>['e-1'],
  },
  'params': <String, dynamic>{
    'answer': '这是只读检查结果。',
    'findings': <Map<String, dynamic>>[
      <String, dynamic>{
        'severity': 'info',
        'title': '路径存在',
        'evidenceEntryIds': <String>['e-1'],
      },
    ],
    'suggestedCommands': <Map<String, dynamic>>[
      <String, dynamic>{
        'title': '列出目录',
        'reason': '确认当前目录内容',
        'tool': 'ls',
        'args': <String, dynamic>{'path': '/sdcard/khy'},
      },
    ],
    'limitations': <String>['未执行任何写操作'],
  },
  'risk': 'low',
  'need_confirm': false,
  'snapshot_id': 'snap-1',
};

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  group('ConsoleStatus 三类失败必须可区分', () {
    test('三个状态各自映射到不同标签', () {
      final labels = <String>{
        ConsoleStatus.invalidArgs.label,
        ConsoleStatus.toolUnavailable.label,
        ConsoleStatus.execError.label,
      };
      expect(labels.length, 3, reason: '三个状态的标签必须互不相同，否则用户分不出该改哪边');
    });

    test('三个状态各自映射到不同处置建议', () {
      // 标签相同还能靠颜色分辨；处置建议相同就真的没法可想了。
      final remedies = <String>{
        ConsoleStatus.invalidArgs.remedy,
        ConsoleStatus.toolUnavailable.remedy,
        ConsoleStatus.execError.remedy,
      };
      expect(remedies.length, 3);
    });

    test('原生的 status 字符串能还原成对应枚举', () {
      expect(ConsoleStatus.parse('ok'), ConsoleStatus.ok);
      expect(ConsoleStatus.parse('invalid_args'), ConsoleStatus.invalidArgs);
      expect(
        ConsoleStatus.parse('tool_unavailable'),
        ConsoleStatus.toolUnavailable,
      );
      expect(ConsoleStatus.parse('exec_error'), ConsoleStatus.execError);
    });

    test('未知 status 不静默变成成功', () {
      // 认不出来的状态必须是 unknown 而不是 ok——把失败读成成功是最坏的方向。
      expect(ConsoleStatus.parse('something_new'), ConsoleStatus.unknown);
      expect(ConsoleStatus.parse(null), ConsoleStatus.unknown);
      expect(ConsoleStatus.unknown.isOk, isFalse);
    });

    test('成功态没有处置建议', () {
      expect(ConsoleStatus.ok.remedy, isEmpty);
      expect(ConsoleStatus.ok.isOk, isTrue);
    });
  });

  group('命令来源', () {
    test('manual 与 amoo 标签不同', () {
      expect(consoleOriginLabel(kConsoleOriginManual), '手动');
      expect(consoleOriginLabel(kConsoleOriginAmoo), '协作');
      expect(
        consoleOriginLabel(kConsoleOriginManual),
        isNot(consoleOriginLabel(kConsoleOriginAmoo)),
      );
    });

    test('认不出来的来源按手动算，不按 Amoo 算', () {
      // 反过来会把别人发的命令记到自己头上。
      expect(consoleOriginLabel(''), '手动');
      expect(consoleOriginLabel(null), '手动');
    });
  });

  group('ConsoleEntry 从原生响应还原', () {
    test('三类失败的字段都取得到', () {
      final entry = ConsoleEntry.fromMap(<String, dynamic>{
        'id': 'c-1',
        'ts': 1000,
        'origin': 'amoo',
        'tool': 'ui_tap',
        'raw': '{"tool":"ui_tap"}',
        'status': 'tool_unavailable',
        'error': '工具不可用：未授权无障碍服务',
        'hint': '去系统设置开无障碍',
        'needs_auth': 'accessibility',
        'capability_note': '',
        'args': <String, dynamic>{'x': 1},
        'result': <String, dynamic>{},
      });

      expect(entry.status, ConsoleStatus.toolUnavailable);
      expect(entry.isAmoo, isTrue);
      expect(entry.needsAuth, 'accessibility');
      expect(entry.error, contains('未授权无障碍'));
      // 请求原文必须原样保留，否则记录无法复现。
      expect(entry.raw, '{"tool":"ui_tap"}');
    });

    test('缺字段不炸，按最保守的来', () {
      final entry = ConsoleEntry.fromMap(<String, dynamic>{});
      // 没有 status 时不能变成 ok。
      expect(entry.status, ConsoleStatus.unknown);
      expect(entry.isAmoo, isFalse);
      expect(entry.tool, isEmpty);
    });

    test('origin 是没见过的新值时按手动算，不按 Amoo 算', () {
      // 方向很重要：把别人发的命令记成 Amoo，用户会以为是本机助手干的；
      // 记成手动，最多是徽标显示得保守一点。所以未知值必须落到保守那侧。
      //
      // 与上面「命令来源」那条的分工：那条测的是 consoleOriginLabel('') 和
      // (null)——空值与缺失；这里测的是 ConsoleEntry.isAmoo 对**非空但没见过**
      // 的值的反应。isAmoo 是另一个判断（origin == 'amoo'），上面那条碰不到它，
      // 而它才是决定徽标显示成「手动」还是「Amoo」的那一个。
      for (final origin in ['pc', 'remote', 'AMOO', 'amoo ']) {
        final entry = ConsoleEntry.fromMap(<String, dynamic>{
          'origin': origin,
          'tool': 'ping',
          'raw': '{"tool":"ping"}',
          'status': 'ok',
        });
        expect(
          entry.isAmoo,
          isFalse,
          reason: '未知 origin "$origin" 必须按手动算，不能按 Amoo 算',
        );
      }
      // 而正确的值仍然要认得出，别为了保守把真的 Amoo 也否了。
      final amoo = ConsoleEntry.fromMap(<String, dynamic>{
        'origin': 'amoo',
        'tool': 'ping',
        'raw': '{"tool":"ping"}',
        'status': 'ok',
      });
      expect(amoo.isAmoo, isTrue);
    });

    test('exec 的能力受限标注原样带出来', () {
      // 这是硬性约束 2 的落点：exec 以 App 身份跑的时候必须说出来，
      // 不能假装能写系统。
      final entry = ConsoleEntry.fromMap(<String, dynamic>{
        'status': 'ok',
        'tool': 'exec',
        'capability_note': '以 App 身份运行（未提权）：input / am / pm 会因权限不足而无操作',
      });
      expect(entry.capabilityNote, contains('未提权'));
      expect(entry.capabilityNote, contains('input'));
    });
  });

  group('ConsoleTool 示例命令', () {
    test('必填参数都填进示例，且类型正确', () {
      final tool = ConsoleTool.fromMap(<String, dynamic>{
        'name': 'ui_tap',
        'desc': '按坐标点击',
        'group': '界面',
        'required': <dynamic>[
          <dynamic>['x', 'number'],
          <dynamic>['y', 'number'],
        ],
        'optional': <dynamic>[],
        'one_of': <dynamic>[],
        'needs_a11y': true,
        'available': false,
      });

      expect(tool.name, 'ui_tap');
      expect(tool.needsA11y, isTrue);
      expect(tool.available, isFalse);
      // 坐标类参数给数字而不是字符串——给错了类型反而误导用户。
      final sample = tool.sample;
      expect(sample, contains('"x":100'));
      expect(sample, contains('"y":100'));
    });

    test('没有必填参数的工具也能给出示例', () {
      final tool = ConsoleTool.fromMap(<String, dynamic>{
        'name': 'ping',
        'required': <dynamic>[],
        'one_of': <dynamic>[],
      });
      expect(tool.sample, contains('"tool":"ping"'));
    });

    test('二选一参数取第一个填示例', () {
      final tool = ConsoleTool.fromMap(<String, dynamic>{
        'name': 'ui_click',
        'required': <dynamic>[],
        'one_of': <dynamic>['text', 'id'],
      });
      expect(tool.sample, contains('"text"'));
    });
  });

  group('严格意图 JSON 解析', () {
    test('只接受完整模型形状并生成本地 id', () {
      final intent = parseConsoleIntent(jsonEncode(validIntentMap()));
      expect(intent.version, 1);
      expect(intent.intent, 'qa');
      expect(intent.target.workspace, '/sdcard/khy');
      expect(intent.params.suggestions.single.tool, 'ls');
      expect(intent.intentId, startsWith('intent_'));
      expect(intent.params.suggestions.single.id, startsWith('suggestion_'));
      expect(intent.toModelJson().keys, isNot(contains('intent_id')));
    });

    test('拒绝说明、代码围栏和尾随内容', () {
      final raw = jsonEncode(validIntentMap());
      for (final bad in <String>[
        '这是结果：$raw',
        '```json\n$raw\n```',
        '$raw trailing',
        '$raw{}',
      ]) {
        expect(
          () => parseConsoleIntent(bad),
          throwsA(isA<ConsoleIntentParseException>()),
          reason: bad,
        );
      }
    });

    test('拒绝根对象与嵌套对象重复键', () {
      final raw = jsonEncode(validIntentMap());
      final duplicateRoot = raw.replaceFirst(
        '"version":1',
        '"version":1,"version":1',
      );
      expect(
        () => parseConsoleIntent(duplicateRoot),
        throwsA(isA<ConsoleIntentParseException>()),
      );

      final duplicateNested = raw.replaceFirst(
        '"path":"/sdcard/khy"',
        '"path":"/sdcard/khy","path":"/sdcard/other"',
      );
      expect(
        () => parseConsoleIntent(duplicateNested),
        throwsA(isA<ConsoleIntentParseException>()),
      );
    });

    test('拒绝多余字段、缺失字段、错误类型和工具调用字段', () {
      final extra = validIntentMap()..['extra'] = true;
      final missing = validIntentMap()..remove('snapshot_id');
      final wrongType = validIntentMap()..['need_confirm'] = 'false';
      final toolCalls = validIntentMap()..['tool_calls'] = <dynamic>[];
      for (final map in <Map<String, dynamic>>[
        extra,
        missing,
        wrongType,
        toolCalls,
      ]) {
        expect(
          () => parseConsoleIntent(jsonEncode(map)),
          throwsA(isA<ConsoleIntentParseException>()),
        );
      }
    });

    test('拒绝超长答案、过多建议和超大命令', () {
      final longAnswer = validIntentMap();
      (longAnswer['params'] as Map)['answer'] = List<String>.filled(
        ConsoleIntentParser.maxAnswerChars + 1,
        'x',
      ).join();
      expect(
        () => parseConsoleIntent(jsonEncode(longAnswer)),
        throwsA(isA<ConsoleIntentParseException>()),
      );

      final many = validIntentMap();
      (many['params']
          as Map)['suggestedCommands'] = List<Map<String, dynamic>>.generate(
        ConsoleIntentParser.maxSuggestions + 1,
        (_) => <String, dynamic>{
          'title': 't',
          'reason': 'r',
          'tool': 'ls',
          'args': <String, dynamic>{'path': '/sdcard'},
        },
      );
      expect(
        () => parseConsoleIntent(jsonEncode(many)),
        throwsA(isA<ConsoleIntentParseException>()),
      );

      final hugeCommand = validIntentMap();
      final suggestion =
          ((hugeCommand['params'] as Map)['suggestedCommands'] as List).first
              as Map;
      suggestion['args'] = <String, dynamic>{
        'path': List<String>.filled(
          ConsoleIntentParser.maxCommandBytes,
          'x',
        ).join(),
      };
      expect(
        () => parseConsoleIntent(jsonEncode(hugeCommand)),
        throwsA(isA<ConsoleIntentParseException>()),
      );
    });
  });

  group('第一阶段只读策略', () {
    test('白名单只读工具允许，且不读取模型风险字段', () {
      for (final tool in <String>[
        'info',
        'ls',
        'read',
        'stat',
        'ui_dump',
        'a11y_dump',
        'shot',
      ]) {
        final result = ConsoleReadOnlyPolicy.evaluate(
          tool,
          <String, dynamic>{},
        );
        expect(result.allowed, isTrue, reason: tool);
        expect(result.policyVersion, isNotEmpty);
      }
    });

    test('执行、写入、删除、助手族与未知工具不会被允许', () {
      for (final tool in <String>[
        'exec',
        'write',
        'delete',
        'assistant_chat',
        'amoo_result',
      ]) {
        expect(
          ConsoleReadOnlyPolicy.evaluate(tool, <String, dynamic>{}).allowed,
          isFalse,
          reason: tool,
        );
      }
      expect(
        ConsoleReadOnlyPolicy.evaluate(
          'future_tool',
          <String, dynamic>{},
        ).allowed,
        isFalse,
      );
    });
  });

  group('ConsoleEntry 原文、扩展字段与字节元数据', () {
    test('保留原始 raw、未知字段和绑定字段', () {
      const raw = '  {"tool":"ls","args":{"path":"/sdcard"}}  ';
      final entry = ConsoleEntry.fromMap(<String, dynamic>{
        'id': 'c-1',
        'record_kind': 'command',
        'raw': raw,
        'tool': 'ls',
        'status': 'ok',
        'intent_id': 'intent-1',
        'suggestion_id': 'suggestion-1',
        'raw_sha256': 'a' * 64,
        'receipt_id': 'r-1',
        'future_native_field': <String, dynamic>{'keep': true},
      });
      expect(entry.raw, raw);
      expect(entry.recordKind, 'command');
      expect(entry.intentId, 'intent-1');
      expect(entry.toJson()['future_native_field'], <String, dynamic>{
        'keep': true,
      });
      final displayed = jsonDecode(entry.rawJson) as Map;
      expect(displayed['raw'], raw);
      expect(displayed['receipt_id'], 'r-1');
    });

    test('rawJson 编码失败时也不静默变成空对象', () {
      final entry = ConsoleEntry.fromMap(<String, dynamic>{
        'raw': '{"tool":"ls"}',
        'result': <String, dynamic>{'bad': Object()},
      });
      final displayed = jsonDecode(entry.rawJson) as Map;
      expect(displayed['raw'], '{"tool":"ls"}');
      expect(displayed['serialization_error'], isNotEmpty);
      expect(entry.rawJson, isNot('{}'));
    });

    test('stdout/stderr 解码、声明字节数、截断、退出码与超时都可读', () {
      final entry = ConsoleEntry.fromMap(<String, dynamic>{
        'status': 'exec_error',
        'result': <String, dynamic>{
          'out_b64': base64Encode(utf8.encode('hello')),
          'err_b64': base64Encode(utf8.encode('oops')),
          'out_bytes': 99,
          'err_bytes': 4,
          'out_truncated': true,
          'exit': 7,
          'timed_out': true,
          'error_stack': 'stack',
        },
      });
      expect(entry.stdoutText, 'hello');
      expect(entry.stderrText, 'oops');
      expect(entry.stdoutByteLength, 99);
      expect(entry.stderrByteLength, 4);
      expect(entry.stdoutTruncated, isTrue);
      expect(entry.exitCode, 7);
      expect(entry.timedOut, isTrue);
      expect(entry.resultErrorStack, 'stack');
    });
  });

  group('控制台显示中性化', () {
    test('品牌与助手前缀只改显示副本', () {
      const raw = 'Amoo amoobridge assistant_read amoo_result';
      final neutral = neutralizeConsoleDisplay(raw);
      expect(neutral, isNot(contains('Amoo')));
      expect(neutral, isNot(contains('amoo')));
      expect(neutral, isNot(contains('assistant_')));
      expect(neutral, contains('协作'));

      final source = <String, dynamic>{'raw': raw, 'tool': 'assistant_read'};
      final displayed = jsonDecode(neutralizeConsoleJson(source)) as Map;
      expect(source['raw'], raw);
      expect(source['tool'], 'assistant_read');
      expect(displayed['raw'], isNot(contains('Amoo')));
      expect(displayed['tool'], isNot(contains('assistant_')));
    });
  });

  group('模型载荷脱敏与摘要', () {
    test('保留路径和命令结构，遮蔽凭证且不改本地快照', () {
      final snapshot = <String, dynamic>{
        'path': '/sdcard/khy/a.txt',
        'command': 'curl -H "Authorization: Bearer abc" --token=xyz /sdcard/a',
        'apiKey': 'top-secret',
        'nested': <String, dynamic>{'private_key': 'private'},
      };
      final projection = buildConsoleModelPayload(snapshot);
      final payload = projection.payload;
      expect(payload['path'], '/sdcard/khy/a.txt');
      expect(payload['command'], contains('curl'));
      expect(payload['command'], contains('[REDACTED]'));
      expect(payload['apiKey'], '[REDACTED]');
      expect(snapshot['apiKey'], 'top-secret');
      expect(
        projection.omissions.any((e) => e.reason == 'credential-redacted'),
        isTrue,
      );
      expect(
        projection.payloadSha256,
        sha256.convert(utf8.encode(jsonEncode(payload))).toString(),
      );
    });

    test('超长字符串和长列表有界且记录遗漏原因', () {
      final projection = ConsoleModelPayloadBuilder.build(
        <String, dynamic>{
          'text': List<String>.filled(20, 'x').join(),
          'items': List<int>.generate(100, (i) => i),
        },
        maxStringChars: 8,
        maxListItems: 3,
      );
      expect((projection.payload['text'] as String).length, lessThan(20));
      expect(projection.payload['items'], hasLength(3));
      expect(
        projection.omissions.any((e) => e.reason == 'string-truncated'),
        isTrue,
      );
      expect(
        projection.omissions.any((e) => e.reason == 'list-limited:97'),
        isTrue,
      );
    });
  });

  group('MethodChannel 共享记录契约', () {
    const channel = MethodChannel('com.khyos.khy_os_client/device');

    tearDown(() {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
    });

    test('exec 传绑定字段并在 consoleRecord 回读完整记录', () async {
      const raw = '{"tool":"ls","args":{"path":"/sdcard"}}';
      final digest = sha256.convert(utf8.encode(raw)).toString();
      final calls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            calls.add(call);
            if (call.method == 'consoleExec') {
              return <String, dynamic>{
                'id': 'c-1',
                'record_kind': 'command',
                'tool': 'ls',
                'status': 'ok',
                'recorded': true,
                'shared': true,
                'record_bytes': 10,
                'raw_sha256': digest,
                'binding_match': true,
              };
            }
            if (call.method == 'consoleHistory') {
              return <String, dynamic>{
                'ok': true,
                'entries': <dynamic>[],
                'path': '',
                'shared': true,
              };
            }
            if (call.method == 'consoleRecord') {
              return <String, dynamic>{
                'ok': true,
                'shared': true,
                'path': '',
                'entry': <String, dynamic>{
                  'id': 'c-1',
                  'record_kind': 'command',
                  'tool': 'ls',
                  'raw': raw,
                  'status': 'ok',
                  'result': <String, dynamic>{'out': 'a.txt'},
                },
              };
            }
            return null;
          });

      final entry = await ConsoleService.exec(
        raw,
        intentId: 'intent-1',
        suggestionId: 'suggestion-1',
        rawSha256: digest,
      );
      expect(entry, isNotNull);
      expect(entry!.result['out'], 'a.txt');
      final execCall = calls.firstWhere((c) => c.method == 'consoleExec');
      expect(execCall.arguments['intent_id'], 'intent-1');
      expect(execCall.arguments['suggestion_id'], 'suggestion-1');
      expect(execCall.arguments['raw_sha256'], digest);
      expect(calls.any((c) => c.method == 'consoleRecord'), isTrue);
    });

    test('通道失败与回执不可读可区分', () async {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            throw PlatformException(code: 'boom');
          });
      expect(await ConsoleService.exec('{"tool":"ls","args":{}}'), isNull);

      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            if (call.method == 'consoleExec') {
              return <String, dynamic>{
                'id': 'c-2',
                'record_kind': 'command',
                'status': 'ok',
              };
            }
            if (call.method == 'consoleHistory') {
              return <String, dynamic>{
                'ok': true,
                'entries': <dynamic>[],
                'path': '',
                'shared': true,
              };
            }
            throw PlatformException(code: 'unreadable');
          });
      final entry = await ConsoleService.exec('{"tool":"ls","args":{}}');
      expect(entry, isNotNull);
      expect(entry!.receiptReadable, isFalse);
      expect(entry.receiptError, isNotEmpty);
    });

    test('aiRecords 使用 kind=ai 并保留 private/shared 事实', () async {
      MethodCall? historyCall;
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            historyCall = call;
            return <String, dynamic>{
              'ok': true,
              'path': '/private/console_history.jsonl',
              'shared': false,
              'entries': <Map<String, dynamic>>[
                <String, dynamic>{
                  'id': 'ai-1',
                  'record_kind': 'console_ai_turn',
                  'question': 'q',
                },
              ],
            };
          });
      final records = await ConsoleService.aiRecords();
      expect(records.single.id, 'ai-1');
      expect(historyCall!.method, 'consoleHistory');
      expect(historyCall!.arguments['kind'], 'ai');
      final page = await ConsoleService.aiHistoryPage();
      expect(page.shared, isFalse);
      expect(page.path, '/private/console_history.jsonl');
    });

    test('appendAiTurn/appendAudit/validateCommand 走约定方法', () async {
      final calls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            calls.add(call);
            if (call.method == 'consoleValidate') {
              return <String, dynamic>{
                'ok': true,
                'status': 'ok',
                'tool': 'ls',
                'args': <String, dynamic>{},
              };
            }
            return <String, dynamic>{
              'ok': true,
              'id': 'written-1',
              'shared': true,
              'record_bytes': 42,
            };
          });
      final turn = await ConsoleService.appendAiTurn(<String, dynamic>{
        'record_kind': 'console_ai_turn',
        'question': 'q',
      });
      final audit = await ConsoleService.appendAudit(<String, dynamic>{
        'record_kind': 'console_ai_audit',
        'event': 'suggestion_presented',
      });
      final validation = await ConsoleService.validateCommand(
        '{"tool":"ls","args":{}}',
      );
      expect(turn.ok, isTrue);
      expect(audit.recordBytes, 42);
      expect(validation['ok'], isTrue);
      expect(
        calls.map((c) => c.method),
        containsAll(<String>[
          'consoleAiTurn',
          'consoleAudit',
          'consoleValidate',
        ]),
      );
    });

    test('validateAiCommand 先执行本地只读策略', () async {
      final nativeCalls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            nativeCalls.add(call);
            return <String, dynamic>{
              'ok': true,
              'status': 'ok',
              'tool': 'ls',
              'args': <String, dynamic>{},
            };
          });
      final denied = await ConsoleService.validateAiCommand(
        '{"tool":"exec","args":{"cmd":"id"}}',
      );
      expect(denied.allowed, isFalse);
      expect(denied.decision, ConsolePolicyDecision.denied);
      expect(nativeCalls, isEmpty);

      final allowed = await ConsoleService.validateAiCommand(
        '{"tool":"ls","args":{"path":"/sdcard"}}',
      );
      expect(allowed.allowed, isTrue);
      expect(allowed.ok, isTrue);
      expect(nativeCalls.single.method, 'consoleValidate');
    });
  });
}
