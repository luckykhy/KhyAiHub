import 'dart:convert';

import 'package:http/http.dart' as http;

import 'amoo_mirror_api.dart';
import 'amoo_mirror_errors.dart';
import 'amoo_mirror_models.dart';

/// 自动发现 chat-mirror 服务：扫描本机常见端口，GET /health，
/// 返回 service == "chat-mirror" 的端点。
///
/// 为什么需要：用户在新手机上装 khy 后，chat-mirror 可能已经在跑（Termux
/// 或 Amoo 自带），但端口不固定——扫描比让用户手填端点快得多。
/// 扫描失败返回 null（未发现），不抛——发现不了是正常态，不是错误。
Future<String?> discoverChatMirror({
  http.Client? client,
  List<int> ports = const [8787, 8931, 8899, 3000, 5000],
  Duration timeout = const Duration(seconds: 2),
}) async {
  final c = client ?? http.Client();
  try {
    for (final port in ports) {
      final uri = Uri.parse('http://127.0.0.1:$port/health');
      try {
        final resp = await c.get(uri).timeout(timeout);
        if (resp.statusCode != 200) continue;
        final body = jsonDecode(utf8.decode(resp.bodyBytes)) as Map;
        if (body['service'] == 'chat-mirror') {
          return 'http://127.0.0.1:$port';
        }
      } catch (_) {
        // 端口没监听 / 超时 / 非 JSON → 试下一个
        continue;
      }
    }
  } finally {
    if (client == null) c.close();
  }
  return null;
}

/// chat-mirror 契约适配器：把 /v1/threads + /v1/messages 翻译成 khy 的
/// AmooMirrorSession + AmooMirrorMessage 模型。
///
/// 为什么单独一个类：chat-mirror 的 wire 格式与 khy 原有 /sessions 契约
/// 完全不同（路径、响应信封、字段名、id 类型、时间格式都不同）。塞进
/// AmooMirrorApi 会污染那个类的纯度——它现在是零业务判断的纯 HTTP 客户端。
/// 适配器只管翻译，不碰网络。
class ChatMirrorAdapter {
  ChatMirrorAdapter({
    required this.baseUrl,
    required this.tokenProvider,
    http.Client? client,
  }) : _client = client;

  final String baseUrl;
  final Future<String?> Function() tokenProvider;
  final http.Client? _client;

  /// chat-mirror /v1/threads → AmooMirrorSession 列表。
  ///
  /// chat-mirror wire: {ok, data: [{id(int), thread(string), message_count(int?),
  ///   last_time(string ISO)}]}
  /// khy model: AmooMirrorSession(id:String, title, updatedAt:epoch_ms,
  ///   lastPreview, messageCount, agentKey, compacted)
  Future<AmooMirrorSessionsPage> fetchSessions() async {
    final raw = await _getJson(Uri.parse('$baseUrl/v1/threads'));
    if (raw is! Map) {
      throw const AmooMirrorApiException(
        kind: AmooMirrorErrorKind.badResponse,
        detail: '/v1/threads 应答不是 JSON 对象',
      );
    }
    final data = raw['data'];
    if (data is! List) {
      throw const AmooMirrorApiException(
        kind: AmooMirrorErrorKind.badResponse,
        detail: '/v1/threads 缺 data 或 data 不是数组',
      );
    }
    final sessions = <AmooMirrorSession>[];
    for (final rawSession in data) {
      if (rawSession is! Map) continue;
      // chat-mirror 用 thread(string) 作会话标识，不是 id(int)
      final thread = rawSession['thread'] is String ? rawSession['thread'] as String : '';
      if (thread.isEmpty) continue;
      // 字段名与 khy 契约不同：count / last_ts
      final updatedAt = _isoToEpochMs(rawSession['last_ts'] as String?);
      final msgCount = rawSession['count'];
      sessions.add(AmooMirrorSession(
        id: thread,
        title: thread,
        updatedAt: updatedAt,
        lastPreview: '',
        messageCount: msgCount is num ? msgCount.toInt() : 0,
        agentKey: thread,
        compacted: false,
      ));
    }
    return AmooMirrorSessionsPage(sessions, hasMore: data.length >= 50);
  }

