import 'dart:convert';

import 'package:crypto/crypto.dart';

/// Policy identifier shared by task specifications and authorizations.
const String uiPolicyVersionV1 = 'ui-agent-v1';

/// Maximum text accepted by a single UI action.
const int uiMaxActionTextLength = 10000;

/// Stable digest used to bind an authorization to its task goal.
String uiGoalDigest(String goal) =>
    sha256.convert(utf8.encode(goal)).toString();

/// A rectangle in display coordinates.
class UiRect {
  final num left;
  final num top;
  final num right;
  final num bottom;

  const UiRect(this.left, this.top, this.right, this.bottom)
    : assert(right >= left),
      assert(bottom >= top);

  num get width => right - left;
  num get height => bottom - top;
  num get centerX => (left + right) / 2;
  num get centerY => (top + bottom) / 2;

  bool get hasPositiveArea => width > 0 && height > 0;

  UiRect? intersect(UiRect other) {
    final left = this.left > other.left ? this.left : other.left;
    final top = this.top > other.top ? this.top : other.top;
    final right = this.right < other.right ? this.right : other.right;
    final bottom = this.bottom < other.bottom ? this.bottom : other.bottom;
    if (right <= left || bottom <= top) return null;
    return UiRect(left, top, right, bottom);
  }

  Map<String, dynamic> toJson() => {
    'left': left,
    'top': top,
    'right': right,
    'bottom': bottom,
  };

  @override
  bool operator ==(Object other) =>
      other is UiRect &&
      other.left == left &&
      other.top == top &&
      other.right == right &&
      other.bottom == bottom;

  @override
  int get hashCode => Object.hash(left, top, right, bottom);
}

/// One sanitized observation of the current window.
class UiObservation {
  final String id;
  final String packageName;
  final String windowId;
  final int displayId;
  final int generation;
  final bool windowActive;
  final bool windowFocused;
  final num screenWidth;
  final num screenHeight;

  /// Raw nodes are adapter input and are never exported by [UiGraph].
  final List<Map<String, Object?>> rawNodes;
  final String? screenshotDigest;
  final String source;

  const UiObservation({
    required this.id,
    required this.packageName,
    required this.windowId,
    required this.displayId,
    required this.generation,
    required this.windowActive,
    required this.windowFocused,
    required this.screenWidth,
    required this.screenHeight,
    this.rawNodes = const [],
    this.screenshotDigest,
    required this.source,
  });
}

enum UiCapability {
  click,
  setText,
  scroll,
  longClick,
  visionTap;

  String get wire => switch (this) {
    UiCapability.click => 'click',
    UiCapability.setText => 'set_text',
    UiCapability.scroll => 'scroll',
    UiCapability.longClick => 'long_click',
    UiCapability.visionTap => 'vision_tap',
  };

  static UiCapability? parse(Object? value) {
    for (final capability in UiCapability.values) {
      if (capability.name == value || capability.wire == value) {
        return capability;
      }
    }
    return null;
  }
}

enum UiRisk {
  password,
  systemWindow,
  payment,
  login,
  otp;

  String get wire => switch (this) {
    UiRisk.password => 'password',
    UiRisk.systemWindow => 'system_window',
    UiRisk.payment => 'payment',
    UiRisk.login => 'login',
    UiRisk.otp => 'otp',
  };

  static UiRisk? parse(Object? value) {
    for (final risk in UiRisk.values) {
      if (risk.name == value || risk.wire == value) return risk;
    }
    return null;
  }
}

/// A model-visible actionable target.
class UiCandidate {
  final String id;
  final String role;
  final String label;
  final UiRect bounds;
  final Set<UiCapability> capabilities;
  final Map<String, Object?> state;
  final Set<UiRisk> risk;
  final String source;
  final String nodeId;
  final String fingerprint;
  final String? parentNodeId;

  const UiCandidate({
    required this.id,
    required this.role,
    required this.label,
    required this.bounds,
    this.capabilities = const {},
    this.state = const {},
    this.risk = const {},
    required this.source,
    required this.nodeId,
    required this.fingerprint,
    this.parentNodeId,
  });

  bool get sensitive => state['sensitive'] == true;

  Map<String, dynamic> toJson() => {
    'id': id,
    'role': role,
    'label': label,
    'bounds': bounds.toJson(),
    'capabilities': capabilities.map((value) => value.wire).toList()..sort(),
    'state': state,
    'risk': risk.map((value) => value.wire).toList()..sort(),
    'source': source,
  };
}

