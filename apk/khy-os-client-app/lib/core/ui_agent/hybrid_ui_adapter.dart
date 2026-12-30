import 'accessibility_ui_adapter.dart';
import 'ui_adapter.dart';
import 'ui_graph_builder.dart';
import 'ui_models.dart';
import 'vision_ui_adapter.dart';

/// Accessibility-first observation with a screenshot fallback for visual-only UI.
///
/// The fallback is deliberately conservative: a healthy tree with actionable
/// candidates never invokes the vision model. WebView/Canvas, truncated trees and
/// empty candidate sets do, because coordinate guessing is less safe than an
/// explicit screenshot-bound candidate.
class HybridUiAdapter extends UiAdapter {
  final AccessibilityUiAdapter accessibility;
  final VisionUiAdapter vision;

  HybridUiAdapter({
    required this.accessibility,
    required this.vision,
  });

  @override
  Future<UiObservation> observe() async {
    final observation = await accessibility.observe();
    final graph = buildUiGraph(observation);
    if (!_needsVision(observation, graph)) return observation;
    return vision.observe();
  }

  @override
  Future<UiDispatchReceipt> execute(
    UiActionPlan plan,
    UiGraph graph,
    UiObservation observation,
  ) {
    if (observation.source == 'vision') {
      if (plan.kind != UiActionKind.visionTap &&
          plan.kind != UiActionKind.launchApp &&
          plan.kind != UiActionKind.wait) {
        return Future.value(const UiDispatchReceipt(
          accepted: false,
          verified: false,
          dispatchMayHaveOccurred: false,
          code: 'unsupported_action',
          message: '视觉观察只执行 vision_tap、launch_app 或 wait',
        ));
      }
      if (plan.kind == UiActionKind.visionTap) return vision.execute(plan, graph, observation);
    }
    return accessibility.execute(plan, graph, observation);
  }

  bool _needsVision(UiObservation observation, UiGraph graph) {
    if (graph.truncated || graph.candidates.isEmpty) return true;
    return _containsVisualOnlyNode(observation.rawNodes);
  }

  bool _containsVisualOnlyNode(List<Map<String, Object?>> nodes) {
    for (final node in nodes) {
      final role = (node['role'] ?? node['className'] ?? node['class'] ?? '')
          .toString()
          .toLowerCase();
      if (role.contains('webview') || role.contains('canvas')) return true;
      final children = node['children'];
      if (children is List) {
        for (final child in children) {
          if (child is Map &&
              _containsVisualOnlyNode([
                <String, Object?>{
                  for (final entry in child.entries)
                    if (entry.key is String) entry.key as String: entry.value,
                },
              ])) {
            return true;
          }
        }
      }
    }
    return false;
  }
}
