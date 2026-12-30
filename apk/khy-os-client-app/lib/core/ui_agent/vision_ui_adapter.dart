import 'dart:convert';

import 'package:crypto/crypto.dart';

import '../services/device_control.dart';
import '../tools/vision_tools.dart';
import 'accessibility_ui_adapter.dart';
import 'ui_adapter.dart';
import 'ui_graph_builder.dart';
import 'ui_models.dart';

/// Vision-model callback used by [VisionUiAdapter].
///
/// Tests replace this callback while production uses the existing vision tool
/// implementation. The callback receives the exact captured screenshot.
typedef UiVisionAnalyzer = Future<String> Function({
  required String base64Image,
  required String prompt,
  int maxTokens,
});

/// A structured vision observation failure.
class VisionUiAdapterException implements Exception {
  final String code;
  final String message;

  const VisionUiAdapterException(this.code, this.message);

  @override
  String toString() => 'VisionUiAdapterException($code): $message';
}

/// Vision-backed implementation of [UiAdapter].
///
/// Candidates are emitted as raw nodes so the existing P1 graph builder can
/// apply the same limits, IDs and serialization as accessibility candidates.
class VisionUiAdapter extends UiAdapter {
  final int displayId;
  final UiVisionAnalyzer _analyzer;
  final AccessibilityUiAdapter _accessibility;
  final Duration visionTimeout;

  VisionUiAdapter({
    this.displayId = 0,
    UiVisionAnalyzer? analyzer,
    AccessibilityUiAdapter? accessibility,
    this.visionTimeout = const Duration(seconds: 20),
  }) : _analyzer = analyzer ?? askVisionText,
       _accessibility =
           accessibility ?? AccessibilityUiAdapter(displayId: displayId);

  @override
  Future<UiObservation> observe() async {
    final identity = await _accessibility.observe();
    if (identity.displayId != displayId) {
      throw const VisionUiAdapterException(
        'display_mismatch',
        '观察与截图指定的显示器不一致',
      );
    }

    // The existing capture helper treats a non-null id other than -1 as a
    // virtual display. The physical display therefore uses its legacy null route.
    final frame = await captureVisionFrame(
      displayId: displayId == 0 ? null : displayId,
    );
    if (frame.problem != null) {
      throw VisionUiAdapterException('capture_failed', frame.problem!);
    }
    final metrics = frame.metrics;
    if (!metrics.usable) {
      throw VisionUiAdapterException(
        'geometry_unavailable',
        metrics.whyUnusable ?? '截图几何不可用',
      );
    }
    if (metrics.displayId != identity.displayId ||
        metrics.gestureW != identity.screenWidth.toInt() ||
        metrics.gestureH != identity.screenHeight.toInt()) {
      throw const VisionUiAdapterException(
        'geometry_mismatch',
        '截图尺寸或显示器与当前观察不一致',
      );
    }

    final String digest;
    try {
      digest = sha256.convert(base64Decode(frame.base64)).toString();
    } catch (_) {
      throw const VisionUiAdapterException(
        'invalid_screenshot',
        '截图内容不是有效的 Base64 数据',
      );
    }

    var rawNodes = <Map<String, Object?>>[];
    try {
      final response = await _analyzer(
        base64Image: frame.base64,
        prompt: _candidatePrompt(metrics.imgW, metrics.imgH),
        maxTokens: 1800,
      ).timeout(visionTimeout);
      rawNodes = _parseCandidates(
        response,
        digest: digest,
        screenWidth: identity.screenWidth,
        screenHeight: identity.screenHeight,
      );
    } catch (_) {
      // A model timeout, transport failure or malformed response produces no
      // candidates. It must never invite the runner to guess a coordinate.
      rawNodes = <Map<String, Object?>>[];
    }

    return UiObservation(
      id: 'vision-${identity.generation}-$digest',
      packageName: identity.packageName,
      windowId: identity.windowId,
      displayId: identity.displayId,
      generation: identity.generation,
      windowActive: identity.windowActive,
      windowFocused: identity.windowFocused,
      screenWidth: identity.screenWidth,
      screenHeight: identity.screenHeight,
      rawNodes: rawNodes,
      screenshotDigest: digest,
      source: 'vision',
    );
  }

