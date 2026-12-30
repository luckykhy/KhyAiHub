// F-12 sensitive Android data: SMS / contacts / call log / calendar.
//
// Every kind defaults OFF and is stored through an injected toggle store. The
// runtime listens on `BridgeLink.dataEvents`, validates phone-bound frames,
// calls the native device channel (mockable invoker), redacts/limits locally,
// and replies on the outbound link. No cloud/network call is made here; the
// clear path only clears the app-local cache mirror.
import 'dart:async';

import 'package:flutter/services.dart';

import 'package:khy_os_client/core/services/bridge_link.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';

typedef SensitiveDataInvoker = Future<Map<String, dynamic>?> Function(
  String method,
  Map<String, dynamic> args,
);
typedef SensitiveDataSender = bool Function(Map<String, dynamic> frame);

abstract final class SensitiveDataKinds {
  static const String sms = 'sms';
  static const String contacts = 'contacts';
  static const String calls = 'calls';
  static const String calendar = 'calendar';
  static const List<String> all = <String>[sms, contacts, calls, calendar];
}

abstract final class SensitiveDataErrorCodes {
  static const String validationError = 'VALIDATION_ERROR';
  static const String dataKindUnsupported = 'DATA_KIND_UNSUPPORTED';
  static const String dataPermissionDenied = 'DATA_PERMISSION_DENIED';
  static const String dataClearFailed = 'DATA_CLEAR_FAILED';
  static const String forbidden = 'FORBIDDEN';
  static const String internal = 'INTERNAL';
  static const String deviceNotConnected = 'DEVICE_NOT_CONNECTED';
  static const String idempotencyConflict = 'IDEMPOTENCY_CONFLICT';
  static const String notFound = 'NOT_FOUND';
}

class SensitiveDataNotice {
  const SensitiveDataNotice({
    required this.code,
    required this.message,
    this.nextStep = '',
  });

  final String code;
  final String message;
  final String nextStep;

  String get text => nextStep.isEmpty ? message : '$message；$nextStep';
}

class SensitiveDataQuery {
  const SensitiveDataQuery({
    required this.queryId,
    required this.kind,
    required this.limit,
    this.sinceMs,
    this.package = '',
    this.search = '',
    this.msgId = '',
  });

  final String queryId;
  final String kind;
  final int limit;
  final int? sinceMs;
  final String package;
  final String search;
  final String msgId;
}

class SensitiveDataValidation {
  const SensitiveDataValidation._({
    required this.ok,
    this.code = '',
    this.reason = '',
    this.message = '',
    this.query,
  });

  factory SensitiveDataValidation.ok(SensitiveDataQuery query) =>
      SensitiveDataValidation._(ok: true, query: query);

  factory SensitiveDataValidation.failure(
    String code,
    String reason,
    String message,
  ) =>
      SensitiveDataValidation._(
        ok: false,
        code: code,
        reason: reason,
        message: message,
      );

  final bool ok;
  final String code;
  final String reason;
  final String message;
  final SensitiveDataQuery? query;
}

class SensitiveDataClearValidation {
  const SensitiveDataClearValidation._({
    required this.ok,
    required this.kind,
    this.code = '',
    this.reason = '',
    this.message = '',
  });

  final bool ok;
  final String kind;
  final String code;
  final String reason;
  final String message;
}

class SensitiveDataRedaction {
  const SensitiveDataRedaction({
    required this.text,
    required this.sensitive,
    required this.redacted,
    required this.reasons,
  });

  final String text;
  final bool sensitive;
  final bool redacted;
  final List<String> reasons;
}

class SensitiveDataKindState {
  const SensitiveDataKindState({
    required this.kind,
    this.enabled = false,
    this.permission = 'unknown',
    this.permissionName = '',
    this.permissionGranted = false,
    this.itemCount = 0,
    this.code = '',
    this.message = '',
    this.updatedAt = 0,
  });

  final String kind;
  final bool enabled;
  final String permission;
  final String permissionName;
  final bool permissionGranted;
  final int itemCount;
  final String code;
  final String message;
  final int updatedAt;

  factory SensitiveDataKindState.defaults(String kind) => SensitiveDataKindState(
        kind: kind,
        permissionName: SensitiveDataPolicy.permissionFor(kind),
      );

  factory SensitiveDataKindState.fromMap(
    String kind,
    Map<Object?, Object?>? raw, {
    bool? enabledOverride,
  }) {
    final map = raw ?? const <Object?, Object?>{};
    final grantedRaw =
        map['permission_granted'] ?? map['permissionGranted'];
    final permission = SensitiveDataPolicy.normalizePermission(
      map['permission'],
      granted: grantedRaw,
    );
    final granted = permission == 'granted' || grantedRaw == true;
    final enabled = enabledOverride ?? (map['enabled'] == true);
    final permissionName = (map['permission_name'] ??
            map['permissionName'] ??
            SensitiveDataPolicy.permissionFor(kind))
        .toString();
    return SensitiveDataKindState(
      kind: kind,
      enabled: enabled,
      permission: permission,
      permissionName: permissionName,
      permissionGranted: granted,
      itemCount: _intOf(map['item_count'] ?? map['itemCount']) ?? 0,
      code: _stringOf(map['code']),
      message: _stringOf(map['message']),
      updatedAt: _intOf(map['updated_at'] ?? map['updatedAt']) ?? 0,
    );
  }

  Map<String, dynamic> toMap() => <String, dynamic>{
        'kind': kind,
        'enabled': enabled,
        'permission': permission,
        'permission_granted': permissionGranted,
        'permission_name': permissionName,
        'item_count': itemCount,
        'code': code,
        'message': message,
        'updated_at': updatedAt,
      };

  /// Deliberately not the bare word 已授权 (reserved by notification listener UI).
  String get permissionLabel {
    if (permissionGranted) return '已授予';
    if (permission == 'denied') return '未授予';
    return '未知';
  }
}

class SensitiveDataClearResult {
  const SensitiveDataClearResult({
    required this.ok,
    required this.kind,
    this.code = '',
    this.message = '',
    this.cleared = 0,
    this.state,
  });

