/// F-03 desktop Web remote-control link policy for the native Android client.
///
/// The desktop panel renders `https://<lan-ip>:<tlsPort>/r#p=<code>`. The app
/// loads that page inside a pinned WebView instead of handing the link to the
/// system browser. Legacy cleartext `http://<lan-ip>:9413/r` links are rejected
/// up front: Android's network security config blocks cleartext LAN traffic
/// (`network_security_config.xml`), so such a link can never load in the
/// WebView and the user gets an explicit HTTPS-required message instead of a
/// stuck blank page. The accepted shape is deliberately narrow:
///   * https only, explicit port, private LAN IPv4 or 127.0.0.1;
///   * path exactly `/r`, no query string (no `?token=`), pair code only in the
///     `#p=<code>` fragment;
///   * origin is the canonical scheme://host[:port] value used as the token
///     storage key and the WebView origin guard.
library;

import 'package:khy_os_client/core/services/bridge_link_tls.dart';

/// WebView view type registered by `MainActivity` (`PcRemoteWebViewFactory`).
const String kPcRemoteWebViewType = 'khyos.pc_remote_webview';

/// Native -> Dart event channel for WebView state/token/SSL reports.
const String kPcRemoteEventsChannel = 'com.khyos.khy_os_client/pc_remote_events';

/// JS interface name exposed inside the remote-control WebView.
const String kPcRemoteJsBridgeName = 'KhyRemote';

const String kPcRemotePagePath = '/r';
const String kPcRemoteHealthPath = '/r/health';

/// Thrown when a remote-control link fails policy validation. [message] always
/// carries problem + cause + next step (rule 2.2) and can be shown verbatim.
class PcRemotePolicyException implements Exception {
  final String message;
  final String raw;

  const PcRemotePolicyException(this.message, {this.raw = ''});

  @override
  String toString() => message;
}

/// Validated remote-control target.
class PcRemoteTarget {
  final String scheme;
  final String host;
  final int port;

  /// Canonical origin (`https://host:port` / `https://host`), no path.
  final String origin;

  /// Pair code from `#p=<code>` (uppercased); null when the link has none.
  final String? pairCode;

  const PcRemoteTarget({
    required this.scheme,
    required this.host,
    required this.port,
    required this.origin,
    this.pairCode,
  });

  bool get isHttps => scheme == 'https';

  bool get hasPairCode => pairCode != null && pairCode!.isNotEmpty;

  /// Canonical page URL passed to the WebView (pair code stays in the
  /// fragment; tokens are never put in the URL). The explicit port is kept
  /// even for 80/443 so the URL still satisfies the required actual-port rule
  /// when reparsed by the screen.
  String get url {
    final fragment = hasPairCode ? '#p=$pairCode' : '';
    return '$scheme://$host:$port$kPcRemotePagePath$fragment';
  }

  /// Origin used for the `/r/health` reachability probe.
  String get healthOrigin => origin;

  Uri get healthUri => Uri.parse('$origin$kPcRemoteHealthPath');

  /// Safe label for logs/messages; never includes the pair code.
  @override
  String toString() => 'PcRemoteTarget($origin$kPcRemotePagePath)';
}

/// States reported by the desktop mobile page through `reportState`.
abstract final class PcRemoteStates {
  static const String connecting = 'connecting';
  static const String pairPending = 'pair_pending';
  static const String active = 'active';
  static const String reconnecting = 'reconnecting';
  static const String stopped = 'stopped';
  static const String offline = 'offline';
  static const String expired = 'expired';
  static const String unauthorized = 'unauthorized';
  static const String error = 'error';
}

/// Error codes understood by the remote-control session state machine.
abstract final class PcRemoteErrorCodes {
  static const String unauthorized = 'UNAUTHORIZED';
  static const String expired = 'SESSION_EXPIRED';
  static const String notFound = 'SESSION_NOT_FOUND';
  static const String kicked = 'KICKED';
  static const String conflict = 'SESSION_CONFLICT';
  static const String forbidden = 'FORBIDDEN';
  static const String sslPinMismatch = 'ssl_pin_mismatch';
  static const String invalidParams = 'invalid_params';
  static const String blockedNavigation = 'blocked_navigation';
  static const String blockedRequest = 'blocked_request';
  static const String blockedOrigin = 'blocked_origin';
  static const String invalidSession = 'invalid_session';
  static const String offline = 'offline';
  static const String loadFailed = 'load_failed';
}

