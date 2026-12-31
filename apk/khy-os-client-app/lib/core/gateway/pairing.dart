// khy-canary: Khy-20261101-075-HMAN1HE8
/// Pairing payload contract — the consumer half.
///
/// Producer: `services/backend/src/cli/handlers/mobile.js` →
/// `buildPairingPayload()`, reachable as `khy mobile app`. It emits
/// `JSON.stringify({ apiBaseUrl })` — deliberately JSON and not a bare URL,
/// because a bare URL gets claimed by the phone's system camera and opens a
/// browser tab instead of being handed to this app.
///
/// The CLI emits two QR codes and they are NOT interchangeable:
///
/// | command          | payload                                        | audience      |
/// |------------------|------------------------------------------------|---------------|
/// | `khy mobile`     | `http://<lan-ip>:<mgmt-port>/admin/ai-gateway` | browser tab   |
/// | `khy mobile app` | `{"apiBaseUrl":"http://<lan-ip>:<api-port>"}`  | this app      |
///
/// The desktop panel adds a third, also not an API root: its Web remote-control
/// link `https://<lan-ip>:<tls-port>/r#p=<pairCode>` (see
/// `core/runtime/node/backend/src/webRemoteControl/server.js`) is opened natively
/// on the phone (F-03) and carries [remotePairCode] for the first-contact
/// bootstrap; it is rejected as an API root here with
/// [PairingRemoteControlException]. Legacy cleartext `http://<lan-ip>:<port>/r`
/// links are still recognised here but rejected by `PcRemotePolicy` with HTTPS
/// guidance, because Android blocks cleartext LAN traffic in the WebView.
///
/// Scanning the management QR with this app would take the admin page path as
/// the API root and 404 every request. [PairingPayloadParser.parse] therefore rejects
/// that specific known-wrong payload with an actionable message instead of
/// failing later with an opaque network error.
library;

import 'dart:convert';

/// Raised when a scanned/pasted pairing payload cannot be turned into an API
/// base URL. The message always carries problem + cause + fix (规则 2.2), so it
/// can be surfaced to the user verbatim.
class PairingParseException implements Exception {
  /// 问题 + 原因 + 修复建议
  final String message;

  /// Raw payload that failed, kept for logging (never rendered bare).
  final String raw;

  const PairingParseException(this.message, {this.raw = ''});

  @override
  String toString() => message;
}

/// Scanned text that is the desktop's Web remote-control link (page `/r`,
/// optionally with a `#p=<pairCode>` fragment), not an API root.
///
/// The desktop panel renders that link as a QR for the phone's native
/// remote-control screen (F-03); [remoteControlUrl] and [remotePairCode] are
/// carried on the exception so the caller can hand them to `PcRemoteScreen`.
class PairingRemoteControlException extends PairingParseException {
  /// Full link, fragment included, e.g. `https://192.168.1.9:9417/r#p=ABCD1234`
  final String remoteControlUrl;

  /// The `p=` pair code carried in the link fragment (null when absent).
  final String? remotePairCode;

  const PairingRemoteControlException(
    super.message, {
    required this.remoteControlUrl,
    this.remotePairCode,
    super.raw,
  });
}

/// A validated pairing payload.
class PairingPayload {
  /// API root, scheme included, no trailing slash. e.g. `http://192.168.1.9:3000`
  final String apiBaseUrl;

  /// Optional pre-shared API token. The standard CLI does not emit one, but a
  /// local pairing payload may carry it so authenticated APIs work immediately.
  final String? token;
  final String? deviceId;

  /// One-time enrollment ticket from the pairing QR. Consumed by
  /// `enroll:request`; never persisted in logs or URLs.
  final String? enrollTicket;

  /// Optional outbound-link endpoint (`wss://host:8792`), written to the native
  /// target store when present. Kept separate from [apiBaseUrl] because the
  /// API root is HTTP and the device link is TLS.
  final String? deviceLinkUrl;

  /// Optional server certificate fingerprint (sha256 of DER, lowercase hex)
  /// carried in the pairing payload for the first-contact check.
  final String? certFingerprint;