  final bool ok;
  final String kind;
  final String code;
  final String message;
  final int cleared;
  final SensitiveDataKindState? state;
}

class SensitiveDataClearSummary {
  const SensitiveDataClearSummary({
    required this.ok,
    required this.cleared,
    required this.results,
    required this.message,
  });

  final bool ok;
  final int cleared;
  final List<SensitiveDataClearResult> results;
  final String message;
}

abstract final class SensitiveDataPolicy {
  static const bool defaultEnabled = false;
  static const int defaultLimit = DeviceLinkLimits.dataQueryDefaultLimit;
  static const int minLimit = 1;
  static const int maxLimit = DeviceLinkLimits.dataQueryMaxLimit;
  static const int maxResultItems = DeviceLinkLimits.dataResultMaxItems;
  static const int maxSearchLength = 100;
  static const int maxPackageLength = 128;
  static const int maxQueryIdLength = 128;

  static final RegExp _packagePattern = RegExp(r'^[A-Za-z0-9_.]+$');
  static final RegExp _otpKeyword = RegExp(
    r'(验证码|校验码|动态码|确认码|安全码|verification\s*code|verify\s*code|otp)',
    caseSensitive: false,
  );
  static final RegExp _bankKeyword = RegExp(
    r'(银行|信用卡|借记卡|储蓄卡|还款|账单|入账|余额|消费|扣款|转账|bank|credit\s*card|debit\s*card)',
    caseSensitive: false,
  );
  static final RegExp _digitRun = RegExp(r'\d+');

  static String normalizeKind(String? raw) => (raw ?? '').trim().toLowerCase();

  static bool isSupportedKind(String? raw) =>
      SensitiveDataKinds.all.contains(normalizeKind(raw));

  static String labelFor(String? raw) {
    switch (normalizeKind(raw)) {
      case SensitiveDataKinds.sms:
        return '短信';
      case SensitiveDataKinds.contacts:
        return '联系人';
      case SensitiveDataKinds.calls:
        return '通话记录';
      case SensitiveDataKinds.calendar:
        return '日历';
      default:
        return '未知类型';
    }
  }

  static String permissionFor(String? raw) {
    switch (normalizeKind(raw)) {
      case SensitiveDataKinds.sms:
        return 'android.permission.READ_SMS';
      case SensitiveDataKinds.contacts:
        return 'android.permission.READ_CONTACTS';
      case SensitiveDataKinds.calls:
        return 'android.permission.READ_CALL_LOG';
      case SensitiveDataKinds.calendar:
        return 'android.permission.READ_CALENDAR';
      default:
        return '';
    }
  }

  static bool isPackageNameValid(String package) {
    final trimmed = package.trim();
    if (trimmed.isEmpty || trimmed.length > maxPackageLength) return false;
    return _packagePattern.hasMatch(trimmed);
  }

  static bool isPackageAllowed(
    Iterable<String> allowedPackages,
    String package,
  ) {
    final allowed = allowedPackages
        .map((item) => item.trim().toLowerCase())
        .where((item) => item.isNotEmpty)
        .toList(growable: false);
    if (allowed.isEmpty) return true;
    final normalized = package.trim().toLowerCase();
    if (normalized.isEmpty) return false;
    return allowed.contains(normalized);
  }

  static Map<String, SensitiveDataKindState> defaultStates() {
    return <String, SensitiveDataKindState>{
      for (final kind in SensitiveDataKinds.all)
        kind: SensitiveDataKindState.defaults(kind),
    };
  }

  static SensitiveDataValidation validateQuery(
    Map<String, dynamic> raw, {
    bool requireQueryId = false,
    Iterable<String> allowedPackages = const <String>[],
  }) {
    final rawKind = _stringOf(raw['kind']);
    final kind = normalizeKind(rawKind);
    if (!isSupportedKind(kind)) {
      return SensitiveDataValidation.failure(
        SensitiveDataErrorCodes.dataKindUnsupported,
        'kind_unsupported',
        '不支持的数据类型 "$rawKind"：仅支持 sms/contacts/calls/calendar；请改用支持的类型后重试',
      );
    }

    final queryIdRaw = raw.containsKey('query_id') ? raw['query_id'] : raw['queryId'];
    final queryId = _stringOf(queryIdRaw).trim();
    if (queryId.length > maxQueryIdLength) {
      return SensitiveDataValidation.failure(
        SensitiveDataErrorCodes.validationError,
        'query_id_invalid',
        '查询编号过长（${queryId.length} 字符，上限 $maxQueryIdLength）：请缩短 query_id 后重试',
      );
    }
    if (requireQueryId && queryId.isEmpty) {
      return SensitiveDataValidation.failure(
        SensitiveDataErrorCodes.validationError,
        'query_id_required',
        '数据查询失败：缺少 query_id，无法把结果对回原请求；请在请求中携带 query_id 后重试',
      );
    }

    var limit = defaultLimit;
    final limitRaw = raw['limit'];
    if (limitRaw != null && !(limitRaw is String && limitRaw.trim().isEmpty)) {
      final parsed = _parseInt(limitRaw);
      if (parsed == null || parsed < minLimit || parsed > maxLimit) {
        return SensitiveDataValidation.failure(
          SensitiveDataErrorCodes.validationError,
          'limit_out_of_range',
          '查询条数上限无效（limit=$limitRaw）：必须为 $minLimit..$maxLimit 的整数'
              '（默认 $defaultLimit）；请修正 limit 后重试',
        );
      }
      limit = parsed;
    }

    int? sinceMs;
    final sinceRaw = raw.containsKey('since_ms')
        ? raw['since_ms']
        : raw['sinceMs'];
    if (sinceRaw != null && !(sinceRaw is String && sinceRaw.trim().isEmpty)) {
      final parsed = _parseInt(sinceRaw);
      if (parsed == null || parsed < 0) {
        return SensitiveDataValidation.failure(
          SensitiveDataErrorCodes.validationError,
          'since_ms_invalid',
          '查询起始时间无效（since_ms=$sinceRaw）：必须为非负毫秒时间戳；请修正 since_ms 后重试',
        );
      }
      sinceMs = parsed;
    }

    var search = '';
    final searchRaw = raw['search'];
    if (searchRaw != null) {
      if (searchRaw is! String && searchRaw is! num) {
        return SensitiveDataValidation.failure(
          SensitiveDataErrorCodes.validationError,
          'search_invalid',
          '搜索关键字无效：search 必须是文本；请修正 search 后重试',
        );
      }
      search = searchRaw.toString().trim();
      if (search.contains('\u0000')) {
        return SensitiveDataValidation.failure(
          SensitiveDataErrorCodes.validationError,
          'search_invalid',
          '搜索关键字无效：不能包含空字符；请修正 search 后重试',
        );
      }
      if (search.length > maxSearchLength) {
        return SensitiveDataValidation.failure(
          SensitiveDataErrorCodes.validationError,
          'search_too_long',
          '搜索关键字过长（${search.length} 字符，上限 $maxSearchLength）：请缩短关键字后重试',
        );
      }
    }

    var package = '';
    final packageRaw = raw['package'];
    if (packageRaw != null) {
      if (packageRaw is! String) {
        return SensitiveDataValidation.failure(
          SensitiveDataErrorCodes.validationError,
          'package_invalid',
          '包名过滤无效：package 必须是文本；请修正 package 后重试',
        );
      }
      package = packageRaw.trim();
      if (package.isNotEmpty && !isPackageNameValid(package)) {
        return SensitiveDataValidation.failure(
          SensitiveDataErrorCodes.validationError,
          'package_invalid',
          '包名过滤无效（package=$package）：长度不得超过 $maxPackageLength 且只能包含字母、数字、下划线和点；'
              '请修正 package 后重试',
        );
      }
      if (package.isNotEmpty &&
          !isPackageAllowed(allowedPackages, package)) {
        return SensitiveDataValidation.failure(
          SensitiveDataErrorCodes.validationError,
          'package_not_allowed',
          '包名过滤 $package 不在允许的包名白名单中；请改用白名单内的包名或留空后重试',
        );
      }
    }

    final msgIdRaw = raw.containsKey('msg_id') ? raw['msg_id'] : raw['msgId'];
    return SensitiveDataValidation.ok(SensitiveDataQuery(
      queryId: queryId,
      kind: kind,
      limit: limit,
      sinceMs: sinceMs,
      package: package,
      search: search,
      msgId: _stringOf(msgIdRaw),
    ));
  }

