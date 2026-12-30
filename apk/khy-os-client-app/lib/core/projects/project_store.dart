import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:uuid/uuid.dart';

import '../vfs/vfs_archive.dart';
import '../workspace/workspace_paths.dart';
import 'project_contract.dart';

class ProjectInfo {
  final String id;
  final String name;
  final String kind;
  final String entry;
  final String template;
  final int createdAt;
  final int updatedAt;
  final String rootPath;

  const ProjectInfo({
    required this.id,
    required this.name,
    required this.kind,
    required this.entry,
    required this.template,
    required this.createdAt,
    required this.updatedAt,
    required this.rootPath,
  });

  Map<String, dynamic> toManifest() => <String, dynamic>{
    'id': id,
    'name': name,
    'kind': kind,
    'entry': entry,
    'template': template,
    'createdAt': createdAt,
    'updatedAt': updatedAt,
  };

  factory ProjectInfo.fromManifest(
    Map<String, dynamic> raw,
    String rootPath,
  ) {
    return ProjectInfo(
      id: '${raw['id'] ?? ''}',
      name: '${raw['name'] ?? ''}',
      kind: '${raw['kind'] ?? 'web'}',
      entry: '${raw['entry'] ?? 'index.html'}',
      template: '${raw['template'] ?? 'blank'}',
      createdAt: (raw['createdAt'] as num?)?.toInt() ?? 0,
      updatedAt: (raw['updatedAt'] as num?)?.toInt() ?? 0,
      rootPath: rootPath,
    );
  }

  ProjectInfo copyWith({int? updatedAt}) => ProjectInfo(
    id: id,
    name: name,
    kind: kind,
    entry: entry,
    template: template,
    createdAt: createdAt,
    updatedAt: updatedAt ?? this.updatedAt,
    rootPath: rootPath,
  );
}

class ProjectFileEntry {
  final String path;
  final int size;
  final int modifiedMs;

  const ProjectFileEntry({
    required this.path,
    required this.size,
    required this.modifiedMs,
  });
}

class ProjectSnapshot {
  final String id;
  final int createdAt;
  final String reason;
  final Map<String, String> hashes;

  const ProjectSnapshot({
    required this.id,
    required this.createdAt,
    required this.reason,
    required this.hashes,
  });

  factory ProjectSnapshot.fromManifest(Map<String, dynamic> raw) {
    final rawHashes = raw['hashes'];
    final hashes = <String, String>{};
    if (rawHashes is Map) {
      rawHashes.forEach((key, value) {
        if (value is String) hashes['$key'] = value;
      });
    }
    return ProjectSnapshot(
      id: '${raw['id'] ?? ''}',
      createdAt: (raw['createdAt'] as num?)?.toInt() ?? 0,
      reason: '${raw['reason'] ?? ''}',
      hashes: hashes,
    );
  }
}

class ProjectReadResult {
  final String content;
  final String sha256;
  final int size;
  final bool truncated;

  const ProjectReadResult({
    required this.content,
    required this.sha256,
    required this.size,
    required this.truncated,
  });
}

class ProjectApplyResult {
  final List<String> changed;
  final String? snapshotId;
  final String summary;

  const ProjectApplyResult({
    required this.changed,
    required this.snapshotId,
    required this.summary,
  });

  bool get ok => true;
}

abstract class ProjectArchiveExporter {
  Future<String> create({
    required String targetPath,
    required List<String> sourcePaths,
  });
}

class VfsProjectArchiveExporter implements ProjectArchiveExporter {
  const VfsProjectArchiveExporter();

  @override
  Future<String> create({
    required String targetPath,
    required List<String> sourcePaths,
  }) {
    return VfsArchive.create(targetPath, sourcePaths, format: 'zip');
  }
}

