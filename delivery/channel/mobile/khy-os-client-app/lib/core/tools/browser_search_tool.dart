import 'dart:async';

import '../services/device_control.dart';
import 'tool_engine.dart';

/// Search through the browser UI with accessibility evidence at every step.
///
/// This deliberately does not fall back to `open_url`: a search URL would hide
/// whether the query was actually entered and submitted, and would change the
/// user's browser navigation without the same readback guarantees.
ToolDef createBrowserSearchTool() {
  return ToolDef(
    name: 'browser_search',
    description: '在手机浏览器中搜索。打开浏览器、定位唯一搜索框、输入并回读校验后提交搜索。',
    inputSchema: {
      'type': 'object',
      'properties': {
        'query': {
          'type': 'string',
          'description': '搜索内容，1-500 个字符，不能包含控制字符',
          'minLength': 1,
          'maxLength': 500,
        },
        'browser': {
          'type': 'string',
          'description': '可选浏览器名称或包名，默认“浏览器”',
          'maxLength': 100,
        },
      },
      'required': ['query'],
    },
    permission: PermissionLevel.ask,
    tags: const ['browser', 'search', 'accessibility'],
    execute: (args) => _search(args),
  );
}

const _queryLimit = 500;
const _browserLimit = 100;
const _snapshotAttempts = 12;
const _snapshotPollInterval = Duration(milliseconds: 350);
final _controlCharacters = RegExp(r'[\u0000-\u001F\u007F-\u009F]');

Future<ToolResult> _search(Map<String, dynamic> args) async {
  final rawQuery = args['query'];
  if (rawQuery is! String || rawQuery.trim().isEmpty) {
    return ToolResult.fail('请提供非空搜索内容');
  }
  final query = rawQuery.trim();
  if (query.length > _queryLimit) {
    return ToolResult.fail('搜索内容不能超过 $_queryLimit 个字符');
  }
  if (_controlCharacters.hasMatch(query)) {
    return ToolResult.fail('搜索内容不能包含控制字符');
  }

  final rawBrowser = args['browser'] ?? '浏览器';
  if (rawBrowser is! String || rawBrowser.trim().isEmpty) {
    return ToolResult.fail('浏览器名称或包名不能为空');
  }
  final browser = rawBrowser.trim();
  if (browser.length > _browserLimit) {
    return ToolResult.fail('浏览器名称或包名不能超过 $_browserLimit 个字符');
  }
  if (_controlCharacters.hasMatch(browser)) {
    return ToolResult.fail('浏览器名称或包名不能包含控制字符');
  }

  final accessibility = await DeviceControl.accessibilityStatus();
  if (accessibility != AccessibilityStatus.ready) {
    return ToolResult.fail('无障碍服务未就绪，无法执行浏览器搜索');
  }

  final app = await DeviceControl.findApp(browser);
  if (app == null) {
    return ToolResult.fail('未找到可用浏览器：$browser');
  }
  final opened = await DeviceControl.openApp(app.packageName);
  if (!opened) {
    return ToolResult.fail('浏览器启动失败：${app.label}');
  }

  final initial = await _waitForSnapshot(app.packageName);
  if (initial == null) {
    return ToolResult.fail('浏览器启动后未读取到有效界面，搜索未执行');
  }
  final field = _selectSearchField(initial);
  if (field == null) {
    return ToolResult.fail('未能唯一确定浏览器搜索框，搜索未执行');
  }

  final focus = await _click(initial, field, '聚焦搜索框');
  if (!focus.success) return focus;

  final focused = await _waitForSnapshot(app.packageName);
  if (focused == null) {
    return ToolResult.fail('聚焦搜索框后未读取到有效界面，搜索未执行');
  }
  final currentField = _nodeById(focused, field.nodeId);
  if (currentField == null || !currentField.editable) {
    return ToolResult.fail('聚焦后的搜索框已变化，搜索未执行');
  }

  final input = await DeviceControl.a11ySetTextAndReadback(
    generation: focused.generation,
    windowId: focused.windowId,
    packageName: focused.packageName,
    nodeId: currentField.nodeId,
    fingerprint: currentField.fingerprint,
    text: query,
    timeoutMs: 2000,
  );
  if (input['success'] != true) {
    return _actionFailure('向搜索框输入内容失败', input);
  }
  if (input['verified'] != true || input['observedText'] != query) {
    return ToolResult.fail('搜索内容回读校验失败，未提交搜索，也未自动重试');
  }

  final beforeSubmit = await _waitForSnapshot(app.packageName);
  if (beforeSubmit == null) {
    return ToolResult.fail('输入搜索内容后未读取到有效界面，搜索未提交');
  }
  final submit = _selectSubmitButton(beforeSubmit);
  if (submit == null) {
    return ToolResult.fail('未能唯一确定浏览器搜索按钮，搜索未提交');
  }

  final submitted = await _click(beforeSubmit, submit, '提交搜索');
  if (!submitted.success) return submitted;
  return ToolResult.ok(
    'search_submitted',
    metadata: <String, dynamic>{
      'state': 'search_submitted',
      'browser': app.label,
      'package': app.packageName,
    },
  );
}

Future<ToolResult> _click(
  _BrowserSnapshot snapshot,
  _BrowserNode node,
  String action,
) async {
  final result = await DeviceControl.a11yClickNode(
    generation: snapshot.generation,
    windowId: snapshot.windowId,
    packageName: snapshot.packageName,
    nodeId: node.nodeId,
    fingerprint: node.fingerprint,
  );
  if (result['success'] == true) return ToolResult.ok(action);
  return _actionFailure('$action失败', result);
}

