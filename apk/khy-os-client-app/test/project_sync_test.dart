import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/projects/project_sync.dart';

void main() {
  group('computeProjectSyncPlan', () {
    test('unchanged files are no-ops', () {
      final plan = computeProjectSyncPlan(
        local: {'a.html': 'h1'},
        remote: {'a.html': 'h1'},
        base: {'a.html': 'h1'},
      );
      expect(plan.isEmpty, isTrue);
      expect(plan.hasConflicts, isFalse);
      expect(plan.unchanged, ['a.html']);
    });

    test('local-only change pushes, remote-only change pulls', () {
      final plan = computeProjectSyncPlan(
        local: {'a.html': 'h2', 'b.html': 'b1'},
        remote: {'a.html': 'h1', 'b.html': 'b2'},
        base: {'a.html': 'h1', 'b.html': 'b1'},
      );
      expect(plan.push, ['a.html']);
      expect(plan.pull, ['b.html']);
      expect(plan.conflicts, isEmpty);
      expect(plan.deleteLocal, isEmpty);
      expect(plan.deleteRemote, isEmpty);
    });

    test('same change on both sides is unchanged', () {
      final plan = computeProjectSyncPlan(
        local: {'a.html': 'h2'},
        remote: {'a.html': 'h2'},
        base: {'a.html': 'h1'},
      );
      expect(plan.isEmpty, isTrue);
      expect(plan.hasConflicts, isFalse);
    });

    test('both sides changing differently is a conflict and never overwrites', () {
      final plan = computeProjectSyncPlan(
        local: {'a.html': 'local'},
        remote: {'a.html': 'remote'},
        base: {'a.html': 'base'},
      );
      expect(plan.conflicts.single.path, 'a.html');
      expect(plan.conflicts.single.local, 'local');
      expect(plan.conflicts.single.remote, 'remote');
      expect(plan.push, isEmpty);
      expect(plan.pull, isEmpty);
    });

    test('base missing and both sides add differently conflicts', () {
      final plan = computeProjectSyncPlan(
        local: {'a.html': 'l'},
        remote: {'a.html': 'r'},
        base: const {},
      );
      expect(plan.conflicts.single.path, 'a.html');
    });

    test('deletions propagate when the other side is unchanged', () {
      final plan = computeProjectSyncPlan(
        local: {'b.html': 'h1'},
        remote: {'a.html': 'h1', 'b.html': 'h1'},
        base: {'a.html': 'h1', 'b.html': 'h1'},
      );
      expect(plan.deleteRemote, ['a.html']);
      expect(plan.unchanged, ['b.html']);
      expect(plan.conflicts, isEmpty);

      final plan2 = computeProjectSyncPlan(
        local: {'a.html': 'h1'},
        remote: {},
        base: {'a.html': 'h1'},
      );
      expect(plan2.deleteLocal, ['a.html']);
      expect(plan2.conflicts, isEmpty);
    });

    test('excluded paths are filtered before diffing', () {
      final plan = computeProjectSyncPlan(
        local: {'index.html': 'h1', 'node_modules/x.js': 'l', '.env': 'secret'},
        remote: {'index.html': 'h1', 'node_modules/x.js': 'r', '.env': 'other'},
        base: {'index.html': 'h1', '.env': 'old'},
      );
      expect(plan.isEmpty, isTrue);
      expect(plan.hasConflicts, isFalse);
      expect(plan.unchanged, ['index.html']);
    });

    test('invalid path throws instead of being silently dropped', () {
      expect(
        () => computeProjectSyncPlan(
          local: {'../escape': 'x'},
          remote: const {},
        ),
        throwsA(isA<Exception>()),
      );
    });
  });
}