  /// Optional outbound-link WSS port (`wssPort` in `khy mobile app`'s payload).
  /// When only a port is given, [deviceLinkUrl] is derived from the API host.
  final int? wssPort;

  /// Optional device public key (SPKI base64) carried by LAN discovery
  /// announcements. Informational on the phone: enrollment still proves key
  /// possession through the device signature.
  final String? publicKey;

  /// Optional LAN discovery protocol version (1) from a discovery announcement.
  final int? discoveryProtocol;

  /// Optional PC display name from a discovery announcement / pairing payload.
  final String? deviceName;

  /// F-09 optional cross-network relay endpoint (`wss://relay...`) and enrolled
  /// room id carried by the pairing QR; absent means direct LAN only.
  final String? relayUrl;
  final String? relayRoom;
  final String? relayPeerDeviceId;
  final String? relayCertFingerprint;

  const PairingPayload({
    required this.apiBaseUrl,
    this.token,
    this.deviceId,
    this.enrollTicket,
    this.deviceLinkUrl,
    this.certFingerprint,
    this.wssPort,
    this.publicKey,
    this.discoveryProtocol,
    this.deviceName,
    this.relayUrl,
    this.relayRoom,
    this.relayPeerDeviceId,
    this.relayCertFingerprint,
  });

  bool get hasDeviceLink => deviceLinkUrl != null && deviceLinkUrl!.isNotEmpty;

  bool get hasRelay =>
      relayUrl != null &&
      relayUrl!.isNotEmpty &&
      relayRoom != null &&
      relayRoom!.isNotEmpty &&
      relayPeerDeviceId != null &&
      relayPeerDeviceId!.isNotEmpty;

  bool get hasEnrollTicket => enrollTicket != null && enrollTicket!.isNotEmpty;

  bool get hasPublicKey => publicKey != null && publicKey!.isNotEmpty;

  @override
  String toString() => 'PairingPayload($apiBaseUrl)';
}

class _ParsedFields {
  final String apiBaseUrl;
  final String? token;
  final String? deviceId;
  final String? enrollTicket;
  final String? deviceLinkUrl;
  final String? certFingerprint;
  final int? wssPort;
  final String? publicKey;
  final int? discoveryProtocol;
  final String? deviceName;
  final String? relayUrl;
  final String? relayRoom;
  final String? relayPeerDeviceId;
  final String? relayCertFingerprint;

  const _ParsedFields({
    required this.apiBaseUrl,
    this.token,
    this.deviceId,
    this.enrollTicket,
    this.deviceLinkUrl,
    this.certFingerprint,
    this.wssPort,
    this.publicKey,
    this.discoveryProtocol,
    this.deviceName,
    this.relayUrl,
    this.relayRoom,
    this.relayPeerDeviceId,
    this.relayCertFingerprint,
  });
}

/// Parses the payload produced by `khy mobile app`.
///
/// Accepts, in order of preference:
///   1. the canonical JSON envelope `{"apiBaseUrl": "..."}` (optionally with
///      `apiUrl` / `url` / `backend` / `api` as alternate keys);
///   2. a bare `http(s)://host:port` URL;
///   3. a bare `host:port` pair, assumed `http://`.
///
/// Everything is normalized to `<scheme>://<host>[:port]` with no trailing
/// slash, because every call site builds `<base>/api/...` by concatenation.
abstract final class PairingPayloadParser {
  /// Admin-page entry path from `khy mobile` (the *wrong* QR for this app).
  static const String managementEntryPath = '/admin/ai-gateway';

  /// Page path of the desktop's Web remote control (see
  /// `core/runtime/node/backend/src/webRemoteControl/server.js#PAGE_PATH`).
  static const String remoteControlPath = '/r';

  /// Alternate JSON keys, tried after `apiBaseUrl`. Kept from the previous
  /// implementation so a payload from an older producer still pairs.
  static const List<String> _alternateKeys = [
    'apiUrl',
    'url',
    'backend',
    'api',
  ];

