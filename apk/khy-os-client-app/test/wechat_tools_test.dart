import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tools/tool_engine.dart';
import 'package:khy_os_client/core/tools/wechat_tools.dart';
import 'package:khy_os_client/core/wechat/wechat_file_transfer_sender.dart';

class FakeSender extends WechatFileTransferSender {
  FakeSender(this.receipt);

  final WechatSendReceipt receipt;
  int calls = 0;
  String? received;

  @override
  Future<WechatSendReceipt> send(String body) async {
    calls++;
    received = body;
    return receipt;
  }
}

WechatSendReceipt receipt(WechatSendState state, {String code = 'verified'}) =>
    WechatSendReceipt(
      state: state,
      code: code,
      message: state == WechatSendState.verified ? '已发送' : '未确认发送',
      stage: 'verify',
      dispatch: state != WechatSendState.failed,
      verification: const WechatVerification(
        foreground: true,
        title: true,
        composerCleared: true,
        newBubble: true,
      ),
      mayHaveOccurred: state != WechatSendState.failed,
      retryable: state == WechatSendState.failed,
      windowId: 11,
      generation: 2,
    );

void main() {
  test('schema is exact and permission requires approval', () {
    final tool = createWechatSendFileTransferTool(
      FakeSender(receipt(WechatSendState.verified)),
    );
    expect(tool.name, 'wechat_send_file_transfer');
    expect(tool.permission, PermissionLevel.ask);
    expect(tool.inputSchema['required'], ['message']);
    expect(tool.inputSchema['additionalProperties'], isFalse);
    expect(tool.inputSchema['properties'].containsKey('recipient'), isFalse);
    expect(tool.inputSchema['properties'].containsKey('packageName'), isFalse);
    expect(tool.inputSchema['properties']['message']['maxLength'], 2000);
  });

  test('valid args pass exact text without normalization', () async {
    final sender = FakeSender(receipt(WechatSendState.verified));
    final tool = createWechatSendFileTransferTool(sender);
    final result = await tool.execute({'message': ' 原文\n'});
    expect(result.success, isTrue);
    expect(sender.calls, 1);
    expect(sender.received, ' 原文\n');
    expect(result.metadata?['state'], 'verified');
  });

  test('invalid args never reach sender', () async {
    final sender = FakeSender(receipt(WechatSendState.verified));
    final tool = createWechatSendFileTransferTool(sender);
    for (final args in <Map<String, dynamic>>[
      {},
      {'message': ''},
      {'message': 'x' * 2001},
      {'message': 42},
      {'message': 'hi', 'recipient': '文件传输助手'},
      {'message': 'hi', 'packageName': 'com.tencent.mm'},
    ]) {
      final result = await tool.execute(args);
      expect(result.success, isFalse);
      expect(result.metadata?['code'], 'invalid_args');
      expect(result.metadata?['dispatch'], isFalse);
    }
    expect(sender.calls, 0);
  });

  test(
    'failed and unknown receipts remain failures with structured metadata',
    () async {
      for (final state in [WechatSendState.failed, WechatSendState.unknown]) {
        final tool = createWechatSendFileTransferTool(
          FakeSender(receipt(state, code: state.name)),
        );
        final result = await tool.execute({'message': 'hi'});
        expect(result.success, isFalse);
        expect(result.metadata?['state'], state.name);
        expect(result.metadata?['code'], state.name);
        expect(result.metadata?['windowId'], 11);
        expect(result.metadata?['verification'], isA<Map<String, dynamic>>());
      }
    },
  );

  test('sender exception is a structured failure', () async {
    final sender = _ThrowingSender();
    final tool = createWechatSendFileTransferTool(sender);
    final result = await tool.execute({'message': 'hi'});
    expect(result.success, isFalse);
    expect(result.metadata?['code'], 'sender_exception');
    expect(result.metadata?['state'], 'unknown');
    expect(result.metadata?['mayHaveOccurred'], isTrue);
    expect(result.metadata?['retryable'], isFalse);
  });
}

class _ThrowingSender extends FakeSender {
  _ThrowingSender() : super(receipt(WechatSendState.failed));

  @override
  Future<WechatSendReceipt> send(String body) async => throw StateError('boom');
}
