// F-02 LAN discovery: pure announcement validation + store + native bridge.
//
// PC side (UDP 8794 broadcast) emits an address-only JSON announcement:
//   { apiBaseUrl, deviceLinkUrl, wssPort, certFingerprint, publicKey,
//     protocol, deviceId?, deviceName? }
// It must NOT contain a token or enrollment ticket — pairing still requires
// the one-time ticket from `khy mobile app` (or the legacy manual/ADB flow)
// and the certificate pin.
//
// Native `LanDiscovery.kt` owns the socket + MulticastLock and publishes
// `discoveryUpdate` events on `com.khyos.khy_os_client/link_events`. This
// service re-validates every announcement through `PairingPayloadParser.parse`
// (JSON envelope compatible), dedupes, expires by TTL and notifies the UI.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';

import 'package:khy_os_client/core/services/link_events.dart';

import 'package:khy_os_client/core/gateway/pairing.dart';
import 'package:khy_os_client/core/services/bridge_link_tls.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';

/// 明确拒绝一次局域网发现公告（问题 + 原因 + 下一步写在 [message]）。
class LanDiscoveryReject implements Exception {
  final String code;
  final String message;

  const LanDiscoveryReject(this.code, this.message);

  @override
  String toString() => message;
}

String _shortFingerprint(String fp) {
  if (fp.length <= 12) return fp;
  return '${fp.substring(0, 8)}…${fp.substring(fp.length - 4)}';
}

/// One validated LAN PC discovered via the UDP 8794 announcement.
class DiscoveredPc {
  final PairingPayload payload;
  final String raw;
  final int lastSeenMs;
  final String fromIp;

  const DiscoveredPc({
    required this.payload,
    required this.raw,
    required this.lastSeenMs,
    this.fromIp = '',
  });

  String get key {
    final id = (payload.deviceId ?? '').trim();
    if (id.isNotEmpty) return 'id:${id.toLowerCase()}';
    final pk = (payload.publicKey ?? '').trim();
    if (pk.isNotEmpty) return 'key:$pk';
    return 'ep:${payload.deviceLinkUrl ?? payload.apiBaseUrl}';
  }

  String get apiBaseUrl => payload.apiBaseUrl;

  /// Outbound link endpoint (`wss://host:port`), empty when missing.
  String get endpoint => payload.deviceLinkUrl ?? '';

  String get certFingerprint => payload.certFingerprint ?? '';

  String get publicKey => payload.publicKey ?? '';

  String get deviceName => payload.deviceName ?? '';

  String get host => Uri.tryParse(apiBaseUrl)?.host ?? '';

  String get displayName {
    final name = deviceName.trim();
    if (name.isNotEmpty) return name;
    final h = host;
    return h.isNotEmpty ? h : apiBaseUrl;
  }

  bool get fingerprintMatchesPin =>
      pinMatchesFingerprint(certFingerprint, pinned: DeviceLinkProtocol.certFingerprintPin);
}

class DiscoveryTargetSelection {
  final bool ok;
  final String endpoint;
  final String certFingerprint;
  final String source;
  final String message;

  const DiscoveryTargetSelection._({
    required this.ok,
    this.endpoint = '',
    this.certFingerprint = '',
    this.source = LanDiscoveryAnnouncement.sourceDiscovery,
    this.message = '',
  });