  /// chat-mirror /v1/messages → AmooMirrorMessage 列表。
  ///
  /// chat-mirror wire: {ok, data: [{id(int), thread(string), role(string),
  ///   content(string), ts(string ISO), meta({})}], next_since(int|null)}
  /// khy model: AmooMirrorMessage(id:String, sessionId, timestamp:epoch_ms,
  ///   role, blocks:[AmooMirrorTextBlock])
  Future<AmooMirrorMessagesPage> fetchMessages(
    String threadId, {
    int? since,
  }) async {
    final query = <String, String>{'thread': threadId, 'limit': '200'};
    if (since != null) query['since'] = '$since';
    final uri = Uri.parse('$baseUrl/v1/messages')
        .replace(queryParameters: query);
    final raw = await _getJson(uri);
    if (raw is! Map) {
      throw const AmooMirrorApiException(
        kind: AmooMirrorErrorKind.badResponse,
        detail: '/v1/messages 应答不是 JSON 对象',
      );
    }
    final data = raw['data'];
    if (data is! List) {
      throw const AmooMirrorApiException(
        kind: AmooMirrorErrorKind.badResponse,
        detail: '/v1/messages 缺 data 或 data 不是数组',
      );
    }
    final items = <AmooMirrorMessage>[];
    for (final rawMsg in data) {
      if (rawMsg is! Map) continue;
      final id = rawMsg['id'];
      if (id == null) continue;
      final role = AmooMirrorRole.parse(rawMsg['role']);
      if (role == null) continue;
      final content = rawMsg['content'];
      if (content is! String) continue;
      final ts = rawMsg['ts'];
      final timestamp = ts is String ? _isoToEpochMs(ts) : 0;
      if (timestamp == 0) continue;
      items.add(AmooMirrorMessage(
        id: '$id',
        sessionId: threadId,
        timestamp: timestamp,
        role: role,
        blocks: [AmooMirrorTextBlock(content)],
      ));
    }
    final nextSince = raw['next_since'];
    return AmooMirrorMessagesPage(
      items: items,
      nextCursor: since != null && nextSince is num && nextSince > since
          ? AmooMirrorCursor(nextSince.toInt(), '$nextSince')
          : null,
      hasMore: nextSince is num && nextSince > (since ?? 0),
    );
  }

  /// 自包含 HTTP GET（token 注入 + 超时 + 错误分类）。
  Future<Object?> _getJson(Uri uri) async {
    final token = await tokenProvider();
    final trimmed = token?.trim() ?? '';
    final headers = <String, String>{'Accept': 'application/json'};
    if (trimmed.isNotEmpty) {
      headers['Authorization'] = 'Bearer $trimmed';
    }
    final client = _client ?? http.Client();
    try {
      final resp = await client.get(uri, headers: headers).timeout(
        const Duration(seconds: 10),
        onTimeout: () => throw const AmooMirrorApiException(
          kind: AmooMirrorErrorKind.timeout,
          detail: '请求超时',
        ),
      );
      if (resp.statusCode < 200 || resp.statusCode >= 300) {
        final body = utf8.decode(resp.bodyBytes, allowMalformed: true);
        throw AmooMirrorApiException(
          kind: amooMirrorKindForStatus(resp.statusCode),
          status: resp.statusCode,
          retryAfter: resp.headers['retry-after'],
          detail: _snippet(body),
        );
      }
      return jsonDecode(utf8.decode(resp.bodyBytes, allowMalformed: true));
    } on AmooMirrorApiException {
      rethrow;
    } on FormatException catch (e) {
      throw AmooMirrorApiException(
        kind: AmooMirrorErrorKind.badResponse,
        detail: '应答不是合法 JSON: ${_snippet('$e')}',
      );
    } catch (e) {
      throw AmooMirrorApiException(
        kind: AmooMirrorErrorKind.transport,
        detail: _snippet('$e'),
      );
    }
  }
}

/// ISO 8601 字符串 → epoch ms。解析失败返回 0（不猜）。
int _isoToEpochMs(String? iso) {
  if (iso == null || iso.isEmpty) return 0;
  try {
    final dt = DateTime.parse(iso);
    return dt.millisecondsSinceEpoch;
  } catch (_) {
    return 0;
  }
}

String _snippet(String body) {
  final flat = body.replaceAll(RegExp(r'\s+'), ' ').trim();
  if (flat.length <= 200) return flat;
  return '${flat.substring(0, 200)}…';
}
