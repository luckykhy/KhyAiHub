import 'dart:async';

import '../services/device_control.dart';
import 'ui_adapter.dart';
import 'ui_graph_builder.dart';
import 'ui_models.dart';

/// A structured accessibility observation failure.
///
/// [UiObservation] intentionally has no error channel. Throwing keeps a failed
/// snapshot distinct from a successful observation that happens to be empty.
class AccessibilityUiAdapterException implements Exception {
  final String code;
  final String message;

  const AccessibilityUiAdapterException(this.code, this.message);

  @override
  String toString() => 'AccessibilityUiAdapterException($code): $message';
}

/// Accessibility-backed implementation of [UiAdapter].
///
/// The adapter only translates P1 actions into P0 device calls. Authorization,
/// approval and task completion remain runner responsibilities.
class AccessibilityUiAdapter extends UiAdapter {
  final int displayId;
  final Duration postObservationTimeout;
  final Duration waitDuration;
  final Duration launchPollInterval;
  final Duration launchPollTimeout;

  const AccessibilityUiAdapter({
    this.displayId = 0,
    this.postObservationTimeout = const Duration(seconds: 2),
    this.waitDuration = const Duration(milliseconds: 500),
    this.launchPollInterval = const Duration(milliseconds: 150),
    this.launchPollTimeout = const Duration(seconds: 3),
  });

  @override
  Future<UiObservation> observe() async {
    final snapshot = await DeviceControl.a11ySnapshot(displayId: displayId);
    if (snapshot['success'] != true) {
      throw AccessibilityUiAdapterException(
        snapshot['code']?.toString() ?? 'snapshot_failed',
        snapshot['message']?.toString() ?? '读取界面快照失败',
      );
    }

    final capturedAtMs = _intValue(snapshot, const [
      'capturedAtMs',
      'captured_at_ms',
    ], DateTime.now().microsecondsSinceEpoch);
    final generation = _intValue(snapshot, const ['generation'], 0);
    final windowId = _intValue(snapshot, const ['windowId', 'window_id'], -1);
    final observedDisplayId = _intValue(snapshot, const [
      'displayId',
      'display_id',
    ], displayId);
    final nodes = snapshot['nodes'];
    final rawNodes = <Map<String, Object?>>[];
    if (nodes is List) {
      for (final value in nodes) {
        if (value is! Map) continue;
        rawNodes.add(<String, Object?>{
          for (final entry in value.entries)
            if (entry.key is String) entry.key as String: entry.value,
        });
      }
    }

    return UiObservation(
      id: 'a11y-$capturedAtMs-$generation-$windowId',
      packageName:
          snapshot['packageName']?.toString() ??
          snapshot['package_name']?.toString() ??
          '',
      windowId: windowId.toString(),
      displayId: observedDisplayId,
      generation: generation,
      windowActive: snapshot['windowActive'] == true,
      windowFocused: snapshot['windowFocused'] == true,
      screenWidth: _numValue(snapshot, const [
        'screenWidth',
        'screen_width',
      ], 0),
      screenHeight: _numValue(snapshot, const [
        'screenHeight',
        'screen_height',
      ], 0),
      rawNodes: rawNodes,
      screenshotDigest:
          snapshot['screenshotDigest']?.toString() ??
          snapshot['screenshot_digest']?.toString(),
      source: 'accessibility',
    );
  }

  @override
  Future<UiDispatchReceipt> execute(
    UiActionPlan plan,
    UiGraph graph,
    UiObservation observation,
  ) async {
    if (plan.observationId != observation.id ||
        graph.observationId != observation.id) {
      return _rejected('stale_observation', '动作与当前观察不匹配，未派发');
    }

    switch (plan.kind) {
      case UiActionKind.click:
      case UiActionKind.setText:
      case UiActionKind.longClick:
      case UiActionKind.scroll:
        return _executeNodeAction(plan, graph, observation);
      case UiActionKind.launchApp:
        if (plan.target != null) {
          return _rejected('invalid_target', '启动应用不能指定界面目标');
        }
        return _executeLaunchApp(plan, observation);
      case UiActionKind.wait:
        if (plan.target != null) {
          return _rejected('invalid_target', '等待动作不能指定界面目标');
        }
        await Future<void>.delayed(waitDuration);
        return UiDispatchReceipt(
          accepted: true,
          verified: true,
          dispatchMayHaveOccurred: false,
          code: 'wait_elapsed',
          message: '等待完成',
          postObservation: await _postObserve(observation.displayId),
        );
      case UiActionKind.visionTap:
        return _rejected('unsupported_action', '无障碍适配器不执行视觉点击');
    }
  }

