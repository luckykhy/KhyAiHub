// khy-canary: Khy-20261101-098-SDMVDFS3
import 'dart:async';
import 'dart:convert';

import '../config/app_config.dart';
import '../services/device_control.dart';
import '../vision/locate_response.dart';
import 'tool_engine.dart';
import 'vision_tools.dart';

/// Screen understanding with local UI-tree/OCR first and model vision fallback.
List<ToolDef> createScreenRecognitionTools() => [
  ToolDef(
    name: 'screen_recognize',
    description:
        '实时识别当前画面。method=auto 自动选择 UI 树/OCR/纯模型视觉；'
        'ui_tree 读无障碍树，ocr 用本机中文 OCR，vision 只走视觉模型，all 三种都跑。'
        'display=main/secondary/active 或 displayId 明确主屏/副屏，auto 优先任务目标所在副屏。'
        '给 target 时优先返回可点击坐标。用户离开目标 App 后默认先返回原目标界面。',
    inputSchema: {
      'type': 'object',
      'properties': {
        'target': {
          'type': 'string',
          'description': '可选：要查找或点击的屏幕元素，如“搜索框”“发送按钮”。',
        },
        'method': {
          'type': 'string',
          'enum': ['auto', 'ui_tree', 'ocr', 'vision', 'all'],
          'description': '识别方式，默认 auto。',
        },
        'display': {
          'type': 'string',
          'enum': ['auto', 'main', 'secondary', 'active'],
          'description': '识别主屏、副屏或当前焦点屏；默认 auto。',
        },
        'displayId': {
          'type': 'integer',
          'description': '显式显示器 id；优先级高于 display。',
        },
        'resume_target': {
          'type': 'boolean',
          'description': '识别前是否返回最近操作的目标 App，默认 true。',
        },
      },
    },
    execute: (args) => recognizeScreen(args),
  ),
  ToolDef(
    name: 'list_displays',
    description:
        '列出当前主屏、副屏、VirtualDisplay 的 id、尺寸、焦点和租约信息，供 screen_recognize 选择画面。',
    inputSchema: {'type': 'object', 'properties': {}},
    execute: (_) async {
      final inventory = await DeviceControl.displayInventory();
      final displays = inventory['displays'] is List
          ? inventory['displays'] as List
          : const [];
      if (displays.isEmpty) return ToolResult.fail('没有读到可用显示器');
      return ToolResult.ok(
        jsonEncode(inventory),
        metadata: Map<String, dynamic>.from(inventory),
      );
    },
  ),
  ToolDef(
    name: 'return_to_target',
    description: '返回最近操作的目标 App。用户退出、切到设置或授权页后用它继续原任务。',
    inputSchema: {'type': 'object', 'properties': {}},
    execute: (_) => returnToTarget(),
  ),
];

void _stage(VisionStage stage, String detail) {
  try {
    visionStageObserver?.call(stage, detail);
  } catch (_) {
    // Status visualization must never break recognition.
  }
}

Future<ToolResult> returnToTarget() async {
  final package = await DeviceControl.lastTargetPackage();
  if (package.isEmpty) {
    return ToolResult.fail('还没有可返回的目标应用');
  }
  final ok = await DeviceControl.returnToTargetApp();
  if (!ok) return ToolResult.fail('返回目标应用失败：$package');
  await Future<void>.delayed(const Duration(milliseconds: 350));
  final foreground = await DeviceControl.foregroundPackage();
  final onDisplay = _inventoryShows(
    package,
    await DeviceControl.displayInventory(),
  );
  final confirmed = foreground == package || onDisplay;
  final metadata = <String, dynamic>{
    'package': package,
    'resume_confirmed': confirmed,
    if (foreground.isNotEmpty) 'foreground_package': foreground,
  };
  if (confirmed) {
    return ToolResult.ok('已返回目标应用：$package', metadata: metadata);
  }
  if (foreground.isEmpty) {
    return ToolResult.ok(
      '已请求返回 $package，但读不到前台包，无法确认',
      metadata: metadata,
    );
  }
  return ToolResult(
    success: false,
    output: '返回目标应用失败：当前前台 $foreground，目标 $package',
    metadata: metadata,
  );
}

