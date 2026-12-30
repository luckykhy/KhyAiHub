import 'dart:convert';

import 'ui_graph_builder.dart';
import 'ui_models.dart';

/// Parses one strict model action or one explicit non-action decision.
///
/// Observation freshness is intentionally checked by the runner/safety layer,
/// not here, so this parser can be reused before a fresh graph is bound.
Object parseUiAction(Object? input, UiGraph graph) {
  final Map<String, dynamic> map;
  if (input is String) {
    try {
      final decoded = jsonDecode(input);
      if (decoded is! Map) {
        return _invalid('root', '模型输出必须是单个 JSON 对象。');
      }
      map = _stringKeyedMap(decoded);
    } on FormatException {
      return _invalid('root', '模型输出不是合法 JSON。');
    }
  } else if (input is Map) {
    map = _stringKeyedMap(input);
  } else {
    return _invalid('root', '模型输出必须是 JSON 对象或 Map。');
  }

  if (map.containsKey('__invalid_keys')) {
    return _invalid('root', 'JSON 对象键必须是字符串。');
  }

  if (map.containsKey('decision')) {
    return _parseDecision(map);
  }
  return _parseAction(map, graph);
}

UiDecision _parseDecision(Map<String, dynamic> map) {
  const allowed = {'decision', 'reason', 'question', 'evidence'};
  final extra = map.keys.where((key) => !allowed.contains(key)).toList();
  if (extra.isNotEmpty) {
    return _invalid('decision', '决策包含未允许字段：${extra.join(', ')}。');
  }

  final rawKind = map['decision'];
  UiDecisionKind? kind;
  for (final value in UiDecisionKind.values) {
    if (value.name == rawKind) kind = value;
  }
  if (kind == null) {
    return _invalid('decision', '决策类型必须是 needUser、unknown 或 requestDone。');
  }

  final reason = map['reason'];
  if (!_isLegalPlainText(reason, maxLength: 1000)) {
    return _invalid('reason', '决策原因必须是非空单行文本。');
  }

  final question = map['question'];
  if (question != null && !_isLegalPlainText(question, maxLength: 1000)) {
    return _invalid('question', '澄清问题必须是非空单行文本。');
  }

  final evidence = map['evidence'];
  if (evidence != null && evidence is! Map) {
    return _invalid('evidence', '决策证据必须是对象。');
  }
  if (evidence is Map && evidence.keys.any((key) => key is! String)) {
    return _invalid('evidence', '决策证据对象键必须是字符串。');
  }

  return UiDecision(
    kind: kind,
    reason: reason as String,
    question: question as String?,
    evidence: <String, Object?>{
      if (evidence != null) ..._stringKeyedMap(evidence as Map),
      'authoritative': false,
    },
  );
}