abstract final class PcRemotePolicy {
  static final RegExp _ipv4 = RegExp(r'^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$');
  static final RegExp _pairCode = RegExp(r'^[A-Za-z0-9]{4,64}$');

  /// Private LAN IPv4 or the loopback `127.0.0.1`. Public addresses and DNS
  /// names are rejected: the WebView pin belongs to the desktop's self-signed
  /// LAN certificate and must not be reachable through arbitrary origins.
  static bool isPrivateIpv4(String host) {
    final h = host.trim().toLowerCase();
    final match = _ipv4.firstMatch(h);
    if (match == null) return false;
    final octets = <int>[];
    for (var i = 1; i <= 4; i += 1) {
      final value = int.parse(match.group(i)!);
      if (value > 255) return false;
      octets.add(value);
    }
    final a = octets[0];
    final b = octets[1];
    if (a == 127) return b == 0 && octets[2] == 0 && octets[3] == 1;
    if (a == 10) return true;
    if (a == 172) return b >= 16 && b <= 31;
    if (a == 192) return b == 168;
    if (a == 169) return b == 254;
    return false;
  }

  static String _canonicalOrigin(String scheme, String host, int port) {
    if (scheme == 'https' && port == 443) {
      return '$scheme://$host';
    }
    return '$scheme://$host:$port';
  }

  /// Canonical HTTPS origin of [raw] (URL or bare origin), or null when invalid.
  ///
  /// `https://192.168.1.9:443/r` normalizes to `https://192.168.1.9` — the same
  /// string a browser reports as `location.origin`. Cleartext `http://` raw
  /// values return null: the WebView only accepts the pin-verified HTTPS origin.
  static String? tryNormalizeOrigin(String raw) {
    final text = raw.trim();
    if (text.isEmpty) return null;
    final uri = Uri.tryParse(text);
    if (uri == null || !uri.hasAuthority || uri.host.isEmpty) return null;
    final scheme = uri.scheme.toLowerCase();
    if (scheme != 'https') return null;
    if (uri.userInfo.isNotEmpty) return null;
    if (uri.host.isEmpty) return null;
    final host = uri.host.toLowerCase();
    if (host.contains(':')) return null;
    int port;
    try {
      port = uri.hasPort ? uri.port : 443;
    } on ArgumentError {
      return null;
    }
    if (port < 1 || port > 65535) return null;
    return _canonicalOrigin(scheme, host, port);
  }

  /// Same as [tryNormalizeOrigin] but throws an actionable exception.
  static String normalizeOrigin(String raw) {
    final origin = tryNormalizeOrigin(raw);
    if (origin == null) {
      throw PcRemotePolicyException(
        '远控 origin 非法："$raw"。origin 只能是 https://私网IPv4[:端口]，请重新扫描电脑端二维码。',
        raw: raw,
      );
    }
    return origin;
  }

  /// Port text from the raw authority. Dart's `Uri` drops a default port (80/
  /// 443) from `hasPort`, but the link contract requires an actual explicit
  /// port so a bare `https://host/r` is not mistaken for the TLS port.
  static String? _rawPort(String text) {
    final schemeEnd = text.indexOf('://');
    if (schemeEnd < 0) return null;
    final start = schemeEnd + 3;
    var end = text.length;
    for (final marker in const ['/', '?', '#']) {
      final idx = text.indexOf(marker, start);
      if (idx >= 0 && idx < end) end = idx;
    }
    var authority = text.substring(start, end);
    if (authority.contains('@')) return null;
    if (authority.startsWith('[')) {
      final close = authority.indexOf(']');
      if (close < 0) return null;
      final rest = authority.substring(close + 1);
      return rest.startsWith(':') ? rest.substring(1) : null;
    }
    final colon = authority.lastIndexOf(':');
    return colon < 0 ? null : authority.substring(colon + 1);
  }

  static bool _codeIs(String incoming, String expected) =>
      incoming.trim().toLowerCase() == expected.toLowerCase();

