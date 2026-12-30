// JSON storage for the local task knowledge base.
//
// Same failure mode as the schedule/skill stores: one file under the
// application documents directory, atomic replace, fail-soft.

import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'ui_task_knowledge.dart';

class UiTaskKnowledgeStore {
  UiTaskKnowledgeStore({String? filePath}) : _fileOverride = filePath;

  static const String fileName = 'ui_task_knowledge.json';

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

  Future<List<UiTaskKnowledge>> load() async {
    try {
      final path = await filePath();
      if (path == null) return const <UiTaskKnowledge>[];
      final file = File(path);
      if (!await file.exists()) return const <UiTaskKnowledge>[];
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is! List) return const <UiTaskKnowledge>[];
      final out = <UiTaskKnowledge>[];
      for (final item in decoded) {
        final entry = UiTaskKnowledge.fromJson(item);
        if (entry != null) out.add(entry);
      }
      out.sort((a, b) => b.updatedAtMs.compareTo(a.updatedAtMs));
      return List<UiTaskKnowledge>.unmodifiable(out);
    } catch (_) {
      return const <UiTaskKnowledge>[];
    }
  }

  Future<bool> save(List<UiTaskKnowledge> entries) async {
    try {
      final path = await filePath();
      if (path == null) return false;
      await Directory(p.dirname(path)).create(recursive: true);
      final tmp = File('$path.tmp-${DateTime.now().microsecondsSinceEpoch}');
      await tmp.writeAsString(
        jsonEncode(entries.map((e) => e.toJson()).toList(growable: false)),
        flush: true,
      );
      await tmp.rename(path);
      return true;
    } catch (_) {
      return false;
    }
  }

  /// Merges by goal id so repeated successes accumulate hints.
  Future<bool> upsert(UiTaskKnowledge entry) async {
    final list = await load();
    final index = list.indexWhere((item) => item.id == entry.id);
    final next = <UiTaskKnowledge>[...list];
    if (index >= 0) {
      next[index] = next[index].mergedWith(entry);
    } else {
      next.add(entry);
    }
    return save(next);
  }

  Future<bool> remove(String id) async {
    final list = await load();
    return save(list.where((item) => item.id != id).toList(growable: false));
  }

  /// Most recent entry, used to resolve pronouns ("它") across sessions.
  Future<UiTaskKnowledge?> latest() async {
    final list = await load();
    return list.isEmpty ? null : list.first;
  }

  /// Hints for one task: same-app knowledge first, then goal-token overlap.
  ///
  /// Deliberately small (default 6) — hints are advice, and a long prompt makes
  /// the model follow stale screens instead of the current one.
  Future<List<String>> hintsFor({
    required List<String> packages,
    required String goal,
    String? siteHost,
    int limit = 6,
  }) async {
    final entries = await load();
    if (entries.isEmpty || limit <= 0) return const <String>[];
    final wanted = packages.map((value) => value.trim()).toSet();
    final host = siteHost?.trim().toLowerCase() ?? '';
    final goalTokens = _tokens(goal);
    final scored = <(int, UiTaskKnowledge)>[];
    for (final entry in entries) {
      var score = 0;
      if (entry.packages.any(wanted.contains)) score += 3;
      if (host.isNotEmpty && entry.hosts.contains(host)) score += 4;
      final overlap = _tokens(entry.goal).intersection(goalTokens).length;
      if (overlap >= 2) score += overlap;
      if (score > 0) scored.add((score, entry));
    }
    scored.sort((a, b) {
      final byScore = b.$1.compareTo(a.$1);
      if (byScore != 0) return byScore;
      return b.$2.updatedAtMs.compareTo(a.$2.updatedAtMs);
    });
    final out = <String>[];
    for (final (_, entry) in scored) {
      for (final hint in entry.hints) {
        if (out.contains(hint)) continue;
        out.add(hint);
        if (out.length >= limit) return List<String>.unmodifiable(out);
      }
    }
    return List<String>.unmodifiable(out);
  }

  /// Character bigrams work for Chinese without a tokenizer; Latin text is
  /// lowercased and split on non-letters first.
  static Set<String> _tokens(String value) {
    final normalized = value.toLowerCase().replaceAll(
      RegExp(r'[^0-9a-z一-鿿]+'),
      '',
    );
    if (normalized.length < 2) return <String>{};
    return <String>{
      for (var i = 0; i + 1 < normalized.length; i++)
        normalized.substring(i, i + 2),
    };
  }
}