/// Non-sensitive text retained for grounding and acceptance checks.
class UiTextAnchor {
  final String id;
  final String text;
  final UiRect bounds;
  final String source;
  final String nodeId;
  final String? candidateId;

  const UiTextAnchor({
    required this.id,
    required this.text,
    required this.bounds,
    required this.source,
    required this.nodeId,
    this.candidateId,
  });

  Map<String, dynamic> toJson() => {
    'id': id,
    'text': text,
    'bounds': bounds.toJson(),
    'source': source,
    if (candidateId != null) 'candidate_id': candidateId,
  };
}

/// A structural screen region used to keep the model context compact.
class UiRegion {
  final String id;
  final String role;
  final UiRect bounds;
  final List<String> candidateIds;
  final List<String> textAnchorIds;

  const UiRegion({
    required this.id,
    required this.role,
    required this.bounds,
    this.candidateIds = const [],
    this.textAnchorIds = const [],
  });

  Map<String, dynamic> toJson() => {
    'id': id,
    'role': role,
    'bounds': bounds.toJson(),
    'candidate_ids': candidateIds,
    'text_anchor_ids': textAnchorIds,
  };
}

/// Sanitized, bounded graph passed to the model.
class UiGraph {
  final UiObservation observation;
  final List<UiCandidate> candidates;
  final List<UiTextAnchor> textAnchors;
  final List<UiRegion> regions;
  final Set<UiRisk> risks;
  final bool truncated;
  final int omittedCount;

  const UiGraph({
    required this.observation,
    this.candidates = const [],
    this.textAnchors = const [],
    this.regions = const [],
    this.risks = const {},
    this.truncated = false,
    this.omittedCount = 0,
  });

  String get id => observation.id;
  String get observationId => observation.id;
  String get packageName => observation.packageName;
  String get windowId => observation.windowId;
  int get displayId => observation.displayId;
  int get generation => observation.generation;
  bool get windowActive => observation.windowActive;
  bool get windowFocused => observation.windowFocused;

  UiCandidate? candidate(String candidateId) {
    for (final candidate in candidates) {
      if (candidate.id == candidateId) return candidate;
    }
    return null;
  }

  /// Compact wire representation. Raw nodes and sensitive values are absent.
  Map<String, dynamic> toModelJson() => {
    'observation_id': observation.id,
    'package_name': observation.packageName,
    'window_id': observation.windowId,
    'display_id': observation.displayId,
    'generation': observation.generation,
    'window_active': observation.windowActive,
    'window_focused': observation.windowFocused,
    'screen_width': observation.screenWidth,
    'screen_height': observation.screenHeight,
    if (observation.screenshotDigest != null)
      'screenshot_digest': observation.screenshotDigest,
    'source': observation.source,
    'candidates': candidates.map((candidate) => candidate.toJson()).toList(),
    'text_anchors': textAnchors
        .map((anchor) => anchor.toJson())
        .toList(growable: false),
    'regions': regions.map((region) => region.toJson()).toList(),
    'risks': risks.map((value) => value.wire).toList()..sort(),
    'truncated': truncated,
    'omitted_count': omittedCount,
  };
}

/// task-scoped intent and limits.
class UiTaskSpec {
  final String goal;
  final String? recipeId;
  final List<String> acceptanceCriteria;
  final List<String> allowedPackages;
  final List<int> allowedDisplayIds;
  final int maxSteps;
  final int maxWrites;
  final String policyVersion;

  const UiTaskSpec({
    required this.goal,
    this.recipeId,
    this.acceptanceCriteria = const [],
    this.allowedPackages = const [],
    this.allowedDisplayIds = const [],
    this.maxSteps = 24,
    this.maxWrites = 8,
    this.policyVersion = uiPolicyVersionV1,
  });
}

/// Signed or otherwise trusted authorization boundary for one task run.
class UiAuthorizationEnvelope {
  final String? taskId;
  final String? runId;
  final String id;
  final String goalDigest;
  final List<String> allowedPackages;
  final List<int> allowedDisplayIds;
  final Set<UiActionKind> allowedActionKinds;
  final int maxSteps;
  final int maxWrites;
  final DateTime expiresAt;
  final String policyVersion;

