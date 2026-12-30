import 'project_sync.dart';

/// Result of one sync attempt. Kept serializable for the link_bg RPC reply.
class ProjectSyncResult {
  const ProjectSyncResult({
    required this.status,
    required this.message,
    this.plan,
    this.base = const <String, String>{},
  });

  final String status; // synced | conflicts | failed
  final String message;
  final ProjectSyncPlan? plan;
  final Map<String, String> base;

  bool get ok => status == 'synced';
  bool get hasConflicts => status == 'conflicts';

  Map<String, dynamic> toJson() => <String, dynamic>{
    'ok': ok,
    'status': status,
    'message': message,
    'pulled': plan?.pull ?? const <String>[],
    'pushed': plan?.push ?? const <String>[],
    'deletedLocal': plan?.deleteLocal ?? const <String>[],
    'deletedRemote': plan?.deleteRemote ?? const <String>[],
    'conflicts': (plan?.conflicts ?? const <ProjectSyncConflict>[])
        .map((c) => c.toJson())
        .toList(growable: false),
    'base': base,
  };
}

typedef SyncRequestPlan = Future<ProjectSyncPlan> Function(
  Map<String, String?> local,
  Map<String, String?> base,
);

/// Orchestrates the pure plan -> file transfer -> commit -> base update flow.
/// IO and transport are injected so tests can exercise failure/conflict paths
/// without a real device link.
class ProjectSyncExecutor {
  ProjectSyncExecutor({
    required this.localHashes,
    required this.readBase,
    required this.requestPlan,
    required this.pullFiles,
    required this.pushFiles,
    required this.deleteLocal,
    required this.commitRemote,
    required this.writeLocalBase,
  });

  final Future<Map<String, String>> Function() localHashes;
  final Future<Map<String, String?>> Function() readBase;
  final SyncRequestPlan requestPlan;
  final Future<void> Function(List<String> paths) pullFiles;
  final Future<void> Function(List<String> paths) pushFiles;
  final Future<void> Function(String path) deleteLocal;
  final Future<void> Function(
    Map<String, String> base,
    List<String> pushed,
    List<String> deleted,
  )
  commitRemote;
  final Future<void> Function(Map<String, String?> base) writeLocalBase;

  Future<ProjectSyncResult> run() async {
    try {
      final local = await localHashes();
      final base = await readBase();
      final plan = await requestPlan(
        local.map((key, value) => MapEntry(key, value)),
        base,
      );
      if (plan.conflicts.isNotEmpty) {
        return ProjectSyncResult(
          status: 'conflicts',
          message: '有 ${plan.conflicts.length} 个文件两边都改过，未写入任何一边',
          plan: plan,
        );
      }
      if (plan.pull.isNotEmpty) await pullFiles(plan.pull);
      if (plan.push.isNotEmpty) await pushFiles(plan.push);
      for (final path in plan.deleteLocal) {
        await deleteLocal(path);
      }
      final finalHashes = await localHashes();
      await commitRemote(finalHashes, plan.push, plan.deleteRemote);
      await writeLocalBase(
        finalHashes.map((key, value) => MapEntry(key, value)),
      );
      final changed =
          plan.pull.length +
          plan.push.length +
          plan.deleteLocal.length +
          plan.deleteRemote.length;
      return ProjectSyncResult(
        status: 'synced',
        message: changed == 0
            ? '已同步：没有文件变化'
            : '已同步：拉取 ${plan.pull.length}、推送 ${plan.push.length}、删除 ${plan.deleteLocal.length + plan.deleteRemote.length}',
        plan: plan,
        base: finalHashes,
      );
    } catch (e) {
      return ProjectSyncResult(
        status: 'failed',
        message: '同步失败：$e',
      );
    }
  }
}