Object _parseAction(Map<String, dynamic> map, UiGraph graph) {
  const allowed = {
    'observationId',
    'observation_id',
    'kind',
    'target',
    'text',
    'direction',
    'appQuery',
    'intent',
    'expected',
    'progress',
  };
  final extra = map.keys.where((key) => !allowed.contains(key)).toList();
  if (extra.isNotEmpty) {
    return _invalid('root', '动作包含未允许字段：${extra.join(', ')}。');
  }

  const required = {'kind', 'intent', 'expected', 'progress'};
  for (final key in required) {
    if (!map.containsKey(key) || map[key] == null) {
      return _invalid(key, '动作缺少必填字段 $key。');
    }
  }
  if (!map.containsKey('observationId') && !map.containsKey('observation_id')) {
    return _invalid('observationId', '动作缺少必填字段 observationId。');
  }

  final observationId = map['observationId'] ?? map['observation_id'];
  if (map['observationId'] != null &&
      map['observation_id'] != null &&
      map['observationId'] != map['observation_id']) {
    return _invalid('observationId', 'observationId 与 observation_id 不一致。');
  }
  if (!_isLegalPlainText(observationId, maxLength: 256)) {
    return _invalid('observationId', 'observationId 必须是非空单行文本。');
  }

  final kind = UiActionKind.parse(map['kind']);
  if (kind == null) {
    return _invalid('kind', '动作类型不在白名单内。');
  }

  final intent = map['intent'];
  if (!_isLegalPlainText(intent, maxLength: 1000)) {
    return _invalid('intent', 'intent 必须是非空单行文本。');
  }
  final progress = map['progress'];
  if (!_isLegalPlainText(progress, maxLength: 1000)) {
    return _invalid('progress', 'progress 必须是非空单行文本。');
  }

  final target = _optionalString(map, 'target');
  if (map['target'] != null && !_isLegalPlainText(target, maxLength: 64)) {
    return _invalid('target', 'target 必须是候选短 ID。');
  }

  final text = _optionalString(map, 'text');
  if (map['text'] != null &&
      !_isLegalText(text, maxLength: uiMaxActionTextLength)) {
    return _invalid('text', 'text 必须是非空文本且不能包含非法控制字符。');
  }

  final direction = _optionalString(map, 'direction');
  if (map['direction'] != null &&
      !const {'up', 'down', 'left', 'right'}.contains(direction)) {
    return _invalid('direction', 'scroll 方向只能是 up、down、left 或 right。');
  }

  final appQuery = _optionalString(map, 'appQuery');
  if (map['appQuery'] != null && !_isLegalPlainText(appQuery, maxLength: 512)) {
    return _invalid('appQuery', 'appQuery 必须是非空单行文本。');
  }

  if (target != null && resolveTarget(graph, target) == null) {
    return _invalid(
      'target',
      '目标 $target 不在当前观察图中。',
      question: '请重新观察当前界面并选择图中的候选短 ID。',
    );
  }

  switch (kind) {
    case UiActionKind.click:
    case UiActionKind.longClick:
    case UiActionKind.visionTap:
      if (target == null) {
        return _invalid('target', '${kind.wire} 动作必须指定 target。');
      }
      if (text != null || direction != null || appQuery != null) {
        return _invalid(
          'root',
          '${kind.wire} 动作不能携带 text、direction 或 appQuery。',
        );
      }
      break;
    case UiActionKind.setText:
      if (target == null || text == null) {
        return _invalid('target', 'set_text 动作必须同时指定 target 和 text。');
      }
      if (direction != null || appQuery != null) {
        return _invalid('root', 'set_text 动作不能携带 direction 或 appQuery。');
      }
      break;
    case UiActionKind.scroll:
      if (target == null || direction == null) {
        return _invalid('target', 'scroll 动作必须同时指定 target 和 direction。');
      }
      if (text != null || appQuery != null) {
        return _invalid('root', 'scroll 动作不能携带 text 或 appQuery。');
      }
      break;
    case UiActionKind.launchApp:
      if (appQuery == null) {
        return _invalid('appQuery', 'launch_app 动作必须指定 appQuery。');
      }
      if (target != null || text != null || direction != null) {
        return _invalid('root', 'launch_app 动作不能携带 target、text 或 direction。');
      }
      break;
    case UiActionKind.wait:
      if (target != null ||
          text != null ||
          direction != null ||
          appQuery != null) {
        return _invalid('root', 'wait 动作不能携带目标、文本、方向或应用查询。');
      }
      break;
  }

  final candidate = target == null ? null : resolveTarget(graph, target);
  if (candidate != null) {
    final requiredCapability = switch (kind) {
      UiActionKind.click => UiCapability.click,
      UiActionKind.longClick => UiCapability.longClick,
      UiActionKind.setText => UiCapability.setText,
      UiActionKind.scroll => UiCapability.scroll,
      UiActionKind.visionTap => UiCapability.visionTap,
      UiActionKind.launchApp || UiActionKind.wait => null,
    };
    if (requiredCapability != null &&
        !candidate.capabilities.contains(requiredCapability)) {
      return _invalid(
        'target',
        '目标 $target 不支持 ${requiredCapability.wire} 能力。',
      );
    }
  }

  final expectedResult = _parseExpected(map['expected'], graph);
  if (expectedResult is UiDecision) return expectedResult;

  return UiActionPlan(
    observationId: observationId as String,
    kind: kind,
    target: target,
    text: text,
    direction: direction,
    appQuery: appQuery,
    intent: intent as String,
    expected: expectedResult as String,
    progress: progress as String,
  );
}

