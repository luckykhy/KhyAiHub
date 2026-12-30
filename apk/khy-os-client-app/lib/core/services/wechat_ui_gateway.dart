import 'dart:async';

import 'package:flutter/services.dart';

/// One immutable accessibility node. Unknown fields remain explicit.
class WechatUiNode {
  const WechatUiNode({
    required this.nodeId,
    required this.parentNodeId,
    required this.text,
    required this.contentDescription,
    required this.viewIdResourceName,
    required this.className,
    required this.bounds,
    required this.editable,
    required this.clickable,
    required this.enabled,
    required this.visibleToUser,
    required this.focused,
    required this.fingerprint,
  });

  factory WechatUiNode.fromMap(Map<Object?, Object?> map) {
    final bounds = map['bounds'];
    return WechatUiNode(
      nodeId: map['nodeId']?.toString() ?? '',
      parentNodeId: map['parentNodeId']?.toString() ?? '',
      text: map['text']?.toString() ?? '',
      contentDescription: map['contentDescription']?.toString() ?? '',
      viewIdResourceName: map['viewIdResourceName']?.toString() ?? '',
      className: map['className']?.toString() ?? '',
      bounds: bounds is Map
          ? WechatUiBounds.fromMap(bounds)
          : const WechatUiBounds(),
      editable: map['editable'] == true,
      clickable: map['clickable'] == true,
      enabled: map['enabled'] == true,
      visibleToUser: map['visibleToUser'] == true,
      focused: map['focused'] == true,
      fingerprint: map['fingerprint']?.toString() ?? '',
    );
  }

  final String nodeId;
  final String parentNodeId;
  final String text;
  final String contentDescription;
  final String viewIdResourceName;
  final String className;
  final WechatUiBounds bounds;
  final bool editable;
  final bool clickable;
  final bool enabled;
  final bool visibleToUser;
  final bool focused;
  final String fingerprint;

  String get label => text.isNotEmpty ? text : contentDescription;
}

class WechatUiBounds {
  const WechatUiBounds({
    this.left = 0,
    this.top = 0,
    this.right = 0,
    this.bottom = 0,
  });

  factory WechatUiBounds.fromMap(Map<Object?, Object?> map) => WechatUiBounds(
    left: (map['left'] as num?)?.toInt() ?? 0,
    top: (map['top'] as num?)?.toInt() ?? 0,
    right: (map['right'] as num?)?.toInt() ?? 0,
    bottom: (map['bottom'] as num?)?.toInt() ?? 0,
  );

  final int left;
  final int top;
  final int right;
  final int bottom;

  int get width => right - left;
  int get height => bottom - top;
  bool get valid => right > left && bottom > top;
}

class WechatUiSnapshot {
  const WechatUiSnapshot({
    required this.success,
    required this.code,
    required this.packageName,
    required this.windowId,
    required this.generation,
    required this.capturedAtMs,
    required this.windowActive,
    required this.windowFocused,
    required this.nodes,
    this.screenWidth = 0,
    this.screenHeight = 0,
    this.displayId = -1,
  });

  factory WechatUiSnapshot.fromMap(Map<Object?, Object?> map) {
    final nodes = map['nodes'];
    return WechatUiSnapshot(
      success: map['success'] == true,
      code: map['code']?.toString() ?? '',
      packageName: map['packageName']?.toString() ?? '',
      windowId: (map['windowId'] as num?)?.toInt() ?? 0,
      generation: (map['generation'] as num?)?.toInt() ?? 0,
      capturedAtMs: (map['capturedAtMs'] as num?)?.toInt() ?? 0,
      windowActive: map['windowActive'] == true,
      windowFocused: map['windowFocused'] == true,
      nodes: nodes is List
          ? nodes
                .whereType<Map>()
                .map((node) => WechatUiNode.fromMap(node))
                .toList(growable: false)
          : const [],
      screenWidth: (map['screenWidth'] as num?)?.toInt() ?? 0,
      screenHeight: (map['screenHeight'] as num?)?.toInt() ?? 0,
      displayId:
          (map['displayId'] as num?)?.toInt() ??
          (map['display_id'] as num?)?.toInt() ??
          -1,
    );
  }

  final bool success;
  final String code;
  final String packageName;
  final int windowId;
  final int generation;
  final int capturedAtMs;
  final bool windowActive;
  final bool windowFocused;
  final List<WechatUiNode> nodes;
  final int screenWidth;
  final int screenHeight;
  final int displayId;
}

class WechatUiResult {
  const WechatUiResult({
    required this.success,
    required this.code,
    this.accepted,
    this.verified,
    this.observedText,
    this.generation,
    this.windowId,
    this.dispatchMayHaveOccurred,
    this.malformed = false,
  });

  factory WechatUiResult.fromMap(Map<Object?, Object?> map) => WechatUiResult(
    success: map['success'] == true,
    code: map['code']?.toString() ?? '',
    accepted: map['accepted'] as bool?,
    verified: map['verified'] as bool?,
    observedText: map['observedText']?.toString(),
    generation: (map['generation'] as num?)?.toInt(),
    windowId: (map['windowId'] as num?)?.toInt(),
    dispatchMayHaveOccurred: map['dispatchMayHaveOccurred'] as bool?,
  );

