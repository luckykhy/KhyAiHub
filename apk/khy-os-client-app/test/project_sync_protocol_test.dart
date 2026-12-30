import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/projects/project_sync_protocol.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';

void main() {
  test('builds a dev:project.sync.request frame', () {
    final frame = ProjectSyncProtocol.buildRequestFrame(
      projectId: 'p1',
      local: {'index.html': 'h1'},
      base: {'index.html': null},
      msgId: 'm1',
    );
    expect(frame['type'], DeviceLinkFrames.devProjectSyncRequest);
    expect(frame['project_id'], 'p1');
    expect(frame['msg_id'], 'm1');
    expect(frame['local'], {'index.html': 'h1'});
    expect(frame['base'], {'index.html': null});
    expect(DeviceLinkFrames.all, contains(DeviceLinkFrames.devProjectSyncRequest));
    expect(DeviceLinkFrames.all, contains(DeviceLinkFrames.devBuildRequest));
  });

  test('parses a dev:project.sync.plan frame', () {
    final plan = ProjectSyncProtocol.parsePlanFrame({
      'type': DeviceLinkFrames.devProjectSyncPlan,
      'plan': {
        'pull': ['a.html'],
        'push': ['b.html'],
        'deleteLocal': <String>[],
        'deleteRemote': ['c.html'],
        'unchanged': ['d.html'],
        'conflicts': [
          {
            'path': 'e.html',
            'local': 'l',
            'remote': 'r',
            'base': 'b',
          },
        ],
      },
    });
    expect(plan.pull, ['a.html']);
    expect(plan.push, ['b.html']);
    expect(plan.deleteRemote, ['c.html']);
    expect(plan.conflicts.single.path, 'e.html');
    expect(plan.hasConflicts, isTrue);
  });

  test('rejects frames with the wrong type', () {
    expect(
      () => ProjectSyncProtocol.parsePlanFrame({'type': 'other'}),
      throwsA(isA<FormatException>()),
    );
  });
}