  Future<UiDispatchReceipt> _executeNodeAction(
    UiActionPlan plan,
    UiGraph graph,
    UiObservation observation,
  ) async {
    final targetId = plan.target;
    if (targetId == null) {
      return _rejected('missing_target', '动作缺少目标候选');
    }
    final candidate = resolveTarget(graph, targetId);
    if (candidate == null) {
      return _rejected('target_not_found', '目标 $targetId 不在当前观察图中');
    }
    if (candidate.source != observation.source) {
      return _rejected('target_source_mismatch', '目标候选与观察来源不匹配');
    }

    final requiredCapability = switch (plan.kind) {
      UiActionKind.click => UiCapability.click,
      UiActionKind.setText => UiCapability.setText,
      UiActionKind.longClick => UiCapability.longClick,
      UiActionKind.scroll => UiCapability.scroll,
      UiActionKind.launchApp ||
      UiActionKind.wait ||
      UiActionKind.visionTap => null,
    };
    if (requiredCapability != null &&
        !candidate.capabilities.contains(requiredCapability)) {
      return _rejected(
        'capability_mismatch',
        '目标 $targetId 不支持 ${requiredCapability.wire} 能力',
      );
    }

    final fingerprint = _nativeFingerprint(observation, candidate);
    if (fingerprint == null) {
      return _rejected('invalid_fingerprint', '目标缺少原生节点指纹，未派发');
    }

    final Map<String, dynamic> result;
    switch (plan.kind) {
      case UiActionKind.click:
        result = await DeviceControl.a11yClickNode(
          generation: observation.generation,
          windowId: int.tryParse(observation.windowId) ?? -1,
          packageName: observation.packageName,
          nodeId: candidate.nodeId,
          fingerprint: fingerprint,
          displayId: observation.displayId,
        );
      case UiActionKind.setText:
        final text = plan.text;
        if (text == null || text.length > uiMaxActionTextLength) {
          return _rejected('invalid_text', '写入文本缺失或超出长度限制');
        }
        result = await DeviceControl.a11ySetTextAndReadback(
          generation: observation.generation,
          windowId: int.tryParse(observation.windowId) ?? -1,
          packageName: observation.packageName,
          nodeId: candidate.nodeId,
          fingerprint: fingerprint,
          text: text,
          timeoutMs: 3000,
          displayId: observation.displayId,
        );
      case UiActionKind.longClick:
        result = await DeviceControl.a11yNodeAction(
          generation: observation.generation,
          windowId: int.tryParse(observation.windowId) ?? -1,
          packageName: observation.packageName,
          nodeId: candidate.nodeId,
          fingerprint: fingerprint,
          action: 'long_click',
          displayId: observation.displayId,
        );
      case UiActionKind.scroll:
        final action = switch (plan.direction) {
          'down' || 'right' => 'scroll_forward',
          'up' || 'left' => 'scroll_backward',
          _ => null,
        };
        if (action == null) {
          return _rejected('invalid_direction', '滚动方向无效，未派发');
        }
        result = await DeviceControl.a11yNodeAction(
          generation: observation.generation,
          windowId: int.tryParse(observation.windowId) ?? -1,
          packageName: observation.packageName,
          nodeId: candidate.nodeId,
          fingerprint: fingerprint,
          action: action,
          displayId: observation.displayId,
        );
      case UiActionKind.launchApp:
      case UiActionKind.wait:
      case UiActionKind.visionTap:
        return _rejected('unsupported_action', '当前动作不是节点动作');
    }

    final receipt = _receiptFromResult(result);
    return UiDispatchReceipt(
      accepted: receipt.accepted,
      verified: receipt.verified,
      dispatchMayHaveOccurred: receipt.dispatchMayHaveOccurred,
      observedText: receipt.observedText,
      code: receipt.code,
      message: receipt.message,
      postObservation: await _postObserve(observation.displayId),
    );
  }