Future<ToolResult> recognizeScreen(Map<String, dynamic> args) async {
  final rawMethod = args['method']?.toString() ?? 'auto';
  final method =
      const {'auto', 'ui_tree', 'ocr', 'vision', 'all'}.contains(rawMethod)
      ? rawMethod
      : 'auto';
  final target = args['target']?.toString().trim() ?? '';
  final resumeTarget = args['resume_target'] != false;
  final tried = <String>[];
  var resume = await _resumeTargetApp(resumeTarget);

  final inventory = await DeviceControl.displayInventory();
  if (resume.requested) {
    resume = resume.verified(
      await DeviceControl.foregroundPackage(),
      _inventoryShows(resume.target, inventory),
    );
  }
  final display = selectRecognitionDisplay(
    inventory: inventory,
    request: args['display']?.toString() ?? 'auto',
    explicitDisplayId: args['displayId'] is int
        ? args['displayId'] as int
        : null,
    targetPackage: resume.target,
  );
  if (display == null) {
    return ToolResult.fail('没有找到可识别的显示器；可用 display=main 明确主屏');
  }

  _Recognition? ui;
  _Recognition? ocr;
  if (method == 'auto' || method == 'ui_tree' || method == 'all') {
    ui = await _readUiTree(target, display);
    if (ui != null) tried.add('ui_tree');
    if (method == 'ui_tree') {
      return ui == null
          ? ToolResult.fail('${display.label} UI 树识别失败：拿不到当前窗口')
          : _finish(ui, tried, resume, display);
    }
  }

  if (method == 'auto' && target.isNotEmpty && ui?.match != null) {
    return _finish(ui!, tried, resume, display);
  }

  if (method == 'auto' || method == 'ocr' || method == 'all') {
    ocr = await _readOcr(target, display);
    if (ocr != null) tried.add('ocr');
    if (method == 'ocr') {
      return ocr == null
          ? ToolResult.fail('${display.label} OCR 识别失败：截屏或本机 OCR 不可用')
          : _finish(ocr, tried, resume, display);
    }
  }

  if (method == 'auto') {
    if (target.isNotEmpty) {
      if (ocr?.match != null) {
        return _finish(ocr!, tried, resume, display);
      }
    } else if (_hasText(ui) || _hasText(ocr)) {
      return _finishCombined(ui, ocr, tried, resume, display);
    }
  }

  if (method == 'vision' || method == 'all' || method == 'auto') {
    final vision = await _readVision(target, display);
    tried.add('vision');
    if (method == 'all') {
      return _finishCombined(
        ui,
        ocr,
        tried,
        resume,
        display,
        vision: vision,
      );
    }
    if (vision != null &&
        (target.isEmpty ||
            vision.match != null ||
            !_hasText(ui) && !_hasText(ocr))) {
      return _finish(vision, tried, resume, display);
    }
  }

  return _finishCombined(ui, ocr, tried, resume, display);
}

bool _hasText(_Recognition? result) =>
    result != null && (result.text.trim().isNotEmpty || result.match != null);

Future<_Recognition?> _readUiTree(
  String target,
  ScreenDisplayInfo display,
) async {
  _stage(VisionStage.analyzing, '正在读取${display.label} UI 树…');
  final snapshot = await DeviceControl.a11ySnapshot(displayId: display.id);
  final nodes = snapshot['nodes'] is List
      ? snapshot['nodes'] as List
      : const [];
  Map<String, dynamic>? match;
  if (target.isNotEmpty) {
    final needle = target.toLowerCase();
    for (final value in nodes) {
      if (value is! Map) continue;
      final row = Map<String, dynamic>.from(value);
      final text = [
        row['text'],
        row['contentDescription'],
        row['viewIdResourceName'],
      ].whereType<String>().join(' ');
      if (!text.toLowerCase().contains(needle)) continue;
      final bounds = row['bounds'] is Map
          ? Map<String, dynamic>.from(row['bounds'] as Map)
          : const <String, dynamic>{};
      final left = bounds['left'];
      final top = bounds['top'];
      final right = bounds['right'];
      final bottom = bounds['bottom'];
      if (left is! num || top is! num || right is! num || bottom is! num) {
        continue;
      }
      match = {
        'x': left,
        'y': top,
        'w': right - left,
        'h': bottom - top,
        'centerX': (left + right) / 2,
        'centerY': (top + bottom) / 2,
        'source': 'ui_tree',
        'displayId': display.id,
        'text': text.trim(),
      };
      break;
    }
  }

  var text = nodes.isEmpty ? '' : jsonEncode(nodes);
  if (text.isEmpty && display.isDefault) {
    text = await DeviceControl.a11yDumpUi();
    if (text.isNotEmpty && target.isNotEmpty && match == null) {
      final bounds = await DeviceControl.a11yFindWithBounds(target);
      if (bounds != null) {
        match = {
          ...bounds,
          'centerX': bounds['x'],
          'centerY': bounds['y'],
          'source': 'ui_tree',
          'displayId': display.id,
          'text': target,
        };
      }
    }
  }
  if (text.isEmpty) return null;
  return _Recognition(
    method: 'ui_tree',
    text: text.length > 12_000 ? text.substring(0, 12_000) : text,
    match: match,
    displayId: display.id,
    generation: snapshot['generation'],
    capturedAtMs: snapshot['capturedAtMs'],
  );
}

