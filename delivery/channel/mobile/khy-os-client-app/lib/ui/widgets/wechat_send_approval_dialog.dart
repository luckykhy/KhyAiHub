import 'package:flutter/material.dart';

/// Exact-action confirmation for the one supported WeChat recipient.
///
/// This is intentionally separate from the dangerous-command dialog: the user
/// is approving an external message with a specific body, not a shell command.
Future<bool> showWechatSendApprovalDialog(
  BuildContext context, {
  required String message,
}) async {
  final scheme = Theme.of(context).colorScheme;
  return await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('微信消息发送确认'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('收件人：文件传输助手'),
              const SizedBox(height: 12),
              Text('消息正文：'),
              const SizedBox(height: 6),
              Container(
                width: double.maxFinite,
                constraints: const BoxConstraints(maxHeight: 240),
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: scheme.surfaceContainerHighest,
                  borderRadius: BorderRadius.circular(8),
                ),
                child: SingleChildScrollView(child: SelectableText(message)),
              ),
              const SizedBox(height: 12),
              Text(
                '确认后将向微信发送一条真实消息。请核对收件人和完整正文。',
                style: TextStyle(color: scheme.onSurfaceVariant),
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('取消'),
            ),
            ElevatedButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('确认发送'),
            ),
          ],
        ),
      ) ??
      false;
}
