/// Native desktop remote-control screen for F-03.
///
/// The scanned `/r#p=<code>` link now stays inside the app: a preflight checks
/// reachability/pin, then an Android WebView (PlatformView
/// `khyos.pc_remote_webview`) loads the page. The WebView only trusts the
/// desktop certificate whose DER sha256 equals [kPcLinkCertSha256], only
/// navigates/requests the creation origin's `/r` paths, and exposes the token
/// bridge bound to the exact origin. Tokens are stored per exact origin by
/// [PcRemoteSessionStore]; the pair code is never persisted here.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:dio/io.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../core/services/bridge_link_tls.dart';
import '../../core/services/pc_remote_policy.dart';
import '../../core/services/pc_remote_session_store.dart';

/// Result of the short `/r/health` preflight before creating the WebView.
class PcRemotePreflightResult {
  final bool ok;
  final bool pinMismatch;
  final bool offline;
  final String message;
  final String observedFingerprint;

  const PcRemotePreflightResult._({
    required this.ok,
    required this.pinMismatch,
    required this.offline,
    required this.message,
    this.observedFingerprint = '',
  });

  const PcRemotePreflightResult.ok()
      : ok = true,
        pinMismatch = false,
        offline = false,
        message = '',
        observedFingerprint = '';

  factory PcRemotePreflightResult.pinMismatch(String message, String observed) {
    return PcRemotePreflightResult._(
      ok: false,
      pinMismatch: true,
      offline: false,
      message: message,
      observedFingerprint: observed,
    );
  }

  factory PcRemotePreflightResult.offline(String message) {
    return PcRemotePreflightResult._(
      ok: false,
      pinMismatch: false,
      offline: true,
      message: message,
    );
  }

  factory PcRemotePreflightResult.failure(String message) {
    return PcRemotePreflightResult._(
      ok: false,
      pinMismatch: false,
      offline: false,
      message: message,
    );
  }
}

typedef PcRemotePreflight = Future<PcRemotePreflightResult> Function(
  PcRemoteTarget target,
  String certPinSha256,
);

typedef PcRemoteWebViewBuilder = Widget Function(
  BuildContext context,
  Map<String, Object?> creationParams,
);