  Future<UiDispatchReceipt> _executeLaunchApp(
    UiActionPlan plan,
    UiObservation observation,
  ) async {
    final query = plan.appQuery?.trim() ?? '';
    if (query.isEmpty) {
      return _rejected('missing_app_query', '启动应用缺少应用名称或包名');
    }
    final app = await DeviceControl.findApp(query);
    if (app == null) {
      return _rejected('app_not_found', '没有找到与「$query」匹配的应用');
    }

    final opened = await DeviceControl.openApp(app.packageName);
    final foreground = opened ? await _waitForPackage(app.packageName) : false;
    final postObservation = await _postObserve(observation.displayId);
    if (!opened) {
      return UiDispatchReceipt(
        accepted: false,
        verified: false,
        dispatchMayHaveOccurred: true,
        code: 'launch_failed',
        message: '启动调用未确认，可能已派发',
        postObservation: postObservation,
      );
    }
    return UiDispatchReceipt(
      accepted: true,
      verified: foreground,
      dispatchMayHaveOccurred: !foreground,
      code: foreground ? 'app_foreground' : 'launch_unverified',
      message: foreground ? '应用已在前台' : '启动调用已接受，但尚未确认应用在前台',
      postObservation: postObservation,
    );
  }

  Future<bool> _waitForPackage(String packageName) async {
    final deadline = DateTime.now().add(launchPollTimeout);
    while (DateTime.now().isBefore(deadline)) {
      try {
        final foreground = await DeviceControl.foregroundPackage().timeout(
          deadline.difference(DateTime.now()),
        );
        if (foreground == packageName) return true;
      } on TimeoutException {
        return false;
      } catch (_) {
        return false;
      }
      final remaining = deadline.difference(DateTime.now());
      if (remaining <= Duration.zero) break;
      await Future<void>.delayed(
        remaining < launchPollInterval ? remaining : launchPollInterval,
      );
    }
    return false;
  }

  Future<UiObservation?> _postObserve(int observedDisplayId) async {
    try {
      return await AccessibilityUiAdapter(displayId: observedDisplayId)
          .observe()
          .timeout(postObservationTimeout);
    } catch (_) {
      // A post-observation is evidence only. It must not erase the dispatch
      // receipt or trigger a second action.
      return null;
    }
  }

  UiDispatchReceipt _receiptFromResult(Map<String, dynamic> result) {
    final accepted =
        result['accepted'] == true ||
        (result['accepted'] == null && result['success'] == true);
    final verified = result['verified'] == true;
    final dispatch =
        result['dispatchMayHaveOccurred'] == true ||
        (result['dispatchMayHaveOccurred'] == null && accepted);
    return UiDispatchReceipt(
      accepted: accepted,
      verified: verified,
      dispatchMayHaveOccurred: dispatch,
      observedText: result['observedText']?.toString(),
      code: result['code']?.toString() ?? (accepted ? 'ok' : 'action_failed'),
      message: result['message']?.toString() ?? (accepted ? '操作已接受' : '操作未确认'),
    );
  }

  UiDispatchReceipt _rejected(String code, String message) => UiDispatchReceipt(
    accepted: false,
    verified: false,
    dispatchMayHaveOccurred: false,
    code: code,
    message: message,
  );
}

String? _nativeFingerprint(UiObservation observation, UiCandidate candidate) {
  String? fingerprint;
  void visit(Map<String, Object?> raw) {
    final nodeId = raw['nodeId'] ?? raw['node_id'];
    if (nodeId?.toString() == candidate.nodeId) {
      final value = raw['fingerprint'];
      if (value is String && _isNativeFingerprint(value)) {
        fingerprint = value.toLowerCase();
        return;
      }
    }
    final children = raw['children'];
    if (children is List) {
      for (final child in children) {
        if (child is Map) {
          visit(<String, Object?>{
            for (final entry in child.entries)
              if (entry.key is String) entry.key as String: entry.value,
          });
        }
      }
    }
  }

  for (final raw in observation.rawNodes) {
    visit(raw);
    if (fingerprint != null) break;
  }
  if (fingerprint != null) return fingerprint;
  return _isNativeFingerprint(candidate.fingerprint)
      ? candidate.fingerprint.toLowerCase()
      : null;
}

bool _isNativeFingerprint(String value) =>
    RegExp(r'^[0-9a-fA-F]{64}$').hasMatch(value);

int _intValue(Map<String, dynamic> map, List<String> keys, int fallback) {
  for (final key in keys) {
    final value = map[key];
    if (value is int) return value;
    if (value is num) return value.toInt();
    if (value is String) {
      final parsed = int.tryParse(value);
      if (parsed != null) return parsed;
    }
  }
  return fallback;
}

num _numValue(Map<String, dynamic> map, List<String> keys, num fallback) {
  for (final key in keys) {
    final value = map[key];
    if (value is num) return value;
    if (value is String) {
      final parsed = num.tryParse(value);
      if (parsed != null) return parsed;
    }
  }
  return fallback;
}