/// Local-first project store. Source files live in a user-visible workspace;
/// metadata and snapshots live in app-private state so sync/export cannot
/// accidentally copy rollback history or credentials.
class ProjectStore {
  ProjectStore({
    required this.projectsRoot,
    required this.stateRoot,
    DateTime Function()? clock,
    String Function()? idGenerator,
    ProjectArchiveExporter? exporter,
  }) : _clock = clock ?? DateTime.now,
       _idGenerator = idGenerator ?? _defaultId,
       _exporter = exporter ?? const VfsProjectArchiveExporter();

  final Directory projectsRoot;
  final Directory stateRoot;
  final DateTime Function() _clock;
  final String Function() _idGenerator;
  final ProjectArchiveExporter _exporter;

  static ProjectStore? _default;
  static final _uuid = Uuid();
  final Map<String, Future<void>> _locks = <String, Future<void>>{};

  static String _defaultId() => _uuid.v4().replaceAll('-', '').substring(0, 12);

  static Future<ProjectStore> defaultStore() async {
    if (_default != null) return _default!;
    final docs = await getApplicationDocumentsDirectory();
    final store = ProjectStore(
      projectsRoot: Directory(p.join(WorkspaceLayout.defaultRoot, 'projects')),
      stateRoot: Directory(p.join(docs.path, 'khy-studio')),
    );
    _default = store;
    return store;
  }

  static void resetDefaultForTest() {
    _default = null;
  }

  int _now() => _clock().millisecondsSinceEpoch;

  Future<T> _locked<T>(String projectId, Future<T> Function() action) async {
    final previous = _locks[projectId];
    final completer = Completer<void>();
    _locks[projectId] = completer.future;
    if (previous != null) await previous;
    try {
      return await action();
    } finally {
      completer.complete();
      if (identical(_locks[projectId], completer.future)) {
        _locks.remove(projectId);
      }
    }
  }

  Future<void> _ensureRoots() async {
    if (!projectsRoot.existsSync()) {
      await projectsRoot.create(recursive: true);
    }
    if (!stateRoot.existsSync()) {
      await stateRoot.create(recursive: true);
    }
  }

  Directory _projectDir(String id) {
    if (!ProjectContract.isSafeProjectId(id)) {
      throw const ProjectException('invalid_project_id', '项目标识不合法');
    }
    final rootAbs = p.normalize(projectsRoot.absolute.path);
    final dir = p.normalize(p.join(rootAbs, id));
    if (!p.isWithin(rootAbs, dir)) {
      throw const ProjectException('invalid_project_id', '项目路径越界');
    }
    final type = FileSystemEntity.typeSync(dir, followLinks: false);
    if (type == FileSystemEntityType.link) {
      throw const ProjectException('invalid_project_id', '项目目录不能是符号链接');
    }
    return Directory(dir);
  }

  Directory _stateDir(String id) {
    if (!ProjectContract.isSafeProjectId(id)) {
      throw const ProjectException('invalid_project_id', '项目标识不合法');
    }
    final rootAbs = p.normalize(stateRoot.absolute.path);
    final dir = p.normalize(p.join(rootAbs, id));
    if (!p.isWithin(rootAbs, dir)) {
      throw const ProjectException('invalid_project_id', '状态路径越界');
    }
    return Directory(dir);
  }

  File _manifestFile(Directory projectDir) =>
      File(p.join(projectDir.path, ProjectContract.manifestName));

  Future<Map<String, dynamic>> _readManifestRaw(Directory projectDir) async {
    final file = _manifestFile(projectDir);
    if (!file.existsSync()) {
      throw const ProjectException('project_missing', '项目元数据不存在');
    }
    final decoded = jsonDecode(await file.readAsString());
    if (decoded is! Map) {
      throw const ProjectException('project_corrupt', '项目元数据格式无效');
    }
    return Map<String, dynamic>.from(decoded);
  }