/// HTTPS preflight with fail-closed certificate pinning.
///
/// Short-lived I/O health probe (not a long-running task): connect/receive
/// timeouts are bounded per request, and a pin mismatch aborts the handshake
/// before the WebView is created. Only the pinned DER sha256 is trusted; the
/// system CA chain is irrelevant for the desktop's self-signed certificate.
Future<PcRemotePreflightResult> runPcRemotePreflight(
  PcRemoteTarget target,
  String certPinSha256, {
  Dio? dio,
}) async {
  if (!target.isHttps) {
    return PcRemotePreflightResult.failure(
      '电脑远控仅支持 HTTPS（收到 ${target.scheme}://${target.host}:${target.port}）：'
      '旧 http:// 明文地址会被 Android 网络安全策略拦截，无法在 WebView 加载。'
      '请在电脑端启用 HTTPS 远控后重新扫描最新二维码。',
    );
  }
  final client = dio ??
      Dio(
        BaseOptions(
          connectTimeout: const Duration(seconds: 4),
          receiveTimeout: const Duration(seconds: 4),
          sendTimeout: const Duration(seconds: 4),
        ),
      );
  final ownsClient = dio == null;
  String? observedFingerprint;
  try {
    final adapter = client.httpClientAdapter;
    if (adapter is IOHttpClientAdapter) {
      final httpClient = HttpClient();
      httpClient.badCertificateCallback = (cert, host, port) {
        final observed = certFingerprintOf(cert);
        observedFingerprint = observed;
        return pinMatchesFingerprint(observed, pinned: certPinSha256);
      };
      adapter.createHttpClient = () => httpClient;
    }

    final response = await client.get<dynamic>(
      target.healthUri.toString(),
      options: Options(
        responseType: ResponseType.plain,
        followRedirects: false,
        validateStatus: (_) => true,
      ),
    );
    final status = response.statusCode ?? 0;
    if (status >= 200 && status < 300) {
      return const PcRemotePreflightResult.ok();
    }
    return PcRemotePreflightResult.failure(
      '电脑远控健康检查失败（HTTP $status）：${target.healthUri} 未返回正常结果。'
      '请确认电脑端已启动「远程控制」且端口 ${target.port} 正确；电脑端为旧版本时请更新后重试。',
    );
  } on DioException catch (e) {
    final observed = observedFingerprint;
    if (observed != null &&
        !pinMatchesFingerprint(observed, pinned: certPinSha256)) {
      return PcRemotePreflightResult.pinMismatch(
        PcRemotePolicy.describeRemoteState(
          state: PcRemoteStates.error,
          code: PcRemoteErrorCodes.sslPinMismatch,
          origin: target.origin,
          pinnedFingerprint: certPinSha256,
          observedFingerprint: observed,
        ),
        observed,
      );
    }
    final detail = switch (e.type) {
      DioExceptionType.connectionTimeout ||
      DioExceptionType.receiveTimeout ||
      DioExceptionType.sendTimeout =>
        '连接超时',
      DioExceptionType.connectionError => '网络连接失败',
      DioExceptionType.badCertificate => 'TLS 证书校验失败',
      _ => e.message?.trim().isNotEmpty == true ? e.message!.trim() : e.type.name,
    };
    return PcRemotePreflightResult.offline(
      PcRemotePolicy.describeRemoteState(
        state: PcRemoteStates.offline,
        origin: target.origin,
        message: detail,
      ),
    );
  } catch (e) {
    final observed = observedFingerprint;
    if (observed != null &&
        !pinMatchesFingerprint(observed, pinned: certPinSha256)) {
      return PcRemotePreflightResult.pinMismatch(
        PcRemotePolicy.describeRemoteState(
          state: PcRemoteStates.error,
          code: PcRemoteErrorCodes.sslPinMismatch,
          origin: target.origin,
          pinnedFingerprint: certPinSha256,
          observedFingerprint: observed,
        ),
        observed,
      );
    }
    return PcRemotePreflightResult.offline(
      PcRemotePolicy.describeRemoteState(
        state: PcRemoteStates.offline,
        origin: target.origin,
        message: '$e',
      ),
    );
  } finally {
    if (ownsClient) {
      try {
        client.close(force: true);
      } catch (_) {}
    }
  }
}

enum _PcRemotePhase { invalid, preflighting, ready, failed }

class PcRemoteScreen extends StatefulWidget {
  const PcRemoteScreen({
    super.key,
    required this.url,
    this.sessionStore,
    this.preflight,
    this.webViewBuilder,
    this.eventStream,
    this.certPinSha256 = kPcLinkCertSha256,
  });

  /// Scanned or pasted `/r#p=<code>` link.
  final String url;

  /// Injectable for tests; defaults to secure-storage-backed store.
  final PcRemoteSessionStore? sessionStore;

  /// Injectable for tests; defaults to [runPcRemotePreflight].
  final PcRemotePreflight? preflight;

  /// Injectable for widget tests; defaults to AndroidView PlatformView.
  final PcRemoteWebViewBuilder? webViewBuilder;

  /// Injectable for widget tests; defaults to [kPcRemoteEventsChannel].
  final Stream<dynamic>? eventStream;

  final String certPinSha256;

  @override
  State<PcRemoteScreen> createState() => _PcRemoteScreenState();
}

class _PcRemoteScreenState extends State<PcRemoteScreen> {
  PcRemoteTarget? _target;
  PcRemoteSessionStore? _store;
  StreamSubscription<dynamic>? _eventsSub;
  int _generation = 0;

  _PcRemotePhase _phase = _PcRemotePhase.preflighting;
  String _fatalMessage = '';
  String _fatalCode = '';
  bool _rescanRequired = false;
  String _statusMessage = '';
  String _storageNotice = '';
  // F-10 terminal availability reported by the page via the existing JS bridge.
  // Null means unknown (older desktop page), so no terminal banner is invented.
  bool? _terminalAvailable;
  bool _terminalWriteGranted = false;

