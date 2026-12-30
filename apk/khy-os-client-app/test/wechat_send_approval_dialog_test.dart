import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/ui/widgets/wechat_send_approval_dialog.dart';

void main() {
  testWidgets('shows fixed recipient and exact body, confirms once', (
    tester,
  ) async {
    const body = 'khy-os 视觉 Agent 测试消息';
    bool? result;

    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => Scaffold(
            body: TextButton(
              onPressed: () async {
                result = await showWechatSendApprovalDialog(
                  context,
                  message: body,
                );
              },
              child: const Text('open'),
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.text('收件人：文件传输助手'), findsOneWidget);
    expect(find.text(body), findsOneWidget);
    expect(find.textContaining('真实消息'), findsOneWidget);

    await tester.tap(find.text('确认发送'));
    await tester.pumpAndSettle();
    expect(result, isTrue);
  });

  testWidgets('dismissal denies the send', (tester) async {
    bool? result;

    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => Scaffold(
            body: TextButton(
              onPressed: () async {
                result = await showWechatSendApprovalDialog(
                  context,
                  message: '测试',
                );
              },
              child: const Text('open'),
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(result, isFalse);
  });
}
