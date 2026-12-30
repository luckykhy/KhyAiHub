import '../config/permission_mode.dart';

/// Pure rules for the `remoteApproval` permission mode.
///
/// `remoteApproval` moves the decision to the person holding the phone. A
/// remote-origin side-effecting action must be approved explicitly (the native
/// UiApprovalStore prompt), and approval expires by default; read-only tools
/// never need an approval prompt.
abstract final class RemoteApprovalPolicy {
  static const Set<String> readOnlyTools = <String>{
    'list_files',
    'read_file',
    'find_files',
    'grep_files',
    'device_info',
    'search_apps',
    'read_clipboard',
    'project_list',
    'project_list_files',
    'project_read_file',
    'project_list_snapshots',
    'project_snapshot',
  };

  static bool isSideEffectingTool(String toolName) {
    final name = toolName.trim();
    if (name.isEmpty) return true;
    return !readOnlyTools.contains(name);
  }

  static bool requiresApproval(
    PermissionMode mode, {
    required bool sideEffecting,
    bool remoteOrigin = false,
  }) {
    if (mode != PermissionMode.remoteApproval) return false;
    if (!sideEffecting) return false;
    return remoteOrigin || sideEffecting;
  }

  static bool isApprovedStatus(String? status) => status == 'approved';

  static bool isTerminalStatus(String? status) =>
      status == 'approved' ||
      status == 'denied' ||
      status == 'expired' ||
      status == 'consumed';
}
