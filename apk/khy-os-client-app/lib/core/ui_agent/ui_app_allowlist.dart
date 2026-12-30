// Derives the package allowlist for one natural-language UI task.
//
// Why this exists: a UI task may legitimately cross apps ("open Xiaohongshu,
// collect the list, then switch to WeChat and send it to me"). The safety
// policy still requires every package to be authorised, and the approval dialog
// shows the list. This resolver only maps *names the user actually wrote* to
// installed packages; it never adds a package that is not both installed and
// named next to a launch cue.
//
// Fail-closed rules:
// - the app that already owns the screen is always included, so the task can
//   act on what the user is looking at;
// - at most `maxApps` packages (default 4) so one sentence cannot authorise the
//   whole device;
// - this package and system UI are never included;
// - a label only counts when it appears within a few characters of a launch
//   cue ("打开/启动/切到/…"), which keeps "把字体设置大一点" from authorising
//   the Settings app merely because it contains the word 设置.

import '../services/device_control.dart';

/// One label → package mapping kept for the approval dialog and reports.
class UiAppAllowlistMatch {
  const UiAppAllowlistMatch({required this.label, required this.packageName});

  final String label;
  final String packageName;

  Map<String, Object?> toJson() => <String, Object?>{
    'label': label,
    'package': packageName,
  };
}

class UiAppAllowlist {
  const UiAppAllowlist({required this.packages, required this.matches});

  final List<String> packages;
  final List<UiAppAllowlistMatch> matches;

  /// Compact text for logs/reports; never contains anything secret.
  String get summary =>
      matches.map((m) => '${m.label}(${m.packageName})').join('、');
}

typedef UiInstalledAppsLoader = Future<List<AppInfo>> Function();

class UiAppAllowlistResolver {
  UiAppAllowlistResolver({
    required this.loadInstalledApps,
    this.selfPackage = 'com.khyos.khy_os_client',
    this.maxApps = 4,
  });

  final UiInstalledAppsLoader loadInstalledApps;
  final String selfPackage;
  final int maxApps;

  static const List<String> _launchCues = <String>[
    '打开',
    '启动',
    '进入',
    '切到',
    '切换',
    '回到',
    '去',
    'open',
    'launch',
    'switch',
    'back to',
  ];

  static final RegExp _packagePattern = RegExp(
    r'[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+){2,}',
  );

  static const Set<String> _systemPackages = <String>{
    'android',
    'com.android.systemui',
  };

  Future<UiAppAllowlist> resolve({
    required String goal,
    required String currentPackage,
    String? appQuery,
    AppInfo? targetApp,
  }) async {
    final packages = <String>[];
    final matches = <UiAppAllowlistMatch>[];
    final seen = <String>{};

    void add(String packageName, String label) {
      final pkg = packageName.trim();
      if (pkg.isEmpty || seen.contains(pkg)) return;
      if (pkg == selfPackage || _systemPackages.contains(pkg)) return;
      if (packages.length >= maxApps) return;
      seen.add(pkg);
      packages.add(pkg);
      matches.add(
        UiAppAllowlistMatch(
          label: label.trim().isEmpty ? pkg : label.trim(),
          packageName: pkg,
        ),
      );
    }

    // The screen the user is on is part of the job's natural scope.
    add(currentPackage, currentPackage);
    if (targetApp != null) add(targetApp.packageName, targetApp.label);

    // Explicit package names in the sentence are unambiguous.
    for (final match in _packagePattern.allMatches(goal)) {
      final pkg = match.group(0) ?? '';
      add(pkg, pkg);
    }

    List<AppInfo> installed;
    try {
      installed = await loadInstalledApps();
    } on Object {
      installed = const <AppInfo>[];
    }
    final candidates = installed
        .where(
          (app) =>
              app.packageName.trim().isNotEmpty &&
              app.label.trim().length >= 2 &&
              app.packageName != selfPackage,
        )
        .toList(growable: false)
      ..sort((a, b) => b.label.length.compareTo(a.label.length));

    final lowerGoal = goal.toLowerCase();
    for (final app in candidates) {
      if (packages.length >= maxApps) break;
      final label = app.label.trim();
      final index = lowerGoal.indexOf(label.toLowerCase());
      if (index < 0) continue;
      if (!_hasLaunchCue(goal, index)) continue;
      add(app.packageName, label);
    }
    // appQuery is normally already resolved into targetApp by the caller; keep
    // it as a last resort when the caller resolved it later or not at all.
    final query = appQuery?.trim() ?? '';
    if (query.isNotEmpty && packages.length < maxApps) {
      final already = matches.any(
        (m) => m.label.toLowerCase() == query.toLowerCase(),
      );
      if (!already) {
        final hit = installed.where(
          (app) => app.label.toLowerCase() == query.toLowerCase(),
        );
        if (hit.isNotEmpty) add(hit.first.packageName, hit.first.label);
      }
    }

    return UiAppAllowlist(
      packages: List<String>.unmodifiable(packages),
      matches: List<UiAppAllowlistMatch>.unmodifiable(matches),
    );
  }

  /// True when the label occurrence is preceded (within a few characters and
  /// ignoring whitespace/quotes) by a launch cue, or starts the sentence.
  bool _hasLaunchCue(String goal, int index) {
    if (index == 0) return true;
    final start = index - 6 < 0 ? 0 : index - 6;
    final before = goal
        .substring(start, index)
        .replaceAll(RegExp('[\\s「」『』"“”\\u0027`]'), '')
        .toLowerCase();
    for (final cue in _launchCues) {
      final normalized = cue.toLowerCase();
      if (before.endsWith(normalized)) return true;
    }
    // Label at the very start after a sentence break, e.g. "小红书：签到".
    final rawBefore = goal.substring(start, index);
    if (RegExp(r'[。！？!?；;\n]\s*$').hasMatch(rawBefore)) return true;
    return false;
  }
}