  /// 点击一条发现结果：只保存出向链路 wss 目标并进入「待登记」态。
  ///
  /// 发现广播不含票据，真正的登记必须靠用户扫一次 `khy mobile app` 二维码；
  /// 这里不触发 auth、不保存 API 地址、也不把「发现」当作完成配对。
  static DiscoveryTargetSelection select(
    DiscoveredPc pc, {
    String? pinnedFingerprint,
  }) {
    final pinned = pinnedFingerprint ?? DeviceLinkProtocol.certFingerprintPin;
    if (!pinMatchesFingerprint(pc.certFingerprint, pinned: pinned)) {
      return DiscoveryTargetSelection._(
        ok: false,
        message: '已拒绝该发现结果：证书指纹与 App 内置 pin 不一致'
            '（收到 ${_shortFingerprint(pc.certFingerprint)}，App pin ${_shortFingerprint(pinned)}）。'
            '请核对电脑端证书后重新打开发现；或改用扫码配对。',
      );
    }
    final endpoint = pc.endpoint;
    final uri = Uri.tryParse(endpoint);
    if (endpoint.isEmpty ||
        uri == null ||
        uri.scheme != 'wss' ||
        uri.host.isEmpty ||
        !uri.hasPort) {
      return DiscoveryTargetSelection._(
        ok: false,
        message: '已拒绝该发现结果：出向链路地址不是带端口的 wss:// 地址（收到 "$endpoint"）。'
            '请更新电脑端后重新发现，或改用扫码配对。',
      );
    }
    return DiscoveryTargetSelection._(
      ok: true,
      endpoint: endpoint,
      certFingerprint: pc.certFingerprint,
      source: LanDiscoveryAnnouncement.sourceDiscovery,
      message: '已保存出向链路目标 $endpoint（来源：局域网发现）。'
          '待登记：发现广播不含配对票据，请扫描电脑上 `khy mobile app` 的配对二维码一次以完成一次性登记；'
          '登记成功前不会进入 auth 在线态。',
    );
  }
}

/// Validation rules for UDP 8794 announcements. Stateless and pure so the same
/// checks can be tested without a socket or an Android device.
abstract final class LanDiscoveryAnnouncement {
  static const String sourceDiscovery = 'discovery';

  static const Set<String> _sensitiveKeys = {
    'token',
    'authtoken',
    'access_token',
    'refresh_token',
    'bearer',
    'enrollticket',
    'enroll_ticket',
    'ticket',
  };

  static final RegExp _ipv4 = RegExp(r'^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$');
  static final RegExp _deviceId = RegExp(r'^[A-Za-z0-9._:-]{1,128}$');

  /// True when the JSON value (at any depth) carries a credential field.
  static bool containsSensitiveKey(Object? value) {
    if (value is Map) {
      for (final entry in value.entries) {
        final key = entry.key.toString().toLowerCase();
        if (_sensitiveKeys.contains(key)) return true;
        if (containsSensitiveKey(entry.value)) return true;
      }
      return false;
    }
    if (value is List) {
      for (final item in value) {
        if (containsSensitiveKey(item)) return true;
      }
    }
    return false;
  }

  /// Private LAN IPv4 or IPv6 literal (or `.local` / single-label hostname).
  static bool isPrivateLanHost(String? host) {
    var h = (host ?? '').trim().toLowerCase();
    if (h.startsWith('[') && h.endsWith(']')) h = h.substring(1, h.length - 1);
    if (h.isEmpty || h == 'localhost' || h == '127.0.0.1' || h == '::1') return false;
    if (h.contains(':')) {
      return h.startsWith('fc') ||
          h.startsWith('fd') ||
          h.startsWith('fe8') ||
          h.startsWith('fe9') ||
          h.startsWith('fea') ||
          h.startsWith('feb');
    }
    final match = _ipv4.firstMatch(h);
    if (match != null) {
      final octets = [
        int.parse(match.group(1)!),
        int.parse(match.group(2)!),
        int.parse(match.group(3)!),
        int.parse(match.group(4)!),
      ];
      if (octets.any((o) => o > 255)) return false;
      final a = octets[0];
      final b = octets[1];
      return a == 10 ||
          (a == 172 && b >= 16 && b <= 31) ||
          (a == 192 && b == 168) ||
          (a == 169 && b == 254);
    }
    // LAN-local mDNS names or single-label hostnames; public domains have dots.
    return h.endsWith('.local') || !h.contains('.');
  }

