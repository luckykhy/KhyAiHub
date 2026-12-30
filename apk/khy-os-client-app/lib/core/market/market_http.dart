import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

import 'direct_market_models.dart';

class MarketUrlGuard {
  MarketUrlGuard._();

  static final Map<String, List<InternetAddress>> _dns =
      <String, List<InternetAddress>>{};
  static final Map<String, DateTime> _dnsAt = <String, DateTime>{};

  static Uri requireHttpsPublic(String raw) {
    final uri = Uri.tryParse(raw.trim());
    if (uri == null || uri.scheme != 'https' || uri.host.isEmpty) {
      throw const DirectMarketException('插件源地址必须是完整 HTTPS URL');
    }
    if (uri.userInfo.isNotEmpty) {
      throw const DirectMarketException('插件源 URL 不允许内嵌用户名或密码');
    }
    if (uri.hasFragment) {
      throw const DirectMarketException('插件源 URL 不允许 fragment');
    }
    if (uri.hasPort && uri.port != 443) {
      throw const DirectMarketException('插件源只允许默认 HTTPS 端口 443');
    }
    final host = uri.host.toLowerCase();
    if (host == 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local')) {
      throw const DirectMarketException('插件源不允许指向本机或局域网域名');
    }
    final address = InternetAddress.tryParse(host);
    if (address != null && !_isPublic(address)) {
      throw const DirectMarketException('插件源不允许指向私网、回环或保留地址');
    }
    return uri;
  }

  static Future<void> checkResolved(String raw) async {
    final uri = requireHttpsPublic(raw);
    final host = uri.host.toLowerCase();
    if (InternetAddress.tryParse(host) != null) return;
    final cached = _dns[host];
    final at = _dnsAt[host];
    if (cached != null &&
        at != null &&
        DateTime.now().difference(at) < const Duration(minutes: 5)) {
      _ensurePublic(cached, host);
      return;
    }
    List<InternetAddress> addresses;
    try {
      addresses = await InternetAddress.lookup(host);
    } on SocketException {
      throw DirectMarketException('无法解析插件源主机 $host，请检查网络或 DNS');
    }
    if (addresses.isEmpty) {
      throw DirectMarketException('插件源主机 $host 没有解析结果');
    }
    _ensurePublic(addresses, host);
    _dns[host] = addresses;
    _dnsAt[host] = DateTime.now();
  }

  static void _ensurePublic(List<InternetAddress> addresses, String host) {
    if (addresses.any((address) => !_isPublic(address))) {
      throw DirectMarketException('插件源主机 $host 解析到非公网地址，已拒绝');
    }
  }

  static bool _isPublic(InternetAddress address) {
    final bytes = address.rawAddress;
    if (bytes.length == 4) {
      final a = bytes[0];
      final b = bytes[1];
      if (a == 0 || a == 10 || a == 127) return false;
      if (a == 100 && b >= 64 && b <= 127) return false;
      if (a == 169 && b == 254) return false;
      if (a == 172 && b >= 16 && b <= 31) return false;
      if (a == 192 && b == 168) return false;
      if (a == 192 && b == 0 && bytes[2] == 2) return false;
      if (a == 192 && b == 0 && bytes[2] == 0) return false;
      if (a == 198 && (b == 18 || b == 19 || b == 51)) return false;
      if (a == 203 && b == 0 && bytes[2] == 113) return false;
      if (a >= 224) return false;
      return true;
    }
    if (bytes.length == 16) {
      if (bytes.every((byte) => byte == 0)) return false;
      if (bytes.take(10).every((byte) => byte == 0) &&
          bytes[10] == 0xff &&
          bytes[11] == 0xff) {
        return _isPublic(InternetAddress.fromRawAddress(bytes.sublist(12)));
      }
      if ((bytes[0] & 0xfe) == 0xfc) return false;
      if (bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80) return false;
      if (bytes[0] == 0xff) return false;
      return true;
    }
    return false;
  }
}