  String? _storedToken;
  String _role = '';
  Map<String, Object?>? _creationParams;
  int _webViewEpoch = 0;

  @override
  void initState() {
    super.initState();
    _store = widget.sessionStore ?? PcRemoteSessionStore();
    try {
      _target = PcRemotePolicy.parse(widget.url);
    } on PcRemotePolicyException catch (e) {
      _phase = _PcRemotePhase.invalid;
      _fatalMessage = e.message;
      return;
    }
    final target = _target!;
    _statusMessage =
        '正在检查电脑远控可达性（${target.healthUri}，第 1/3 步）…';
    _subscribeEvents();
    unawaited(_loadAndPreflight(target, initial: true));
  }

  @override
  void dispose() {
    _generation += 1;
    final sub = _eventsSub;
    _eventsSub = null;
    if (sub != null) {
      unawaited(sub.cancel());
    }
    super.dispose();
  }

  void _subscribeEvents() {
    final stream = widget.eventStream ??
        const EventChannel(kPcRemoteEventsChannel).receiveBroadcastStream();
    try {
      _eventsSub = stream.listen(
        _onNativeEvent,
        onError: (Object _) {
          // Native side absent (unit tests / old APK): UI still works.
        },
      );
    } catch (_) {
      _eventsSub = null;
    }
  }

  Future<void> _loadAndPreflight(
    PcRemoteTarget target, {
    bool initial = false,
  }) async {
    final generation = ++_generation;
    final store = _store ??= PcRemoteSessionStore();
    void begin() {
      _phase = _PcRemotePhase.preflighting;
      _fatalMessage = '';
      _fatalCode = '';
      _rescanRequired = false;
      _storageNotice = '';
      _terminalAvailable = null;
      _terminalWriteGranted = false;
      _statusMessage =
          '正在检查电脑远控可达性（${target.healthUri}，第 1/3 步）…';
    }

    if (initial) {
      begin();
    } else {
      setState(begin);
    }

    PcRemoteSession? stored;
    try {
      stored = await store.load(target.origin);
    } catch (_) {
      stored = null;
    }
    if (!mounted || generation != _generation) return;

    if (stored != null &&
        stored.origin == target.origin &&
        PcRemotePolicy.tryNormalizeOrigin(stored.origin) == target.origin) {
      _storedToken = stored.token;
      _role = stored.role;
    }
    // A token is only ever passed when the stored record's exact origin equals
    // the parsed origin; a mismatched record is ignored.
    final token = _storedToken;
    if (!target.hasPairCode && (token == null || token.isEmpty)) {
      setState(() {
        _phase = _PcRemotePhase.failed;
        _fatalCode = 'missing_pair_code';
        _rescanRequired = true;
        _statusMessage = '';
        _fatalMessage = '远控链接缺少配对码（#p=...），且本机没有 ${target.origin} 的已保存会话 token：'
            '无法建立新的远控会话。请重新扫描电脑端「远程控制」面板的最新二维码；'
            '若电脑端未重启且此前已批准过该电脑，可扫描该电脑的 /r 链接复用已保存 token。';
      });
      return;
    }

    final preflight = widget.preflight ?? runPcRemotePreflight;
    PcRemotePreflightResult result;
    try {
      result = await preflight(target, widget.certPinSha256);
    } catch (e) {
      result = PcRemotePreflightResult.failure(
        PcRemotePolicy.describeRemoteState(
          state: PcRemoteStates.offline,
          origin: target.origin,
          message: '$e',
        ),
      );
    }
    if (!mounted || generation != _generation) return;
    if (!result.ok) {
      setState(() {
        _phase = _PcRemotePhase.failed;
        _fatalCode = result.pinMismatch
            ? PcRemoteErrorCodes.sslPinMismatch
            : (result.offline ? PcRemoteStates.offline : 'preflight_failed');
        _statusMessage = '';
        _fatalMessage = result.message;
      });
      return;
    }

    final params = <String, Object?>{
      'url': target.url,
      'origin': target.origin,
      'certPinSha256': widget.certPinSha256,
      if (token != null && token.isNotEmpty) 'storedToken': token,
    };
    setState(() {
      _phase = _PcRemotePhase.ready;
      _creationParams = params;
      _webViewEpoch += 1;
      _statusMessage = _role == 'viewer'
          ? PcRemotePolicy.describeRemoteState(
              state: PcRemoteStates.active,
              role: 'viewer',
              origin: target.origin,
            )
          : '正在加载电脑远控页面（${target.origin}$kPcRemotePagePath，第 2/3 步）…';
    });
  }