  static SensitiveDataClearValidation validateClear(
    String? rawKind,
    Object? confirm,
  ) {
    final normalized = normalizeKind(rawKind);
    if (!isSupportedKind(normalized)) {
      return SensitiveDataClearValidation._(
        ok: false,
        kind: normalized,
        code: SensitiveDataErrorCodes.dataKindUnsupported,
        reason: 'kind_unsupported',
        message: '清除本机缓存失败：不支持的数据类型 "${rawKind ?? ''}"'
            '（仅支持 sms/contacts/calls/calendar）；请改用支持的类型后重试',
      );
    }
    if (confirm != true) {
      return SensitiveDataClearValidation._(
        ok: false,
        kind: normalized,
        code: SensitiveDataErrorCodes.validationError,
        reason: 'confirm_required',
        message: '清除本机缓存失败：必须显式确认（confirm=true），且只会清理 App 本机缓存/镜像，'
            '不会删除系统短信、联系人、通话记录或日历；请在界面确认后重试',
      );
    }
    return SensitiveDataClearValidation._(ok: true, kind: normalized);
  }

  static String normalizePermission(Object? value, {Object? granted}) {
    if (value == true) return 'granted';
    if (value == false) return 'denied';
    final text = (value?.toString() ?? '').trim().toLowerCase();
    if (text == 'granted' || text == 'allowed' || text == 'ok') {
      return 'granted';
    }
    if (text == 'denied' || text == 'rejected' || text == 'deny') {
      return 'denied';
    }
    if (granted == true) return 'granted';
    if (granted == false) return 'denied';
    return 'unknown';
  }

  static SensitiveDataRedaction redactSmsBody(String body, String address) =>
      redactText(body, address: address);

  static SensitiveDataRedaction redactText(
    String text, {
    String address = '',
  }) {
    final original = text;
    final bankRelated = _bankKeyword.hasMatch(original) ||
        _bankKeyword.hasMatch(address);
    final otpRelated = _otpKeyword.hasMatch(original);
    final reasons = <String>[];
    var masked = original;
    if (bankRelated) {
      masked = _maskDigitRuns(
        masked,
        (length) => length >= 12 && length <= 19,
        (digits) => _maskKeepLastFour(digits),
      );
      reasons.add('bank_card');
    }
    if (otpRelated) {
      masked = _maskDigitRuns(
        masked,
        (length) => length >= 4 && length <= 8,
        (digits) => '*' * digits.length,
      );
      reasons.add('verification_code');
    }
    return SensitiveDataRedaction(
      text: masked,
      sensitive: bankRelated || otpRelated,
      redacted: masked != original,
      reasons: List<String>.unmodifiable(reasons),
    );
  }

  static Map<String, dynamic> redactItem(
    String kind,
    Map<String, dynamic> item,
  ) {
    final out = <String, dynamic>{...item};
    final normalized = normalizeKind(kind);
    if (normalized == SensitiveDataKinds.sms) {
      final address = _stringOf(out['address']);
      final redaction = redactSmsBody(_stringOf(out['body']), address);
      out['body'] = redaction.text;
      out['sensitive'] = redaction.sensitive || out['sensitive'] == true;
      out['redacted'] = redaction.redacted || out['redacted'] == true;
      out['redaction_reasons'] = redaction.reasons;
    } else if (normalized == SensitiveDataKinds.calendar) {
      final description = _stringOf(out['description']);
      if (description.isNotEmpty) {
        final redaction = redactText(description);
        out['description'] = redaction.text;
        if (redaction.sensitive) out['sensitive'] = true;
        if (redaction.redacted) out['redacted'] = true;
        if (redaction.reasons.isNotEmpty) {
          out['redaction_reasons'] = redaction.reasons;
        }
      }
    }
    if (out['sensitive'] is! bool) out['sensitive'] = false;
    if (out['redacted'] is! bool) out['redacted'] = false;
    return out;
  }