Object _parseExpected(Object? value, UiGraph graph) {
  if (value is String) {
    if (const {'screen_changed', 'none', 'wait'}.contains(value)) return value;
    return _invalid('expected', 'expected 字符串只能是 screen_changed、none 或 wait。');
  }
  if (value is! Map) {
    return _invalid('expected', 'expected 必须是受支持的白名单字符串或对象。');
  }
  if (value.keys.any((key) => key is! String)) {
    return _invalid('expected', 'expected 对象键必须是字符串。');
  }
  final expected = _stringKeyedMap(value);
  final kind = expected['kind'];
  if (kind == 'screen_changed') {
    if (expected.length != 1) {
      return _invalid('expected', 'screen_changed 期望不能包含额外字段。');
    }
    return 'screen_changed';
  }
  if (kind == 'input_readback') {
    if (expected.length != 3 ||
        !expected.containsKey('target') ||
        !expected.containsKey('text')) {
      return _invalid('expected', 'input_readback 只允许 kind、target、text。');
    }
    final target = expected['target'];
    if (!_isLegalPlainText(target, maxLength: 64) ||
        resolveTarget(graph, target as String) == null) {
      return _invalid('expected.target', 'input_readback 目标不在当前观察图中。');
    }
    final text = expected['text'];
    if (!_isLegalText(text, maxLength: uiMaxActionTextLength)) {
      return _invalid('expected.text', 'input_readback 文本非法。');
    }
    return jsonEncode({
      'kind': 'input_readback',
      'target': target,
      'text': text,
    });
  }
  if (kind == 'text_visible') {
    if (expected.length != 2 || !expected.containsKey('text')) {
      return _invalid('expected', 'text_visible 只允许 kind、text。');
    }
    final text = expected['text'];
    if (!_isLegalText(text, maxLength: uiMaxActionTextLength)) {
      return _invalid('expected.text', 'text_visible 文本非法。');
    }
    return jsonEncode({'kind': 'text_visible', 'text': text});
  }
  return _invalid('expected.kind', 'expected.kind 不在白名单内。');
}

Map<String, dynamic> _stringKeyedMap(Map<dynamic, dynamic> input) {
  if (input.keys.any((key) => key is! String)) {
    return const <String, dynamic>{'__invalid_keys': true};
  }
  return Map<String, dynamic>.from(input);
}

String? _optionalString(Map<String, dynamic> map, String key) {
  final value = map[key];
  return value is String ? value : null;
}

bool _isLegalPlainText(Object? value, {required int maxLength}) {
  if (value is! String || value.trim().isEmpty || value.length > maxLength) {
    return false;
  }
  for (final codeUnit in value.codeUnits) {
    if (codeUnit < 0x20 || codeUnit == 0x7f) return false;
  }
  return true;
}

bool _isLegalText(Object? value, {required int maxLength}) {
  if (value is! String || value.trim().isEmpty || value.length > maxLength) {
    return false;
  }
  for (final codeUnit in value.codeUnits) {
    if (codeUnit == 0x7f ||
        (codeUnit < 0x20 &&
            codeUnit != 0x0a &&
            codeUnit != 0x0d &&
            codeUnit != 0x09)) {
      return false;
    }
  }
  return true;
}

UiDecision _invalid(String field, String reason, {String? question}) {
  return UiDecision(
    kind: UiDecisionKind.unknown,
    reason: reason,
    question: question,
    evidence: {'field': field, 'error_code': 'invalid_model_output'},
  );
}