  Future<void> _retry() async {
    final target = _target;
    if (target == null) return;
    await _loadAndPreflight(target);
  }

  Future<void> _clearLocalSession() async {
    final target = _target;
    if (target == null) return;
    await _store?.clear(target.origin);
    if (!mounted) return;
    setState(() {
      _storedToken = null;
      _role = '';
      _phase = _PcRemotePhase.failed;
      _fatalCode = 'cleared_locally';
      _rescanRequired = true;
      _statusMessage = '';
      _storageNotice = '';
      _fatalMessage = '已清除本机保存的 ${target.origin} 远控会话 token：'
          '请重新扫描电脑端「远程控制」面板的最新二维码以建立新会话。';
    });
  }

  Map<Object?, Object?> _eventMap(dynamic raw) {
    if (raw is Map) return raw.cast<Object?, Object?>();
    return const <Object?, Object?>{};
  }

  String _field(Map<Object?, Object?> map, List<String> keys) {
    for (final key in keys) {
      final value = map[key];
      if (value == null) continue;
      final text = value.toString().trim();
      if (text.isNotEmpty) return text;
    }
    return '';
  }

  Map<Object?, Object?> _decodePayload(String payload) {
    if (payload.isEmpty || !payload.startsWith('{')) return const <Object?, Object?>{};
    try {
      final decoded = jsonDecode(payload);
      if (decoded is Map) return decoded.cast<Object?, Object?>();
    } catch (_) {
      // Malformed page report: keep the already extracted top-level fields.
    }
    return const <Object?, Object?>{};
  }

  void _onNativeEvent(dynamic raw) {
    final target = _target;
    if (target == null || !mounted) return;
    final map = _eventMap(raw);
    if (map.isEmpty) return;
    final type = _field(map, const ['type']);
    final origin = _field(map, const ['origin']);
    // Bridge events are accepted only for the exact creation origin.
    if (origin.isEmpty || origin != target.origin) return;
    switch (type) {
      case 'remoteSessionToken':
        unawaited(_handleSessionTokenEvent(target, map));
        return;
      case 'remoteState':
        unawaited(_handleStateEvent(target, map));
        return;
      case 'remoteError':
        _handleRemoteError(target, map);
        return;
      default:
        return;
    }
  }

  Future<void> _handleSessionTokenEvent(
    PcRemoteTarget target,
    Map<Object?, Object?> map,
  ) async {
    final token = _field(map, const ['token']);
    final cleared = map['cleared'] == true || token.isEmpty;
    final roleRaw = _field(map, const ['role']).toLowerCase();
    final savedRaw = map['savedAtMs'] ?? map['savedAt'];
    final savedAtMs = savedRaw is num ? savedRaw.toInt() : DateTime.now().millisecondsSinceEpoch;
    final store = _store ??= PcRemoteSessionStore();
    if (cleared) {
      await store.clear(target.origin);
      if (!mounted) return;
      setState(() {
        _storedToken = null;
        _role = '';
        _storageNotice = '已清除本机保存的 ${target.origin} 远控会话 token：'
            '若当前会话已过期，请重新扫描电脑端最新二维码。';
      });
      return;
    }
    final role = PcRemotePolicy.isValidRole(roleRaw)
        ? roleRaw
        : (PcRemotePolicy.isValidRole(_role) ? _role : 'viewer');
    final ok = await store.save(
      origin: target.origin,
      token: token,
      role: role,
      savedAtMs: savedAtMs,
    );
    if (!mounted) return;
    if (!PcRemotePolicy.isValidToken(token)) return;
    setState(() {
      _storedToken = token;
      _role = role;
      _storageNotice = ok
          ? ''
          : '远控会话 token 保存失败：安全存储不可用，App 重启后需重新扫码；当前页面会话仍可用（角色 $role）。';
    });
  }