  /// Validate one announcement. Throws [LanDiscoveryReject] with an
  /// actionable message; the caller (native LanDiscovery + service) drops it.
  static DiscoveredPc parse(
    String raw, {
    String? fromIp,
    int? nowMs,
    String? pinnedFingerprint,
  }) {
    final text = raw.trim();
    if (text.isEmpty) {
      throw const LanDiscoveryReject(
        'malformed',
        '局域网发现广播为空：没有可解析的公告。请确认电脑端已启动设备链路，或改用扫码配对。',
      );
    }
    Object? decoded;
    try {
      decoded = jsonDecode(text);
    } on FormatException catch (e) {
      throw LanDiscoveryReject(
        'malformed',
        '局域网发现广播不是合法 JSON：${e.message}。已忽略该广播；请确认电脑端版本后重新发现。',
      );
    }
    if (decoded is! Map) {
      throw const LanDiscoveryReject(
        'malformed',
        '局域网发现广播格式不对：期望 JSON 对象。已忽略；请确认电脑端版本后重新发现。',
      );
    }
    if (containsSensitiveKey(decoded)) {
      throw const LanDiscoveryReject(
        'contains_token',
        '发现广播包含 token/票据字段，已拒绝：发现只允许地址、证书指纹与公钥，不携带凭据。'
        '请更新电脑端后重新发现，或改用扫码配对。',
      );
    }
    final map = decoded.cast<Object?, Object?>();
    final type = (map['type'] ?? map['kind'] ?? map['service'])?.toString().toLowerCase() ?? '';
    if (type.contains('probe') || type.contains('query')) {
      throw const LanDiscoveryReject(
        'not_announcement',
        '收到的是发现探测请求而不是电脑公告。已忽略；请确认电脑端已在同一局域网广播。',
      );
    }
    if (fromIp != null && fromIp.isNotEmpty && !isPrivateLanHost(fromIp)) {
      throw LanDiscoveryReject(
        'non_private_source',
        '发现广播来源不是局域网私网地址："$fromIp"。已拒绝；请连接与电脑相同的私网 Wi-Fi 后重试。',
      );
    }

    PairingPayload payload;
    try {
      payload = PairingPayloadParser.parse(text);
    } on PairingRemoteControlException catch (e) {
      throw LanDiscoveryReject('invalid_announcement', e.message);
    } on PairingParseException catch (e) {
      throw LanDiscoveryReject('invalid_announcement', e.message);
    }

    final apiUri = Uri.tryParse(payload.apiBaseUrl);
    if (apiUri == null || !isPrivateLanHost(apiUri.host)) {
      throw LanDiscoveryReject(
        'non_private_target',
        '发现广播的 API 地址不是私网地址："${apiUri?.host ?? payload.apiBaseUrl}"。已拒绝；'
            '请确认手机与电脑在同一局域网，或改用扫码配对。',
      );
    }

    final rawProtocol = map['protocol'] ?? map['discoveryProtocol'] ?? map['discovery_protocol'];
    final protocol = rawProtocol is int
        ? rawProtocol
        : int.tryParse(rawProtocol?.toString().trim() ?? '');
    if (protocol != DeviceLinkLimits.discoveryProtocol) {
      throw LanDiscoveryReject(
        'protocol_mismatch',
        '发现广播协议版本不匹配：收到 ${rawProtocol ?? '缺失'}，本 App 只支持 ${DeviceLinkLimits.discoveryProtocol}。'
            '请同步更新两端后重试，或改用扫码配对。',
      );
    }

    final fingerprint = payload.certFingerprint ?? '';
    if (fingerprint.isEmpty) {
      throw const LanDiscoveryReject(
        'missing_fingerprint',
        '发现广播缺少证书指纹：无法核对证书 pin，已拒绝。请更新电脑端后重新发现。',
      );
    }
    final pinned = pinnedFingerprint ?? DeviceLinkProtocol.certFingerprintPin;
    if (!pinMatchesFingerprint(fingerprint, pinned: pinned)) {
      throw LanDiscoveryReject(
        'fingerprint_mismatch',
        '发现广播证书指纹与 App 内置 pin 不一致：收到 ${_shortFingerprint(fingerprint)}，'
        'App pin ${_shortFingerprint(pinned)}。已拒绝；请核对两端证书后重新生成配对二维码。',
      );
    }

    final publicKey = payload.publicKey ?? '';
    if (publicKey.isEmpty) {
      throw const LanDiscoveryReject(
        'missing_public_key',
        '发现广播缺少设备公钥：无法核对电脑身份，已拒绝。请更新电脑端后重新发现。',
      );
    }
    try {
      final der = base64Decode(publicKey);
      if (der.length < 40 || der.length > 4096) {
        throw const FormatException('publicKey length out of range');
      }
    } catch (_) {
      throw const LanDiscoveryReject(
        'invalid_public_key',
        '发现广播的设备公钥不是合法 base64（SPKI）：已拒绝。请更新电脑端后重新发现。',
      );
    }

    final endpoint = payload.deviceLinkUrl ?? '';
    final epUri = Uri.tryParse(endpoint);
    if (endpoint.isEmpty || epUri == null || epUri.host.isEmpty) {
      throw const LanDiscoveryReject(
        'missing_endpoint',
        '发现广播缺少出向链路 wss 地址：无法保存配对目标，已拒绝。请更新电脑端后重新发现。',
      );
    }
    if (epUri.scheme != 'wss') {
      throw LanDiscoveryReject(
        'insecure_endpoint',
        '发现广播的出向链路不是 wss://（收到 "${epUri.scheme}"）：仅接受带证书 pin 的 wss 链路。'
            '已拒绝；请更新电脑端后重试。',
      );
    }
    if (!isPrivateLanHost(epUri.host)) {
      throw LanDiscoveryReject(
        'non_private_target',
        '发现广播的出向链路地址不是私网地址："${epUri.host}"。已拒绝；请确认手机与电脑在同一局域网。',
      );
    }
    if (!epUri.hasPort) {
      throw const LanDiscoveryReject(
        'missing_port',
        '发现广播未携带出向链路的实际端口：无法保存配对目标，已拒绝。请更新电脑端后重新发现。',
      );
    }
    final advertisedPort = payload.wssPort;
    if (advertisedPort != null && advertisedPort != epUri.port) {
      throw LanDiscoveryReject(
        'port_mismatch',
        '发现广播的出向链路端口不一致：地址是 ${epUri.port}，wssPort 是 $advertisedPort。已拒绝；请更新电脑端后重试。',
      );
    }
    final deviceId = payload.deviceId ?? '';
    if (deviceId.isNotEmpty && !_deviceId.hasMatch(deviceId)) {
      throw const LanDiscoveryReject(
        'invalid_device_id',
        '发现广播的 deviceId 格式非法：已拒绝。请更新电脑端后重新发现。',
      );
    }

    return DiscoveredPc(
      payload: payload,
      raw: text,
      lastSeenMs: nowMs ?? DateTime.now().millisecondsSinceEpoch,
      fromIp: fromIp ?? '',
    );
  }
}