Future<_Recognition?> _readOcr(String target, ScreenDisplayInfo display) async {
  _stage(VisionStage.analyzing, '正在对${display.label}进行 OCR 识别…');
  final result = await DeviceControl.a11yOcr(displayId: display.id);
  if (result['success'] != true) return null;
  final blocks = result['blocks'] is List ? result['blocks'] as List : const [];
  Map<String, dynamic>? match;
  if (target.isNotEmpty) {
    final needle = target.toLowerCase();
    for (final value in blocks) {
      if (value is! Map) continue;
      final row = Map<String, dynamic>.from(value);
      final text = row['text']?.toString() ?? '';
      if (!text.toLowerCase().contains(needle)) continue;
      final bounds = row['bounds'] is Map
          ? Map<String, dynamic>.from(row['bounds'] as Map)
          : const <String, dynamic>{};
      match = {
        'x': bounds['x'],
        'y': bounds['y'],
        'w': bounds['w'],
        'h': bounds['h'],
        'centerX': row['centerX'],
        'centerY': row['centerY'],
        'source': 'ocr',
        'displayId': display.id,
        'text': text,
      };
      break;
    }
  }
  return _Recognition(
    method: 'ocr',
    text: result['text']?.toString() ?? '',
    match: match,
    blocks: blocks,
    displayId: display.id,
    screenW: result['screen_w'] is int ? result['screen_w'] as int : null,
    screenH: result['screen_h'] is int ? result['screen_h'] as int : null,
    capturedAtMs: DateTime.now().millisecondsSinceEpoch,
  );
}

Future<_Recognition?> _readVision(
  String target,
  ScreenDisplayInfo display,
) async {
  final config = await AppConfig.loadEffective();
  if (!config.hasVisionConfig) return null;
  final frame = await captureVisionFrame(
    displayId: display.isDefault ? null : display.id,
    displayLabel: display.label,
  );
  if (frame.problem != null || !frame.metrics.usable) return null;
  final prompt = target.isEmpty
      ? '请描述当前${display.label}的主要内容、可操作按钮和输入框。'
      : '在这张${display.label}截图上找到「$target」。只回复 JSON：'
            '{"x":0-1000,"y":0-1000,"found":true,"what":"你看到的东西"}。'
            '找不到时回复 {"found":false,"reason":"原因"}。不要用图片像素。';
  try {
    final text = await askVisionText(
      base64Image: frame.base64,
      prompt: prompt,
      maxTokens: target.isEmpty ? 700 : 512,
      displayLabel: display.label,
    );
    Map<String, dynamic>? match;
    if (target.isNotEmpty) {
      final response = LocateResponseParser.parse(
        text,
        imgW: frame.metrics.imgW,
        imgH: frame.metrics.imgH,
      );
      if (response.hasCoordinates) {
        final pixel = frame.metrics.clampPixels(
          frame.metrics.normToPixelsX(response.normX!),
          frame.metrics.normToPixelsY(response.normY!),
        );
        match = {
          'x': pixel.x,
          'y': pixel.y,
          'centerX': pixel.x,
          'centerY': pixel.y,
          'source': 'vision',
          'displayId': display.id,
          'text': response.what ?? target,
          'normX': response.normX,
          'normY': response.normY,
        };
      }
    }
    return _Recognition(
      method: 'vision',
      text: text,
      match: match,
      displayId: display.id,
      capturedAtMs: DateTime.now().millisecondsSinceEpoch,
    );
  } catch (_) {
    return null;
  }
}

class _ResumeOutcome {
  const _ResumeOutcome({
    this.target = '',
    this.requested = false,
    this.confirmed = false,
    this.foreground = '',
  });

  final String target;
  final bool requested;
  final bool confirmed;
  final String foreground;

  /// Confirms with what is actually on screen: the a11y active window or some
  /// display's top package. `ensureTargetApp` returning true only means an
  /// intent was fired, not that the app came back.
  _ResumeOutcome verified(String foreground, bool onDisplay) => _ResumeOutcome(
    target: target,
    requested: requested,
    confirmed: foreground == target || onDisplay,
    foreground: foreground,
  );
}