  Future<void> _writeManifest(ProjectInfo info) async {
    final dir = Directory(info.rootPath);
    if (!dir.existsSync()) await dir.create(recursive: true);
    final target = _manifestFile(dir);
    final tmp = File('${target.path}.tmp.${_now()}');
    await tmp.writeAsString(
      const JsonEncoder.withIndent('  ').convert(info.toManifest()),
    );
    if (target.existsSync()) target.deleteSync();
    await tmp.rename(target.path);
  }

  Future<ProjectInfo> _loadProject(Directory dir, String id) async {
    final raw = await _readManifestRaw(dir);
    final info = ProjectInfo.fromManifest(raw, dir.path);
    if (info.id != id) {
      throw const ProjectException('project_corrupt', '项目标识与目录不一致');
    }
    return info;
  }

  Future<List<ProjectInfo>> listProjects() async {
    if (!projectsRoot.existsSync()) return const <ProjectInfo>[];
    final out = <ProjectInfo>[];
    for (final entity in projectsRoot.listSync(followLinks: false)) {
      if (entity is! Directory) continue;
      final name = p.basename(entity.path);
      if (!ProjectContract.isSafeProjectId(name)) continue;
      try {
        out.add(await _loadProject(entity, name));
      } catch (_) {
        // A half-created or manually edited folder is not a project; skip it
        // instead of breaking the project list.
      }
    }
    out.sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
    return out;
  }

  Future<ProjectInfo?> getProject(String id) async {
    final dir = _projectDir(id);
    if (!_manifestFile(dir).existsSync()) return null;
    try {
      return await _loadProject(dir, id);
    } catch (_) {
      return null;
    }
  }

  Future<ProjectInfo> requireProject(String id) async {
    final info = await getProject(id);
    if (info == null) {
      throw const ProjectException('project_missing', '项目不存在');
    }
    return info;
  }

  Future<ProjectInfo> createProject({
    required String name,
    String template = 'blank',
    String? id,
  }) async {
    final trimmed = name.trim();
    if (trimmed.isEmpty) {
      throw const ProjectException('invalid_name', '项目名称不能为空');
    }
    if (trimmed.length > 80) {
      throw const ProjectException('invalid_name', '项目名称过长（最多 80 字符）');
    }
    final projectId = id ?? _idGenerator();
    if (!ProjectContract.isSafeProjectId(projectId)) {
      throw const ProjectException('invalid_project_id', '项目标识不合法');
    }
    final dir = _projectDir(projectId);
    if (dir.existsSync()) {
      throw const ProjectException('project_exists', '项目已存在');
    }
    await _ensureRoots();
    await dir.create(recursive: true);
    final now = _now();
    final info = ProjectInfo(
      id: projectId,
      name: trimmed,
      kind: 'web',
      entry: 'index.html',
      template: template,
      createdAt: now,
      updatedAt: now,
      rootPath: dir.path,
    );
    final html = template == 'blank'
        ? _blankHtml(trimmed)
        : _blankHtml(trimmed);
    final entryFile = File(p.join(dir.path, info.entry));
    await entryFile.writeAsString(html);
    await _writeManifest(info);
    return info;
  }

  String _blankHtml(String title) {
    final escaped = const HtmlEscape().convert(title);
    return '<!doctype html>\n'
        '<html lang="zh-CN">\n'
        '<head>\n'
        '  <meta charset="utf-8">\n'
        '  <meta name="viewport" content="width=device-width, initial-scale=1">\n'
        '  <title>$escaped</title>\n'
        '  <style>body{font-family:system-ui,sans-serif;margin:24px;line-height:1.6}</style>\n'
        '</head>\n'
        '<body>\n'
        '  <h1>$escaped</h1>\n'
        '  <p>由 Khy Mobile Studio 创建。让 AI 修改这个文件，然后预览。</p>\n'
        '</body>\n'
        '</html>\n';
  }

  Future<void> deleteProject(String id) async {
    final dir = _projectDir(id);
    if (dir.existsSync()) {
      await dir.delete(recursive: true);
    }
    final state = _stateDir(id);
    if (state.existsSync()) {
      await state.delete(recursive: true);
    }
  }

