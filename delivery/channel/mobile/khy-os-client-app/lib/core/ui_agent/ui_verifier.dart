import 'dart:convert';

import 'ui_graph_builder.dart';
import 'ui_models.dart';

/// Verifies observed effects without inferring completion from dispatch success.
UiActionResult verify(
  String expected,
  UiGraph preGraph,
  UiObservation? postObservation,
  UiDispatchReceipt receipt,
  List<String> acceptanceCriteria,
) {
  final effectivePost = receipt.postObservation ?? postObservation;
  final pendingEffect =
      receipt.dispatchMayHaveOccurred && effectivePost == null;

  if (!receipt.accepted && !receipt.dispatchMayHaveOccurred) {
    return UiActionResult(
      state: UiActionResultState.contradicted,
      receipt: receipt,
      evidence: {
        'reason': '适配器拒绝执行，且确认未发生分发。',
        'acceptance_satisfied': false,
        'acceptance_known': true,
        'pending_effect': false,
      },
    );
  }
  if (effectivePost == null) {
    return UiActionResult(
      state: UiActionResultState.unknown,
      receipt: receipt,
      evidence: {
        'reason': '缺少执行后观察，无法确认效果。',
        'acceptance_satisfied': false,
        'acceptance_known': false,
        'pending_effect': pendingEffect,
      },
    );
  }

  final postGraph = buildUiGraph(effectivePost);
  final screenChanged = _screenChanged(preGraph, postGraph);
  final checks = <Map<String, Object?>>[];
  var acceptanceKnown = true;
  for (final criterion in acceptanceCriteria) {
    final satisfied = _checkCriterion(criterion, postGraph, screenChanged);
    if (satisfied == null) acceptanceKnown = false;
    checks.add({'criterion': criterion, 'satisfied': satisfied});
  }
  final acceptanceSatisfied =
      acceptanceKnown && checks.every((check) => check['satisfied'] == true);
  final baseEvidence = <String, Object?>{
    'screen_changed': screenChanged,
    'acceptance_checks': checks,
    'acceptance_satisfied': acceptanceSatisfied,
    'acceptance_known': acceptanceKnown,
    'pending_effect': pendingEffect,
    'post_observation_id': effectivePost.id,
    'adapter_verified_claim': receipt.verified,
  };

  if (!acceptanceKnown) {
    return UiActionResult(
      state: UiActionResultState.unknown,
      receipt: receipt,
      evidence: {...baseEvidence, 'reason': '验收条件包含无法识别的契约。'},
    );
  }

  final expectedResult = _verifyExpected(
    expected,
    preGraph,
    postGraph,
    receipt,
  );
  return UiActionResult(
    state: expectedResult.state,
    receipt: receipt,
    evidence: {...baseEvidence, ...expectedResult.evidence},
  );
}

_ExpectedVerification _verifyExpected(
  String expected,
  UiGraph preGraph,
  UiGraph postGraph,
  UiDispatchReceipt receipt,
) {
  if (expected == 'screen_changed') {
    return _ExpectedVerification(
      state: _screenChanged(preGraph, postGraph)
          ? UiActionResultState.unverified
          : UiActionResultState.contradicted,
      evidence: {
        'expected': 'screen_changed',
        'reason': _screenChanged(preGraph, postGraph)
            ? '屏幕内容变化仅作为未验证证据。'
            : '执行后屏幕内容没有变化。',
      },
    );
  }
  if (expected == 'none' || expected == 'wait') {
    return _ExpectedVerification(
      state: UiActionResultState.unverified,
      evidence: {'expected': expected, 'reason': '等待或无效果预期不能单独证明动作成功。'},
    );
  }

  Map<String, dynamic>? decoded;
  if (expected.isNotEmpty) {
    try {
      final value = jsonDecode(expected);
      if (value is Map) decoded = Map<String, dynamic>.from(value);
    } on FormatException {
      // Handled as an unknown expectation below.
    }
  }
  if (decoded == null) {
    return _ExpectedVerification(
      state: UiActionResultState.unknown,
      evidence: {'expected': expected, 'reason': '无法识别动作预期。'},
    );
  }

  if (decoded['kind'] == 'input_readback') {
    final target = decoded['target'];
    final text = decoded['text'];
    if (target is! String || text is! String) {
      return _ExpectedVerification(
        state: UiActionResultState.unknown,
        evidence: {'reason': '输入回读预期缺少目标或文本。'},
      );
    }
    final postTarget = _resolvePostTarget(preGraph, postGraph, target);
    if (postTarget == null) {
      return _ExpectedVerification(
        state: UiActionResultState.contradicted,
        evidence: {'reason': '执行后找不到输入回读目标。'},
      );
    }
    final observedText = receipt.observedText;
    if (observedText == null) {
      return _ExpectedVerification(
        state: UiActionResultState.unverified,
        evidence: {'reason': '适配器未提供输入回读文本。'},
      );
    }
    final readback = postTarget.state['text'];
    final receiptMatches = observedText == text;
    final screenMatches = readback == text;
    return _ExpectedVerification(
      state: receiptMatches && screenMatches
          ? UiActionResultState.verified
          : UiActionResultState.contradicted,
      evidence: {
        'expected': 'input_readback',
        'target': target,
        'receipt_text_matches': receiptMatches,
        'screen_text_matches': screenMatches,
        'reason': receiptMatches && screenMatches
            ? '输入回读与屏幕文本精确匹配。'
            : '输入回读或屏幕文本与预期不一致。',
      },
    );
  }

  if (decoded['kind'] == 'text_visible') {
    final text = decoded['text'];
    if (text is! String || text.trim().isEmpty) {
      return _ExpectedVerification(
        state: UiActionResultState.unknown,
        evidence: {'reason': '文本可见预期缺少文本。'},
      );
    }
    final visible = _allVisibleText(postGraph).contains(text);
    return _ExpectedVerification(
      state: visible
          ? UiActionResultState.verified
          : UiActionResultState.contradicted,
      evidence: {
        'expected': 'text_visible',
        'text_visible': visible,
        'reason': visible ? '预期文本已出现在执行后界面。' : '执行后界面未出现预期文本。',
      },
    );
  }

  return _ExpectedVerification(
    state: UiActionResultState.unknown,
    evidence: {'reason': '动作预期类型不在白名单内。'},
  );
}

