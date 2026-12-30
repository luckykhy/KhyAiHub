import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/ui_agent/ui_graph_builder.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';

import 'test_support.dart';

void main() {
  group('UiGraph builder', () {
    test('merges duplicate parent/child text into the clickable ancestor', () {
      final graph = buildUiGraph(
        uiObservation(
          rawNodes: [
            uiNode(
              nodeId: 'root',
              text: '搜索',
              role: 'Button',
              clickable: true,
              children: [
                uiNode(
                  nodeId: 'label',
                  parentNodeId: 'root',
                  text: '搜索',
                  role: 'TextView',
                ),
              ],
            ),
          ],
        ),
      );

      expect(graph.candidates, hasLength(1));
      expect(graph.candidates.single.nodeId, 'root');
      expect(graph.candidates.single.id, 'c01');
      expect(graph.textAnchors, hasLength(1));
      expect(graph.textAnchors.single.text, '搜索');
      expect(graph.textAnchors.single.candidateId, 'c01');
      expect(graph.truncated, isFalse);
      expect(graph.omittedCount, 0);
    });

    test(
      'drops invisible and zero-area nodes without counting them as omitted',
      () {
        final graph = buildUiGraph(
          uiObservation(
            rawNodes: [
              uiNode(
                nodeId: 'hidden',
                text: '隐藏',
                clickable: true,
                visible: false,
              ),
              uiNode(
                nodeId: 'zero',
                text: '零面积',
                clickable: true,
                bounds: const {'x': 1, 'y': 1, 'w': 0, 'h': 10},
              ),
              uiNode(nodeId: 'shown', text: '显示', clickable: true),
            ],
          ),
        );

        expect(graph.candidates.map((candidate) => candidate.nodeId), [
          'shown',
        ]);
        expect(graph.textAnchors.map((anchor) => anchor.text), ['显示']);
        expect(graph.omittedCount, 0);
      },
    );

    test('redacts password and OTP values from every model-visible field', () {
      final graph = buildUiGraph(
        uiObservation(
          rawNodes: [
            uiNode(
              nodeId: 'password',
              text: 'secret-password-value',
              role: 'EditText',
              editable: true,
              password: true,
            ),
            uiNode(
              nodeId: 'otp',
              text: '654321',
              role: 'EditText',
              editable: true,
              otp: true,
            ),
            uiNode(nodeId: 'normal', text: '普通文本'),
          ],
        ),
      );
      final json = jsonEncode(graph.toModelJson());

      expect(json, isNot(contains('secret-password-value')));
      expect(json, isNot(contains('654321')));
      final password = graph.candidates.firstWhere(
        (candidate) => candidate.nodeId == 'password',
      );
      final otp = graph.candidates.firstWhere(
        (candidate) => candidate.nodeId == 'otp',
      );
      expect(password.label, '密码输入框');
      expect(otp.label, '验证码输入框');
      expect(password.state['sensitive'], isTrue);
      expect(password.state.containsKey('text'), isFalse);
      expect(password.risk, contains(UiRisk.password));
      expect(otp.risk, contains(UiRisk.otp));
      expect(password.capabilities, contains(UiCapability.setText));
      expect(graph.textAnchors.map((anchor) => anchor.text), ['普通文本']);
    });

    test('applies all caps and reports the exact omitted entry count', () {
      final graph = buildUiGraph(
        uiObservation(
          rawNodes: [
            uiNode(
              nodeId: 'region-1',
              role: 'LinearLayout',
              children: [
                uiNode(nodeId: 'button-1', text: '按钮一', clickable: true),
                uiNode(nodeId: 'text-1', text: '说明一'),
              ],
            ),
            uiNode(
              nodeId: 'region-2',
              role: 'LinearLayout',
              children: [
                uiNode(nodeId: 'button-2', text: '按钮二', clickable: true),
                uiNode(nodeId: 'text-2', text: '说明二'),
              ],
            ),
          ],
        ),
        maxCandidates: 1,
        maxTextAnchors: 1,
        maxRegions: 1,
      );

      expect(graph.candidates, hasLength(1));
      expect(graph.textAnchors, hasLength(1));
      expect(graph.regions, hasLength(1));
      expect(graph.candidates.single.id, matches(RegExp(r'^c\d{2,}$')));
      expect(graph.textAnchors.single.id, matches(RegExp(r'^t\d{2,}$')));
      expect(graph.regions.single.id, matches(RegExp(r'^r\d{2,}$')));
      expect(graph.truncated, isTrue);
      expect(graph.omittedCount, 5);
    });

    test(
      'exports wire capability names and resolves only exact candidate IDs',
      () {
        final graph = buildUiGraph(
          uiObservation(
            rawNodes: [
              uiNode(
                nodeId: 'input',
                role: 'EditText',
                editable: true,
                focused: true,
              ),
            ],
          ),
        );
        final candidate = graph.candidates.single;
        final json = candidate.toJson();

        expect(
          json['capabilities'],
          containsAll(['click', 'set_text', 'vision_tap']),
        );
        expect(resolveTarget(graph, 'c01'), same(candidate));
        expect(resolveTarget(graph, 'c1'), isNull);
        expect(resolveTarget(graph, 'missing'), isNull);
      },
    );
  });
}