/// Dedupe + TTL store shared by the native event stream and unit tests.
class LanDiscoveryStore {
  LanDiscoveryStore({this.ttlMs = DeviceLinkLimits.discoveryTtlMs});

  final int ttlMs;
  final Map<String, DiscoveredPc> _entries = <String, DiscoveredPc>{};

  int get length => _entries.length;

  void clear() => _entries.clear();

  List<DiscoveredPc> _sorted(List<DiscoveredPc> list) {
    list.sort((a, b) {
      final byName = a.displayName.toLowerCase().compareTo(b.displayName.toLowerCase());
      if (byName != 0) return byName;
      return a.key.compareTo(b.key);
    });
    return list;
  }

  /// Insert/refresh one announcement; dedupes by deviceId → publicKey → endpoint.
  List<DiscoveredPc> apply(DiscoveredPc pc, {int? nowMs}) {
    final now = nowMs ?? DateTime.now().millisecondsSinceEpoch;
    final existing = _entries[pc.key];
    final seen = pc.lastSeenMs > 0 ? pc.lastSeenMs : now;
    _entries[pc.key] = DiscoveredPc(
      payload: pc.payload,
      raw: pc.raw,
      lastSeenMs: seen > (existing?.lastSeenMs ?? 0) ? seen : (existing?.lastSeenMs ?? seen),
      fromIp: pc.fromIp,
    );
    return snapshot(now);
  }

