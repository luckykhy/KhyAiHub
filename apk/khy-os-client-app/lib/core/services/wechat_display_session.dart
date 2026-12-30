import 'package:flutter/foundation.dart';

import 'device_control.dart';

/// One owned background-display lease. The token is the release authority;
/// callers must not infer ownership from the numeric display id alone.
@immutable
class WechatDisplayHandle {
  const WechatDisplayHandle({
    required this.token,
    required this.displayId,
    required this.width,
    required this.height,
    required this.dpi,
  });

  final String token;
  final int displayId;
  final int width;
  final int height;
  final int dpi;
}

/// A display could not be acquired. The sender may explicitly fall back to the
/// foreground screenshot path when background execution is unavailable.
class WechatDisplayException implements Exception {
  const WechatDisplayException(this.code, this.message);

  final String code;
  final String message;

  @override
  String toString() => '$code: $message';
}

/// Injectable lease port used by the WeChat sender.
abstract class WechatDisplaySession {
  Future<WechatDisplayHandle> acquire(String packageName, {String? component});

  /// Idempotent. Releasing an already-released token is a successful no-op.
  Future<void> release(WechatDisplayHandle handle);

  Future<List<Map<String, dynamic>>> status();
}

/// MethodChannel-backed implementation of the native task-display contract.
class DeviceWechatDisplaySession implements WechatDisplaySession {
  final Set<String> _releasedTokens = <String>{};

  @override
  Future<WechatDisplayHandle> acquire(
    String packageName, {
    String? component,
  }) async {
    final leases = await status();
    if (leases.isNotEmpty) {
      throw const WechatDisplayException(
        'previous_outcome_unknown',
        '已有后台显示租约，可能上次发送结果未知；拒绝重叠执行',
      );
    }
    final raw = await DeviceControl.taskDisplayAcquire(
      packageName: packageName,
      component: component,
    );
    if (raw['success'] != true) {
      throw WechatDisplayException(
        raw['code']?.toString() ?? 'display_acquire_failed',
        raw['message']?.toString() ?? '无法创建微信后台显示',
      );
    }
    final token = raw['token']?.toString() ?? '';
    int intValue(Object? value) {
      if (value is num) return value.toInt();
      if (value is String) return int.tryParse(value) ?? -1;
      return -1;
    }

    final displayId = intValue(raw['displayId']);
    final width = intValue(raw['width']);
    final height = intValue(raw['height']);
    final dpi = intValue(raw['dpi']);
    if (token.isEmpty || displayId < 0 || width <= 0 || height <= 0) {
      if (token.isNotEmpty) {
        await DeviceControl.taskDisplayRelease(token);
      }
      throw const WechatDisplayException(
        'malformed_response',
        '后台显示回执缺少有效令牌或几何信息',
      );
    }
    if (raw['ownFocus'] != true) {
      await DeviceControl.taskDisplayRelease(token);
      throw WechatDisplayException(
        'display_focus_unavailable',
        '微信后台显示没有获得独立焦点',
      );
    }
    return WechatDisplayHandle(
      token: token,
      displayId: displayId,
      width: width,
      height: height,
      dpi: dpi,
    );
  }

  @override
  Future<void> release(WechatDisplayHandle handle) async {
    if (!_releasedTokens.add(handle.token)) return;
    // Cleanup is best effort. In particular, a lost release reply must not
    // rewrite an already-recorded send receipt or trigger a replay.
    await DeviceControl.taskDisplayRelease(handle.token);
  }

  @override
  Future<List<Map<String, dynamic>>> status() async {
    final raw = await DeviceControl.taskDisplayStatus();
    if (raw['success'] != true) {
      throw WechatDisplayException(
        raw['code']?.toString() ?? 'display_status_failed',
        raw['message']?.toString() ?? '无法确认后台显示租约状态',
      );
    }
    final leases = raw['leases'];
    if (leases is! List) {
      throw const WechatDisplayException('malformed_response', '后台显示状态缺少租约列表');
    }
    return leases
        .whereType<Map>()
        .map((lease) => Map<String, dynamic>.from(lease))
        .toList(growable: false);
  }
}
