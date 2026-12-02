/// Pure intent gate for the fixed-recipient WeChat tool.
///
/// This is deliberately precision-first: false negatives are safer than sending
/// a message the user did not clearly request.
class WechatTaskScope {
  static final _wechat = RegExp('微信|文件传输助手|wechat', caseSensitive: false);
  static final _sendIntent = RegExp(
    '发送|发消息|发一句|发一条|发个|发一段|发一下|发给|告诉|通知|提醒|留言|(?:跟|和|向).{0,8}说',
  );
  static final _negation = RegExp('不要|别|禁止|不需要|无需|不许|不准');
  static final _question = RegExp('？|\\?|怎么|如何|怎样|为什么|是否|能不能|可不可以');
  static final _queryOnly = RegExp('查看|查询|打开|有什么|哪些|多少|未读|消息列表');

  static bool isFileTransferSendTask(String text) {
    if (text.trim().isEmpty) return false;
    if (_negation.hasMatch(text) || _question.hasMatch(text)) return false;
    if (!_wechat.hasMatch(text) || !_sendIntent.hasMatch(text)) return false;
    // Pure queries are not send requests even if they contain a quoted command.
    final withoutCommand = text.replaceAll(_sendIntent, '');
    if (_queryOnly.hasMatch(withoutCommand)) return false;
    // A named recipient other than the fixed File Transfer chat is out of scope.
    final otherRecipient = RegExp(
      '(?:告诉|通知|提醒|发送给|发给)\\s*(?!文件传输助手)([\\u4e00-\\u9fff]{2,8})',
    );
    return !otherRecipient.hasMatch(text);
  }

  /// A quoted body is the safest deterministic extraction when present.
  static String? extractQuotedBody(String text) {
    for (final pattern in const [
      r'“([^”]+)”',
      r'"([^"]+)"',
      r'‘([^’]+)’',
      r"'([^']+)'",
    ]) {
      final match = RegExp(pattern, dotAll: true).firstMatch(text);
      final body = match?.group(1);
      if (body != null && body.trim().isNotEmpty) return body;
    }
    return null;
  }

  /// The model may rephrase the request, but it may not invent or rewrite the
  /// message. Accept only an exact continuous substring of the user's text.
  static bool isExactBodySubstring(String body, String userText) =>
      body.trim().isNotEmpty && userText.contains(body);

  static bool shouldIgnoreWeChatRequest(String text) =>
      _wechat.hasMatch(text) && !isFileTransferSendTask(text);
}