  Future<void> _touch(ProjectInfo info) async {
    await _writeManifest(info.copyWith(updatedAt: _now()));
  }

  List<FileSystemEntity> _listAllFiles(Directory rootDir, {bool includeExcluded = false}) {
    final out = <FileSystemEntity>[];
    if (!rootDir.existsSync()) return out;
    void walk(Directory dir, int depth) {
      if (depth > 12 || out.length >= 2000) return;
      for (final entity in dir.listSync(followLinks: false)) {
        final name = p.basename(entity.path);
        if (entity is Directory) {
          if (!includeExcluded && ProjectContract.isExcludedDir(name)) continue;
          walk(entity, depth + 1);
        } else if (entity is File) {
          if (!includeExcluded && name == ProjectContract.manifestName) continue;
          out.add(entity);
        }
      }
    }
    walk(rootDir, 0);
    return out;
  }

  Future<List<ProjectFileEntry>> listFiles(String id) async {
    final info = await requireProject(id);
    final root = Directory(info.rootPath);
    final entries = <ProjectFileEntry>[];
    for (final entity in _listAllFiles(root)) {
      if (entity is! File) continue;
      final rel = p.relative(entity.path, from: root.path).replaceAll('\\', '/');
      final stat = entity.statSync();
      entries.add(
        ProjectFileEntry(
          path: rel,
          size: stat.size,
          modifiedMs: stat.modified.millisecondsSinceEpoch,
        ),
      );
    }
    entries.sort((a, b) => a.path.compareTo(b.path));
    return entries;
  }

  Future<File> _resolve(ProjectInfo info, String rel, {bool forWrite = false}) {
    return Future.value(
      ProjectContract.resolveFile(
        Directory(info.rootPath),
        rel,
        forWrite: forWrite,
      ),
    );
  }

  Future<String?> _fileSha256(File file) async {
    if (!file.existsSync()) return null;
    return ProjectContract.sha256Bytes(await file.readAsBytes());
  }

  Future<ProjectReadResult> readTextFile(String id, String rawPath) async {
    final info = await requireProject(id);
    final file = await _resolve(info, rawPath);
    if (!file.existsSync()) {
      throw const ProjectException('file_missing', '文件不存在');
    }
    final bytes = await file.readAsBytes();
    final truncated = bytes.length > ProjectContract.maxReadBytes;
    final visible = truncated
        ? bytes.sublist(0, ProjectContract.maxReadBytes)
        : bytes;
    return ProjectReadResult(
      content: utf8.decode(visible, allowMalformed: true),
      sha256: ProjectContract.sha256Bytes(bytes),
      size: bytes.length,
      truncated: truncated,
    );
  }

  Future<String> _writeAtomic(File target, String content) async {
    final parent = target.parent;
    if (!parent.existsSync()) await parent.create(recursive: true);
    final tmp = File('${target.path}.tmp.${_now()}.${_idGenerator()}');
    await tmp.writeAsString(content);
    if (target.existsSync()) target.deleteSync();
    await tmp.rename(target.path);
    return ProjectContract.sha256Text(content);
  }

  Future<String> writeTextFile(
    String id,
    String rawPath,
    String content, {
    String? expectedSha256,
  }) async {
    final info = await requireProject(id);
    final rel = ProjectContract.normalizeRelative(rawPath);
    if (!ProjectContract.isAllowedTextFile(rel)) {
      throw ProjectException('invalid_path', '不支持写入该类型文件：$rel');
    }
    return _locked(id, () async {
      final file = await _resolve(info, rel, forWrite: true);
      if (expectedSha256 != null) {
        final current = await _fileSha256(file);
        if (current != expectedSha256) {
          throw const ProjectException(
            'baseline_mismatch',
            '文件在读取后被修改：请重新读取后再写',
          );
        }
      }
      final hash = await _writeAtomic(file, content);
      await _touch(info);
      return hash;
    });
  }

