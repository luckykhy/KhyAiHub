import 'dart:convert';

import 'ui_models.dart';

/// Builds a bounded, sanitized graph from adapter-owned raw nodes.
UiGraph buildUiGraph(
  UiObservation observation, {
  int maxCandidates = 80,
  int maxTextAnchors = 40,
  int maxRegions = 12,
}) {
  if (maxCandidates < 0 || maxTextAnchors < 0 || maxRegions < 0) {
    throw ArgumentError('UI graph limits must be non-negative.');
  }

  final nodes = <_Node>[];
  final nodeById = <String, _Node>{};
  final usedIds = <String>{};

  void visit(Map<dynamic, dynamic> raw, String? inheritedParent) {
    final index = nodes.length;
    final requestedId =
        _stringValue(raw, const ['nodeId', 'node_id', 'id']) ?? '';
    final nodeId = requestedId.isNotEmpty && !usedIds.contains(requestedId)
        ? requestedId
        : 'node-$index';
    usedIds.add(nodeId);

    final explicitParent = _stringValue(raw, const [
      'parentNodeId',
      'parent_node_id',
    ]);
    final node = _Node.fromRaw(
      raw: raw,
      id: nodeId,
      parentNodeId: explicitParent ?? inheritedParent,
      index: index,
      fallbackSource: observation.source,
    );
    nodes.add(node);
    nodeById[nodeId] = node;

    final children = raw['children'];
    if (children is List) {
      for (final child in children) {
        if (child is Map) visit(child, nodeId);
      }
    }
  }

  for (final raw in observation.rawNodes) {
    visit(raw, null);
  }

  final screen = observation.screenWidth > 0 && observation.screenHeight > 0
      ? UiRect(0, 0, observation.screenWidth, observation.screenHeight)
      : null;
  final visibleNodes = <_Node>[];
  for (final node in nodes) {
    final bounds = node.rawBounds;
    if (!node.visible || bounds == null || !bounds.hasPositiveArea) continue;
    final clipped = screen == null ? bounds : bounds.intersect(screen);
    if (clipped == null || !clipped.hasPositiveArea) continue;
    visibleNodes.add(node.copyWithBounds(clipped));
  }
  final visibleById = {for (final node in visibleNodes) node.id: node};

  final candidateNodes = <_Node>[];
  for (final node in visibleNodes) {
    if (!node.actionable) continue;
    final duplicateOwner = _duplicateTextOwner(node, visibleById);
    if (duplicateOwner != null && node.simpleClick) continue;
    candidateNodes.add(node);
  }

  final rankedCandidates = candidateNodes.toList()
    ..sort((left, right) {
      final byPriority = _candidatePriority(left)
          .compareTo(_candidatePriority(right));
      return byPriority != 0 ? byPriority : left.index.compareTo(right.index);
    });
  final selectedCandidateNodes = rankedCandidates.take(maxCandidates).toList()
    ..sort((left, right) => left.index.compareTo(right.index));
  final candidateIdByNode = <String, String>{};
  final candidates = <UiCandidate>[];

  for (var index = 0; index < selectedCandidateNodes.length; index++) {
    final node = selectedCandidateNodes[index];
    final id = 'c${_twoDigits(index + 1)}';
    candidateIdByNode[node.id] = id;
    candidates.add(
      UiCandidate(
        id: id,
        role: node.role,
        label: node.label,
        bounds: node.bounds,
        capabilities: node.capabilities,
        state: node.state,
        risk: node.risk,
        source: node.source,
        nodeId: node.id,
        fingerprint: _fingerprint(node),
        parentNodeId: node.parentNodeId,
      ),
    );
  }

  final anchorNodes = <_Node>[];
  for (final node in visibleNodes) {
    if (node.sensitive || node.text.isEmpty) continue;
    if (_duplicateTextOwner(node, visibleById) != null) {
      continue;
    }
    anchorNodes.add(node);
  }
  final rankedAnchors = anchorNodes.toList()
    ..sort((left, right) {
      final byPriority = _anchorPriority(
        left,
        candidateIdByNode,
      ).compareTo(_anchorPriority(right, candidateIdByNode));
      return byPriority != 0 ? byPriority : left.index.compareTo(right.index);
    });
  final selectedAnchorNodes = rankedAnchors.take(maxTextAnchors).toList()
    ..sort((left, right) => left.index.compareTo(right.index));
  final anchorIdByNode = <String, String>{};
  final textAnchors = <UiTextAnchor>[];
  for (var index = 0; index < selectedAnchorNodes.length; index++) {
    final node = selectedAnchorNodes[index];
    final id = 't${_twoDigits(index + 1)}';
    anchorIdByNode[node.id] = id;
    textAnchors.add(
      UiTextAnchor(
        id: id,
        text: _truncateText(node.text),
        bounds: node.bounds,
        source: node.source,
        nodeId: node.id,
        candidateId: candidateIdByNode[node.id],
      ),
    );
  }

  final regionNodes = visibleNodes.where(_isRegion).toList();
  final rankedRegions = regionNodes.toList()
    ..sort((left, right) {
      final byChildren = _descendantCount(
        right,
        visibleById,
      ).compareTo(_descendantCount(left, visibleById));
      return byChildren != 0 ? byChildren : left.index.compareTo(right.index);
    });
  final selectedRegionNodes = rankedRegions.take(maxRegions).toList()
    ..sort((left, right) => left.index.compareTo(right.index));
  final regions = <UiRegion>[];
  for (var index = 0; index < selectedRegionNodes.length; index++) {
    final region = selectedRegionNodes[index];
    regions.add(
      UiRegion(
        id: 'r${_twoDigits(index + 1)}',
        role: region.role,
        bounds: region.bounds,
        candidateIds: candidates
            .where(
              (candidate) => _isDescendant(
                visibleById[candidate.nodeId],
                region.id,
                visibleById,
              ),
            )
            .map((candidate) => candidate.id)
            .toList(),
        textAnchorIds: textAnchors
            .where(
              (anchor) => _isDescendant(
                visibleById[anchor.nodeId],
                region.id,
                visibleById,
              ),
            )
            .map((anchor) => anchor.id)
            .toList(),
      ),
    );
  }

  final omittedCount =
      (candidateNodes.length - selectedCandidateNodes.length) +
      (anchorNodes.length - selectedAnchorNodes.length) +
      (regionNodes.length - selectedRegionNodes.length);
  final risks = <UiRisk>{for (final node in visibleNodes) ...node.risk};

  return UiGraph(
    observation: observation,
    candidates: candidates,
    textAnchors: textAnchors,
    regions: regions,
    risks: risks,
    truncated: omittedCount > 0,
    omittedCount: omittedCount,
  );
}