class MarketHttpClient {
  MarketHttpClient({
    http.Client? client,
    this.maxJsonBytes = 2 * 1024 * 1024,
    this.checkDns = true,
  }) : _client = client ?? http.Client();

  final http.Client _client;
  final int maxJsonBytes;
  final bool checkDns;

  Future<Map<String, dynamic>> getJson(
    Uri uri, {
    Map<String, String> headers = const {},
  }) async {
    final response = await _send('GET', uri, headers: headers);
    return _json(response);
  }

  Future<Map<String, dynamic>> postJson(
    Uri uri, {
    Map<String, dynamic> body = const <String, dynamic>{},
    Map<String, String> headers = const <String, String>{},
  }) async {
    final response = await _send(
      'POST',
      uri,
      headers: <String, String>{'content-type': 'application/json', ...headers},
      body: utf8.encode(jsonEncode(body)),
    );
    return _json(response);
  }

  Future<http.Response> _send(
    String method,
    Uri uri, {
    Map<String, String> headers = const <String, String>{},
    List<int>? body,
  }) async {
    var current = MarketUrlGuard.requireHttpsPublic(uri.toString());
    var currentMethod = method;
    var currentBody = body;
    for (var hop = 0; hop < 6; hop += 1) {
      if (checkDns) await MarketUrlGuard.checkResolved(current.toString());
      final request = http.Request(currentMethod, current)
        ..followRedirects = false
        ..headers.addAll(headers);
      if (currentBody != null) request.bodyBytes = currentBody;
      final response = await _client
          .send(request)
          .timeout(
            const Duration(seconds: 15),
            onTimeout: () => throw const DirectMarketException(
              '插件源请求超时 (15s)：请检查网络后重试',
              code: 'timeout',
            ),
          );
      final location = response.headers['location'];
      if (response.statusCode >= 300 &&
          response.statusCode < 400 &&
          location != null) {
        await response.stream.drain<void>();
        current = MarketUrlGuard.requireHttpsPublic(
          current.resolve(location).toString(),
        );
        if (response.statusCode == 301 ||
            response.statusCode == 302 ||
            response.statusCode == 303) {
          currentMethod = 'GET';
          currentBody = null;
        }
        continue;
      }
      final bytes = await _readBounded(response, maxJsonBytes);
      return http.Response.bytes(
        bytes,
        response.statusCode,
        headers: response.headers,
        reasonPhrase: response.reasonPhrase,
        isRedirect: response.isRedirect,
      );
    }
    throw const DirectMarketException(
      '插件源重定向超过 5 跳，已拒绝',
      code: 'redirect_limit',
    );
  }

  Future<List<int>> _readBounded(
    http.StreamedResponse response,
    int cap,
  ) async {
    final declared = response.contentLength;
    if (declared != null && declared > cap) {
      await response.stream.drain<void>();
      throw DirectMarketException('插件源响应超过 $cap 字节上限，已拒绝', code: 'too_large');
    }
    final out = BytesBuilder(copy: false);
    await for (final chunk in response.stream) {
      out.add(chunk);
      if (out.length > cap) {
        await response.stream.drain<void>();
        throw DirectMarketException('插件源响应超过 $cap 字节上限，已拒绝', code: 'too_large');
      }
    }
    return out.takeBytes();
  }

  Map<String, dynamic> _json(http.Response response) {
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw DirectMarketException(
        '插件源 HTTP ${response.statusCode}：${response.reasonPhrase ?? '请求失败'}。修复：稍后重试或检查源地址。',
        code: 'http_${response.statusCode}',
      );
    }
    try {
      final decoded = jsonDecode(utf8.decode(response.bodyBytes));
      if (decoded is! Map) throw const FormatException('根节点不是对象');
      return Map<String, dynamic>.from(decoded);
    } catch (error) {
      throw DirectMarketException(
        '插件源返回的 JSON 无法解析：$error',
        code: 'invalid_json',
      );
    }
  }

  void close() => _client.close();
}