  final bool success;
  final String code;
  final bool? accepted;
  final bool? verified;
  final String? observedText;
  final int? generation;
  final int? windowId;
  final bool? dispatchMayHaveOccurred;
  final bool malformed;
}

/// Injectable accessibility port; no result is collapsed to a boolean.
abstract class WechatUiGateway {
  Future<WechatUiSnapshot> snapshot();
  Future<WechatUiResult> setTextAndReadback({
    required int generation,
    required int windowId,
    required String packageName,
    required String nodeId,
    required String fingerprint,
    required String text,
    required int timeoutMs,
  });
  Future<WechatUiResult> clickNode({
    required int generation,
    required int windowId,
    required String packageName,
    required String nodeId,
    required String fingerprint,
  });
}

class DeviceWechatUiGateway implements WechatUiGateway {
  const DeviceWechatUiGateway({this.displayId = -1});

  static const _channel = MethodChannel('com.khyos.khy_os_client/device');

  final int displayId;

  @override
  Future<WechatUiSnapshot> snapshot() async {
    final raw = await _invoke('a11ySnapshot', <String, Object?>{});
    if (raw == null) {
      return _snapshotError('malformed_response', '原生侧没有返回界面快照');
    }
    if (raw['success'] == false) {
      return WechatUiSnapshot.fromMap(raw);
    }
    if (raw['nodes'] is! List) {
      return _snapshotError('malformed_response', '界面快照缺少节点列表');
    }
    try {
      final snapshot = WechatUiSnapshot.fromMap(raw);
      if (displayId >= 0 && snapshot.displayId != displayId) {
        return _snapshotError('display_mismatch', '界面快照不属于当前后台显示');
      }
      return snapshot;
    } catch (_) {
      return _snapshotError('malformed_response', '界面快照格式错误');
    }
  }

  WechatUiSnapshot _snapshotError(String code, String message) {
    // Preserve the message for diagnostics through the structured code field.
    return WechatUiSnapshot(
      success: false,
      code: '$code: $message',
      packageName: '',
      windowId: 0,
      generation: 0,
      capturedAtMs: 0,
      windowActive: false,
      windowFocused: false,
      nodes: const [],
      displayId: displayId,
    );
  }

  @override
  Future<WechatUiResult> setTextAndReadback({
    required int generation,
    required int windowId,
    required String packageName,
    required String nodeId,
    required String fingerprint,
    required String text,
    required int timeoutMs,
  }) async {
    final raw = await _invoke('a11ySetTextAndReadback', {
      'generation': generation,
      'windowId': windowId,
      'packageName': packageName,
      'nodeId': nodeId,
      'fingerprint': fingerprint,
      'text': text,
      'timeoutMs': timeoutMs,
    });
    if (raw == null) {
      return _malformedAction('原生侧没有返回输入结果');
    }
    return _parseAction(raw);
  }

  @override
  Future<WechatUiResult> clickNode({
    required int generation,
    required int windowId,
    required String packageName,
    required String nodeId,
    required String fingerprint,
  }) async {
    final raw = await _invoke('a11yClickNode', {
      'generation': generation,
      'windowId': windowId,
      'packageName': packageName,
      'nodeId': nodeId,
      'fingerprint': fingerprint,
    });
    if (raw == null) {
      return _malformedAction('原生侧没有返回点击结果');
    }
    return _parseAction(raw);
  }

  WechatUiResult _malformedAction(String message) => WechatUiResult(
    success: false,
    code: 'malformed_response: $message',
    malformed: true,
    dispatchMayHaveOccurred: true,
  );

  WechatUiResult _parseAction(Map<Object?, Object?> raw) {
    try {
      final result = WechatUiResult.fromMap(raw);
      if (!result.success && result.dispatchMayHaveOccurred == null) {
        return WechatUiResult(
          success: result.success,
          code: result.code,
          accepted: result.accepted,
          verified: result.verified,
          observedText: result.observedText,
          generation: result.generation,
          windowId: result.windowId,
          dispatchMayHaveOccurred: true,
          malformed: result.malformed,
        );
      }
      return result;
    } catch (_) {
      return _malformedAction('动作回执格式错误');
    }
  }

  Future<Map<Object?, Object?>?> _invoke(
    String method,
    Map<String, Object?> args,
  ) async {
    if (displayId >= 0) args['displayId'] = displayId;
    final isAction = method != 'a11ySnapshot';
    final requested = (args['timeoutMs'] as int?) ?? 0;
    final budget = method == 'a11ySnapshot'
        ? const Duration(seconds: 2)
        : Duration(milliseconds: (requested > 0 ? requested : 2000) + 1000);
    try {
      return await _channel
          .invokeMethod<Map<Object?, Object?>>(method, args)
          .timeout(budget);
    } on TimeoutException {
      return {
        'success': false,
        'code': 'client_timeout',
        'dispatchMayHaveOccurred': isAction,
      };
    } on PlatformException catch (e) {
      return {
        'success': false,
        'code': e.code,
        'message': e.message ?? '',
        'dispatchMayHaveOccurred': isAction,
      };
    } catch (_) {
      return {
        'success': false,
        'code': 'channel_error',
        'dispatchMayHaveOccurred': isAction,
      };
    }
  }
}