  /// Parse [raw] (scanned QR text or pasted string) into a [PairingPayload].
  ///
  /// Throws [PairingParseException] with an actionable message; the desktop
  /// remote-control link specifically throws [PairingRemoteControlException],
  /// which carries the link so the caller can open it in the browser.
  static PairingPayload parse(String raw) {
    final text = _stripDecoration(raw);
    if (text.isEmpty) {
      throw const PairingParseException(
        '配对内容为空：没有读到二维码文本，请重新对准 `khy mobile app` 生成的二维码，或粘贴其内容',
      );
    }

    final candidate = text.startsWith('{')
        ? _fromJson(text)
        : _ParsedFields(apiBaseUrl: text);

    final normalized = _normalizeUrl(candidate.apiBaseUrl);

    // Reject the management-page QR before it reaches the network layer.
    final path = _pathWithoutTrailingSlash(
      Uri.tryParse(normalized)?.path ?? '',
    );
    if (path == managementEntryPath ||
        path.startsWith('$managementEntryPath/')) {
      throw PairingParseException(
        '这是管理页二维码，不是配对二维码：'
        '`khy mobile` 生成的是浏览器管理页地址，App 用它会把 "$path" 当成 API 根地址，所有请求都会 404。'
        '请在电脑上重新执行 `khy mobile app` 生成配对二维码。',
        raw: text,
      );
    }

    // The desktop panel's QR points at its Web remote-control page, not at an
    // API root. Accepted as an API base it would 404 every request, so it is
    // rejected *and* carried on the exception: the phone can still open it in
    // the browser, where the remote-control page lives.
    if (path == remoteControlPath) {
      throw PairingRemoteControlException(
        '这是电脑桌面端的 Web 远控链接，不是后端 API 地址：'
        'App 若把它当 API 根，所有请求都会 404。'
        '要在手机上远控桌面，请在 App 内打开该链接（F-03 原生远控页）；'
        '要让 App 连接后端，请在电脑上执行 `khy mobile app` 生成配对二维码。',
        remoteControlUrl: normalized,
        remotePairCode: _extractRemotePairCode(Uri.tryParse(normalized)),
        raw: text,
      );
    }

    String? linkUrl = candidate.deviceLinkUrl;
    if (linkUrl == null && candidate.wssPort != null) {
      final base = Uri.tryParse(normalized);
      final host = base?.host ?? '';
      if (host.isNotEmpty) {
        final hostPart = host.contains(':') ? '[$host]' : host;
        linkUrl = 'wss://$hostPart:${candidate.wssPort}';
      }
    } else if (linkUrl != null && candidate.wssPort != null) {
      // A discovery announcement may advertise the host URL plus `wssPort`
      // separately; attach the actual port when the URL omitted it.
      final parsed = Uri.tryParse(linkUrl);
      if (parsed != null && parsed.host.isNotEmpty && !parsed.hasPort) {
        final hostPart = parsed.host.contains(':')
            ? '[${parsed.host}]'
            : parsed.host;
        final path = parsed.path;
        var fixed = '${parsed.scheme}://$hostPart:${candidate.wssPort}$path';
        while (fixed.endsWith('/')) {
          fixed = fixed.substring(0, fixed.length - 1);
        }
        linkUrl = fixed;
      }
    }

    return PairingPayload(
      apiBaseUrl: normalized,
      token: candidate.token,
      deviceId: candidate.deviceId,
      enrollTicket: candidate.enrollTicket,
      deviceLinkUrl: linkUrl,
      certFingerprint: candidate.certFingerprint,
      wssPort: candidate.wssPort,
      publicKey: candidate.publicKey,
      discoveryProtocol: candidate.discoveryProtocol,
      deviceName: candidate.deviceName,
      relayUrl: candidate.relayUrl,
      relayRoom: candidate.relayRoom,
      relayPeerDeviceId: candidate.relayPeerDeviceId,
      relayCertFingerprint: candidate.relayCertFingerprint,
    );
  }

