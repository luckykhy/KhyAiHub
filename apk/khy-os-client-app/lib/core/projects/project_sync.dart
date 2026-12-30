import 'project_contract.dart';

class ProjectSyncConflict {
  final String path;
  final String? local;
  final String? remote;
  final String? base;

  const ProjectSyncConflict({
    required this.path,
    this.local,
    this.remote,
    this.base,
  });

  Map<String, dynamic> toJson() => <String, dynamic>{
    'path': path,
    'local': local,
    'remote': remote,
    'base': base,
  };
}

class ProjectSyncPlan {
  final List<String> pull;
  final List<String> push;
  final List<String> deleteLocal;
  final List<String> deleteRemote;
  final List<ProjectSyncConflict> conflicts;
  final List<String> unchanged;

  const ProjectSyncPlan({
    required this.pull,
    required this.push,
    required this.deleteLocal,
    required this.deleteRemote,
    required this.conflicts,
    required this.unchanged,
  });

  bool get hasConflicts => conflicts.isNotEmpty;
  bool get isEmpty =>
      pull.isEmpty &&
      push.isEmpty &&
      deleteLocal.isEmpty &&
      deleteRemote.isEmpty;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'pull': pull,
    'push': push,
    'deleteLocal': deleteLocal,
    'deleteRemote': deleteRemote,
    'conflicts': conflicts.map((c) => c.toJson()).toList(growable: false),
    'unchanged': unchanged,
  };
}

String? _normalizeHash(String? value) {
  if (value == null || value.isEmpty) return null;
  return value;
}

Map<String, String?> _normalizeMap(Map<String, String?>? source) {
  final out = <String, String?>{};
  if (source == null) return out;
  for (final entry in source.entries) {
    if (ProjectContract.isExcludedFromSync(entry.key.replaceAll('\\', '/'))) {
      continue;
    }
    final rel = ProjectContract.normalizeRelative(entry.key);
    out[rel] = _normalizeHash(entry.value);
  }
  return out;
}

/// Three-way project sync plan. `base` is the hash map from the last
/// successful sync; a missing entry and an explicit null both mean "absent".
///
/// This function is pure and never writes: callers must apply the plan, and
/// any conflict must be resolved by the user instead of silently overwriting.
ProjectSyncPlan computeProjectSyncPlan({
  required Map<String, String?> local,
  required Map<String, String?> remote,
  Map<String, String?>? base,
}) {
  final l = _normalizeMap(local);
  final r = _normalizeMap(remote);
  final b = _normalizeMap(base);
  final paths = <String>{...l.keys, ...r.keys, ...b.keys}.toList()..sort();

  final pull = <String>[];
  final push = <String>[];
  final deleteLocal = <String>[];
  final deleteRemote = <String>[];
  final conflicts = <ProjectSyncConflict>[];
  final unchanged = <String>[];

  for (final path in paths) {
    final lh = l[path];
    final rh = r[path];
    final bh = b[path];
    if (lh == rh) {
      unchanged.add(path);
      continue;
    }
    if (lh == bh) {
      if (rh == null) {
        deleteLocal.add(path);
      } else {
        pull.add(path);
      }
      continue;
    }
    if (rh == bh) {
      if (lh == null) {
        deleteRemote.add(path);
      } else {
        push.add(path);
      }
      continue;
    }
    conflicts.add(
      ProjectSyncConflict(path: path, local: lh, remote: rh, base: bh),
    );
  }

  return ProjectSyncPlan(
    pull: pull,
    push: push,
    deleteLocal: deleteLocal,
    deleteRemote: deleteRemote,
    conflicts: conflicts,
    unchanged: unchanged,
  );
}