  Future<String> editTextFile(
    String id,
    String rawPath,
    String oldText,
    String newText, {
    bool replaceAll = false,
    String? expectedSha256,
  }) async {
    if (oldText.isEmpty) {
      throw const ProjectException('invalid_edit', 'oldText 不能为空');
    }
    final read = await readTextFile(id, rawPath);
    if (read.truncated) {
      throw const ProjectException('file_too_large', '文件过大，无法安全编辑');
    }
    if (!read.content.contains(oldText)) {
      throw const ProjectException('edit_not_found', '未找到要替换的原文');
    }
    final next = replaceAll
        ? read.content.replaceAll(oldText, newText)
        : read.content.replaceFirst(oldText, newText);
    await writeTextFile(id, rawPath, next, expectedSha256: expectedSha256);
    return next;
  }

  Future<ProjectApplyResult> applyEdits(
    String id, {
    required String summary,
    required Map<String, Object?> files,
    Map<String, Object?>? base,
  }) async {
    if (files.isEmpty) {
      throw const ProjectException('invalid_edits', 'files 不能为空');
    }
    if (files.length > ProjectContract.maxEditFiles) {
      throw const ProjectException(
        'invalid_edits',
        '一次最多修改 ${ProjectContract.maxEditFiles} 个文件',
      );
    }
    final info = await requireProject(id);
    final changes = <String, String?>{};
    var totalChars = 0;
    for (final entry in files.entries) {
      final rel = ProjectContract.normalizeRelative(entry.key);
      if (changes.containsKey(rel)) {
        throw ProjectException('invalid_path', '重复路径：$rel');
      }
      final value = entry.value;
      if (value != null && value is! String) {
        throw ProjectException('invalid_edits', '文件内容必须是字符串或 null：$rel');
      }
      if (value is String) {
        if (!ProjectContract.isAllowedTextFile(rel)) {
          throw ProjectException('invalid_path', '不支持修改该类型文件：$rel');
        }
        totalChars += value.length;
        if (totalChars > ProjectContract.maxEditTotalChars) {
          throw const ProjectException('invalid_edits', '总修改内容超过上限');
        }
        changes[rel] = value;
      } else {
        changes[rel] = null;
      }
    }
    final entryRel = ProjectContract.normalizeRelative(info.entry);
    if (changes.containsKey(entryRel) && changes[entryRel] == null) {
      throw ProjectException('invalid_edits', '必须保留入口文件：${info.entry}');
    }

    Map<String, String?>? expected;
    if (base != null) {
      expected = <String, String?>{};
      for (final entry in base.entries) {
        final rel = ProjectContract.normalizeRelative(entry.key);
        final v = entry.value;
        if (v != null && v is! String) {
          throw ProjectException('invalid_base', '基线哈希必须是字符串或 null：$rel');
        }
        expected[rel] = v is String ? v : null;
      }
    }

    return _locked(id, () async {
      final expectedBase = expected;
      if (expectedBase != null) {
        for (final rel in changes.keys) {
          if (!expectedBase.containsKey(rel)) {
            throw ProjectException('invalid_base', '基线缺少文件：$rel');
          }
          final currentFile = await _resolve(info, rel);
          final currentHash = await _fileSha256(currentFile);
          if (currentHash != expectedBase[rel]) {
            throw ProjectException(
              'baseline_mismatch',
              '文件已变化，本轮建议未写入：$rel',
            );
          }
        }
      }

      var changedAny = false;
      for (final entry in changes.entries) {
        final file = await _resolve(info, entry.key);
        if (entry.value == null) {
          if (!file.existsSync()) {
            throw ProjectException('edit_not_found', '不能删除不存在的文件：${entry.key}');
          }
          changedAny = true;
          continue;
        }
        final nextHash = ProjectContract.sha256Text(entry.value!);
        final currentHash = await _fileSha256(file);
        if (currentHash != nextHash) changedAny = true;
      }
      if (!changedAny) {
        return ProjectApplyResult(
          changed: const <String>[],
          snapshotId: null,
          summary: summary,
        );
      }

      final snapshot = await _snapshotUnlocked(info, reason: 'apply_edits');
      try {
        for (final entry in changes.entries) {
          final file = await _resolve(info, entry.key, forWrite: true);
          if (entry.value == null) {
            if (file.existsSync()) file.deleteSync();
          } else {
            await _writeAtomic(file, entry.value!);
          }
        }
        await _touch(info);
      } catch (_) {
        try {
          await _restoreUnlocked(info, snapshot.id);
        } catch (_) {
          // Keep the original failure; restore is best-effort and the snapshot
          // id is still present for a manual retry.
        }
        rethrow;
      }
      return ProjectApplyResult(
        changed: changes.keys.toList(growable: false),
        snapshotId: snapshot.id,
        summary: summary,
      );
    });
  }