  static String _maskDigitRuns(
    String text,
    bool Function(int length) shouldMask,
    String Function(String digits) masker,
  ) {
    return text.replaceAllMapped(_digitRun, (match) {
      final digits = match.group(0) ?? '';
      if (!shouldMask(digits.length)) return digits;
      return masker(digits);
    });
  }

  static String _maskKeepLastFour(String digits) {
    if (digits.length <= 4) return '*' * digits.length;
    return '${'*' * (digits.length - 4)}${digits.substring(digits.length - 4)}';
  }

  static int? _parseInt(Object? raw) {
    if (raw is num) {
      if (raw.isNaN || raw.isInfinite) return null;
      if (raw != raw.roundToDouble()) return null;
      return raw.toInt();
    }
    if (raw is String) {
      final text = raw.trim();
      if (!RegExp(r'^-?\d+$').hasMatch(text)) return null;
      return int.tryParse(text);
    }
    return null;
  }
}

abstract class SensitiveDataToggleStore {
  Future<Map<String, bool>> load();

  Future<void> setEnabled(String kind, bool enabled);
}

class InMemorySensitiveDataToggleStore implements SensitiveDataToggleStore {
  InMemorySensitiveDataToggleStore({Map<String, bool>? initial})
      : _values = <String, bool>{...?initial};

  final Map<String, bool> _values;

  Map<String, bool> snapshot() => Map<String, bool>.unmodifiable(_values);

  @override
  Future<Map<String, bool>> load() async =>
      <String, bool>{..._values};

  @override
  Future<void> setEnabled(String kind, bool enabled) async {
    _values[SensitiveDataPolicy.normalizeKind(kind)] = enabled;
  }
}

/// Default production store: native SharedPreferences hold the per-kind flags,
/// so toggles survive process restarts without a new Dart dependency.
class NativeSensitiveDataToggleStore implements SensitiveDataToggleStore {
  NativeSensitiveDataToggleStore({required SensitiveDataInvoker invoker})
      : _invoker = invoker;

  final SensitiveDataInvoker _invoker;

  @override
  Future<Map<String, bool>> load() async {
    try {
      final reply = await _invoker(
        'sensitiveDataState',
        const <String, dynamic>{},
      );
      if (reply == null || reply['ok'] != true) return <String, bool>{};
      final kindsRaw = reply['kinds'] ?? reply['states'];
      final out = <String, bool>{};
      if (kindsRaw is Map) {
        for (final kind in SensitiveDataKinds.all) {
          final raw = kindsRaw[kind];
          if (raw is Map) out[kind] = raw['enabled'] == true;
        }
      } else if (reply['kind'] is String) {
        final kind = SensitiveDataPolicy.normalizeKind(reply['kind'].toString());
        if (SensitiveDataKinds.all.contains(kind)) {
          out[kind] = reply['enabled'] == true;
        }
      }
      return out;
    } catch (_) {
      return <String, bool>{};
    }
  }

  @override
  Future<void> setEnabled(String kind, bool enabled) async {
    try {
      await _invoker('sensitiveDataSetEnabled', <String, dynamic>{
        'kind': SensitiveDataPolicy.normalizeKind(kind),
        'enabled': enabled,
      });
    } catch (_) {
      // Native prefs unavailable (unit tests): in-memory toggle still applies.
    }
  }
}