  /// Parse and validate a scanned/passed desktop remote-control link.
  static PcRemoteTarget parse(String raw) {
    final text = raw.trim();
    if (text.isEmpty) {
      throw const PcRemotePolicyException(
        '远控链接为空：没有读到二维码文本。请对准电脑端「远程控制」面板的新二维码重新扫描。',
      );
    }
    final uri = Uri.tryParse(text);
    if (uri == null || !uri.hasScheme || !uri.hasAuthority || uri.host.isEmpty) {
      throw PcRemotePolicyException(
        '远控链接不是有效地址："$text"。期望形如 https://192.168.1.9:9417/r#p=AB12CD34，请重新扫描电脑端二维码。',
        raw: text,
      );
    }
    final scheme = uri.scheme.toLowerCase();
    if (scheme != 'https') {
      throw PcRemotePolicyException(
        '远控链接协议不支持："${uri.scheme}"。App 内远控只接受 HTTPS 地址'
        '（电脑端 TLS 远控，例如 https://192.168.1.9:9417/r#p=ABCD1234）；'
        '旧 http:// 明文地址会被 Android 网络安全策略拦截，无法在 WebView 加载。'
        '请在电脑端启用 HTTPS 远控后重新扫描最新二维码。',
        raw: text,
      );
    }
    if (uri.userInfo.isNotEmpty) {
      throw PcRemotePolicyException(
        '远控链接不允许携带用户名/密码（userinfo）：只接受 https://<私网IP>:<端口>/r#p=<配对码>，请重新扫描电脑端二维码。',
        raw: text,
      );
    }
    final rawPort = _rawPort(text);
    if (rawPort == null || rawPort.isEmpty) {
      throw PcRemotePolicyException(
        '远控链接缺少实际端口：只接受带端口的私网地址（例如 https://192.168.1.9:9417/r#p=...）。'
        '请确认电脑端远控已启用并重新扫描二维码。',
        raw: text,
      );
    }
    final port = int.tryParse(rawPort);
    if (port == null) {
      throw PcRemotePolicyException(
        '远控链接端口非法："$rawPort"。端口必须是 1-65535 的数字，请重新扫描电脑端二维码。',
        raw: text,
      );
    }
    if (port < 1 || port > 65535) {
      throw PcRemotePolicyException(
        '远控链接端口越界："$port"。端口必须是 1-65535 的数字，请重新扫描电脑端二维码。',
        raw: text,
      );
    }
    if (uri.path != kPcRemotePagePath) {
      throw PcRemotePolicyException(
        '远控链接路径不是 /r（收到 "${uri.path.isEmpty ? '（空）' : uri.path}"）：'
        'App 只接受电脑端「远程控制」页面的 /r 地址。请重新扫描电脑端面板二维码。',
        raw: text,
      );
    }
    if (uri.hasQuery) {
      throw PcRemotePolicyException(
        '远控链接不允许携带查询参数（?${uri.query}）：token 不得出现在 URL 中，配对码只通过 #p=<配对码> 片段传递。'
        '请重新扫描电脑端最新二维码。',
        raw: text,
      );
    }
    final host = uri.host.toLowerCase();
    if (host.contains(':')) {
      throw PcRemotePolicyException(
        '已拒绝 IPv6 远控地址（$host）：当前只接受同一局域网的私网 IPv4 或 127.0.0.1。请扫描电脑端局域网 IPv4 地址的二维码。',
        raw: text,
      );
    }
    if (!isPrivateIpv4(host)) {
      throw PcRemotePolicyException(
        '已拒绝非私网远控地址（$host）：只接受同一局域网内的私网 IPv4 或 127.0.0.1，'
        '公网地址与域名不在 App 原生远控范围内。请确认手机与电脑在同一 Wi-Fi，并重新扫描电脑端局域网地址的二维码。',
        raw: text,
      );
    }

    String? pairCode;
    final fragment = uri.fragment.trim();
    if (fragment.isNotEmpty) {
      Map<String, String> params;
      try {
        params = Uri.splitQueryString(fragment);
      } catch (_) {
        throw PcRemotePolicyException(
          '远控链接片段格式非法（#$fragment）：只接受 #p=<配对码>，请重新扫描电脑端二维码。',
          raw: text,
        );
      }
      final extraKeys = params.keys.where((key) => key != 'p').toList();
      if (extraKeys.isNotEmpty) {
        throw PcRemotePolicyException(
          '远控链接片段包含不允许的参数（${extraKeys.join(', ')}）：token 不得放在 URL 中，只接受 #p=<配对码>。'
          '请重新扫描电脑端最新二维码。',
          raw: text,
        );
      }
      final rawCode = params['p']?.trim() ?? '';
      if (!_pairCode.hasMatch(rawCode)) {
        throw PcRemotePolicyException(
          '远控配对码格式非法（收到 ${rawCode.isEmpty ? '（空）' : rawCode.length > 16 ? '${rawCode.substring(0, 8)}…' : rawCode}）：'
          '配对码应为 4-64 位字母数字的 #p= 片段，请重新扫描电脑端最新二维码。',
          raw: text,
        );
      }
      pairCode = rawCode.toUpperCase();
    }

    return PcRemoteTarget(
      scheme: scheme,
      host: host,
      port: port,
      origin: _canonicalOrigin(scheme, host, port),
      pairCode: pairCode,
    );
  }