UiCandidate? _resolvePostTarget(
  UiGraph preGraph,
  UiGraph postGraph,
  String targetId,
) {
  final preTarget = resolveTarget(preGraph, targetId);
  if (preTarget == null) return resolveTarget(postGraph, targetId);
  for (final candidate in postGraph.candidates) {
    if (candidate.nodeId == preTarget.nodeId) return candidate;
  }
  for (final candidate in postGraph.candidates) {
    if (candidate.fingerprint == preTarget.fingerprint) return candidate;
  }
  return null;
}

bool _screenChanged(UiGraph preGraph, UiGraph postGraph) {
  final pre = preGraph.observation;
  final post = postGraph.observation;
  if (pre.packageName != post.packageName ||
      pre.windowId != post.windowId ||
      pre.displayId != post.displayId ||
      pre.generation != post.generation) {
    return true;
  }
  final preDigest = pre.screenshotDigest;
  final postDigest = post.screenshotDigest;
  if (preDigest != null && postDigest != null) {
    return preDigest != postDigest;
  }
  return jsonEncode(_contentSignature(preGraph)) !=
      jsonEncode(_contentSignature(postGraph));
}

Map<String, dynamic> _contentSignature(UiGraph graph) => {
  'candidates': graph.candidates
      .map((candidate) => candidate.toJson())
      .toList(),
  'text_anchors': graph.textAnchors.map((anchor) => anchor.toJson()).toList(),
  'regions': graph.regions.map((region) => region.toJson()).toList(),
};

bool? _checkCriterion(String criterion, UiGraph graph, bool screenChanged) {
  if (criterion == 'screen_changed') return screenChanged;
  if (criterion == 'sensitive_absent') return true;
  if (criterion.startsWith('text_anchor_contains:')) {
    final text = criterion.substring('text_anchor_contains:'.length);
    if (text.isEmpty) return null;
    return graph.textAnchors.any((anchor) => anchor.text.contains(text));
  }
  if (criterion.startsWith('text_contains:')) {
    final text = criterion.substring('text_contains:'.length);
    if (text.isEmpty) return null;
    return _allVisibleText(graph).contains(text);
  }
  if (criterion.startsWith('not_text_contains:')) {
    final text = criterion.substring('not_text_contains:'.length);
    if (text.isEmpty) return null;
    return !_allVisibleText(graph).contains(text);
  }
  if (criterion.startsWith('package:')) {
    final packageName = criterion.substring('package:'.length);
    if (packageName.isEmpty) return null;
    return graph.observation.packageName == packageName;
  }
  if (criterion.startsWith('display:')) {
    final displayId = int.tryParse(criterion.substring('display:'.length));
    if (displayId == null) return null;
    return graph.observation.displayId == displayId;
  }
  if (criterion.startsWith('candidate:')) {
    final candidateId = criterion.substring('candidate:'.length);
    if (candidateId.isEmpty) return null;
    return resolveTarget(graph, candidateId) != null;
  }
  return null;
}

String _allVisibleText(UiGraph graph) => <String>[
  for (final anchor in graph.textAnchors) anchor.text,
  for (final candidate in graph.candidates) ...[
    candidate.label,
    if (candidate.state['text'] is String) candidate.state['text'] as String,
  ],
].join('\n');

class _ExpectedVerification {
  final UiActionResultState state;
  final Map<String, Object?> evidence;

  const _ExpectedVerification({required this.state, required this.evidence});
}