  /// Parse without throwing. Returns `null` on any failure.
  static PairingPayload? tryParse(String raw) {
    try {
      return parse(raw);
    } on PairingParseException {
      return null;
    }
  }

  /// Strip paste/scan noise: surrounding whitespace, newlines, wrapping quotes,
  /// and the zero-width characters some QR keyboards inject.
  static String _stripDecoration(String raw) {
    var text = raw.replaceAll(RegExp(r'[\u200B-\u200D\uFEFF]'), '').trim();
    // A pasted JSON object may arrive wrapped in quotes or backticks.
    const wrappers = ['"', "'", '`'];
    for (final w in wrappers) {
      if (text.length >= 2 && text.startsWith(w) && text.endsWith(w)) {
        text = text.substring(1, text.length - 1).trim();
        break;
      }
    }
    // Multi-line paste: collapse to the first non-empty line's content, but keep
    // a JSON object intact (it may legitimately span lines).
    if (!text.startsWith('{') && text.contains('\n')) {
      text = text
          .split('\n')
          .firstWhere((l) => l.trim().isNotEmpty, orElse: () => '');
      text = text.trim();
    }
    return text;
  }

  /// Whether [host] is a DNS name, IPv4 or IPv6 literal that could actually be
  /// dialed. Deliberately strict: a host is a host, not a place for stray
  /// quotes, brackets or spaces from a mis-scanned QR.
  static bool _isDialableHost(String host) {
    if (host.isEmpty || host.length > 253) return false;
    if (host.contains('..')) return false;
    if (host.startsWith('.') || host.endsWith('.')) return false;
    if (host.startsWith('-') || host.endsWith('-')) return false;
    // IPv6 (Dart strips the surrounding brackets from `Uri.host`).
    if (host.contains(':')) return RegExp(r'^[0-9A-Fa-f:.]+$').hasMatch(host);
    return RegExp(r'^[A-Za-z0-9._-]+$').hasMatch(host);
  }

  /// Port text of [uri] without touching `Uri.port`, which throws ArgumentError
  /// when the port is not numeric (a mis-scanned payload would otherwise crash
  /// the screen). Returns `''` when there is no port.
  static String _rawPort(Uri uri) {
    var authority = uri.authority;
    if (authority.contains('@')) {
      authority = authority.split('@').last;
    }
    if (authority.startsWith('[')) {
      final close = authority.indexOf(']');
      return close < 0
          ? ''
          : authority.substring(close + 1).replaceFirst(':', '');
    }
    final colon = authority.lastIndexOf(':');
    return colon < 0 ? '' : authority.substring(colon + 1);
  }

  /// Strip a trailing slash from a URI path (never from the base URL itself —
  /// see [_normalizeUrl] for that).
  static String _pathWithoutTrailingSlash(String path) {
    var p = path;
    while (p.length > 1 && p.endsWith('/')) {
      p = p.substring(0, p.length - 1);
    }
    return p;
  }

  /// Extract the `p=` pair code from a remote-control link (`/r#p=CODE`).
  static String? _extractRemotePairCode(Uri? uri) {
    if (uri == null) return null;
    if (uri.fragment.isNotEmpty) {
      try {
        final fragment = Uri.splitQueryString(uri.fragment);
        final fromFragment = fragment['p']?.trim();
        if (fromFragment != null && fromFragment.isNotEmpty) {
          return fromFragment;
        }
      } catch (_) {
        // Malformed fragment: fall through to the query form.
      }
    }
    final fromQuery = uri.queryParameters['p']?.trim();
    return (fromQuery != null && fromQuery.isNotEmpty) ? fromQuery : null;
  }

  static String? _pickString(Map<Object?, Object?> map, List<String> keys) {
    for (final key in keys) {
      final value = map[key];
      if (value is String && value.trim().isNotEmpty) return value.trim();
    }
    return null;
  }

