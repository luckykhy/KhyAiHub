import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/wechat/wechat_task_scope.dart';

void main() {
  group('high-confidence positive requests', () {
    for (final text in [
      '用微信给文件传输助手发送：明天下午三点开会',
      '帮我在微信发一条消息给文件传输助手',
      '通过微信告诉文件传输助手我已到家',
      '微信通知文件传输助手：会议取消',
      '给文件传输助手发一句晚安',
      'WeChat 发送 hello 到文件传输助手',
      '给微信文件传输助手发送消息：明天下午三点开会',
      '帮我跟微信文件传输助手说我到家了',
      '向文件传输助手留言“记得带伞”',
      '在微信里给文件传输助手发个“收到”',
    ]) {
      test(text, () {
        expect(WechatTaskScope.isFileTransferSendTask(text), isTrue);
        expect(WechatTaskScope.shouldIgnoreWeChatRequest(text), isFalse);
      });
    }
  });

  group('negations are never routed', () {
    for (final text in [
      '不要用微信发送消息',
      '别给文件传输助手发消息',
      '禁止微信通知文件传输助手',
      '我不需要通过微信告诉文件传输助手',
      '无需微信发送',
    ]) {
      test(text, () {
        expect(WechatTaskScope.isFileTransferSendTask(text), isFalse);
      });
    }
  });

  group('questions and pure queries are never routed', () {
    for (final text in [
      '微信怎么发送文件？',
      '如何用微信通知文件传输助手?',
      '能不能给文件传输助手发送消息',
      '微信有哪些功能',
      '查看微信未读消息',
      '打开微信',
      '文件传输助手在哪里',
      '微信发消息怎么收费',
    ]) {
      test(text, () {
        expect(WechatTaskScope.isFileTransferSendTask(text), isFalse);
      });
    }
  });

  test('quoted bodies are extracted without model rewriting', () {
    expect(
      WechatTaskScope.extractQuotedBody('跟文件传输助手说“khy-os 视觉 Agent 测试消息”'),
      'khy-os 视觉 Agent 测试消息',
    );
    expect(
      WechatTaskScope.extractQuotedBody('给文件传输助手发送："明天下午三点开会"'),
      '明天下午三点开会',
    );
    expect(WechatTaskScope.extractQuotedBody('微信告诉张三我到了'), isNull);
  });

  test('model body must be an exact substring of the user request', () {
    const request = '给微信文件传输助手发送消息：khy-os 视觉 Agent 测试消息';
    expect(
      WechatTaskScope.isExactBodySubstring('khy-os 视觉 Agent 测试消息', request),
      isTrue,
    );
    expect(
      WechatTaskScope.isExactBodySubstring('khyos视觉测试消息', request),
      isFalse,
    );
    expect(WechatTaskScope.isExactBodySubstring('', request), isFalse);
    expect(WechatTaskScope.isExactBodySubstring('你好', '给文件传输助手发一句晚安'), isFalse);
  });

  test('other recipients and ambiguous messages stay out of scope', () {
    expect(WechatTaskScope.isFileTransferSendTask('微信告诉张三我到了'), isFalse);
    expect(WechatTaskScope.isFileTransferSendTask('微信发给张三我到了'), isFalse);
    expect(WechatTaskScope.isFileTransferSendTask('微信发给文件传输助手我到了'), isTrue);
    expect(WechatTaskScope.isFileTransferSendTask('发一条消息'), isFalse);
    expect(WechatTaskScope.isFileTransferSendTask('微信在吗'), isFalse);
    expect(WechatTaskScope.isFileTransferSendTask('   '), isFalse);
  });
}