/// Resolves an exact short candidate ID.
UiCandidate? resolveTarget(UiGraph graph, String candidateId) {
  for (final candidate in graph.candidates) {
    if (candidate.id == candidateId) return candidate;
  }
  return null;
}

class _Node {
  final String id;
  final String? parentNodeId;
  final int index;
  final String role;
  final String label;
  final String text;
  final UiRect? rawBounds;
  final UiRect bounds;
  final bool visible;
  final bool clickable;
  final bool editable;
  final bool scrollable;
  final bool longClickable;
  final bool focused;
  final bool enabled;
  final bool selected;
  final bool? checked;
  final bool sensitive;
  final bool systemWindow;
  final Set<UiCapability> capabilities;
  final Set<UiRisk> risk;
  final Map<String, Object?> state;
  final String source;

  const _Node({
    required this.id,
    required this.parentNodeId,
    required this.index,
    required this.role,
    required this.label,
    required this.text,
    required this.rawBounds,
    required this.bounds,
    required this.visible,
    required this.clickable,
    required this.editable,
    required this.scrollable,
    required this.longClickable,
    required this.focused,
    required this.enabled,
    required this.selected,
    required this.checked,
    required this.sensitive,
    required this.systemWindow,
    required this.capabilities,
    required this.risk,
    required this.state,
    required this.source,
  });

