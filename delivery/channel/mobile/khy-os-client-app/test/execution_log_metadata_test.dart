import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/agent/execution_log.dart';

void main() {
  test('ExecutionStep metadata accepts completion evidence', () {
    final step = ExecutionStep(
      index: 1,
      toolName: 'amoo_native_artifacts',
      args: const {},
    );
    expect(
      () => step.complete('ok', extra: const {'verified': true}),
      returnsNormally,
    );
    expect(step.metadata['verified'], isTrue);
  });
}