  Future<ProjectSnapshot> snapshot(String id, {String reason = 'manual'}) async {
    final info = await requireProject(id);
    return _locked(id, () => _snapshotUnlocked(info, reason: reason));
  }

  Future<ProjectSnapshot> _snapshotUnlocked(
    ProjectInfo info, {
    required String reason,
  }) async {
    final state = _stateDir(info.id);
    final snapshotsDir = Directory(p.join(state.path, 'snapshots'));
    if (!snapshotsDir.existsSync()) await snapshotsDir.create(recursive: true);
    final now = _now();
    final snapId = 'snap_${now}_${_uuid.v4().substring(0, 6)}';
    final target = Directory(p.join(snapshotsDir.path, snapId));
    await target.create(recursive: true);
    final root = Directory(info.rootPath);
    final hashes = <String, String>{};
    for (final entity in _listAllFiles(root)) {
      if (entity is! File) continue;
      final rel = p.relative(entity.path, from: root.path).replaceAll('\\', '/');
      if (ProjectContract.isExcludedFromSync(rel)) continue;
      final bytes = await entity.readAsBytes();
      hashes[rel] = ProjectContract.sha256Bytes(bytes);
      final dest = File(p.joinAll(<String>[target.path, ...rel.split('/')]));
      await dest.parent.create(recursive: true);
      await dest.writeAsBytes(bytes, flush: true);
    }
    final manifest = <String, dynamic>{
      'id': snapId,
      'createdAt': now,
      'reason': reason,
      'hashes': hashes,
    };
    await File(p.join(target.path, 'snapshot.json')).writeAsString(
      const JsonEncoder.withIndent('  ').convert(manifest),
    );
    await _pruneSnapshots(snapshotsDir);
    return ProjectSnapshot(
      id: snapId,
      createdAt: now,
      reason: reason,
      hashes: hashes,
    );
  }

  Future<void> _pruneSnapshots(Directory snapshotsDir) async {
    final dirs = <Directory>[];
    for (final entity in snapshotsDir.listSync(followLinks: false)) {
      if (entity is Directory) dirs.add(entity);
    }
    if (dirs.length <= ProjectContract.maxSnapshots) return;
    dirs.sort((a, b) {
      final aTime = _snapshotTime(a);
      final bTime = _snapshotTime(b);
      return aTime.compareTo(bTime);
    });
    final removeCount = dirs.length - ProjectContract.maxSnapshots;
    for (var i = 0; i < removeCount; i++) {
      try {
        await dirs[i].delete(recursive: true);
      } catch (_) {
        // A locked leftover must not fail the new snapshot.
      }
    }
  }

  int _snapshotTime(Directory dir) {
    final file = File(p.join(dir.path, 'snapshot.json'));
    if (!file.existsSync()) return 0;
    try {
      final raw = jsonDecode(file.readAsStringSync());
      if (raw is Map) return (raw['createdAt'] as num?)?.toInt() ?? 0;
    } catch (_) {}
    return 0;
  }