Future<_ResumeOutcome> _resumeTargetApp(bool enabled) async {
  if (!enabled) return const _ResumeOutcome();
  final target = await DeviceControl.lastTargetPackage();
  if (target.isEmpty) return const _ResumeOutcome();
  if (await DeviceControl.ensureTargetApp()) {
    await Future<void>.delayed(const Duration(milliseconds: 350));
  }
  return _ResumeOutcome(target: target, requested: true);
}

bool _inventoryShows(String package, Map<String, dynamic> inventory) {
  final displays = inventory['displays'];
  if (displays is! List) return false;
  for (final display in displays) {
    if (display is! Map) continue;
    final row = Map<String, dynamic>.from(display);
    final top = row['topPackage']?.toString() ?? '';
    final sidecar = row['packageName']?.toString() ?? '';
    if (top == package || (top.isEmpty && sidecar == package)) return true;
  }
  return false;
}

Map<String, dynamic> _resumeMetadata(_ResumeOutcome resume) {
  if (!resume.requested) return const {};
  return {
    if (resume.confirmed) 'resumed_package': resume.target,
    'resume_target': resume.target,
    'resume_confirmed': resume.confirmed,
    if (resume.foreground.isNotEmpty) 'foreground_package': resume.foreground,
  };
}

String _resumeNote(_ResumeOutcome resume) {
  if (!resume.requested) return '';
  if (resume.confirmed) return '已返回目标应用 ${resume.target}。';
  if (resume.foreground.isEmpty) {
    return '已请求返回 ${resume.target}，但读不到前台包，无法确认。';
  }
  return '未能确认返回 ${resume.target}，当前前台 ${resume.foreground}。';
}

ToolResult _finish(
  _Recognition result,
  List<String> tried,
  _ResumeOutcome resume,
  ScreenDisplayInfo display,
) {
  final metadata = <String, dynamic>{
    'method': result.method,
    'methods_tried': tried,
    'found': result.match != null,
    'display': display.toMap(),
    'capture_mode': 'live',
    if (result.generation != null) 'generation': result.generation,
    if (result.capturedAtMs != null) 'capturedAtMs': result.capturedAtMs,
    if (result.match != null) 'match': result.match,
    if (result.blocks.isNotEmpty) 'blocks': result.blocks,
    if (result.screenW != null) 'screen_w': result.screenW,
    if (result.screenH != null) 'screen_h': result.screenH,
    ..._resumeMetadata(resume),
  };
  final match = result.match;
  final location = match == null
      ? ''
      : ' 命中：${match['text'] ?? ''} (${match['centerX']}, ${match['centerY']})。';
  return ToolResult.ok(
    '${_resumeNote(resume)}识别方式：${result.method}，画面：${display.label}。$location'
    '${_clip(result.text)}',
    metadata: metadata,
  );
}

ToolResult _finishCombined(
  _Recognition? ui,
  _Recognition? ocr,
  List<String> tried,
  _ResumeOutcome resume,
  ScreenDisplayInfo display, {
  _Recognition? vision,
}) {
  final sections = <String>[];
  final metadata = <String, dynamic>{
    'method': 'combined',
    'methods_tried': tried,
    'found': false,
    'display': display.toMap(),
    'capture_mode': 'live',
    ..._resumeMetadata(resume),
  };
  void add(_Recognition? result, String label) {
    if (result == null) return;
    sections.add('[$label]\n${_clip(result.text)}');
    if (result.generation != null && metadata['generation'] == null) {
      metadata['generation'] = result.generation;
    }
    if (result.capturedAtMs != null && metadata['capturedAtMs'] == null) {
      metadata['capturedAtMs'] = result.capturedAtMs;
    }
    if (result.blocks.isNotEmpty && metadata['blocks'] == null) {
      metadata['blocks'] = result.blocks;
      metadata['blocks_source'] = result.method;
    }
    if (result.match != null && metadata['found'] != true) {
      metadata['found'] = true;
      metadata['match'] = result.match;
    }
  }

  add(ui, 'UI 树');
  add(ocr, 'OCR');
  add(vision, '视觉模型');
  if (sections.isEmpty) {
    return ToolResult.fail('${display.label}识别失败：UI 树、OCR 和视觉模型都没有返回可用内容');
  }
  return ToolResult.ok(
    '${_resumeNote(resume)}${display.label}实时识别完成（${tried.join(' → ')}）。\n'
    '${sections.join('\n\n')}',
    metadata: metadata,
  );
}