  /// Extract the API base URL and optional device-link fields from the JSON envelope.
  static _ParsedFields _fromJson(String text) {
    Object? decoded;
    try {
      decoded = jsonDecode(text);
    } on FormatException catch (e) {
      throw PairingParseException(
        '配对内容不是合法 JSON：${e.message}。'
        '请重新执行 `khy mobile app` 生成二维码；手工输入时只填后端地址，如 192.168.1.9:3000',
        raw: text,
      );
    }

    if (decoded is! Map) {
      throw PairingParseException(
        '配对内容格式不对：期望是 {"apiBaseUrl":"..."} 对象，实际是 ${decoded.runtimeType}。'
        '请重新执行 `khy mobile app` 生成二维码',
        raw: text,
      );
    }

    final map = decoded.cast<Object?, Object?>();
    String? url;
    for (final key in ['apiBaseUrl', ..._alternateKeys]) {
      final value = map[key];
      if (value is String && value.trim().isNotEmpty) {
        url = value.trim();
        break;
      }
    }
    if (url == null) {
      final seen = map.keys.map((k) => '$k').join(', ');
      throw PairingParseException(
        '配对内容缺少 apiBaseUrl 字段：实际字段为 [$seen]。'
        '请确认扫的是 `khy mobile app` 的配对二维码，而不是 `khy mobile` 的管理页二维码',
        raw: text,
      );
    }

    final rawToken = _pickString(map, const [
      'token',
      'accessToken',
      'access_token',
    ]);
    final token = rawToken != null && rawToken.isNotEmpty ? rawToken : null;

    final rawDeviceId = map['deviceId'] ?? map['executorDeviceId'];
    final deviceId = rawDeviceId is String && rawDeviceId.trim().isNotEmpty
        ? rawDeviceId.trim()
        : null;

    // Optional device-link fields may be flat or nested under `deviceLink`.
    final nestedRaw = map['deviceLink'] ?? map['device_link'] ?? map['link'];
    final nested = nestedRaw is Map
        ? nestedRaw.cast<Object?, Object?>()
        : const <Object?, Object?>{};

    final rawLinkUrl =
        _pickString(map, const [
          'deviceLinkUrl',
          'device_link_url',
          'wssUrl',
          'wss_url',
          'linkUrl',
          'link_url',
          'linkEndpoint',
          'deviceLinkEndpoint',
          'endpoint',
        ]) ??
        _pickString(nested, const [
          'url',
          'endpoint',
          'wssUrl',
          'wss_url',
          'deviceLinkUrl',
          'device_link_url',
        ]);

    final rawTicket =
        _pickString(map, const ['enrollTicket', 'enroll_ticket', 'ticket']) ??
        _pickString(nested, const ['enrollTicket', 'enroll_ticket', 'ticket']);

    final rawFingerprint =
        _pickString(map, const [
          'certFingerprint',
          'cert_fingerprint',
          'certificateFingerprint',
          'fingerprint',
          'certPin',
          'cert_pin',
          'pin',
        ]) ??
        _pickString(nested, const [
          'certFingerprint',
          'cert_fingerprint',
          'fingerprint',
          'pin',
        ]);

    // `khy mobile app` emits wssPort (number) alongside apiBaseUrl; the link
    // endpoint is then wss://<apiBaseUrl host>:<wssPort>.
    final Object? rawWssPort =
        map['wssPort'] ??
        map['wss_port'] ??
        nested['wssPort'] ??
        nested['wss_port'];
    int? wssPort;
    if (rawWssPort != null && rawWssPort.toString().trim().isNotEmpty) {
      final parsed = int.tryParse(rawWssPort.toString().trim());
      if (parsed == null || parsed <= 0 || parsed > 65535) {
        throw PairingParseException(
          '配对内容的 wssPort 越界："$rawWssPort"。'
          '出向链路端口应为 1-65535 的数字，请重新执行 `khy mobile app` 生成二维码',
          raw: text,
        );
      }
      wssPort = parsed;
    }

    final rawRelayUrl =
        _pickString(map, const [
          'relayUrl',
          'relay_url',
          'relayEndpoint',
          'relay_endpoint',
        ]) ??
        _pickString(nested, const [
          'relayUrl',
          'relay_url',
          'relayEndpoint',
          'relay_endpoint',
        ]);
    final rawRelayRoom =
        _pickString(map, const ['relayRoom', 'relay_room']) ??
        _pickString(nested, const ['relayRoom', 'relay_room']);
    final rawRelayPeer =
        _pickString(map, const [
          'relayPeerDeviceId',
          'relay_peer_device_id',
          'relayPeer',
          'relay_peer',
        ]) ??
        _pickString(nested, const [
          'relayPeerDeviceId',
          'relay_peer_device_id',
          'relayPeer',
          'relay_peer',
        ]);
    final rawRelayCertFp =
        _pickString(map, const [
          'relayCertFingerprint',
          'relay_cert_fingerprint',
          'relayCertFp',
          'relay_cert_fp',
        ]) ??
        _pickString(nested, const [
          'relayCertFingerprint',
          'relay_cert_fingerprint',
          'relayCertFp',
          'relay_cert_fp',
        ]);

    return _ParsedFields(
      apiBaseUrl: url,
      token: token,
      deviceId: deviceId,
      enrollTicket: rawTicket?.trim(),
      deviceLinkUrl: _normalizeLinkUrl(rawLinkUrl),
      certFingerprint: _normalizeCertFingerprint(rawFingerprint),
      wssPort: wssPort,
      relayUrl: _normalizeLinkUrl(rawRelayUrl),
      relayRoom: rawRelayRoom?.trim(),
      relayPeerDeviceId: rawRelayPeer?.trim().toLowerCase(),
      relayCertFingerprint: _normalizeCertFingerprint(rawRelayCertFp),
      publicKey:
          _pickString(map, const [
            'publicKey',
            'public_key',
            'publicKeySpki',
            'public_key_spki',
          ]) ??
          _pickString(nested, const [
            'publicKey',
            'public_key',
            'publicKeySpki',
            'public_key_spki',
          ]),
      discoveryProtocol: _parseProtocol(
        map['discoveryProtocol'] ??
            map['discovery_protocol'] ??
            map['protocol'] ??
            nested['discoveryProtocol'] ??
            nested['protocol'],
      ),
      deviceName:
          _pickString(map, const [
            'deviceName',
            'device_name',
            'hostname',
            'hostName',
            'name',
          ]) ??
          _pickString(nested, const [
            'deviceName',
            'device_name',
            'hostname',
            'name',
          ]),
    );
  }

