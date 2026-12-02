import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/amoo_chat_service.dart';
import 'package:khy_os_client/core/services/audit_log.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.khyos.khy_os_client/device');
  late Directory auditDir;
  final calls = <MethodCall>[];

  setUp(() {
    auditDir = Directory.systemTemp.createTempSync('khy_apex_fallback_audit');
    AuditLog.useDirectoryForTest(auditDir);
    calls.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      if (call.method == 'amooAsk') {
        final screen = (call.arguments as Map)['route'] == 'screen';
        return <String, Object?>{
          'ok': true,
          'job': screen ? 'screen-job' : 'direct-job',
          'state': 'running',
          'via': screen ? 'screen' : 'direct',
        };
      }
      if (call.method == 'amooAskResult') {
        final onScreen = calls.any((c) =>
            c.method == 'amooAsk' &&
            (c.arguments as Map)['route'] == 'screen');
        if (!onScreen) {
          return <String, Object?>{
            'ok': true,
            'state': 'failed',
            'error': 'apex-unavailable: hidden-api-denied',
            'via': 'direct',
          };
        }
        return <String, Object?>{
          'ok': true,
          'state': 'done',
          'reply': '读屏回答',
          'via': 'screen',
        };
      }
      if (call.method == 'amooAskStop') return <String, Object?>{'ok': true};
      return <String, Object?>{};
    });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
    AuditLog.useDirectoryForTest(null);
    auditDir.deleteSync(recursive: true);
  });

  test('target-36 hidden API denial falls back to screen with same prompt', () async {
    const prompt = '完整保留这段问题';
    final started = await AmooChatService.ask(prompt);
    expect(started.ok, isTrue);
    expect(started.via, AmooTransport.direct);

    final resent = await AmooChatService.poll();
    expect(resent.state, AmooAskState.running);
    final outcome = await AmooChatService.poll();
    expect(outcome.state, AmooAskState.done);
    expect(outcome.reply, '读屏回答');
    expect(outcome.via, AmooTransport.screen);

    final asks = calls.where((c) => c.method == 'amooAsk').toList();
    expect(asks.length, 2);
    expect((asks.last.arguments as Map)['route'], 'screen');
    expect((asks.last.arguments as Map)['prompt'], prompt);
  });

  test('stop keeps its existing MethodChannel contract', () async {
    expect(await AmooChatService.stop(), isTrue);
    expect(calls.single.method, 'amooAskStop');
  });
}
