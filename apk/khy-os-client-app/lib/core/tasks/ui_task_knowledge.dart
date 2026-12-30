// Local knowledge distilled from successful task recordings.
//
// WHY NOT RAW MACROS. Storing taps/coordinates would rot as soon as the app
// changes and would encourage replaying a path the screen no longer shows. This
// knowledge base stores only human-readable hints ("clicked 「签到」 → verified
// by 「签到成功」") keyed by the apps the task touched and the sentence it was
// asked to do. The runner injects a few hints as *advice*; the current screen
// remains the only source of truth and the safety policy remains authoritative.
//
// Scope: app-level knowledge. Site-level knowledge would need a URL, which the
// UI observation does not carry, so it is deliberately not faked here.

import 'dart:convert';

import 'package:crypto/crypto.dart';

import '../ui_agent/ui_report_sink.dart' show sanitizeUiReportText;
import 'task_recording.dart';

class UiTaskKnowledge {
  const UiTaskKnowledge({
    required this.id,
    required this.goal,
    required this.packages,
    required this.hints,
    required this.successCount,
    required this.updatedAtMs,
    this.hosts = const <String>[],
  });

  final String id;
  final String goal;
  final List<String> packages;
  final List<String> hints;
  final int successCount;
  final int updatedAtMs;

  /// Site hosts that were actually visible on screen. Empty when the task did
  /// not operate on a web page — knowledge never invents a site.
  final List<String> hosts;

  static const int maxHints = 8;
  static const int maxHintLength = 120;

  /// Builds knowledge from a `done` recording. Anything else is not evidence
  /// that the path works.
  static UiTaskKnowledge? fromRecording(TaskRecording recording) {
    if (recording.verdict != 'done') return null;
    final goal = sanitizeUiReportText(recording.goal).trim();
    if (goal.isEmpty) return null;
    final packages = <String>{};
    final hosts = <String>{};
    final hints = <String>[];
    for (final step in recording.steps) {
      final pkg = step.packageName.trim();
      if (pkg.isNotEmpty) packages.add(pkg);
      final host = step.siteHost.trim().toLowerCase();
      if (host.isNotEmpty) hosts.add(host);
      if (step.kind != TaskRecordingKind.action) continue;
      final target = step.target.trim();
      final verification = step.verification?.state ?? '';
      final evidence = step.verification?.evidence ?? const <String>[];
      final detail = evidence.isEmpty ? '' : evidence.first.trim();
      final buffer = StringBuffer();
      buffer.write(step.actionKind ?? 'action');
      if (target.isNotEmpty) buffer.write('「$target」');
      if (verification.isNotEmpty) buffer.write(' → $verification');
      if (detail.isNotEmpty) buffer.write('（$detail）');
      final hint = sanitizeKnowledgeText(
        sanitizeUiReportText(buffer.toString()),
      );
      if (hint.isEmpty || hints.contains(hint)) continue;
      hints.add(hint);
      if (hints.length >= maxHints) break;
    }
    return UiTaskKnowledge(
      id: 'kb-${sha256.convert(utf8.encode(goal)).toString().substring(0, 16)}',
      goal: goal,
      packages: List<String>.unmodifiable(packages),
      hints: List<String>.unmodifiable(hints),
      hosts: List<String>.unmodifiable(hosts),
      successCount: 1,
      updatedAtMs: recording.endedAtMs ?? recording.startedAtMs,
    );
  }

  UiTaskKnowledge mergedWith(UiTaskKnowledge other) {
    final mergedHints = <String>[...hints];
    for (final hint in other.hints) {
      if (!mergedHints.contains(hint)) mergedHints.add(hint);
    }
    return UiTaskKnowledge(
      id: id,
      goal: goal,
      packages: List<String>.unmodifiable(<String>{...packages, ...other.packages}),
      hints: List<String>.unmodifiable(
        mergedHints.take(maxHints).toList(growable: false),
      ),
      hosts: List<String>.unmodifiable(<String>{...hosts, ...other.hosts}),
      successCount: successCount + 1,
      updatedAtMs: other.updatedAtMs,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'id': id,
    'goal': goal,
    'packages': packages,
    'hints': hints,
    if (hosts.isNotEmpty) 'hosts': hosts,
    'success_count': successCount,
    'updated_at_ms': updatedAtMs,
  };

  static UiTaskKnowledge? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final id = raw['id']?.toString() ?? '';
    final goal = raw['goal']?.toString() ?? '';
    final updated = raw['updated_at_ms'];
    if (id.isEmpty || goal.isEmpty || updated is! int) return null;
    final packages = (raw['packages'] as List? ?? const [])
        .map((value) => '$value'.trim())
        .where((value) => value.isNotEmpty)
        .toList(growable: false);
    final hints = (raw['hints'] as List? ?? const [])
        .map((value) => '$value'.trim())
        .where((value) => value.isNotEmpty)
        .take(maxHints)
        .toList(growable: false);
    final hosts = (raw['hosts'] as List? ?? const [])
        .map((value) => '$value'.trim().toLowerCase())
        .where((value) => value.isNotEmpty)
        .toList(growable: false);
    return UiTaskKnowledge(
      id: id,
      goal: goal,
      packages: List<String>.unmodifiable(packages),
      hints: List<String>.unmodifiable(hints),
      hosts: List<String>.unmodifiable(hosts),
      successCount: raw['success_count'] is int
          ? raw['success_count'] as int
          : 1,
      updatedAtMs: updated,
    );
  }
}

/// Host visible in an observation's raw nodes, or '' when none is. A browser's
/// address bar and page text both surface here as node text; an app without any
/// URL stays hostless instead of being guessed into a site.
String extractSiteHost(Iterable<Object?> nodes) {
  final texts = <String>[];
  void walk(Object? node) {
    if (node is String) {
      if (node.isNotEmpty) texts.add(node);
      return;
    }
    if (node is Map) {
      for (final value in node.values) {
        walk(value);
      }
      return;
    }
    if (node is Iterable) {
      for (final value in node) {
        walk(value);
      }
    }
  }

  for (final node in nodes) {
    walk(node);
  }
  for (final text in texts) {
    final url = _urlHostPattern.firstMatch(text);
    if (url != null) return url.group(1)!.toLowerCase();
  }
  for (final text in texts) {
    final domain = _domainPattern.firstMatch(text);
    if (domain != null) return domain.group(1)!.toLowerCase();
  }
  return '';
}

final RegExp _urlHostPattern = RegExp(
  r'https?://([a-zA-Z0-9._-]+)',
  caseSensitive: false,
);
final RegExp _domainPattern = RegExp(
  r'(?<![a-zA-Z0-9.-])((?:[a-zA-Z0-9-]+\.)+(?:com|cn|net|org|io|app|co|me|tv|xyz|top|cc))(?![a-zA-Z0-9.-])',
  caseSensitive: false,
);

/// Reuses the report sanitizer's rules; kept here so the model never sees a
/// hint that slipped past redaction.
String sanitizeKnowledgeText(String text) {
  var value = text.replaceAll(RegExp(r'\s+'), ' ').trim();
  if (value.length > UiTaskKnowledge.maxHintLength) {
    value = '${value.substring(0, UiTaskKnowledge.maxHintLength)}…';
  }
  return value;
}
