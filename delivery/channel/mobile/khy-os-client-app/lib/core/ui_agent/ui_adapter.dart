import 'ui_models.dart';

/// Device boundary. Implementations may use platform channels, but the core
/// graph/parser/policy/verifier layers never depend on this interface.
abstract class UiAdapter {
  const UiAdapter();

  Future<UiObservation> observe();

  Future<UiDispatchReceipt> execute(
    UiActionPlan plan,
    UiGraph graph,
    UiObservation observation,
  );
}