  Future<void> _handleStateEvent(
    PcRemoteTarget target,
    Map<Object?, Object?> map,
  ) async {
    final payload = _field(map, const ['payload']);
    final nested = _decodePayload(payload);
    String pick(List<String> keys) {
      final top = _field(map, keys);
      if (top.isNotEmpty) return top;
      return _field(nested, keys);
    }

    final state = pick(const ['state', 'phase', 'status']).toLowerCase();
    final code = pick(const ['code', 'error', 'errorCode']);
    final roleRaw = pick(const ['role']).toLowerCase();
    final message = pick(const ['message', 'detail']);
    final role = PcRemotePolicy.isValidRole(roleRaw) ? roleRaw : _role;
    final store = _store ??= PcRemoteSessionStore();
    final availRaw = map['terminalAvailable'] ?? nested['terminalAvailable'];
    final grantRaw = map['terminalWriteGranted'] ?? nested['terminalWriteGranted'];
    final bool? terminalAvailableUpdate = availRaw is bool ? availRaw : null;
    final bool? terminalGrantUpdate = grantRaw is bool ? grantRaw : null;

    if (PcRemotePolicy.isExpiredState(state, code)) {
      await store.clear(target.origin);
      if (!mounted) return;
      setState(() {
        _storedToken = null;
        _role = '';
        _phase = _PcRemotePhase.failed;
        _fatalCode = code.isEmpty ? PcRemoteErrorCodes.expired : code;
        _rescanRequired = true;
        _storageNotice = '';
        _statusMessage = '';
        _fatalMessage = PcRemotePolicy.describeRemoteState(
          state: state.isEmpty ? PcRemoteStates.expired : state,
          role: role,
          code: code,
          message: message,
          origin: target.origin,
        );
      });
      return;
    }

    final upperCode = code.toUpperCase();
    if (upperCode == PcRemoteErrorCodes.sslPinMismatch.toUpperCase() ||
        state == 'ssl_error') {
      if (!mounted) return;
      setState(() {
        _phase = _PcRemotePhase.failed;
        _fatalCode = PcRemoteErrorCodes.sslPinMismatch;
        _statusMessage = '';
        _fatalMessage = PcRemotePolicy.describeRemoteState(
          state: PcRemoteStates.error,
          role: role,
          code: PcRemoteErrorCodes.sslPinMismatch,
          message: message,
          origin: target.origin,
          pinnedFingerprint: widget.certPinSha256,
          observedFingerprint: _field(map, const ['observedFingerprint']),
        );
      });
      return;
    }

    if (!mounted) return;
    setState(() {
      _role = role;
      if (terminalAvailableUpdate != null) {
        _terminalAvailable = terminalAvailableUpdate;
      }
      if (terminalGrantUpdate != null) {
        _terminalWriteGranted = terminalGrantUpdate;
      }
      _statusMessage = PcRemotePolicy.describeRemoteState(
        state: state,
        role: role,
        code: code,
        message: message,
        origin: target.origin,
      );
    });
  }