  static int? _parseProtocol(Object? raw) {
    if (raw == null) return null;
    if (raw is int) return raw;
    return int.tryParse(raw.toString().trim());
  }

  /// Normalize a `ws://` / `wss://` outbound-link endpoint. Anything else is
  /// rejected with a message that names the problem and the fix.
  static String? _normalizeLinkUrl(String? raw) {
    if (raw == null) return null;
    final text = raw.trim();
    if (text.isEmpty) return null;
    final uri = Uri.tryParse(text);
    if (uri == null || !uri.hasAuthority || uri.host.isEmpty) {
      throw PairingParseException(
        '配对内容的出向链路地址非法："$raw"。'
        '期望形如 wss://192.168.1.9:8792，请重新执行 `khy mobile app` 生成二维码',
        raw: raw,
      );
    }
    if (uri.scheme != 'ws' && uri.scheme != 'wss') {
      throw PairingParseException(
        '配对内容的出向链路地址协议不支持："${uri.scheme}"。'
        '出向链路只接受 wss://（推荐）或 ws://，请重新执行 `khy mobile app` 生成二维码',
        raw: raw,
      );
    }
    if (uri.hasPort) {
      final rawPort = _rawPort(uri);
      final port = int.tryParse(rawPort);
      if (port == null || port <= 0 || port > 65535) {
        throw PairingParseException(
          '配对内容的出向链路端口越界："${rawPort.isEmpty ? '（空）' : rawPort}"。'
          '端口应为 1-65535 的数字，请重新执行 `khy mobile app` 生成二维码',
          raw: raw,
        );
      }
    }
    if (!_isDialableHost(uri.host)) {
      throw PairingParseException(
        '配对内容的出向链路地址部分非法："${uri.host}"。'
        '期望形如 wss://192.168.1.9:8792，请重新执行 `khy mobile app` 生成二维码',
        raw: raw,
      );
    }
    var normalized = uri.toString();
    while (normalized.endsWith('/')) {
      normalized = normalized.substring(0, normalized.length - 1);
    }
    return normalized;
  }