  factory _Node.fromRaw({
    required Map<dynamic, dynamic> raw,
    required String id,
    required String? parentNodeId,
    required int index,
    required String fallbackSource,
  }) {
    final bounds = _parseBounds(raw['bounds']);
    final role =
        _stringValue(raw, const ['role', 'className', 'class']) ?? 'node';
    final hint = _stringValue(raw, const ['hint', 'placeholder', 'label']);
    final contentDescription = _stringValue(raw, const [
      'contentDescription',
      'description',
    ]);
    final text = _textValue(raw);
    final semanticText = [hint, contentDescription, text, role]
        .whereType<String>()
        .where((value) => value.isNotEmpty)
        .join(' ')
        .toLowerCase();
    final inputType =
        _stringValue(raw, const ['inputType', 'input_type']) ?? '';
    final password =
        _boolValue(raw['password']) ||
        _boolValue(raw['isPassword']) ||
        _boolValue(raw['sensitive']) ||
        inputType.toLowerCase().contains('password') ||
        semanticText.contains('password') ||
        semanticText.contains('密码');
    final otp =
        _boolValue(raw['otp']) ||
        _boolValue(raw['isOtp']) ||
        inputType.toLowerCase().contains('otp') ||
        semanticText.contains('otp') ||
        semanticText.contains('verification code') ||
        semanticText.contains('验证码') ||
        semanticText.contains('校验码');
    final sensitive = password || otp;
    final windowType =
        (_stringValue(raw, const ['windowType', 'window_type']) ?? '')
            .toLowerCase();
    final systemWindow =
        _boolValue(raw['systemWindow']) ||
        _boolValue(raw['system_window']) ||
        windowType.contains('system') ||
        windowType.contains('keyguard') ||
        role.toLowerCase().contains('keyguard');

    final clickable = _boolValue(raw['clickable']);
    final editable = _boolValue(raw['editable']);
    final scrollable = _boolValue(raw['scrollable']);
    final longClickable = _boolValue(raw['longClickable']);
    final focused = _boolValue(raw['focused']);
    final enabled = raw['enabled'] == null ? true : _boolValue(raw['enabled']);
    final selected = _boolValue(raw['selected']);
    final checkedRaw = raw['checked'];
    final checked = checkedRaw is bool ? checkedRaw : null;
    final capabilities = <UiCapability>{
      if (clickable || editable) UiCapability.click,
      if (editable) UiCapability.setText,
      if (scrollable) UiCapability.scroll,
      if (longClickable) UiCapability.longClick,
      UiCapability.visionTap,
    };
    final risk = <UiRisk>{
      if (password) UiRisk.password,
      if (otp) UiRisk.otp,
      if (systemWindow) UiRisk.systemWindow,
      if (_containsAny(semanticText, const [
        'payment',
        'pay',
        '支付',
        '付款',
        '充值',
        '转账',
        '提现',
      ]))
        UiRisk.payment,
      if (_containsAny(semanticText, const [
        'login',
        'log in',
        'sign in',
        '登录',
        '登陆',
      ]))
        UiRisk.login,
    };
    final rawRisks = raw['risk'];
    if (rawRisks is List) {
      for (final value in rawRisks) {
        final parsed = UiRisk.parse(value);
        if (parsed != null) risk.add(parsed);
      }
    }

    final label = sensitive
        ? (password ? '密码输入框' : '验证码输入框')
        : (hint?.isNotEmpty == true
              ? hint!
              : (contentDescription?.isNotEmpty == true
                    ? contentDescription!
                    : (text.isNotEmpty ? text : role)));
    final state = <String, Object?>{
      'enabled': enabled,
      'focused': focused,
      'selected': selected,
      'sensitive': sensitive,
      'checked': ?checked,
      if (editable && !sensitive) 'text': text,
    };

    return _Node(
      id: id,
      parentNodeId: parentNodeId,
      index: index,
      role: role,
      label: label,
      text: text,
      rawBounds: bounds,
      bounds: bounds ?? const UiRect(0, 0, 0, 0),
      visible: raw['visibleToUser'] != false && raw['visible'] != false,
      clickable: clickable,
      editable: editable,
      scrollable: scrollable,
      longClickable: longClickable,
      focused: focused,
      enabled: enabled,
      selected: selected,
      checked: checked,
      sensitive: sensitive,
      systemWindow: systemWindow,
      capabilities: capabilities,
      risk: risk,
      state: state,
      source: _stringValue(raw, const ['source']) ?? fallbackSource,
    );
  }

  bool get actionable =>
      clickable ||
      editable ||
      scrollable ||
      longClickable ||
      sensitive ||
      systemWindow;

  bool get simpleClick =>
      clickable && !editable && !scrollable && !longClickable && !focused;

  _Node copyWithBounds(UiRect bounds) => _Node(
    id: id,
    parentNodeId: parentNodeId,
    index: index,
    role: role,
    label: label,
    text: text,
    rawBounds: rawBounds,
    bounds: bounds,
    visible: visible,
    clickable: clickable,
    editable: editable,
    scrollable: scrollable,
    longClickable: longClickable,
    focused: focused,
    enabled: enabled,
    selected: selected,
    checked: checked,
    sensitive: sensitive,
    systemWindow: systemWindow,
    capabilities: capabilities,
    risk: risk,
    state: state,
    source: source,
  );
}

_Node? _duplicateTextOwner(_Node node, Map<String, _Node> visibleById) {
  if (node.sensitive || node.text.isEmpty) return null;
  final normalized = _normalizeText(node.text);
  var parent = visibleById[node.parentNodeId];
  while (parent != null) {
    if (!parent.sensitive &&
        parent.clickable &&
        parent.text.isNotEmpty &&
        _normalizeText(parent.text) == normalized) {
      return parent;
    }
    parent = visibleById[parent.parentNodeId];
  }
  return null;
}

int _candidatePriority(_Node node) {
  if (node.sensitive || node.systemWindow) return 0;
  if (node.focused && node.actionable) return 1;
  if (node.editable) return 2;
  if (node.clickable) return 3;
  if (node.scrollable) return 4;
  return 5;
}