  void _handleRemoteError(PcRemoteTarget target, Map<Object?, Object?> map) {
    final code = _field(map, const ['code']);
    final message = _field(map, const ['message', 'detail']);
    final observed = _field(map, const ['observedFingerprint']);
    final lowerCode = code.toLowerCase();
    if (lowerCode == PcRemoteErrorCodes.offline) {
      if (!mounted) return;
      setState(() {
        _phase = _PcRemotePhase.failed;
        _fatalCode = PcRemoteStates.offline;
        _statusMessage = '';
        _fatalMessage = PcRemotePolicy.describeRemoteState(
          state: PcRemoteStates.offline,
          role: _role,
          message: message,
          origin: target.origin,
        );
      });
      return;
    }
    if (lowerCode == PcRemoteErrorCodes.loadFailed) {
      if (!mounted) return;
      setState(() {
        _phase = _PcRemotePhase.failed;
        _fatalCode = PcRemoteErrorCodes.loadFailed;
        _statusMessage = '';
        _fatalMessage = PcRemotePolicy.describeRemoteState(
          state: PcRemoteStates.error,
          role: _role,
          code: PcRemoteErrorCodes.loadFailed,
          message: message,
          origin: target.origin,
        );
      });
      return;
    }
    final description = PcRemotePolicy.describeRemoteState(
      state: PcRemoteStates.error,
      role: _role,
      code: code,
      message: message,
      origin: target.origin,
      pinnedFingerprint: widget.certPinSha256,
      observedFingerprint: observed,
    );
    if (!mounted) return;
    final fatal = PcRemotePolicy.isExpiredState('', code) ||
        code.toLowerCase() == PcRemoteErrorCodes.sslPinMismatch.toLowerCase() ||
        code.toLowerCase() == PcRemoteErrorCodes.invalidParams.toLowerCase() ||
        code.toLowerCase() == PcRemoteErrorCodes.invalidSession.toLowerCase();
    if (fatal) {
      setState(() {
        _phase = _PcRemotePhase.failed;
        _fatalCode = code;
        _statusMessage = '';
        _fatalMessage = description;
      });
      return;
    }
    setState(() => _statusMessage = description);
  }

  @override
  Widget build(BuildContext context) {
    final target = _target;
    return Scaffold(
      appBar: AppBar(
        title: const Text('电脑远控'),
        actions: [
          if (target != null)
            IconButton(
              key: const Key('pc-remote-clear-session'),
              tooltip: '清除本机会话',
              icon: const Icon(Icons.delete_outline),
              onPressed: _clearLocalSession,
            ),
        ],
      ),
      body: SafeArea(child: _buildBody(context, target)),
    );
  }