  static PcRemoteTarget? tryParse(String raw) {
    try {
      return parse(raw);
    } on PcRemotePolicyException {
      return null;
    }
  }

  /// Origin used for the `/r/health` reachability probe (same as page origin).
  static String healthOrigin(String raw) => parse(raw).healthOrigin;

  static Uri healthUri(String raw) => parse(raw).healthUri;

  /// Whether [code]/[state] means the stored token must be dropped and the
  /// user must rescan a fresh desktop QR.
  static bool isExpiredState(String state, String code) {
    final s = state.trim().toLowerCase();
    final sUpper = state.trim().toUpperCase();
    final c = code.trim().toUpperCase();
    if (s == PcRemoteStates.expired || s == PcRemoteStates.unauthorized) {
      return true;
    }
    if (sUpper == PcRemoteErrorCodes.expired ||
        sUpper == PcRemoteErrorCodes.notFound ||
        sUpper == 'NOT_FOUND' ||
        sUpper == PcRemoteErrorCodes.unauthorized ||
        sUpper == PcRemoteErrorCodes.kicked) {
      return true;
    }
    return c == PcRemoteErrorCodes.expired ||
        c == PcRemoteErrorCodes.notFound ||
        c == 'NOT_FOUND' ||
        c == PcRemoteErrorCodes.unauthorized ||
        c == PcRemoteErrorCodes.kicked;
  }

  static bool isValidRole(String role) =>
      role == 'operator' || role == 'viewer';

  static bool isValidToken(String token) {
    if (token.isEmpty || token.length > 4096) return false;
    for (final unit in token.codeUnits) {
      if (unit < 0x21 || unit > 0x7e) return false;
    }
    return true;
  }

  static String _shortFingerprint(String fp) {
    final normalized = normalizeCertFingerprint(fp);
    if (normalized.length <= 12) return normalized;
    return '${normalized.substring(0, 8)}…${normalized.substring(normalized.length - 4)}';
  }

  static String _shortDetail(String message) {
    final trimmed = message.trim();
    if (trimmed.isEmpty) return '';
    if (trimmed.length <= 120) return '：$trimmed';
    return '：${trimmed.substring(0, 120)}…';
  }

