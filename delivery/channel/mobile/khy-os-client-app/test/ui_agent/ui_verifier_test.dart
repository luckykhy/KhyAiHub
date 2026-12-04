import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/ui_agent/ui_graph_builder.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';
import 'package:khy_os_client/core/ui_agent/ui_verifier.dart';

import 'test_support.dart';

void main() {
  group('UiVerifier', () {
    test('screen_changed and adapter verified never produce verified', () {
      final pre = buildUiGraph(
        uiObservation(
          screenshotDigest: 'before',
          rawNodes: [uiNode(nodeId: 'button', text: '打开', clickable: true)],
        ),
      );
      final post = uiObservation(
        id: 'o2',
        screenshotDigest: 'after',
        rawNodes: [uiNode(nodeId: 'button', text: '已打开', clickable: true)],
      );
      final result = verify(
        'screen_changed',
        pre,
        post,
        uiReceipt(verified: true),
        [],
      );

      expect(result.state, UiActionResultState.unverified);
      expect(result.evidence['adapter_verified_claim'], isTrue);
    });

    test('screen_changed is contradicted when content is unchanged', () {
      final nodes = [uiNode(nodeId: 'button', text: '打开', clickable: true)];
      final pre = buildUiGraph(
        uiObservation(screenshotDigest: 'same', rawNodes: nodes),
      );
      final post = uiObservation(
        id: 'o2',
        screenshotDigest: 'same',
        rawNodes: nodes,
      );
      final result = verify(
        'screen_changed',
        pre,
        post,
        uiReceipt(verified: true),
        [],
      );

      expect(result.state, UiActionResultState.contradicted);
    });

    test('input readback requires exact receipt and screen text matches', () {
      final pre = buildUiGraph(
        uiObservation(
          rawNodes: [uiNode(nodeId: 'input', role: 'EditText', editable: true)],
        ),
      );
      final post = uiObservation(
        id: 'o2',
        rawNodes: [
          uiNode(
            nodeId: 'input',
            role: 'EditText',
            editable: true,
            text: 'Dart',
          ),
        ],
      );
      final expected = jsonEncode({
        'kind': 'input_readback',
        'target': 'c01',
        'text': 'Dart',
      });

      final verified = verify(
        expected,
        pre,
        post,
        uiReceipt(observedText: 'Dart'),
        [],
      );
      expect(verified.state, UiActionResultState.verified);

      final contradicted = verify(
        expected,
        pre,
        post,
        uiReceipt(observedText: 'Dart '),
        [],
      );
      expect(contradicted.state, UiActionResultState.contradicted);

      final unverified = verify(expected, pre, post, uiReceipt(), []);
      expect(unverified.state, UiActionResultState.unverified);
    });

    test(
      'acceptance criteria can make a result done-eligible but never done',
      () {
        final pre = buildUiGraph(
          uiObservation(
            rawNodes: [uiNode(nodeId: 'text', text: 'Dart')],
          ),
        );
        final post = uiObservation(
          id: 'o2',
          rawNodes: [
            uiNode(nodeId: 'text', text: 'Dart documentation results'),
          ],
        );
        final result = verify('screen_changed', pre, post, uiReceipt(), [
          'screen_changed',
          'text_anchor_contains:Dart',
        ]);

        expect(result.state, UiActionResultState.unverified);
        expect(result.evidence['acceptance_satisfied'], isTrue);
        expect(result.doneEligible, isTrue);
        expect(result.state, isNot(UiActionResultState.verified));
      },
    );

    test('unknown acceptance contracts fail closed', () {
      final pre = buildUiGraph(
        uiObservation(
          rawNodes: [uiNode(nodeId: 'text', text: 'before')],
        ),
      );
      final post = uiObservation(
        id: 'o2',
        rawNodes: [uiNode(nodeId: 'text', text: 'after')],
      );
      final result = verify('screen_changed', pre, post, uiReceipt(), [
        'future_criterion:unknown',
      ]);

      expect(result.state, UiActionResultState.unknown);
      expect(result.doneEligible, isFalse);
    });

    test('missing post-observation remains unknown when dispatch may have occurred', () {
      final pre = buildUiGraph(
        uiObservation(rawNodes: [uiNode(nodeId: 'button', clickable: true)]),
      );
      final result = verify(
        'screen_changed',
        pre,
        null,
        uiReceipt(dispatchMayHaveOccurred: true),
        [],
      );

      expect(result.state, UiActionResultState.unknown);
      expect(result.evidence['pending_effect'], isTrue);
      expect(result.doneEligible, isFalse);
    });

    test('a confirmed pre-dispatch rejection is contradicted', () {
      final pre = buildUiGraph(
        uiObservation(rawNodes: [uiNode(nodeId: 'button', clickable: true)]),
      );
      final result = verify(
        'screen_changed',
        pre,
        null,
        uiReceipt(
          accepted: false,
          dispatchMayHaveOccurred: false,
          code: 'rejected',
        ),
        [],
      );

      expect(result.state, UiActionResultState.contradicted);
    });
  });
}