class SensitiveDataRuntime {
  SensitiveDataRuntime({
    SensitiveDataInvoker? invoker,
    SensitiveDataSender? sender,
    SensitiveDataToggleStore? store,
    Stream<Map<String, dynamic>>? dataEvents,
    int Function()? nowMs,
  }) {
    _invoker = invoker ?? _defaultInvoker;
    _sender = sender ?? _defaultSender;
    _store = store ?? NativeSensitiveDataToggleStore(invoker: _invoker);
    _nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch);
    if (dataEvents != null) attach(dataEvents);
  }

  static final SensitiveDataRuntime instance = SensitiveDataRuntime();

  static const MethodChannel _deviceChannel =
      MethodChannel('com.khyos.khy_os_client/device');

  static Future<Map<String, dynamic>?> _defaultInvoker(
    String method,
    Map<String, dynamic> args,
  ) async {
    try {
      final reply = await _deviceChannel
          .invokeMethod<Object?>(method, args)
          .timeout(const Duration(seconds: 5));
      if (reply is! Map) return null;
      return <String, dynamic>{
        for (final entry in reply.entries)
          entry.key.toString(): entry.value,
      };
    } catch (_) {
      return null;
    }
  }

  static bool _defaultSender(Map<String, dynamic> frame) =>
      BridgeLink.instance.sendDeviceFrame(frame);

  late final SensitiveDataInvoker _invoker;
  late final SensitiveDataSender _sender;
  late final SensitiveDataToggleStore _store;
  late final int Function() _nowMs;

  final Map<String, bool> _toggles = <String, bool>{
    for (final kind in SensitiveDataKinds.all) kind: false,
  };
  bool _togglesLoaded = false;
  Map<String, SensitiveDataKindState> _stateCache =
      SensitiveDataPolicy.defaultStates();
  StreamSubscription<Map<String, dynamic>>? _sub;
  bool _started = false;
  int _seq = 0;
  SensitiveDataNotice? _lastNotice;

  Map<String, bool> get toggles => Map<String, bool>.unmodifiable(_toggles);
  SensitiveDataNotice? get lastNotice => _lastNotice;
  Map<String, SensitiveDataKindState> get cachedStates =>
      Map<String, SensitiveDataKindState>.unmodifiable(_stateCache);

  Future<void> ensureStarted() async {
    if (_started) return;
    _started = true;
    try {
      await loadToggles();
      attach(BridgeLink.instance.dataEvents);
    } catch (_) {
      // Platform channel unavailable (unit tests): fail-soft.
    }
  }

  void attach(Stream<Map<String, dynamic>> dataEvents) {
    unawaited(_sub?.cancel());
    _sub = dataEvents.listen(
      (frame) {
        unawaited(handleFrame(Map<String, dynamic>.from(frame)));
      },
      onError: (Object _) {
        // Link errors are reported by BridgeLink; keep the runtime alive.
      },
    );
  }

  Future<void> disposeForTest() async {
    try {
      await _sub?.cancel();
    } catch (_) {}
    _sub = null;
    _started = false;
    _togglesLoaded = false;
  }

  Future<void> loadToggles() async {
    Map<String, bool> loaded = const <String, bool>{};
    try {
      loaded = await _store.load();
    } catch (_) {}
    for (final kind in SensitiveDataKinds.all) {
      _toggles[kind] = loaded[kind] == true;
    }
    _togglesLoaded = true;
  }

  bool isKindEnabled(String kind) =>
      _toggles[SensitiveDataPolicy.normalizeKind(kind)] == true;

  Future<bool> setKindEnabled(String kind, bool enabled) async {
    final normalized = SensitiveDataPolicy.normalizeKind(kind);
    if (!SensitiveDataPolicy.isSupportedKind(normalized)) return false;
    if (!_togglesLoaded) await loadToggles();
    _toggles[normalized] = enabled;
    try {
      await _store.setEnabled(normalized, enabled);
    } catch (_) {}
    _setNotice(
      enabled ? 'enabled' : 'disabled',
      enabled
          ? '已开启${SensitiveDataPolicy.labelFor(normalized)}敏感数据（仅本机处理、不上传云端）；'
              '首次查询前仍需授予系统权限'
          : '已关闭${SensitiveDataPolicy.labelFor(normalized)}敏感数据：不再读取该类型数据',
    );
    return true;
  }

  Future<void> handleFrame(Map<String, dynamic> frame) async {
    final type = _stringOf(frame['type']);
    if (_refreshFromNativeBeforeFrames) await refreshTogglesFromNative();
    if (type == DeviceLinkFrames.dataQuery) {
      await _handleQuery(frame);
      return;
    }
    if (type == DeviceLinkFrames.dataClear) {
      await _handleClear(frame);
      return;
    }
    if (type == DeviceLinkFrames.dataState) {
      await _handleStateRequest(frame);
    }
  }

  bool _refreshFromNativeBeforeFrames = false;

  /// Production background runtime calls this once: the UI isolate can toggle
  /// a per-kind switch in native SharedPreferences at any time, so the
  /// background runtime re-reads native state before handling each data frame.
  void enableNativeToggleRefresh() {
    _refreshFromNativeBeforeFrames = true;
  }

  /// Background isolate and UI isolate each keep a [SensitiveDataRuntime].
  /// The phone-side switches are persisted in native SharedPreferences, so a
  /// toggle changed in the permission-center UI must be re-read here before a
  /// query; a failed native call keeps the in-memory value (unit tests/fakes).
  Future<void> refreshTogglesFromNative() async {
    try {
      final reply = await _invoke('sensitiveDataState', const <String, dynamic>{});
      if (reply == null || reply['ok'] != true) return;
      final kindsRaw = reply['kinds'] ?? reply['states'];
      if (kindsRaw is! Map) return;
      for (final kind in SensitiveDataKinds.all) {
        final raw = kindsRaw[kind];
        if (raw is Map && raw['enabled'] is bool) {
          _toggles[kind] = raw['enabled'] == true;
        }
      }
      _togglesLoaded = true;
    } catch (_) {
      // Native channel unavailable: keep current in-memory toggles.
    }
  }

  Future<Map<String, SensitiveDataKindState>> loadStates() async {
    try {
      if (!_togglesLoaded) await loadToggles();
      final reply = await _invoke(
        'sensitiveDataState',
        const <String, dynamic>{},
      );
      final out = <String, SensitiveDataKindState>{};
      final kindsRaw = reply != null && reply['ok'] == true
          ? (reply['kinds'] ?? reply['states'])
          : null;
      for (final kind in SensitiveDataKinds.all) {
        final raw = kindsRaw is Map ? kindsRaw[kind] : null;
        out[kind] = _stateFromMap(
          kind,
          raw is Map ? raw : const <Object?, Object?>{},
          enabledOverride: isKindEnabled(kind),
        );
      }
      _stateCache = out;
      return out;
    } catch (_) {
      return Map<String, SensitiveDataKindState>.unmodifiable(_stateCache);
    }
  }

  Future<SensitiveDataKindState> stateFor(String kind) async {
    final normalized = SensitiveDataPolicy.normalizeKind(kind);
    final states = await loadStates();
    return states[normalized] ??
        SensitiveDataKindState.defaults(normalized);
  }

  Future<Map<String, dynamic>> requestPermission(String kind) async {
    final normalized = SensitiveDataPolicy.normalizeKind(kind);
    if (!SensitiveDataPolicy.isSupportedKind(normalized)) {
      return <String, dynamic>{
        'ok': false,
        'code': SensitiveDataErrorCodes.dataKindUnsupported,
        'message': '请求敏感数据权限失败：不支持的数据类型 "$kind"'
            '（仅支持 sms/contacts/calls/calendar）；请改用支持的类型后重试',
      };
    }
    final reply = await _invoke(
      'sensitiveDataRequestPermission',
      <String, dynamic>{'kind': normalized},
    );
    if (reply == null) {
      return <String, dynamic>{
        'ok': false,
        'code': SensitiveDataErrorCodes.dataPermissionDenied,
        'reason': 'native_unavailable',
        'message': '请求${SensitiveDataPolicy.labelFor(normalized)}权限失败：'
            '原生数据通道未应答（native_unavailable）；请确认 App 版本已包含权限支持'
            '或到系统设置手动开启 ${SensitiveDataPolicy.permissionFor(normalized)}',
      };
    }
    return reply;
  }

  Future<SensitiveDataClearResult> clearLocal(
    String kind, {
    bool confirm = false,
  }) async {
    final normalized = SensitiveDataPolicy.normalizeKind(kind);
    final validation = SensitiveDataPolicy.validateClear(normalized, confirm);
    if (!validation.ok) {
      return SensitiveDataClearResult(
        ok: false,
        kind: normalized,
        code: validation.code,
        message: validation.message,
      );
    }
    final reply = await _invoke(
      'sensitiveDataClear',
      <String, dynamic>{'kind': normalized, 'confirm': true},
    );
    if (reply == null) {
      return SensitiveDataClearResult(
        ok: false,
        kind: normalized,
        code: SensitiveDataErrorCodes.dataClearFailed,
        message: '清除${SensitiveDataPolicy.labelFor(normalized)}本机缓存失败：'
            '原生数据通道未应答（native_unavailable）；请重新打开 App 后重试',
      );
    }
    final permission = SensitiveDataPolicy.normalizePermission(
      reply['permission'],
      granted: reply['permission_granted'],
    );
    final ok = reply['ok'] == true;
    if (!ok) {
      final code = _stringOf(reply['code']).isEmpty
          ? SensitiveDataErrorCodes.dataClearFailed
          : _stringOf(reply['code']);
      final message = _stringOf(reply['message']).isEmpty
          ? '清除${SensitiveDataPolicy.labelFor(normalized)}本机缓存失败（$code）；请稍后重试'
          : _stringOf(reply['message']);
      return SensitiveDataClearResult(
        ok: false,
        kind: normalized,
        code: code,
        message: message,
        state: _stateFromMap(
          normalized,
          <Object?, Object?>{
            ...reply,
            'permission': permission,
            'enabled': isKindEnabled(normalized),
          },
          enabledOverride: isKindEnabled(normalized),
        ),
      );
    }
    final state = _stateFromMap(
      normalized,
      <Object?, Object?>{
        ...reply,
        'permission': permission == 'unknown' ? 'denied' : permission,
        'item_count': 0,
        'enabled': isKindEnabled(normalized),
      },
      enabledOverride: isKindEnabled(normalized),
    );
    _stateCache[normalized] = state;
    final cleared = _intOf(reply['cleared_count']) ?? 0;
    final message = _stringOf(reply['message']).isEmpty
        ? '已清除${SensitiveDataPolicy.labelFor(normalized)}本机缓存'
            '（仅 App 本地缓存/镜像，未删除系统数据）'
        : _stringOf(reply['message']);
    _setNotice(ok ? 'cleared' : 'error', message);
    return SensitiveDataClearResult(
      ok: ok,
      kind: normalized,
      message: message,
      cleared: cleared,
      state: state,
    );
  }

  Future<SensitiveDataClearSummary> clearAllCache({
    bool confirm = false,
  }) async {
    if (confirm != true) {
      const message = '清除本机缓存失败：必须显式确认（confirm=true），且只会清理 App 本机缓存/镜像，'
          '不会删除系统短信、联系人、通话记录或日历；请在界面确认后重试';
      return const SensitiveDataClearSummary(
        ok: false,
        cleared: 0,
        results: <SensitiveDataClearResult>[],
        message: message,
      );
    }
    final results = <SensitiveDataClearResult>[];
    for (final kind in SensitiveDataKinds.all) {
      results.add(await clearLocal(kind, confirm: true));
    }
    final ok = results.every((item) => item.ok);
    final cleared = results.fold<int>(0, (sum, item) => sum + item.cleared);
    SensitiveDataClearResult? firstFailure;
    for (final item in results) {
      if (!item.ok) {
        firstFailure = item;
        break;
      }
    }
    final message = ok
        ? '已清除本机缓存：共清理 $cleared 项（仅 App 本地缓存/镜像，未删除系统短信/联系人/通话/日历）'
        : (firstFailure?.message ?? '清除本机缓存失败；请稍后重试');
    return SensitiveDataClearSummary(
      ok: ok,
      cleared: cleared,
      results: results,
      message: message,
    );
  }

  Future<void> _handleQuery(Map<String, dynamic> frame) async {
    final queryId = _stringOf(
      frame.containsKey('query_id') ? frame['query_id'] : frame['queryId'],
    ).trim();
    if (queryId.isEmpty) {
      _setNotice(
        'validation_error',
        '收到数据查询失败：缺少 query_id（无法把结果对回原请求）；请修正后重试',
      );
      return;
    }
    final validation = SensitiveDataPolicy.validateQuery(
      frame,
      requireQueryId: true,
    );
    final rawKind = SensitiveDataPolicy.normalizeKind(_stringOf(frame['kind']));
    if (!validation.ok) {
      _emitResultError(
        queryId: queryId,
        kind: rawKind,
        replyTo: _stringOf(frame['msg_id']),
        code: validation.code,
        message: validation.message,
        reason: validation.reason,
      );
      return;
    }
    final query = validation.query!;
    if (!isKindEnabled(query.kind)) {
      final message = '读取${SensitiveDataPolicy.labelFor(query.kind)}失败：'
          '该类型在本机未开启（默认关闭，enabled=false）；'
          '请在手机「权限中心 → 敏感数据」打开对应开关并授予权限后重试';
      _emitResultError(
        queryId: query.queryId,
        kind: query.kind,
        replyTo: query.msgId,
        code: SensitiveDataErrorCodes.forbidden,
        reason: 'kind_disabled',
        message: message,
      );
      return;
    }

    final args = <String, dynamic>{
      'kind': query.kind,
      'limit': query.limit,
      if (query.sinceMs != null) 'since_ms': query.sinceMs,
      if (query.package.isNotEmpty) 'package': query.package,
      if (query.search.isNotEmpty) 'search': query.search,
    };
    final reply = await _invoke('sensitiveDataQuery', args);
    if (reply == null) {
      final message = '读取${SensitiveDataPolicy.labelFor(query.kind)}失败：'
          '原生数据通道未应答（native_unavailable）；请重新打开 App 后重试';
      _emitResultError(
        queryId: query.queryId,
        kind: query.kind,
        replyTo: query.msgId,
        code: SensitiveDataErrorCodes.internal,
        reason: 'native_unavailable',
        message: message,
      );
      return;
    }
    final permission = SensitiveDataPolicy.normalizePermission(
      reply['permission'],
      granted: reply['permission_granted'],
    );
    if (reply['ok'] != true) {
      final code = _stringOf(reply['code']).isEmpty
          ? SensitiveDataErrorCodes.internal
          : _stringOf(reply['code']);
      final message = _stringOf(reply['message']).isEmpty
          ? '读取${SensitiveDataPolicy.labelFor(query.kind)}失败（$code）；'
              '请检查权限与开关后重试'
          : _stringOf(reply['message']);
      _emitResultError(
        queryId: query.queryId,
        kind: query.kind,
        replyTo: query.msgId,
        code: code,
        reason: _stringOf(reply['reason']),
        message: message,
        permission: permission,
      );
      return;
    }

    final rawItems = reply['items'];
    final items = <Map<String, dynamic>>[];
    if (rawItems is List) {
      for (final raw in rawItems) {
        if (raw is Map) {
          final map = <String, dynamic>{
            for (final entry in raw.entries)
              entry.key.toString(): entry.value,
          };
          items.add(SensitiveDataPolicy.redactItem(query.kind, map));
        }
      }
    }
    var truncated = reply['truncated'] == true ||
        (rawItems is List && rawItems.length > SensitiveDataPolicy.maxResultItems);
    if (items.length > SensitiveDataPolicy.maxResultItems) {
      items.removeRange(SensitiveDataPolicy.maxResultItems, items.length);
      truncated = true;
    }
    final totalRaw = _intOf(reply['total']);
    var total = totalRaw != null && totalRaw >= 0 ? totalRaw : items.length;
    if (total < items.length) total = items.length;
    if (total > items.length) truncated = true;

    final resultFrame = <String, dynamic>{
      'type': DeviceLinkFrames.dataResult,
      'query_id': query.queryId,
      'kind': query.kind,
      'items': items,
      'total': total,
      'truncated': truncated,
      'permission': permission == 'unknown' ? 'granted' : permission,
      'msg_id': _nextId('data-result', query.queryId),
      if (query.msgId.isNotEmpty) 'reply_to': query.msgId,
    };
    _sendFrame(resultFrame);
    _setNotice(
      'ok',
      '已返回${SensitiveDataPolicy.labelFor(query.kind)} ${items.length} 条'
          '（总计 $total 条${truncated ? '，已截断' : ''}）',
    );
  }

  Future<void> _handleClear(Map<String, dynamic> frame) async {
    final rawKind = _stringOf(frame['kind']);
    final replyTo = _stringOf(frame['msg_id']);
    final validation =
        SensitiveDataPolicy.validateClear(rawKind, frame['confirm']);
    if (!validation.ok) {
      final kind = SensitiveDataPolicy.isSupportedKind(rawKind)
          ? SensitiveDataPolicy.normalizeKind(rawKind)
          : rawKind;
      _emitStateError(
        kind: kind,
        replyTo: replyTo,
        code: validation.code,
        reason: validation.reason,
        message: validation.message,
      );
      return;
    }
    final kind = validation.kind;
    final reply = await _invoke(
      'sensitiveDataClear',
      <String, dynamic>{'kind': kind, 'confirm': true},
    );
    if (reply == null) {
      _emitStateError(
        kind: kind,
        replyTo: replyTo,
        code: SensitiveDataErrorCodes.dataClearFailed,
        reason: 'native_unavailable',
        message: '清除${SensitiveDataPolicy.labelFor(kind)}本机缓存失败：'
            '原生数据通道未应答（native_unavailable）；请重新打开 App 后重试',
      );
      return;
    }
    final permission = SensitiveDataPolicy.normalizePermission(
      reply['permission'],
      granted: reply['permission_granted'],
    );
    final ok = reply['ok'] == true;
    final effectivePermission = permission == 'unknown'
        ? _cachedPermission(kind)
        : permission;
    if (!ok) {
      final code = _stringOf(reply['code']).isEmpty
          ? SensitiveDataErrorCodes.dataClearFailed
          : _stringOf(reply['code']);
      final message = _stringOf(reply['message']).isEmpty
          ? '清除${SensitiveDataPolicy.labelFor(kind)}本机缓存失败（$code）；请稍后重试'
          : _stringOf(reply['message']);
      _emitStateFrame(
        kind: kind,
        permission: effectivePermission,
        enabled: isKindEnabled(kind),
        itemCount: _intOf(reply['item_count']) ?? 0,
        replyTo: replyTo,
        ok: false,
        code: code,
        reason: _stringOf(reply['reason']),
        message: message,
      );
      return;
    }
    final state = _stateFromMap(
      kind,
      <Object?, Object?>{
        ...reply,
        'permission': effectivePermission == 'unknown' ? 'denied' : effectivePermission,
        'item_count': 0,
        'enabled': isKindEnabled(kind),
      },
      enabledOverride: isKindEnabled(kind),
    );
    _stateCache[kind] = state;
    final cleared = _intOf(reply['cleared_count']) ?? 0;
    final message = _stringOf(reply['message']).isEmpty
        ? '已清除${SensitiveDataPolicy.labelFor(kind)}本机缓存'
            '（仅 App 本地缓存/镜像，未删除系统数据）'
        : _stringOf(reply['message']);
    _emitStateFrame(
      kind: kind,
      permission: effectivePermission,
      enabled: state.enabled,
      itemCount: 0,
      replyTo: replyTo,
      ok: true,
      clearedCount: cleared,
      message: message,
    );
    _setNotice('cleared', message);
  }

  Future<void> _handleStateRequest(Map<String, dynamic> frame) async {
    final rawKind = SensitiveDataPolicy.normalizeKind(_stringOf(frame['kind']));
    final replyTo = _stringOf(frame['msg_id']);
    if (rawKind.isNotEmpty) {
      if (!SensitiveDataPolicy.isSupportedKind(rawKind)) {
        _emitStateError(
          kind: rawKind,
          replyTo: replyTo,
          code: SensitiveDataErrorCodes.dataKindUnsupported,
          reason: 'kind_unsupported',
          message: '读取敏感数据状态失败：不支持的数据类型 "$rawKind"'
              '（仅支持 sms/contacts/calls/calendar）；请改用支持的类型后重试',
        );
        return;
      }
      final reply = await _invoke(
        'sensitiveDataState',
        <String, dynamic>{'kind': rawKind},
      );
      if (reply == null || reply['ok'] != true) {
        _emitStateError(
          kind: rawKind,
          replyTo: replyTo,
          code: SensitiveDataErrorCodes.internal,
          reason: 'native_unavailable',
          message: '读取${SensitiveDataPolicy.labelFor(rawKind)}敏感数据状态失败：'
              '原生数据通道未应答（native_unavailable）；请重新打开 App 后重试',
        );
        return;
      }
      final state = _stateFromMap(rawKind, reply);
      _stateCache[rawKind] = state;
      _emitStateFrame(
        kind: rawKind,
        permission: state.permission,
        enabled: state.enabled,
        itemCount: state.itemCount,
        replyTo: replyTo,
        ok: true,
        message: state.message,
      );
      return;
    }

    final reply = await _invoke(
      'sensitiveDataState',
      const <String, dynamic>{},
    );
    final kindsRaw = reply != null && reply['ok'] == true
        ? (reply['kinds'] ?? reply['states'])
        : null;
    if (reply == null || reply['ok'] != true || kindsRaw is! Map) {
      for (final kind in SensitiveDataKinds.all) {
        _emitStateError(
          kind: kind,
          replyTo: replyTo,
          code: SensitiveDataErrorCodes.internal,
          reason: 'native_unavailable',
          message: '读取${SensitiveDataPolicy.labelFor(kind)}敏感数据状态失败：'
              '原生数据通道未应答（native_unavailable）；请重新打开 App 后重试',
        );
      }
      return;
    }
    for (final kind in SensitiveDataKinds.all) {
      final raw = kindsRaw[kind];
      final state = _stateFromMap(
        kind,
        raw is Map ? raw : const <Object?, Object?>{},
      );
      _stateCache[kind] = state;
      _emitStateFrame(
        kind: kind,
        permission: state.permission,
        enabled: state.enabled,
        itemCount: state.itemCount,
        replyTo: replyTo,
        ok: raw is Map,
        message: state.message,
      );
    }
  }

  void _emitResultError({
    required String queryId,
    required String kind,
    required String replyTo,
    required String code,
    required String message,
    String reason = '',
    String permission = 'unknown',
  }) {
    final frame = <String, dynamic>{
      'type': DeviceLinkFrames.dataResult,
      'query_id': queryId,
      'kind': kind,
      'items': const <Map<String, dynamic>>[],
      'total': 0,
      'truncated': false,
      'code': code,
      'message': message,
      'permission': permission,
      'msg_id': _nextId('data-result', queryId),
      if (reason.isNotEmpty) 'reason': reason,
      if (replyTo.isNotEmpty) 'reply_to': replyTo,
    };
    _sendFrame(frame);
    _setNotice(code, message);
  }

  void _emitStateError({
    required String kind,
    required String replyTo,
    required String code,
    required String message,
    String reason = '',
  }) {
    _emitStateFrame(
      kind: kind.isEmpty ? 'unknown' : kind,
      permission: _cachedPermission(kind),
      enabled: isKindEnabled(kind),
      itemCount: _stateCache[kind]?.itemCount ?? 0,
      replyTo: replyTo,
      ok: false,
      code: code,
      reason: reason,
      message: message,
    );
    _setNotice(code, message);
  }

  void _emitStateFrame({
    required String kind,
    required String permission,
    required bool enabled,
    required int itemCount,
    required String replyTo,
    bool ok = true,
    String code = '',
    String reason = '',
    String message = '',
    int? clearedCount,
  }) {
    final frame = <String, dynamic>{
      'type': DeviceLinkFrames.dataState,
      'kind': kind,
      'permission': permission,
      'permission_granted': permission == 'granted',
      'enabled': enabled,
      'item_count': itemCount,
      'ok': ok,
      'msg_id': _nextId('data-state', kind),
      if (replyTo.isNotEmpty) 'reply_to': replyTo,
      if (code.isNotEmpty) 'code': code,
      if (reason.isNotEmpty) 'reason': reason,
      if (message.isNotEmpty) 'message': message,
      if (clearedCount != null) 'cleared_count': clearedCount,
    };
    _sendFrame(frame);
  }

  SensitiveDataKindState _stateFromMap(
    String kind,
    Map<Object?, Object?> raw, {
    bool? enabledOverride,
  }) {
    final enabled = enabledOverride ?? isKindEnabled(kind);
    final state = SensitiveDataKindState.fromMap(
      kind,
      raw,
      enabledOverride: enabled,
    );
    if (state.permission == 'unknown' && raw['permission'] == null) {
      return SensitiveDataKindState(
        kind: kind,
        enabled: enabled,
        permission: 'unknown',
        permissionName: state.permissionName,
        permissionGranted: false,
        itemCount: state.itemCount,
        code: state.code,
        message: state.message,
        updatedAt: state.updatedAt,
      );
    }
    return state;
  }

  String _cachedPermission(String kind) {
    final cached = _stateCache[SensitiveDataPolicy.normalizeKind(kind)];
    return cached?.permission ?? 'unknown';
  }

  Future<Map<String, dynamic>?> _invoke(
    String method,
    Map<String, dynamic> args,
  ) async {
    try {
      return await _invoker(method, args);
    } catch (_) {
      return null;
    }
  }

  bool _sendFrame(Map<String, dynamic> frame) {
    try {
      final ok = _sender(frame);
      if (!ok) {
        _setNotice(
          'offline',
          '发送敏感数据帧失败：出向链路未连接（offline）；请等待手机与电脑重新连接后重试',
        );
      }
      return ok;
    } catch (_) {
      _setNotice(
        'offline',
        '发送敏感数据帧失败：出向链路写入异常（offline）；请等待手机与电脑重新连接后重试',
      );
      return false;
    }
  }

  String _nextId(String prefix, String seed) {
    _seq += 1;
    final now = _nowMs();
    return '$prefix-$now-$_seq-${seed.isEmpty ? 'x' : seed}';
  }

  void _setNotice(String code, String message, {String nextStep = ''}) {
    _lastNotice = SensitiveDataNotice(
      code: code,
      message: message,
      nextStep: nextStep,
    );
  }
}

String _stringOf(Object? value) {
  if (value == null) return '';
  return value.toString();
}

int? _intOf(Object? value) {
  if (value is num) {
    if (value.isNaN || value.isInfinite) return null;
    return value.toInt();
  }
  if (value is String) return int.tryParse(value.trim());
  return null;
}
