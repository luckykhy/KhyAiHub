// JSON storage for scheduled UI tasks.
//
// One small file under the application documents directory. Whole-file atomic
// replace; fail-soft (an unreadable file reads as "no schedules"). There is no
// cross-process writer: only the app's scheduler touches this file.

import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'ui_task_schedule.dart';

class UiTaskScheduleStore {
  UiTaskScheduleStore({String? filePath}) : _fileOverride = filePath;

  static const String fileName = 'ui_task_schedules.json';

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

  Future<List<UiTaskSchedule>> load() async {
    try {
      final path = await filePath();
      if (path == null) return const <UiTaskSchedule>[];
      final file = File(path);
      if (!await file.exists()) return const <UiTaskSchedule>[];
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is! List) return const <UiTaskSchedule>[];
      final out = <UiTaskSchedule>[];
      for (final item in decoded) {
        final schedule = UiTaskSchedule.fromJson(item);
        if (schedule != null) out.add(schedule);
      }
      out.sort((a, b) => a.nextDueAtMs.compareTo(b.nextDueAtMs));
      return List<UiTaskSchedule>.unmodifiable(out);
    } catch (_) {
      return const <UiTaskSchedule>[];
    }
  }

  Future<bool> save(List<UiTaskSchedule> schedules) async {
    try {
      final path = await filePath();
      if (path == null) return false;
      await Directory(p.dirname(path)).create(recursive: true);
      final tmp = File('$path.tmp-${DateTime.now().microsecondsSinceEpoch}');
      await tmp.writeAsString(
        jsonEncode(schedules.map((s) => s.toJson()).toList(growable: false)),
        flush: true,
      );
      await tmp.rename(path);
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<bool> upsert(UiTaskSchedule schedule) async {
    final list = await load();
    final index = list.indexWhere((item) => item.id == schedule.id);
    final next = <UiTaskSchedule>[...list];
    if (index >= 0) {
      next[index] = schedule;
    } else {
      next.add(schedule);
    }
    return save(next);
  }

  Future<bool> remove(String id) async {
    final list = await load();
    return save(list.where((item) => item.id != id).toList(growable: false));
  }

  Future<bool> setEnabled(String id, bool enabled) async {
    final list = await load();
    final index = list.indexWhere((item) => item.id == id);
    if (index < 0) return false;
    final next = <UiTaskSchedule>[...list];
    next[index] = next[index].copyWith(enabled: enabled);
    return save(next);
  }
}
