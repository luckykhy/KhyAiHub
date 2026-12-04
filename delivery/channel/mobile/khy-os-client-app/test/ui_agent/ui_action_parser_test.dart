import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/ui_agent/ui_action_parser.dart';
import 'package:khy_os_client/core/ui_agent/ui_graph_builder.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';

import 'test_support.dart';

void main() {
  final graph = buildUiGraph(
    uiObservation(
      rawNodes: [uiNode(nodeId: 'button', text: '打开', clickable: true)],
    ),
  );

  Map<String, Object?> validAction() => {
    'observationId': 'o1',
    'kind': 'click',
    'target': 'c01',
    'intent': '打开页面',
    'expected': 'screen_changed',
    'progress': '已选择目标',
  };

  group('UiActionParser', () {
    test('parses one strict action from JSON and map', () {
      final fromJson = parseUiAction(jsonEncode(validAction()), graph);
      final fromMap = parseUiAction(validAction(), graph);

      expect(fromJson, isA<UiActionPlan>());
      expect(fromMap, isA<UiActionPlan>());
      final plan = fromJson as UiActionPlan;
      expect(plan.kind, UiActionKind.click);
      expect(plan.target, 'c01');
      expect(plan.observationId, 'o1');
    });

    test('normalizes a structured input readback expectation', () {
      final inputGraph = buildUiGraph(
        uiObservation(
          rawNodes: [uiNode(nodeId: 'input', role: 'EditText', editable: true)],
        ),
      );
      final result = parseUiAction({
        'observationId': 'o1',
        'kind': 'set_text',
        'target': 'c01',
        'text': 'Dart',
        'intent': '输入查询词',
        'expected': {'kind': 'input_readback', 'target': 'c01', 'text': 'Dart'},
        'progress': '等待回读',
      }, inputGraph);

      expect(result, isA<UiActionPlan>());
      final plan = result as UiActionPlan;
      expect(plan.text, 'Dart');
      expect(jsonDecode(plan.expected), {
        'kind': 'input_readback',
        'target': 'c01',
        'text': 'Dart',
      });
    });

    test('rejects extra fields and batch roots', () {
      final extra = validAction()..['unexpected'] = true;
      expect(parseUiAction(extra, graph), isA<UiDecision>());
      expect(parseUiAction([validAction()], graph), isA<UiDecision>());
      expect(parseUiAction('not json', graph), isA<UiDecision>());
    });

    test('rejects unknown targets but leaves freshness to the runner', () {
      final unknown = validAction()..['target'] = 'c99';
      expect(parseUiAction(unknown, graph), isA<UiDecision>());

      final stale = validAction()..['observationId'] = 'old-observation';
      expect(parseUiAction(stale, graph), isA<UiActionPlan>());
    });

    test('rejects illegal text and direction values', () {
      final inputGraph = buildUiGraph(
        uiObservation(
          rawNodes: [
            uiNode(nodeId: 'input', role: 'EditText', editable: true),
            uiNode(nodeId: 'scroll', role: 'ScrollView', scrollable: true),
          ],
        ),
      );
      final badText = <String, Object?>{
        'observationId': 'o1',
        'kind': 'set_text',
        'target': 'c01',
        'text': 'bad\u0000value',
        'intent': '输入',
        'expected': 'screen_changed',
        'progress': '继续',
      };
      expect(parseUiAction(badText, inputGraph), isA<UiDecision>());

      final badDirection = <String, Object?>{
        'observationId': 'o1',
        'kind': 'scroll',
        'target': 'c02',
        'direction': 'diagonal',
        'intent': '滚动',
        'expected': 'screen_changed',
        'progress': '继续',
      };
      expect(parseUiAction(badDirection, inputGraph), isA<UiDecision>());
    });

    test('rejects fields that do not belong to the selected action', () {
      final launch = <String, Object?>{
        'observationId': 'o1',
        'kind': 'launch_app',
        'target': 'c01',
        'appQuery': 'com.example.browser',
        'intent': '启动浏览器',
        'expected': 'screen_changed',
        'progress': '继续',
      };
      expect(parseUiAction(launch, graph), isA<UiDecision>());

      final waitWithTarget = validAction()
        ..['kind'] = 'wait'
        ..remove('target');
      waitWithTarget['target'] = 'c01';
      expect(parseUiAction(waitWithTarget, graph), isA<UiDecision>());
    });

    test(
      'accepts an explicit model decision without granting done authority',
      () {
        final result = parseUiAction({
          'decision': 'requestDone',
          'reason': '页面已打开',
          'evidence': {'source': 'model'},
        }, graph);

        expect(result, isA<UiDecision>());
        final decision = result as UiDecision;
        expect(decision.kind, UiDecisionKind.requestDone);
        expect(decision.evidence?['authoritative'], isFalse);
      },
    );

    test('rejects unknown action kinds and missing required fields', () {
      final unknownKind = validAction()..['kind'] = 'batch_click';
      expect(parseUiAction(unknownKind, graph), isA<UiDecision>());

      final missing = validAction()..remove('progress');
      expect(parseUiAction(missing, graph), isA<UiDecision>());
    });
  });
}
