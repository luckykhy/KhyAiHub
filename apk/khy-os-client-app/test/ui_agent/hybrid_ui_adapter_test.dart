import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/ui_agent/accessibility_ui_adapter.dart';
import 'package:khy_os_client/core/ui_agent/hybrid_ui_adapter.dart';
import 'package:khy_os_client/core/ui_agent/ui_models.dart';
import 'package:khy_os_client/core/ui_agent/vision_ui_adapter.dart';

import 'test_support.dart';

class _FakeAccessibility extends AccessibilityUiAdapter {
  _FakeAccessibility(this.observation);

  final UiObservation observation;
  int executeCalls = 0;

  @override
  Future<UiObservation> observe() async => observation;

  @override
  Future<UiDispatchReceipt> execute(
    UiActionPlan plan,
    UiGraph graph,
    UiObservation current,
  ) async {
    executeCalls++;
    return const UiDispatchReceipt(
      accepted: true,
      verified: true,
      dispatchMayHaveOccurred: false,
      code: 'accessibility',
    );
  }
}

class _FakeVision extends VisionUiAdapter {
  _FakeVision(this.observation);

  final UiObservation observation;
  int observeCalls = 0;
  int executeCalls = 0;

  @override
  Future<UiObservation> observe() async {
    observeCalls++;
    return observation;
  }

  @override
  Future<UiDispatchReceipt> execute(
    UiActionPlan plan,
    UiGraph graph,
    UiObservation current,
  ) async {
    executeCalls++;
    return const UiDispatchReceipt(
      accepted: true,
      verified: false,
      dispatchMayHaveOccurred: false,
      code: 'vision',
    );
  }
}

void main() {
  test('healthy accessibility tree does not invoke vision', () async {
    final accessibilityObservation = uiObservation(
      rawNodes: [
        uiNode(nodeId: 'n1', role: 'Button', label: '继续', clickable: true),
      ],
    );
    final accessibility = _FakeAccessibility(accessibilityObservation);
    final vision = _FakeVision(uiObservation(source: 'vision'));

    final result = await HybridUiAdapter(
      accessibility: accessibility,
      vision: vision,
    ).observe();

    expect(result.source, 'accessibility');
    expect(vision.observeCalls, 0);
  });

  test('empty accessibility graph falls back to screenshot observation', () async {
    final accessibility = _FakeAccessibility(uiObservation());
    final visionObservation = uiObservation(source: 'vision');
    final vision = _FakeVision(visionObservation);

    final result = await HybridUiAdapter(
      accessibility: accessibility,
      vision: vision,
    ).observe();

    expect(identical(result, visionObservation), isTrue);
    expect(vision.observeCalls, 1);
  });

  test('WebView node triggers vision even when tree has candidates', () async {
    final accessibility = _FakeAccessibility(uiObservation(
      rawNodes: [
        uiNode(
          nodeId: 'web',
          role: 'WebView',
          label: '页面',
          clickable: true,
        ),
      ],
    ));
    final vision = _FakeVision(uiObservation(source: 'vision'));

    final result = await HybridUiAdapter(
      accessibility: accessibility,
      vision: vision,
    ).observe();

    expect(result.source, 'vision');
    expect(vision.observeCalls, 1);
  });

  test('vision observation routes vision_tap and rejects node click', () async {
    final accessibility = _FakeAccessibility(uiObservation());
    final visionObservation = uiObservation(source: 'vision');
    final vision = _FakeVision(visionObservation);
    final adapter = HybridUiAdapter(accessibility: accessibility, vision: vision);

    final visionReceipt = await adapter.execute(
      uiAction(observationId: visionObservation.id, kind: UiActionKind.visionTap),
      _graphFor(visionObservation),
      visionObservation,
    );
    final clickReceipt = await adapter.execute(
      uiAction(observationId: visionObservation.id, kind: UiActionKind.click),
      _graphFor(visionObservation),
      visionObservation,
    );

    expect(visionReceipt.code, 'vision');
    expect(vision.executeCalls, 1);
    expect(clickReceipt.code, 'unsupported_action');
    expect(clickReceipt.dispatchMayHaveOccurred, isFalse);
    expect(accessibility.executeCalls, 0);
  });
}

UiGraph _graphFor(UiObservation observation) => UiGraph(
  observation: observation,
  candidates: [
    UiCandidate(
      id: 'c01',
      role: 'button',
      label: '继续',
      bounds: const UiRect(0, 0, 100, 100),
      capabilities: const {UiCapability.click, UiCapability.visionTap},
      source: observation.source,
      nodeId: 'n1',
      fingerprint: 'fingerprint',
    ),
  ],
);