ToolResult _actionFailure(String message, Map<String, dynamic> result) {
  final unknown = result['dispatchMayHaveOccurred'] != false;
  final code = result['code']?.toString();
  final detail = result['message']?.toString();
  final suffix = StringBuffer();
  if (code != null && code.isNotEmpty) suffix.write('（$code）');
  if (detail != null && detail.isNotEmpty) suffix.write('：$detail');
  return ToolResult(
    success: false,
    output: unknown
        ? '$message，执行状态未知，未自动重试${suffix.toString()}'
        : '$message，未执行${suffix.toString()}',
    metadata: <String, dynamic>{
      'state': unknown ? 'unknown' : 'failed',
      'dispatchMayHaveOccurred': unknown,
    },
  );
}

Future<_BrowserSnapshot?> _waitForSnapshot(String packageName) async {
  for (var attempt = 0; attempt < _snapshotAttempts; attempt++) {
    if (attempt > 0) {
      await Future<void>.delayed(_snapshotPollInterval);
    }
    final raw = await DeviceControl.a11ySnapshot();
    final snapshot = _BrowserSnapshot.fromMap(raw);
    if (snapshot.success &&
        snapshot.packageName == packageName &&
        snapshot.generationValid) {
      return snapshot;
    }
  }
  return null;
}

_BrowserNode? _selectSearchField(_BrowserSnapshot snapshot) {
  final editable = snapshot.nodes
      .where((node) => node.editable && node.visible && node.enabled)
      .toList(growable: false);
  if (editable.isEmpty) return null;

  final focused = editable
      .where((node) => node.focused)
      .toList(growable: false);
  if (focused.length == 1) return focused.single;
  if (focused.length > 1) return null;

  final hinted = editable.where(_looksLikeSearchField).toList(growable: false);
  if (hinted.length == 1) return hinted.single;
  if (hinted.length > 1) return null;

  // A single editable field is unambiguous even when the browser does not
  // expose a search/address hint in its accessibility metadata.
  return editable.length == 1 ? editable.single : null;
}

bool _looksLikeSearchField(_BrowserNode node) {
  final hint = <String>[
    node.text,
    node.contentDescription,
    node.viewIdResourceName,
    node.className,
  ].join(' ').toLowerCase();
  return hint.contains('search') ||
      hint.contains('搜索') ||
      hint.contains('地址') ||
      hint.contains('omnibox') ||
      hint.contains('输入网址');
}

_BrowserNode? _selectSubmitButton(_BrowserSnapshot snapshot) {
  const labels = <String>{'搜索', '百度一下', 'search', 'go', 'submit'};
  final matches = snapshot.nodes
      .where((node) {
        if (!node.clickable || !node.visible || !node.enabled) return false;
        return <String>[
          node.text,
          node.contentDescription,
        ].map((value) => value.trim().toLowerCase()).any(labels.contains);
      })
      .toList(growable: false);
  return matches.length == 1 ? matches.single : null;
}

_BrowserNode? _nodeById(_BrowserSnapshot snapshot, String nodeId) {
  for (final node in snapshot.nodes) {
    if (node.nodeId == nodeId) return node;
  }
  return null;
}

class _BrowserSnapshot {
  const _BrowserSnapshot({
    required this.success,
    required this.packageName,
    required this.generation,
    required this.windowId,
    required this.nodes,
  });

  factory _BrowserSnapshot.fromMap(Map<String, dynamic> raw) {
    final rawNodes = raw['nodes'];
    return _BrowserSnapshot(
      success: raw['success'] == true,
      packageName: raw['packageName']?.toString() ?? '',
      generation: (raw['generation'] as num?)?.toInt() ?? 0,
      windowId: (raw['windowId'] as num?)?.toInt() ?? 0,
      nodes: rawNodes is List
          ? rawNodes
                .whereType<Map>()
                .map((node) => _BrowserNode.fromMap(node))
                .where(
                  (node) =>
                      node.nodeId.isNotEmpty && node.fingerprint.isNotEmpty,
                )
                .toList(growable: false)
          : const <_BrowserNode>[],
    );
  }

  final bool success;
  final String packageName;
  final int generation;
  final int windowId;
  final List<_BrowserNode> nodes;

  bool get generationValid => generation > 0 && windowId >= 0;
}

class _BrowserNode {
  const _BrowserNode({
    required this.nodeId,
    required this.fingerprint,
    required this.text,
    required this.contentDescription,
    required this.viewIdResourceName,
    required this.className,
    required this.editable,
    required this.clickable,
    required this.enabled,
    required this.visible,
    required this.focused,
  });

  factory _BrowserNode.fromMap(Map<Object?, Object?> raw) {
    return _BrowserNode(
      nodeId: raw['nodeId']?.toString() ?? '',
      fingerprint: raw['fingerprint']?.toString() ?? '',
      text: raw['text']?.toString() ?? '',
      contentDescription: raw['contentDescription']?.toString() ?? '',
      viewIdResourceName: raw['viewIdResourceName']?.toString() ?? '',
      className: raw['className']?.toString() ?? '',
      editable: raw['editable'] == true,
      clickable: raw['clickable'] == true,
      enabled: raw['enabled'] != false,
      visible: raw['visibleToUser'] != false,
      focused: raw['focused'] == true,
    );
  }

  final String nodeId;
  final String fingerprint;
  final String text;
  final String contentDescription;
  final String viewIdResourceName;
  final String className;
  final bool editable;
  final bool clickable;
  final bool enabled;
  final bool visible;
  final bool focused;
}