  /// Rebuild from a native snapshot/event list (authoritative live entries).
  List<DiscoveredPc> replace(List<DiscoveredPc> fresh, {required int nowMs}) {
    _entries.clear();
    for (final pc in fresh) {
      _entries[pc.key] = pc;
    }
    return snapshot(nowMs);
  }

  /// Drop entries whose lastSeen is older than [ttlMs] and return the list.
  List<DiscoveredPc> snapshot(int nowMs) {
    _entries.removeWhere((_, pc) => nowMs - pc.lastSeenMs > ttlMs);
    return _sorted(_entries.values.toList());
  }

  List<DiscoveredPc> prune(int nowMs) => snapshot(nowMs);
}

/// Native bridge: `discoveryStart` / `discoveryStop` MethodChannel calls plus
/// `discoveryUpdate` events from the shared `link_events` EventChannel.
class LanDiscoveryService {
  LanDiscoveryService({
    MethodChannel? channel,
    EventChannel? eventChannel,
    LanDiscoveryStore? store,
    String? pinnedFingerprint,
  })  : _channel = channel ?? const MethodChannel('com.khyos.khy_os_client/device'),
        _eventChannel = eventChannel,
        _store = store ?? LanDiscoveryStore(),
        _pinnedFingerprint = pinnedFingerprint ?? DeviceLinkProtocol.certFingerprintPin;

  static final LanDiscoveryService instance = LanDiscoveryService();

  static const int nativeEventTimeoutMs = 3000;

  final MethodChannel _channel;
  final EventChannel? _eventChannel;
  final LanDiscoveryStore _store;
  final String _pinnedFingerprint;

  final Set<void Function()> _listeners = <void Function()>{};
  List<DiscoveredPc> _visible = const <DiscoveredPc>[];
  StreamSubscription<dynamic>? _eventSub;
  Timer? _pruneTimer;
  bool _running = false;
  String lastRejectCode = '';
  String lastRejectMessage = '';

  bool get running => _running;
  List<DiscoveredPc> get devices => _visible;
  LanDiscoveryStore get store => _store;

  void addListener(void Function() listener) => _listeners.add(listener);
  void removeListener(void Function() listener) => _listeners.remove(listener);

  void _notify() {
    for (final listener in List<void Function()>.of(_listeners)) {
      try {
        listener();
      } catch (_) {
        // A broken UI listener must not kill discovery.
      }
    }
  }

