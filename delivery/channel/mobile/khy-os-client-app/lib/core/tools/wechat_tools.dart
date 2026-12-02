import 'tool_engine.dart';
import '../wechat/wechat_file_transfer_sender.dart';

/// Creates, but does not register, the fixed-recipient WeChat send tool.
ToolDef createWechatSendFileTransferTool(WechatFileTransferSender sender) {
  String? validate(Map<String, dynamic> args) {
    if (args.length != 1 || !args.containsKey('message')) {
      return '参数必须且只能包含 message';
    }
    final message = args['message'];
    if (message is! String) return 'message 必须是字符串';
    if (message.trim().isEmpty) return 'message 不能为空';
    if (message.length > sender.maxBodyLength) {
      return 'message 不能超过 ${sender.maxBodyLength} 字';
    }
    return null;
  }

  ToolResult invalid(String code, String message) => ToolResult(
    success: false,
    output: message,
    metadata: {
      'state': 'failed',
      'code': code,
      'message': message,
      'stage': 'validate',
      'dispatch': false,
      'mayHaveOccurred': false,
      'retryable': false,
      'verification': const {
        'foreground': false,
        'title': false,
        'composerCleared': false,
        'newBubble': false,
      },
    },
  );

  return ToolDef(
    name: 'wechat_send_file_transfer',
    description: '向固定收件人“文件传输助手”发送精确消息；只有验证成功才返回成功，未知结果禁止重试。',
    permission: PermissionLevel.ask,
    inputSchema: {
      'type': 'object',
      'properties': {
        'message': {
          'type': 'string',
          'minLength': 1,
          'maxLength': sender.maxBodyLength,
          'description': '精确消息正文；不支持收件人或应用参数。',
        },
      },
      'required': ['message'],
      'additionalProperties': false,
    },
    execute: (args) async {
      final error = validate(args);
      if (error != null) return invalid('invalid_args', error);
      final WechatSendReceipt receipt;
      try {
        receipt = await sender.send(args['message'] as String);
      } catch (e) {
        final previous = sender.currentReceipt;
        if (previous != null) {
          return ToolResult(
            success: previous.success,
            output: previous.message,
            metadata: previous.toMetadata(),
          );
        }
        return ToolResult(
          success: false,
          output: '微信发送调用异常，结果未知；请勿自动重发',
          metadata: const WechatSendReceipt(
            state: WechatSendState.unknown,
            code: 'sender_exception',
            message: '微信发送调用异常，结果未知；请勿自动重发',
            stage: 'dispatch',
            dispatch: true,
            verification: WechatVerification(
              foreground: false,
              title: false,
              composerCleared: false,
              newBubble: false,
            ),
            mayHaveOccurred: true,
            retryable: false,
          ).toMetadata(),
        );
      }
      return ToolResult(
        success: receipt.success,
        output: receipt.message,
        metadata: receipt.toMetadata(),
      );
    },
    tags: const ['wechat', 'message'],
  );
}
