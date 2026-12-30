import 'package:flutter/services.dart';

import '../config/built_in_keys.dart';

/// Process-memory holder for the Amoo loopback bearer.
///
/// The native side generates and encrypts the per-install token with Android
/// Keystore. Dart only receives it over the existing device MethodChannel and
/// keeps it in memory; it is never written to AppConfig, the key pool, or logs.
class AmooLocalCredential {
  AmooLocalCredential({Future<String?> Function()? loader})
    : _loader = loader ?? _loadFromNative;

  static final AmooLocalCredential instance = AmooLocalCredential();

  static const _channel = MethodChannel('com.khyos.khy_os_client/device');

  final Future<String?> Function() _loader;
  String? _token;
  Future<String>? _pending;

  Future<String> token() {
    final cached = _token;
    if (cached != null && cached.isNotEmpty) return Future.value(cached);
    final pending = _pending;
    if (pending != null) return pending;
    final future = _load()
        .then((value) {
          _token = value;
          return value;
        })
        .whenComplete(() {
          _pending = null;
        });
    _pending = future;
    return future;
  }

  /// Resolves a request bearer without ever persisting the local token.
  ///
  /// A user-entered key always wins. The native token is returned only for the
  /// exact built-in Amoo loopback URL, never for a lookalike host or path.
  Future<String> resolve({
    required String baseUrl,
    required String configuredKey,
  }) async {
    final userKey = configuredKey.trim();
    if (userKey.isNotEmpty) return userKey;
    if (!isAmooLocalBaseUrl(baseUrl)) return configuredKey;
    return token();
  }

  /// Clears only process memory. The encrypted per-install token remains in the
  /// native Keystore-backed store and will be loaded again on demand.
  void clearMemory() {
    _token = null;
    _pending = null;
  }

  /// Invalidates the cached native bearer and reloads it exactly once.
  ///
  /// Concurrent callers share one native read. A user-entered key is not stored
  /// here and is therefore unaffected by this operation.
  Future<String> reload() {
    _token = null;
    final pending = _pending;
    if (pending != null) return pending;
    final future = _load()
        .then((value) {
          _token = value;
          return value;
        })
        .whenComplete(() {
          _pending = null;
        });
    _pending = future;
    return future;
  }

  Future<String> _load() async {
    final value = await _loader();
    if (value == null || value.trim().isEmpty) {
      throw StateError('Amoo 本机凭证不可用');
    }
    return value.trim();
  }

  static Future<String?> _loadFromNative() async {
    try {
      final result = await _channel.invokeMapMethod<String, dynamic>(
        'getAmooLocalToken',
      );
      if (result == null || result['ok'] != true) return null;
      final token = result['token'];
      return token is String && token.isNotEmpty ? token : null;
    } catch (_) {
      return null;
    }
  }
}