  Widget _buildBody(BuildContext context, PcRemoteTarget? target) {
    switch (_phase) {
      case _PcRemotePhase.invalid:
        return Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: _buildMessageCard(
              key: const Key('pc-remote-error'),
              icon: Icons.link_off,
              title: '远控链接不可用',
              message: _fatalMessage,
            ),
          ),
        );
      case _PcRemotePhase.preflighting:
        return Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                const CircularProgressIndicator(),
                const SizedBox(height: 16),
                Text(
                  _statusMessage,
                  key: const Key('pc-remote-progress'),
                  textAlign: TextAlign.center,
                ),
              ],
            ),
          ),
        );
      case _PcRemotePhase.failed:
        return _buildFailure(target);
      case _PcRemotePhase.ready:
        return _buildReady(context, target!);
    }
  }

  Widget _buildFailure(PcRemoteTarget? target) {
    final retryable = !_rescanRequired &&
        (_fatalCode == PcRemoteStates.offline ||
            _fatalCode == PcRemoteErrorCodes.sslPinMismatch ||
            _fatalCode == PcRemoteErrorCodes.loadFailed ||
            _fatalCode == 'preflight_failed' ||
            _fatalCode == 'invalid_params' ||
            _fatalCode == PcRemoteErrorCodes.invalidParams);
    final key = _rescanRequired
        ? const Key('pc-remote-rescan')
        : (_fatalCode == PcRemoteStates.offline
            ? const Key('pc-remote-offline')
            : const Key('pc-remote-error'));
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            _buildMessageCard(
              key: key,
              icon: _rescanRequired ? Icons.qr_code_scanner : Icons.cloud_off,
              title: _rescanRequired
                  ? '需要重新扫码'
                  : (_fatalCode == PcRemoteStates.offline ? '电脑远控离线' : '电脑远控不可用'),
              message: _fatalMessage,
            ),
            if (retryable) ...[
              const SizedBox(height: 16),
              FilledButton.icon(
                key: const Key('pc-remote-retry'),
                onPressed: _retry,
                icon: const Icon(Icons.refresh),
                label: const Text('重试'),
              ),
            ],
            if (target != null) ...[
              const SizedBox(height: 12),
              Text(
                '当前目标：${target.origin}$kPcRemotePagePath',
                style: Theme.of(context).textTheme.bodySmall,
                textAlign: TextAlign.center,
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildReady(BuildContext context, PcRemoteTarget target) {
    final params = _creationParams;
    final builder = widget.webViewBuilder ?? _defaultWebViewBuilder;
    final theme = Theme.of(context);
    final terminalBanner = _buildTerminalBanner(context);
    return Column(
      children: [
        if (_statusMessage.isNotEmpty)
          Container(
            key: const Key('pc-remote-status'),
            width: double.infinity,
            color: theme.colorScheme.surfaceContainerHighest,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            child: Text(
              _statusMessage,
              style: theme.textTheme.bodySmall,
            ),
          ),
        if (_storageNotice.isNotEmpty)
          Container(
            key: const Key('pc-remote-storage-notice'),
            width: double.infinity,
            color: theme.colorScheme.errorContainer,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
            child: Text(
              _storageNotice,
              style: theme.textTheme.bodySmall
                  ?.copyWith(color: theme.colorScheme.onErrorContainer),
            ),
          ),
        if (terminalBanner != null) terminalBanner,
        Expanded(
          child: params == null
              ? const SizedBox.shrink()
              : KeyedSubtree(
                  key: const Key('pc-remote-webview'),
                  child: builder(context, params),
                ),
        ),
      ],
    );
  }

  Widget? _buildTerminalBanner(BuildContext context) {
    final available = _terminalAvailable;
    if (available == null) return null;
    final theme = Theme.of(context);
    final String message;
    if (!available) {
      message = '终端视图未启用：当前电脑端未提供会话终端流能力（UNSUPPORTED_ACTION）。'
          '请更新电脑端到支持终端流的新版本后重新扫码连接。';
    } else if (_role == 'viewer') {
      message = '终端视图可用（只读）：点页面顶部「终端」查看所选会话输出；'
          '当前 viewer 角色只能查看，输入与中断需要 operator 角色与桌面端写入授权。';
    } else if (_role == 'operator' && _terminalWriteGranted) {
      message = '终端视图可用（可写）：点页面顶部「终端」选择会话查看输出并输入/中断；'
          '写入操作会记录审计。';
    } else {
      message = '终端视图可用（只读）：点页面顶部「终端」查看所选会话输出；'
          '输入与中断需要在电脑端「远程控制」面板开启写入授权（allowWrite）。';
    }
    return Container(
      key: const Key('pc-remote-terminal-banner'),
      width: double.infinity,
      color: theme.colorScheme.surfaceContainerHighest,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      child: Text(
        message,
        key: const Key('pc-remote-terminal-text'),
        style: theme.textTheme.bodySmall,
      ),
    );
  }

  Widget _defaultWebViewBuilder(
    BuildContext context,
    Map<String, Object?> creationParams,
  ) {
    return AndroidView(
      key: ValueKey<int>(_webViewEpoch),
      viewType: kPcRemoteWebViewType,
      creationParams: creationParams,
      creationParamsCodec: const StandardMessageCodec(),
    );
  }

  Widget _buildMessageCard({
    required Key key,
    required IconData icon,
    required String title,
    required String message,
  }) {
    final theme = Theme.of(context);
    final cs = theme.colorScheme;
    return Container(
      key: key,
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: cs.errorContainer,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, color: cs.onErrorContainer),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: theme.textTheme.titleMedium?.copyWith(
                    color: cs.onErrorContainer,
                    fontWeight: FontWeight.bold,
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  message,
                  style: theme.textTheme.bodyMedium
                      ?.copyWith(color: cs.onErrorContainer),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