  Future<List<ProjectSnapshot>> listSnapshots(String id) async {
    final state = _stateDir(id);
    final snapshotsDir = Directory(p.join(state.path, 'snapshots'));
    if (!snapshotsDir.existsSync()) return const <ProjectSnapshot>[];
    final out = <ProjectSnapshot>[];
    for (final entity in snapshotsDir.listSync(followLinks: false)) {
      if (entity is! Directory) continue;
      final file = File(p.join(entity.path, 'snapshot.json'));
      if (!file.existsSync()) continue;
      try {
        final raw = jsonDecode(await file.readAsString());
        if (raw is Map) {
          out.add(ProjectSnapshot.fromManifest(Map<String, dynamic>.from(raw)));
        }
      } catch (_) {}
    }
    out.sort((a, b) => b.createdAt.compareTo(a.createdAt));
    return out;
  }

  Future<int> restoreSnapshot(String id, String snapshotId) async {
    final info = await requireProject(id);
    return _locked(id, () async {
      await _snapshotUnlocked(info, reason: 'before_restore');
      return _restoreUnlocked(info, snapshotId);
    });
  }

  Future<int> _restoreUnlocked(ProjectInfo info, String snapshotId) async {
    if (!RegExp(r'^snap_[0-9]+_[a-f0-9]+$').hasMatch(snapshotId)) {
      throw const ProjectException('invalid_snapshot', '快照标识不合法');
    }
    final snapDir = Directory(
      p.join(_stateDir(info.id).path, 'snapshots', snapshotId),
    );
    final manifestFile = File(p.join(snapDir.path, 'snapshot.json'));
    if (!manifestFile.existsSync()) {
      throw const ProjectException('snapshot_missing', '快照不存在');
    }
    final raw = jsonDecode(await manifestFile.readAsString());
    if (raw is! Map) {
      throw const ProjectException('invalid_snapshot', '快照元数据无效');
    }
    final snap = ProjectSnapshot.fromManifest(Map<String, dynamic>.from(raw));
    final root = Directory(info.rootPath);
    if (!root.existsSync()) await root.create(recursive: true);
    var count = 0;
    for (final entry in snap.hashes.entries) {
      final rel = ProjectContract.normalizeRelative(entry.key);
      final source = File(p.joinAll(<String>[snapDir.path, ...rel.split('/')]));
      if (!source.existsSync()) {
        throw ProjectException('snapshot_corrupt', '快照缺少文件：$rel');
      }
      final target = await _resolve(info, rel, forWrite: true);
      final bytes = await source.readAsBytes();
      if (ProjectContract.sha256Bytes(bytes) != entry.value) {
        throw ProjectException('snapshot_corrupt', '快照文件校验失败：$rel');
      }
      if (target.existsSync()) target.deleteSync();
      await target.parent.create(recursive: true);
      await target.writeAsBytes(bytes, flush: true);
      count++;
    }
    final current = _listAllFiles(root);
    for (final entity in current) {
      if (entity is! File) continue;
      final rel = p.relative(entity.path, from: root.path).replaceAll('\\', '/');
      if (snap.hashes.containsKey(rel)) continue;
      if (ProjectContract.isExcludedFromSync(rel)) continue;
      entity.deleteSync();
    }
    await _touch(info);
    return count;
  }

  Future<Map<String, String>> hashes(String id) async {
    final info = await requireProject(id);
    final root = Directory(info.rootPath);
    final out = <String, String>{};
    for (final entity in _listAllFiles(root)) {
      if (entity is! File) continue;
      final rel = p.relative(entity.path, from: root.path).replaceAll('\\', '/');
      if (ProjectContract.isExcludedFromSync(rel)) continue;
      out[rel] = ProjectContract.sha256Bytes(await entity.readAsBytes());
    }
    return out;
  }