  const UiAuthorizationEnvelope({
    this.taskId,
    this.runId,
    String? id,
    required this.goalDigest,
    this.allowedPackages = const [],
    this.allowedDisplayIds = const [],
    this.allowedActionKinds = const {},
    required this.maxSteps,
    required this.maxWrites,
    required this.expiresAt,
    this.policyVersion = uiPolicyVersionV1,
  }) : assert(id != null || taskId != null || runId != null),
       id = id ?? taskId ?? runId ?? '';
}

enum UiActionKind {
  click,
  longClick,
  setText,
  scroll,
  visionTap,
  launchApp,
  wait;

  String get wire => switch (this) {
    UiActionKind.click => 'click',
    UiActionKind.longClick => 'long_click',
    UiActionKind.setText => 'set_text',
    UiActionKind.scroll => 'scroll',
    UiActionKind.visionTap => 'vision_tap',
    UiActionKind.launchApp => 'launch_app',
    UiActionKind.wait => 'wait',
  };

  static UiActionKind? parse(Object? value) {
    for (final kind in UiActionKind.values) {
      if (kind.name == value || kind.wire == value) return kind;
    }
    return null;
  }
}

/// Exactly one model-selected action.
class UiActionPlan {
  final String observationId;
  final UiActionKind kind;
  final String? target;
  final String? text;
  final String? direction;
  final String? appQuery;
  final String intent;
  final String expected;
  final String progress;

  const UiActionPlan({
    required this.observationId,
    required this.kind,
    this.target,
    this.text,
    this.direction,
    this.appQuery,
    required this.intent,
    required this.expected,
    required this.progress,
  });

  Map<String, dynamic> toJson() => {
    'observation_id': observationId,
    'kind': kind.wire,
    if (target != null) 'target': target,
    if (text != null) 'text': text,
    if (direction != null) 'direction': direction,
    if (appQuery != null) 'app_query': appQuery,
    'intent': intent,
    'expected': expected,
    'progress': progress,
  };
}

enum UiDecisionKind { needUser, unknown, requestDone }

/// A non-action model outcome. requestDone is never authoritative by itself.
class UiDecision {
  final UiDecisionKind kind;
  final String reason;
  final String? question;
  final Map<String, Object?>? evidence;

  const UiDecision({
    required this.kind,
    required this.reason,
    this.question,
    this.evidence,
  });

  Map<String, dynamic> toJson() => {
    'decision': kind.name,
    'reason': reason,
    if (question != null) 'question': question,
    if (evidence != null) 'evidence': evidence,
  };
}

/// Adapter dispatch outcome. verified is an adapter claim, not final proof.
class UiDispatchReceipt {
  final bool accepted;
  final bool verified;
  final bool dispatchMayHaveOccurred;
  final String? observedText;
  final String code;
  final String message;
  final UiObservation? postObservation;

  const UiDispatchReceipt({
    required this.accepted,
    required this.verified,
    required this.dispatchMayHaveOccurred,
    this.observedText,
    this.code = '',
    this.message = '',
    this.postObservation,
  });
}

enum UiActionResultState { verified, unverified, contradicted, unknown }

/// Verification result. Completion remains a runner/P2 decision.
class UiActionResult {
  final UiActionResultState state;
  final UiDispatchReceipt receipt;
  final Map<String, Object?> evidence;

  const UiActionResult({
    required this.state,
    required this.receipt,
    this.evidence = const {},
  });

  /// Necessary condition for runner-level completion, not a completion claim.
  bool get doneEligible {
    final checks = evidence['acceptance_checks'];
    return state != UiActionResultState.contradicted &&
        state != UiActionResultState.unknown &&
        checks is List &&
        checks.isNotEmpty &&
        evidence['acceptance_known'] == true &&
        evidence['acceptance_satisfied'] == true &&
        evidence['pending_effect'] != true;
  }

  Map<String, dynamic> toJson() => {
    'state': state.name,
    'receipt': {
      'accepted': receipt.accepted,
      'verified': receipt.verified,
      'dispatch_may_have_occurred': receipt.dispatchMayHaveOccurred,
      if (receipt.observedText != null) 'observed_text': receipt.observedText,
      'code': receipt.code,
      'message': receipt.message,
    },
    'evidence': evidence,
    'done_eligible': doneEligible,
  };
}
