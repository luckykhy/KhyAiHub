import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/projects/project_sync.dart';
import 'package:khy_os_client/core/projects/project_sync_executor.dart';

void main() {
  test('pull, push, delete and commit update bases in order', () async {
    final calls = <String>[];
    final fileHashes = <String, String>{'a.html': 'local-a', 'b.html': 'base-b'};
    ProjectSyncPlan plan = computeProjectSyncPlan(
      local: {'a.html': 'local-a', 'b.html': 'base-b', 'c.html': 'base-c'},
      remote: {'a.html': 'base-a', 'b.html': 'remote-b', 'c.html': 'base-c'},
      base: {'a.html': 'base-a', 'b.html': 'base-b', 'c.html': 'base-c'},
    );
    final committed = <String>[];
    final executor = ProjectSyncExecutor(
      localHashes: () async => Map<String, String>.from(fileHashes),
      readBase: () async => {'a.html': 'base-a', 'b.html': 'base-b', 'c.html': 'base-c'},
      requestPlan: (local, base) async {
        calls.add('plan');
        return computeProjectSyncPlan(
          local: local,
          remote: {'a.html': 'base-a', 'b.html': 'remote-b', 'c.html': 'base-c'},
          base: base,
        );
      },
      pullFiles: (paths) async {
        calls.add('pull:${paths.join(',')}');
        for (final path in paths) {
          fileHashes[path] = 'remote-b';
        }
      },
      pushFiles: (paths) async {
        calls.add('push:${paths.join(',')}');
      },
      deleteLocal: (path) async {
        calls.add('deleteLocal:$path');
        fileHashes.remove(path);
      },
      commitRemote: (base, pushed, deleted) async {
        calls.add('commit:${pushed.join(',')}:${deleted.join(',')}');
        committed.addAll(base.keys);
      },
      writeLocalBase: (base) async {
        calls.add('writeBase:${base.keys.join(',')}');
      },
    );
    final result = await executor.run();
    expect(result.status, 'synced');
    expect(calls.first, 'plan');
    expect(plan.pull, ['b.html']);
    expect(result.plan!.push, ['a.html']);
    expect(calls, contains('pull:b.html'));
    expect(calls, contains('push:a.html'));
    expect(committed, containsAll(['a.html', 'b.html']));
  });

  test('conflicts stop before any file operation or base update', () async {
    var touched = false;
    final executor = ProjectSyncExecutor(
      localHashes: () async => {'a.html': 'local'},
      readBase: () async => {'a.html': 'base'},
      requestPlan: (local, base) async => computeProjectSyncPlan(
        local: local,
        remote: {'a.html': 'remote'},
        base: base,
      ),
      pullFiles: (_) async => touched = true,
      pushFiles: (_) async => touched = true,
      deleteLocal: (_) async => touched = true,
      commitRemote: (_, __, ___) async => touched = true,
      writeLocalBase: (_) async => touched = true,
    );
    final result = await executor.run();
    expect(result.status, 'conflicts');
    expect(result.hasConflicts, isTrue);
    expect(result.plan!.conflicts.single.path, 'a.html');
    expect(touched, isFalse);
  });

  test('failure is reported and base is not written', () async {
    var wroteBase = false;
    final executor = ProjectSyncExecutor(
      localHashes: () async => {'a.html': 'local'},
      readBase: () async => {'a.html': 'base'},
      requestPlan: (local, base) async => computeProjectSyncPlan(
        local: local,
        remote: {'a.html': 'base'},
        base: base,
      ),
      pullFiles: (_) async {},
      pushFiles: (_) async => throw StateError('link down'),
      deleteLocal: (_) async {},
      commitRemote: (_, __, ___) async {},
      writeLocalBase: (_) async => wroteBase = true,
    );
    final result = await executor.run();
    expect(result.status, 'failed');
    expect(result.message, contains('link down'));
    expect(wroteBase, isFalse);
  });
}
