import 'project_sync.dart';
import '../services/device_link_protocol.dart';

/// Frame helpers for the `dev:project.sync.*` control frames (ADR-0006).
///
/// File bytes stay on the existing `file:*` transfer frames; these frames only
/// carry manifests/plans so both sides can agree on what to transfer.
class ProjectSyncProtocol {
  ProjectSyncProtocol._();

  static Map<String, dynamic> buildRequestFrame({
    required String projectId,
    required Map<String, String?> local,
    Map<String, String?>? base,
    required String msgId,
  }) {
    return <String, dynamic>{
      'type': DeviceLinkFrames.devProjectSyncRequest,
      'protocol': DeviceLinkProtocol.protocolVersion,
      'project_id': projectId,
      'local': local,
      'base': ?base,
      'msg_id': msgId,
    };
  }

  static ProjectSyncPlan parsePlanFrame(Map<String, dynamic> frame) {
    if (frame['type'] != DeviceLinkFrames.devProjectSyncPlan) {
      throw FormatException('不是同步计划帧：${frame['type']}');
    }
    final raw = frame['plan'];
    if (raw is! Map) {
      throw const FormatException('同步计划缺少 plan 对象');
    }
    List<String> strList(Object? v) {
      if (v is! List) return const <String>[];
      return v.map((e) => '$e').toList(growable: false);
    }

    final conflicts = <ProjectSyncConflict>[];
    final rawConflicts = raw['conflicts'];
    if (rawConflicts is List) {
      for (final item in rawConflicts) {
        if (item is! Map) continue;
        conflicts.add(
          ProjectSyncConflict(
            path: '${item['path'] ?? ''}',
            local: item['local']?.toString(),
            remote: item['remote']?.toString(),
            base: item['base']?.toString(),
          ),
        );
      }
    }
    return ProjectSyncPlan(
      pull: strList(raw['pull']),
      push: strList(raw['push']),
      deleteLocal: strList(raw['deleteLocal']),
      deleteRemote: strList(raw['deleteRemote']),
      conflicts: conflicts,
      unchanged: strList(raw['unchanged']),
    );
  }
}
