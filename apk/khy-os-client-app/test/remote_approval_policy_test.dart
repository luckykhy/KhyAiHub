import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/config/permission_mode.dart';
import 'package:khy_os_client/core/security/remote_approval_policy.dart';

void main() {
  test('classifies read-only and side-effecting tools', () {
    expect(RemoteApprovalPolicy.isSideEffectingTool('read_file'), isFalse);
    expect(RemoteApprovalPolicy.isSideEffectingTool('project_read_file'), isFalse);
    expect(RemoteApprovalPolicy.isSideEffectingTool('project_snapshot'), isFalse);
    expect(RemoteApprovalPolicy.isSideEffectingTool('write_file'), isTrue);
    expect(RemoteApprovalPolicy.isSideEffectingTool('exec_shell'), isTrue);
    expect(RemoteApprovalPolicy.isSideEffectingTool('project_apply_edits'), isTrue);
    expect(RemoteApprovalPolicy.isSideEffectingTool(''), isTrue);
  });

  test('only remoteApproval forces approval for side-effecting actions', () {
    for (final mode in <PermissionMode>[
      PermissionMode.prompt,
      PermissionMode.auto,
      PermissionMode.bypass,
    ]) {
      expect(
        RemoteApprovalPolicy.requiresApproval(
          mode,
          sideEffecting: true,
          remoteOrigin: true,
        ),
        isFalse,
      );
    }
    expect(
      RemoteApprovalPolicy.requiresApproval(
        PermissionMode.remoteApproval,
        sideEffecting: true,
        remoteOrigin: true,
      ),
      isTrue,
    );
    expect(
      RemoteApprovalPolicy.requiresApproval(
        PermissionMode.remoteApproval,
        sideEffecting: false,
        remoteOrigin: true,
      ),
      isFalse,
    );
  });

  test('only approved is accepted; denied/expired/consumed are terminal failures', () {
    expect(RemoteApprovalPolicy.isApprovedStatus('approved'), isTrue);
    expect(RemoteApprovalPolicy.isApprovedStatus('pending'), isFalse);
    expect(RemoteApprovalPolicy.isApprovedStatus(null), isFalse);
    expect(RemoteApprovalPolicy.isTerminalStatus('denied'), isTrue);
    expect(RemoteApprovalPolicy.isTerminalStatus('expired'), isTrue);
    expect(RemoteApprovalPolicy.isTerminalStatus('consumed'), isTrue);
    expect(RemoteApprovalPolicy.isTerminalStatus('pending'), isFalse);
  });
}