  @override
  Future<UiDispatchReceipt> execute(
    UiActionPlan plan,
    UiGraph graph,
    UiObservation observation,
  ) async {
    if (plan.kind != UiActionKind.visionTap) {
      return _rejected('unsupported_action', '视觉适配器只执行 vision_tap');
    }
    if (plan.observationId != observation.id ||
        graph.observationId != observation.id) {
      return _rejected('stale_observation', '动作与当前截图观察不匹配');
    }
    final targetId = plan.target;
    if (targetId == null) {
      return _rejected('missing_target', '视觉点击缺少目标候选');
    }
    final candidate = resolveTarget(graph, targetId);
    if (candidate == null) {
      return _rejected('target_not_found', '目标 $targetId 不在当前视觉图中');
    }
    if (candidate.source != observation.source ||
        !candidate.capabilities.contains(UiCapability.visionTap)) {
      return _rejected('target_source_mismatch', '目标不是当前截图中的视觉候选');
    }

    final digest = observation.screenshotDigest;
    if (digest == null || !candidate.nodeId.startsWith('vision-$digest-')) {
      return _rejected('screenshot_mismatch', '目标候选未绑定当前截图摘要，未派发');
    }

    final bounds = candidate.bounds;
    final screenWidth = observation.screenWidth;
    final screenHeight = observation.screenHeight;
    if (!bounds.hasPositiveArea ||
        !bounds.left.isFinite ||
        !bounds.top.isFinite ||
        !bounds.right.isFinite ||
        !bounds.bottom.isFinite ||
        bounds.left < 0 ||
        bounds.top < 0 ||
        bounds.right > screenWidth ||
        bounds.bottom > screenHeight) {
      return _rejected('geometry_mismatch', '视觉目标超出当前显示范围，未派发');
    }

    final x = bounds.centerX.round();
    final y = bounds.centerY.round();
    final result = await DeviceControl.a11yGuardedTap(
      x: x,
      y: y,
      generation: observation.generation,
      windowId: int.tryParse(observation.windowId) ?? -1,
      packageName: observation.packageName,
      displayId: observation.displayId,
    );
    final accepted = result['accepted'] == true;
    final completed = result['success'] == true || result['verified'] == true;
    final dispatchMayHaveOccurred = result['dispatchMayHaveOccurred'] == true;
    if (!accepted && !dispatchMayHaveOccurred) {
      return UiDispatchReceipt(
        accepted: false,
        verified: false,
        dispatchMayHaveOccurred: false,
        code: result['code']?.toString() ?? 'vision_tap_rejected',
        message: result['message']?.toString() ?? '视觉点击未派发',
      );
    }
    UiObservation? postObservation;
    try {
      postObservation = await _accessibility.observe();
    } catch (_) {
      postObservation = null;
    }
    return UiDispatchReceipt(
      accepted: accepted,
      verified: completed,
      dispatchMayHaveOccurred: dispatchMayHaveOccurred,
      code: result['code']?.toString() ?? 'vision_tap_unconfirmed',
      message: result['message']?.toString() ?? '视觉点击未确认',
      postObservation: postObservation,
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

String _candidatePrompt(int imageWidth, int imageHeight) =>
    '''
识别这张 $imageWidth x $imageHeight 手机截图中可点击的界面元素。
只回复 JSON 数组，不要代码块或解释。最多 80 项，每项格式：
{"label":"实际看到的文字或图标描述","role":"button/input/icon","confidence":0.0-1.0,"coordinate_space":"norm1000","bounds":{"left":0-1000,"top":0-1000,"right":0-1000,"bottom":0-1000}}
规则：
- 坐标必须使用归一化 0-1000 空间，不能使用图片像素。
- 只返回能够辨认且 confidence >= 0.5 的元素。
- 不确定位置时不要返回该元素，禁止猜测。
- bounds 必须包围整个目标，right > left，bottom > top。
''';

List<Map<String, Object?>> _parseCandidates(
  String response, {
  required String digest,
  required num screenWidth,
  required num screenHeight,
}) {
  final text = response.trim();
  if (text.isEmpty) return <Map<String, Object?>>[];
  final start = text.indexOf('[');
  final end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return <Map<String, Object?>>[];

  final Object? decoded;
  try {
    decoded = jsonDecode(text.substring(start, end + 1));
  } catch (_) {
    return <Map<String, Object?>>[];
  }
  if (decoded is! List) return <Map<String, Object?>>[];

  final nodes = <Map<String, Object?>>[];
  for (final value in decoded) {
    if (value is! Map) continue;
    final row = <String, Object?>{
      for (final entry in value.entries)
        if (entry.key is String) entry.key as String: entry.value,
    };
    if (row['coordinate_space'] != 'norm1000') continue;
    final confidence = _num(row['confidence']);
    if (confidence == null || confidence < 0.5 || confidence > 1) continue;

    final label = _string(row['label'] ?? row['text'] ?? row['what']);
    final role = _string(row['role']) ?? 'button';
    final rawBounds = row['bounds'];
    if (label == null || rawBounds is! Map) continue;
    final bounds = <String, Object?>{
      for (final entry in rawBounds.entries)
        if (entry.key is String) entry.key as String: entry.value,
    };
    final left = _num(bounds['left']);
    final top = _num(bounds['top']);
    final right = _num(bounds['right']);
    final bottom = _num(bounds['bottom']);
    if (left == null ||
        top == null ||
        right == null ||
        bottom == null ||
        !left.isFinite ||
        !top.isFinite ||
        !right.isFinite ||
        !bottom.isFinite ||
        left < 0 ||
        top < 0 ||
        right > 1000 ||
        bottom > 1000 ||
        right <= left ||
        bottom <= top) {
      continue;
    }

    final pixelBounds = <String, Object?>{
      'left': left / 1000 * screenWidth,
      'top': top / 1000 * screenHeight,
      'right': right / 1000 * screenWidth,
      'bottom': bottom / 1000 * screenHeight,
    };
    if (!pixelBounds.values.every((value) => value is num && value.isFinite)) {
      continue;
    }

    final index = nodes.length + 1;
    nodes.add(<String, Object?>{
      'nodeId': 'vision-$digest-$index',
      'parentNodeId': null,
      'text': '',
      'label': label,
      'contentDescription': label,
      'role': role,
      'bounds': pixelBounds,
      'visibleToUser': true,
      'clickable': true,
      'editable': false,
      'scrollable': false,
      'longClickable': false,
      'focused': false,
      'enabled': true,
      'selected': false,
      'password': false,
      'otp': false,
      'systemWindow': false,
      'fingerprint': digest,
      'confidence': confidence,
      'source': 'vision',
      'children': <Object?>[],
    });
  }
  return nodes;
}

String? _string(Object? value) {
  if (value is! String) return null;
  final trimmed = value.trim();
  return trimmed.isEmpty ? null : trimmed;
}

num? _num(Object? value) {
  if (value is num) return value;
  if (value is String) return num.tryParse(value);
  return null;
}