  Future<void> deleteProjectFile(String id, String rawPath) async {
    final info = await requireProject(id);
    final rel = ProjectContract.normalizeRelative(rawPath);
    await _locked(id, () async {
      final file = await _resolve(info, rel);
      if (file.existsSync()) file.deleteSync();
      await _touch(info);
    });
  }

  Future<String> _writeBytesAtomic(File target, List<int> bytes) async {
    final parent = target.parent;
    if (!parent.existsSync()) await parent.create(recursive: true);
    final tmp = File('${target.path}.tmp.${_now()}.${_idGenerator()}');
    await tmp.writeAsBytes(bytes, flush: true);
    if (target.existsSync()) target.deleteSync();
    await tmp.rename(target.path);
    return ProjectContract.sha256Bytes(bytes);
  }

  Future<String> writeReceivedBytes(
    String id,
    String rawPath,
    List<int> bytes, {
    String? expectedSha256,
  }) async {
    final info = await requireProject(id);
    final rel = ProjectContract.normalizeRelative(rawPath);
    if (ProjectContract.isExcludedFromSync(rel)) {
      throw ProjectException('invalid_path', '同步不包含此路径：$rel');
    }
    final actual = ProjectContract.sha256Bytes(bytes);
    if (expectedSha256 != null && expectedSha256 != actual) {
      throw const ProjectException('hash_mismatch', '拉取文件校验失败');
    }
    return _locked(id, () async {
      final file = await _resolve(info, rel, forWrite: true);
      final sha = await _writeBytesAtomic(file, bytes);
      await _touch(info);
      return sha;
    });
  }

  File _syncBaseFile(String id) {
    return File(p.join(_stateDir(id).path, 'sync_base.json'));
  }

  Future<Map<String, String?>> readSyncBase(String id) async {
    final file = _syncBaseFile(id);
    if (!file.existsSync()) return <String, String?>{};
    try {
      final raw = jsonDecode(await file.readAsString());
      final rawBase = raw is Map ? raw['base'] : null;
      if (rawBase is! Map) return <String, String?>{};
      final out = <String, String?>{};
      for (final entry in rawBase.entries) {
        final key = entry.key.toString();
        final value = entry.value;
        if (value != null && value is! String) continue;
        try {
          out[ProjectContract.normalizeRelative(key)] = value as String?;
        } catch (_) {
          // Drop rows that no longer pass the current path contract.
        }
      }
      return out;
    } catch (_) {
      return <String, String?>{};
    }
  }

  Future<void> writeSyncBase(String id, Map<String, String?> base) async {
    final state = _stateDir(id);
    if (!state.existsSync()) await state.create(recursive: true);
    final clean = <String, String>{};
    for (final entry in base.entries) {
      final value = entry.value;
      if (value == null || value.isEmpty) continue;
      try {
        final rel = ProjectContract.normalizeRelative(entry.key);
        if (!ProjectContract.isExcludedFromSync(rel)) clean[rel] = value;
      } catch (_) {
        // Never persist an unsafe path into sync state.
      }
    }
    final file = _syncBaseFile(id);
    final tmp = File('${file.path}.tmp.${_now()}');
    await tmp.writeAsString(
      const JsonEncoder.withIndent('  ').convert(<String, dynamic>{
        'base': clean,
        'updatedAt': _now(),
      }),
    );
    if (file.existsSync()) file.deleteSync();
    await tmp.rename(file.path);
  }

  Future<String> exportProject(String id) async {
    final info = await requireProject(id);
    final exportsDir = Directory(p.join(p.dirname(projectsRoot.path), 'exports'));
    if (!exportsDir.existsSync()) await exportsDir.create(recursive: true);
    final safeName = info.name
        .replaceAll(RegExp(r'[\\/:*?"<>|\s]+'), '_')
        .replaceAll(RegExp(r'_+'), '_');
    final target = p.join(exportsDir.path, '${safeName}_${_now()}.zip');
    return _exporter.create(targetPath: target, sourcePaths: [info.rootPath]);
  }
}
