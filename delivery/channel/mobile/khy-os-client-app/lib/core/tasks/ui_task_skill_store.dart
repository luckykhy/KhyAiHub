// JSON storage for reusable task skills.
//
// Same shape and failure mode as UiTaskScheduleStore: one file under the
// application documents directory, atomic replace, fail-soft (an unreadable
// file reads as "no skills"). No cross-process writer.

import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'ui_task_skill.dart';

class UiTaskSkillStore {
  UiTaskSkillStore({String? filePath}) : _fileOverride = filePath;

  static const String fileName = 'ui_task_skills.json';

  final String? _fileOverride;
  String? _resolved;

  Future<String?> filePath() async {
    final cached = _resolved;
    if (cached != null) return cached;
    try {
      if (_fileOverride != null) {
        _resolved = _fileOverride;
      } else {
        final dir = await getApplicationDocumentsDirectory();
        _resolved = p.join(dir.path, fileName);
      }
      return _resolved;
    } catch (_) {
      return null;
    }
  }

  Future<List<UiTaskSkill>> load() async {
    try {
      final path = await filePath();
      if (path == null) return const <UiTaskSkill>[];
      final file = File(path);
      if (!await file.exists()) return const <UiTaskSkill>[];
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is! List) return const <UiTaskSkill>[];
      final out = <UiTaskSkill>[];
      for (final item in decoded) {
        final skill = UiTaskSkill.fromJson(item);
        if (skill != null) out.add(skill);
      }
      out.sort((a, b) => b.createdAtMs.compareTo(a.createdAtMs));
      return List<UiTaskSkill>.unmodifiable(out);
    } catch (_) {
      return const <UiTaskSkill>[];
    }
  }

  Future<bool> save(List<UiTaskSkill> skills) async {
    try {
      final path = await filePath();
      if (path == null) return false;
      await Directory(p.dirname(path)).create(recursive: true);
      final tmp = File('$path.tmp-${DateTime.now().microsecondsSinceEpoch}');
      await tmp.writeAsString(
        jsonEncode(skills.map((s) => s.toJson()).toList(growable: false)),
        flush: true,
      );
      await tmp.rename(path);
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<bool> upsert(UiTaskSkill skill) async {
    final list = await load();
    final index = list.indexWhere((item) => item.id == skill.id);
    final next = <UiTaskSkill>[...list];
    if (index >= 0) {
      // Keep run history when the same goal is saved again.
      next[index] = skill.copyWith(
        lastRunAtMs: next[index].lastRunAtMs,
        lastOutcome: next[index].lastOutcome,
        runCount: next[index].runCount,
      );
    } else {
      next.add(skill);
    }
    return save(next);
  }

  Future<bool> remove(String id) async {
    final list = await load();
    return save(list.where((item) => item.id != id).toList(growable: false));
  }

  Future<bool> recordRun(
    String id, {
    required int atMs,
    required String outcome,
  }) async {
    final list = await load();
    final index = list.indexWhere((item) => item.id == id);
    if (index < 0) return false;
    final next = <UiTaskSkill>[...list];
    next[index] = next[index].copyWith(
      lastRunAtMs: atMs,
      lastOutcome: outcome,
      runCount: next[index].runCount + 1,
    );
    return save(next);
  }
}