int _anchorPriority(_Node node, Map<String, String> candidateIdByNode) {
  if (candidateIdByNode.containsKey(node.id)) return 0;
  if (node.focused) return 1;
  return 2;
}

bool _isRegion(_Node node) {
  if (node.sensitive || node.actionable) return false;
  final role = node.role.toLowerCase();
  return role.contains('layout') ||
      role.contains('container') ||
      role.contains('list') ||
      role.contains('recycler') ||
      role.contains('grid') ||
      role.contains('scrollview') ||
      role.contains('webview') ||
      role.contains('dialog') ||
      role.contains('window') ||
      role.contains('region') ||
      role.contains('视图') ||
      role.contains('列表');
}

int _descendantCount(_Node node, Map<String, _Node> visibleById) {
  var count = 0;
  for (final candidate in visibleById.values) {
    if (_isDescendant(candidate, node.id, visibleById)) count++;
  }
  return count;
}

bool _isDescendant(
  _Node? node,
  String ancestorId,
  Map<String, _Node> visibleById,
) {
  var current = node;
  while (current != null) {
    if (current.id == ancestorId) return true;
    current = visibleById[current.parentNodeId];
  }
  return false;
}

String _fingerprint(_Node node) {
  final stateText = node.sensitive ? '<sensitive>' : node.state['text'] ?? '';
  final capabilities = node.capabilities.map((value) => value.wire).toList()
    ..sort();
  final risks = node.risk.map((value) => value.wire).toList()..sort();
  final value = <String>[
    node.id,
    node.role,
    node.label,
    node.bounds.left.toString(),
    node.bounds.top.toString(),
    node.bounds.right.toString(),
    node.bounds.bottom.toString(),
    ...capabilities,
    ...risks,
    node.focused.toString(),
    node.enabled.toString(),
    node.selected.toString(),
    node.checked?.toString() ?? '',
    stateText.toString(),
  ].join('|');
  var hash = 0x811c9dc5;
  for (final byte in utf8.encode(value)) {
    hash ^= byte;
    hash = (hash * 0x01000193) & 0xffffffff;
  }
  return hash.toRadixString(16).padLeft(8, '0');
}

UiRect? _parseBounds(Object? value) {
  num? number(Object? raw) => raw is num ? raw : num.tryParse('$raw');

  if (value is Map) {
    final x = number(value['x']);
    final y = number(value['y']);
    final width = number(value['w'] ?? value['width']);
    final height = number(value['h'] ?? value['height']);
    if (x != null && y != null && width != null && height != null) {
      return _validRect(x, y, x + width, y + height);
    }
    final left = number(value['left']);
    final top = number(value['top']);
    final right = number(value['right']);
    final bottom = number(value['bottom']);
    if (left != null && top != null && right != null && bottom != null) {
      return _validRect(left, top, right, bottom);
    }
  }

  if (value is List && value.length == 4) {
    final values = value.map(number).toList();
    if (values.every((element) => element != null)) {
      return _validRect(values[0]!, values[1]!, values[2]!, values[3]!);
    }
  }

  if (value is String) {
    final match = RegExp(
      r'\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]\s*'
      r'\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]',
    ).firstMatch(value);
    if (match != null) {
      return _validRect(
        num.parse(match.group(1)!),
        num.parse(match.group(2)!),
        num.parse(match.group(3)!),
        num.parse(match.group(4)!),
      );
    }
  }
  return null;
}

UiRect? _validRect(num left, num top, num right, num bottom) {
  if (!left.isFinite ||
      !top.isFinite ||
      !right.isFinite ||
      !bottom.isFinite ||
      right <= left ||
      bottom <= top) {
    return null;
  }
  return UiRect(left, top, right, bottom);
}

String _textValue(Map<dynamic, dynamic> raw) {
  final text = raw['text'];
  if (text is String && text.isNotEmpty) return text;
  final value = raw['value'];
  return value is String ? value : '';
}

String? _stringValue(Map<dynamic, dynamic> raw, List<String> keys) {
  for (final key in keys) {
    final value = raw[key];
    if (value is String && value.trim().isNotEmpty) return value.trim();
  }
  return null;
}

bool _boolValue(Object? value) {
  if (value is bool) return value;
  if (value is num) return value != 0;
  if (value is String) return value.toLowerCase() == 'true';
  return false;
}

bool _containsAny(String value, List<String> needles) =>
    needles.any(value.contains);

String _normalizeText(String value) =>
    value.trim().replaceAll(RegExp(r'\s+'), ' ').toLowerCase();

String _truncateText(String value) {
  const maxUnits = 500;
  final runes = value.runes.toList();
  if (runes.length <= maxUnits) return value;
  return '${String.fromCharCodes(runes.take(maxUnits))}…';
}

String _twoDigits(int value) => value.toString().padLeft(2, '0');