  bool _sameVisible(List<DiscoveredPc> a, List<DiscoveredPc> b) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i].key != b[i].key ||
          a[i].endpoint != b[i].endpoint ||
          a[i].certFingerprint != b[i].certFingerprint ||
          a[i].displayName != b[i].displayName ||
          a[i].apiBaseUrl != b[i].apiBaseUrl) {
        return false;
      }
    }
    return true;
  }

  void _setVisible(List<DiscoveredPc> next) {
    // TTL refreshes change only lastSeenMs; rebuilds are only needed when the
    // list/identity actually changed.
    final changed = !_sameVisible(_visible, next);
    _visible = next;
    if (changed) _notify();
  }

  void _tick() {
    _setVisible(_store.snapshot(DateTime.now().millisecondsSinceEpoch));
  }

  /// Start listening (idempotent). Returns false, fail-soft, when the native
  /// side is unavailable or UDP 8794 cannot bind; the screen falls back to
  /// scan / manual address entry.
  Future<bool> start() async {
    if (_running) return true;
    _running = true;
    lastRejectCode = '';
    lastRejectMessage = '';
    try {
      final Stream<dynamic> events = _eventChannel != null
          ? _eventChannel.receiveBroadcastStream()
          : LinkEvents.stream;
      _eventSub ??= events.listen(
        _onEvent,
        onError: (Object _) {
          // Native engine gone: discovery simply yields no events.
        },
      );
      _pruneTimer ??= Timer.periodic(const Duration(seconds: 1), (_) => _tick());
    } catch (_) {
      _running = false;
      _pruneTimer?.cancel();
      _pruneTimer = null;
      return false;
    }
    Map<Object?, Object?>? result;
    try {
      result = await _channel.invokeMethod<Map<Object?, Object?>>('discoveryStart', {
        'port': DeviceLinkLimits.discoveryPort,
        'certPin': _pinnedFingerprint,
        'ttlMs': DeviceLinkLimits.discoveryTtlMs,
        'intervalMs': DeviceLinkLimits.discoveryIntervalMs,
      }).timeout(const Duration(milliseconds: nativeEventTimeoutMs));
    } catch (_) {
      _running = false;
      _pruneTimer?.cancel();
      _pruneTimer = null;
      return false;
    }
    if (result == null || result['ok'] != true) {
      _running = false;
      _pruneTimer?.cancel();
      _pruneTimer = null;
      return false;
    }
    _applyNativeDevices(result['devices'], nowMs: DateTime.now().millisecondsSinceEpoch);
    return true;
  }

  /// Stop listening and clear the list. Safe to call repeatedly.
  Future<void> stop() async {
    if (!_running && _eventSub == null && _pruneTimer == null) {
      _visible = const <DiscoveredPc>[];
      _store.clear();
      return;
    }
    _running = false;
    _pruneTimer?.cancel();
    _pruneTimer = null;
    final sub = _eventSub;
    _eventSub = null;
    try {
      await sub?.cancel();
    } catch (_) {}
    try {
      await _channel.invokeMethod('discoveryStop').timeout(const Duration(seconds: 2));
    } catch (_) {
      // Native side absent (unit tests / old APK): still clear local state.
    }
    _store.clear();
    _visible = const <DiscoveredPc>[];
    _notify();
  }

  void _onEvent(dynamic event) {
    if (event is! Map) return;
    final map = event.cast<Object?, Object?>();
    if (map['type']?.toString() != 'discoveryUpdate') return;
    _applyNativeDevices(map['devices'], nowMs: DateTime.now().millisecondsSinceEpoch);
  }

  void _applyNativeDevices(Object? devices, {required int nowMs}) {
    final parsed = <DiscoveredPc>[];
    if (devices is List) {
      for (final item in devices) {
        String raw;
        var seenAt = nowMs;
        String? fromIp;
        if (item is Map) {
          raw = item['raw']?.toString() ?? '';
          final seen = item['lastSeenMs'];
          if (seen is num && seen > 0) seenAt = seen.toInt();
          fromIp = item['fromIp']?.toString();
          if (raw.isEmpty && item['announcement'] != null) {
            raw = jsonEncode(item['announcement']);
          }
        } else if (item is String) {
          raw = item;
        } else {
          continue;
        }
        if (raw.trim().isEmpty) continue;
        try {
          parsed.add(LanDiscoveryAnnouncement.parse(
            raw,
            fromIp: fromIp,
            nowMs: seenAt,
            pinnedFingerprint: _pinnedFingerprint,
          ));
        } on LanDiscoveryReject catch (e) {
          lastRejectCode = e.code;
          lastRejectMessage = e.message;
        }
      }
    }
    final next = _store.replace(parsed, nowMs: nowMs);
    _setVisible(next);
  }

  /// Feed one raw announcement (tests/simulation path). Re-validates through
  /// the same parser; throws [LanDiscoveryReject] when it is rejected.
  void ingestAnnouncement(
    String raw, {
    String? fromIp,
    int? nowMs,
  }) {
    final now = nowMs ?? DateTime.now().millisecondsSinceEpoch;
    final pc = LanDiscoveryAnnouncement.parse(
      raw,
      fromIp: fromIp,
      nowMs: now,
      pinnedFingerprint: _pinnedFingerprint,
    );
    _setVisible(_store.apply(pc, nowMs: now));
  }

  /// Force a TTL prune at [nowMs] (used by tests and by the 1 s timer).
  List<DiscoveredPc> pruneAt(int nowMs) {
    final next = _store.snapshot(nowMs);
    _setVisible(next);
    return next;
  }

  List<DiscoveredPc> get currentDevices =>
      _store.snapshot(DateTime.now().millisecondsSinceEpoch);
}