  /// Normalize `sha256(der)` fingerprint text (strip separators, lowercase)
  /// and reject anything that is not 64 hex characters.
  static String? _normalizeCertFingerprint(String? raw) {
    if (raw == null) return null;
    final normalized = raw
        .replaceAll(':', '')
        .replaceAll(RegExp(r'\s+'), '')
        .toLowerCase();
    if (normalized.isEmpty) return null;
    if (!RegExp(r'^[0-9a-f]{64}$').hasMatch(normalized)) {
      throw PairingParseException(
        '配对内容的证书指纹格式不对："$raw"。'
        '需要 64 位十六进制 sha256（可带冒号），请重新执行 `khy mobile app` 生成二维码',
        raw: raw,
      );
    }
    return normalized;
  }

  /// Normalize to `<scheme>://<host>[:port][/path]` with scheme present and no
  /// trailing slash.
  static String _normalizeUrl(String candidate) {
    var text = candidate.trim();
    if (text.isEmpty) {
      throw const PairingParseException(
        '配对内容没有地址：JSON 里 apiBaseUrl 为空，请重新执行 `khy mobile app`',
      );
    }

    if (!RegExp(r'^[a-zA-Z][a-zA-Z0-9+.-]*://').hasMatch(text)) {
      // No scheme. `host:port` is the documented shorthand (`khy mobile app 3000`
      // prints exactly that form in its explanatory line); anything else without
      // a scheme is assumed plain HTTP too.
      text = 'http://$text';
    }

    final uri = Uri.tryParse(text);
    if (uri == null || !uri.hasAuthority || uri.host.isEmpty) {
      throw PairingParseException(
        '配对内容不是有效地址："$candidate"。'
        '期望形如 192.168.1.9:3000 或 http://192.168.1.9:3000',
        raw: candidate,
      );
    }

    if (uri.scheme != 'http' && uri.scheme != 'https') {
      throw PairingParseException(
        '配对内容协议不支持："${uri.scheme}"。'
        '后端地址只支持 http / https，请重新执行 `khy mobile app` 生成二维码',
        raw: candidate,
      );
    }

    if (uri.hasPort) {
      // `Uri.port` throws ArgumentError on a non-numeric port, which would crash
      // the screen instead of reporting it — read the raw port text first.
      final rawPort = _rawPort(uri);
      final port = int.tryParse(rawPort);
      if (port == null || port <= 0 || port > 65535) {
        throw PairingParseException(
          '配对内容端口越界："${rawPort.isEmpty ? '（空）' : rawPort}"。'
          '端口应为 1-65535 的数字，请重新执行 `khy mobile app <端口>` 指定正确端口',
          raw: candidate,
        );
      }
    }

    // A host that is not a plain DNS name / IPv4 / IPv6 literal can never be
    // dialed. Dart's Uri is permissive enough to keep characters like quotes or
    // brackets from a mis-scanned payload, so reject them here with a message
    // that says which part is wrong rather than letting dio fail later with
    // "Invalid argument(s) (uri)".
    if (!_isDialableHost(uri.host)) {
      throw PairingParseException(
        '配对内容的地址部分非法："${uri.host}"。'
        '期望形如 192.168.1.9 或 khy.example.com，请重新执行 `khy mobile app` 生成二维码',
        raw: candidate,
      );
    }

    // Drop any trailing slash so `<base>/api/health` never becomes `//api/health`.
    var normalized = uri.toString();
    while (normalized.endsWith('/')) {
      normalized = normalized.substring(0, normalized.length - 1);
    }
    return normalized;
  }
}