  /// User-facing copy for the remote-control state machine.
  ///
  /// Keeps action + target + progress for transient states and problem +
  /// cause + next step for failures (rules 2.2/2.5/2.6).
  static String describeRemoteState({
    required String state,
    String role = '',
    String code = '',
    String message = '',
    String origin = '',
    String pinnedFingerprint = kPcLinkCertSha256,
    String observedFingerprint = '',
  }) {
    final s = state.trim().toLowerCase();
    final c = code.trim();
    final r = role.trim().toLowerCase();
    final targetLabel = origin.trim().isEmpty ? '电脑端' : origin.trim();

    if (isExpiredState(s, c)) {
      return '远控会话已失效（${c.isEmpty ? s : c}）：配对码已过期，或电脑端已重启/刷新二维码。'
          '请回到电脑端获取最新二维码后重新扫描；本机保存的该电脑旧会话 token 已清除。';
    }
    if (_codeIs(c, PcRemoteErrorCodes.forbidden)) {
      return '远控操作被拒绝（FORBIDDEN）：当前角色${r.isEmpty ? '' : '（$r）'}没有该操作权限。'
          '请在电脑端设备列表把该设备角色提升为 operator 后重新连接。';
    }
    if (_codeIs(c, PcRemoteErrorCodes.sslPinMismatch) || s == 'ssl_error') {
      final observed = observedFingerprint.trim().isEmpty
          ? ''
          : '（收到 ${_shortFingerprint(observedFingerprint)}）';
      return '已拒绝不信任的 HTTPS 证书$observed：服务器证书指纹与 App 内置 pin'
          '（${_shortFingerprint(pinnedFingerprint)}）不一致，连接已取消。'
          '请确认连接的是正确的电脑，并在电脑端核对证书指纹后重试，不要绕过证书校验。';
    }
    if (_codeIs(c, PcRemoteErrorCodes.conflict)) {
      return '远控会话被占用（SESSION_CONFLICT）：该链接已有其他页面处于活动状态。'
          '请关闭旧页面后重新扫描电脑端二维码。';
    }
    if (_codeIs(c, PcRemoteErrorCodes.blockedOrigin) ||
        _codeIs(c, PcRemoteErrorCodes.blockedNavigation) ||
        _codeIs(c, PcRemoteErrorCodes.blockedRequest)) {
      return '已拦截越界远控请求（$c）：远控页面只能访问 ${origin.trim().isEmpty ? '创建时的 origin' : origin.trim()} 的 /r 路径。'
          '为防止跨 origin 读取旧 token，请求已拒绝；请重新扫描电脑端二维码。';
    }
    if (_codeIs(c, PcRemoteErrorCodes.invalidParams)) {
      return '远控页面参数非法：缺少私网 origin、/r 路径或有效证书 pin，WebView 已拒绝加载。'
          '请重新扫描电脑端「远程控制」面板最新二维码。';
    }
    if (s == PcRemoteStates.offline) {
      return '电脑远控离线：电脑端不可达或网络已断开${_shortDetail(message)}。'
          '请确认手机与电脑在同一 Wi-Fi、电脑端「远程控制」已启动，然后点「重试」或重新扫描最新二维码。';
    }
    if (s == PcRemoteStates.stopped) {
      return '电脑远控已结束：桌面端已断开${_shortDetail(message)}。'
          '请确认电脑端远程控制仍在运行，然后重新扫描电脑端二维码获取新会话。';
    }
    if (s == PcRemoteStates.pairPending) {
      return '等待电脑端批准配对（目标 $targetLabel）：请在电脑桌面端面板点击「同意」完成设备确认。';
    }
    if (s == PcRemoteStates.connecting) {
      return '正在连接电脑远控（目标 $targetLabel）：第 1/3 步，等待页面与 WebSocket 就绪'
          '${_shortDetail(message)}…';
    }
    if (s == PcRemoteStates.reconnecting) {
      return '正在重连电脑远控（目标 $targetLabel）：连接中断后自动重试中'
          '${_shortDetail(message)}…';
    }
    if (r == 'viewer') {
      return '当前为 viewer（只读，已降级）角色：可查看任务与会话，但不能发送消息、中止任务或响应审批。'
          '需要操作时，请在电脑端设备列表把该设备角色改为 operator 后重新连接。';
    }
    if (r == 'operator') {
      return '电脑远控在线（operator，目标 $targetLabel）：可查看任务与会话、发送消息、中止任务与响应审批。';
    }
    if (s == PcRemoteStates.active) {
      return '电脑远控在线（目标 $targetLabel）：页面已连接，正在同步任务与会话状态…';
    }
    if (s == PcRemoteStates.error || c.isNotEmpty) {
      return '电脑远控异常（${c.isEmpty ? s : c}）：${message.trim().isEmpty ? '页面返回未说明的错误状态' : message.trim()}。'
          '请查看电脑端面板状态后点「重试」，或重新扫描最新二维码。';
    }
    if (message.trim().isNotEmpty) {
      return '电脑远控状态（${s.isEmpty ? '更新' : s}，目标 $targetLabel）：${message.trim()}。';
    }
    return '电脑远控正在加载（目标 $targetLabel）：等待电脑端页面上报状态…';
  }
}