String _clip(String text) {
  final value = text.trim();
  if (value.length <= 4_000) return value;
  return '${value.substring(0, 4_000)}…（已截断）';
}

class ScreenDisplayInfo {
  final int id;
  final String name;
  final bool isDefault;
  final bool isSecondary;
  final int width;
  final int height;
  final String ownerPackage;
  final String topPackage;
  final bool leaseActive;
  // Sidecar leases report the app they draw as `packageName`; a sidecar-only
  // display has no accessibility windows, so `topPackage` stays empty.
  final String sidecarPackage;

  const ScreenDisplayInfo({
    required this.id,
    required this.name,
    required this.isDefault,
    required this.isSecondary,
    required this.width,
    required this.height,
    required this.ownerPackage,
    required this.topPackage,
    required this.leaseActive,
    this.sidecarPackage = '',
  });

  factory ScreenDisplayInfo.fromMap(Map<String, dynamic> map) =>
      ScreenDisplayInfo(
        id: map['id'] is int ? map['id'] as int : 0,
        name: map['name']?.toString() ?? 'display',
        isDefault: map['isDefault'] == true,
        isSecondary: map['isSecondary'] == true,
        width: map['width'] is int ? map['width'] as int : 0,
        height: map['height'] is int ? map['height'] as int : 0,
        ownerPackage: map['ownerPackage']?.toString() ?? '',
        topPackage: map['topPackage']?.toString() ?? '',
        leaseActive: map['leaseActive'] == true,
        sidecarPackage: map['packageName']?.toString() ?? '',
      );

  String get activePackage =>
      topPackage.isNotEmpty ? topPackage : sidecarPackage;

  String get label => isDefault ? '主屏' : '副屏 #$id';

  Map<String, dynamic> toMap() => {
    'id': id,
    'name': name,
    'role': isDefault ? 'main' : 'secondary',
    'width': width,
    'height': height,
    'ownerPackage': ownerPackage,
    'topPackage': topPackage,
    'activePackage': activePackage,
    'leaseActive': leaseActive,
    if (sidecarPackage.isNotEmpty) 'sidecarPackage': sidecarPackage,
  };
}

/// Pure selection policy shared by the tool and tests.
ScreenDisplayInfo? selectRecognitionDisplay({
  required Map<String, dynamic> inventory,
  required String request,
  int? explicitDisplayId,
  String? targetPackage,
}) {
  final raw = inventory['displays'];
  final displays = raw is List
      ? raw
            .whereType<Map>()
            .map(
              (value) =>
                  ScreenDisplayInfo.fromMap(Map<String, dynamic>.from(value)),
            )
            .toList()
      : <ScreenDisplayInfo>[];
  if (displays.isEmpty) return null;
  if (explicitDisplayId != null) {
    for (final display in displays) {
      if (display.id == explicitDisplayId) return display;
    }
    return null;
  }

  final main = displays.firstWhere(
    (display) => display.isDefault || display.id == 0,
    orElse: () => displays.first,
  );
  final secondary = displays.where((display) => !display.isDefault).toList();
  final focusedId = inventory['focusedDisplayId'];
  final focused = displays
      .where((display) => display.id == focusedId)
      .cast<ScreenDisplayInfo?>()
      .firstWhere((display) => display != null, orElse: () => null);
  final lease = secondary.where((display) => display.leaseActive).toList();
  final targetLease = targetPackage == null || targetPackage.isEmpty
      ? null
      : lease
            .where(
              (display) =>
                  display.activePackage == targetPackage ||
                  display.ownerPackage == targetPackage,
            )
            .firstOrNull;

  switch (request) {
    case 'main':
      return main;
    case 'secondary':
      return targetLease ??
          (lease.isNotEmpty ? lease.first : null) ??
          (secondary.isNotEmpty ? secondary.first : null);
    case 'active':
      return focused ?? main;
    case 'auto':
    default:
      return targetLease ?? focused ?? main;
  }
}

class _Recognition {
  final String method;
  final String text;
  final Map<String, dynamic>? match;
  final List<dynamic> blocks;
  final int displayId;
  final Object? generation;
  final int? capturedAtMs;
  final int? screenW;
  final int? screenH;

  const _Recognition({
    required this.method,
    required this.text,
    this.match,
    this.blocks = const [],
    required this.displayId,
    this.generation,
    this.capturedAtMs,
    this.screenW,
    this.screenH,
  });
}
