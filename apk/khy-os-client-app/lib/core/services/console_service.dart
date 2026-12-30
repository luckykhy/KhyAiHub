import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:dio/dio.dart';
import 'package:flutter/services.dart';

import '../config/app_config.dart';
import '../family_vault/profile/family_vault_runtime.dart';
import '../gateway/amoo_bridge_adapter.dart';
import '../gateway/zen_gate.dart';
import 'conversation_db.dart';

/// 控制台状态：一条命令的结局。
///
/// 三类失败各有各的文案与处置，不混成「失败」——用户需要知道该改哪边：
/// 参数不合法 → 改命令；工具不可用 → 去授权；执行报错 → 读错误详情。
enum ConsoleStatus {
  ok,
  invalidArgs,
  toolUnavailable,
  execError,
  unknown;

  static ConsoleStatus parse(String? raw) {
    switch (raw) {
      case 'ok':
        return ConsoleStatus.ok;
      case 'invalid_args':
        return ConsoleStatus.invalidArgs;
      case 'tool_unavailable':
        return ConsoleStatus.toolUnavailable;
      case 'exec_error':
        return ConsoleStatus.execError;
      default:
        return ConsoleStatus.unknown;
    }
  }

  /// 顶部分类标签。
  String get label {
    switch (this) {
      case ConsoleStatus.ok:
        return '成功';
      case ConsoleStatus.invalidArgs:
        return '参数不合法';
      case ConsoleStatus.toolUnavailable:
        return '工具不可用';
      case ConsoleStatus.execError:
        return '执行报错';
      case ConsoleStatus.unknown:
        return '未知状态';
    }
  }

  /// 分类决定用户该做什么。
  String get remedy {
    switch (this) {
      case ConsoleStatus.ok:
        return '';
      case ConsoleStatus.invalidArgs:
        return '命令本身有问题：改参数后重发';
      case ConsoleStatus.toolUnavailable:
        return '命令没问题，但这里跑不了：补授权或换工具';
      case ConsoleStatus.execError:
        return '命令跑了但失败：看上面的错误详情';
      case ConsoleStatus.unknown:
        return '状态未知，原样保留供排查';
    }
  }

  bool get isOk => this == ConsoleStatus.ok;
}

/// 命令来源。手动敲的和 Amoo 产出的走同一条通道，记录里用这个区分。
const String kConsoleOriginManual = 'manual';
const String kConsoleOriginAmoo = 'amoo';

/// 服务端经出向链路（`BridgeLink`）下发的一条指令。
///
/// WHY 单独一个取值而不是并进 manual：`console_history.jsonl` 是共享历史，
/// 「这条是谁按下的」必须一眼可辨。把远程下发的指令记成「手动」，事后追责时
/// 分不清是人敲的还是 PC 推的。
const String kConsoleOriginLink = 'link';

/// 可空是因为这个值来自原生响应里的一个字段：字段缺失时它是 null，
/// 而那正是最需要给出一个确定答案的时刻。
String consoleOriginLabel(String? origin) {
  if (origin == kConsoleOriginAmoo) return '协作';
  if (origin == kConsoleOriginLink) return '链路';
  return '手动';
}

/// Display-only brand neutralization. Canonical records and [ConsoleEntry.raw]
/// must never be passed through this helper before storage or execution.
String neutralizeConsoleText(String text) {
  return text
      .replaceAll(RegExp('amoobridge', caseSensitive: false), '协作通道')
      .replaceAll(RegExp('amoo', caseSensitive: false), '协作')
      .replaceAll(RegExp('assistant_', caseSensitive: false), '协作_');
}

/// Returns a neutralized copy of a console-visible JSON value. The input is
/// deliberately not mutated: the same map may be a canonical record elsewhere.
Object? neutralizeConsoleValue(Object? value) {
  if (value is String) return neutralizeConsoleText(value);
  if (value is List) {
    return value.map(neutralizeConsoleValue).toList(growable: false);
  }
  if (value is Map) {
    final out = <String, dynamic>{};
    for (final entry in value.entries) {
      out[neutralizeConsoleText(entry.key.toString())] = neutralizeConsoleValue(
        entry.value,
      );
    }
    return out;
  }
  return value;
}

String neutralizeConsoleDisplay(String input) => neutralizeConsoleText(input);

/// Returns a neutralized JSON string for display. Canonical input objects are
/// copied, never mutated.
String neutralizeConsoleJson(Object? input) {
  try {
    final value = input is String ? jsonDecode(input) : input;
    return jsonEncode(neutralizeConsoleValue(value));
  } catch (_) {
    return neutralizeConsoleText(input.toString());
  }
}

/// 这段文本是一条本地命令，而不是一句给 amoo 的话吗？
///
/// 判据与原生侧 `AmooLoop.looksLikeCommand` 逐条对应（那边问的是
/// `KhyConsole.prepare` 有没有认出 tool 字段）： trim 后以 `{` 开头、能解析成
/// 对象、且 `tool` 是非空字符串。三缺一即「不是命令」。
///
/// 为什么值得在 Dart 侧也判一次：聊天页的 amoo 发送面板原来把任何文本都
/// `shareText` 出去，于是粘进来的 JSON 命令会跳去 amoo 的分享页——它本来在
/// 本机就能跑，跑完还该以卡片形式回到控制台里。判定必须发生在**跳之前**，
/// 而跳是 Dart 侧发起的。
///
/// 保守方向选「不像命令」：一句以 `{` 开头的人话不会被误判成命令，最多多跳
/// 一次；而反过来会把一句提问送去执行，那是拿用户的话当命令跑。
bool looksLikeConsoleCommand(String text) {
  final t = text.trim();
  if (t.isEmpty || !t.startsWith('{')) return false;
  try {
    final v = jsonDecode(t);
    if (v is! Map) return false;
    final tool = v['tool'];
    return tool is String && tool.trim().isNotEmpty;
  } catch (_) {
    return false;
  }
}

/// 一条命令的完整记录：请求 + 响应 + 结局。
class ConsoleEntry {
  final String id;
  final int ts;
  final String origin;
  final String tool;
  final String raw;
  final Map<String, dynamic> args;
  final String statusRaw;
  final String error;
  final String hint;
  final String needsAuth;
  final String capabilityNote;
  final Map<String, dynamic> result;
  final String recordKind;
  final String? intentId;
  final String? suggestionId;
  final String? rawSha256;
  final String? receiptId;
  final String errorStack;

  /// Native records are append-only and may gain fields before this client is
  /// updated. Keep the complete original map so [toJson] never silently drops
  /// those fields when a record is displayed or re-serialized.
  final Map<String, dynamic> original;

  /// False only when consoleExec returned a lightweight receipt but the full
  /// command record could not be read back. This is different from a channel
  /// failure, which is represented by a null return from [ConsoleService.exec].
  final bool receiptReadable;
  final String receiptError;

  const ConsoleEntry({
    required this.id,
    required this.ts,
    required this.origin,
    required this.tool,
    required this.raw,
    required this.args,
    required this.statusRaw,
    required this.error,
    required this.hint,
    required this.needsAuth,
    required this.capabilityNote,
    required this.result,
    this.recordKind = 'command',
    this.intentId,
    this.suggestionId,
    this.rawSha256,
    this.receiptId,
    this.errorStack = '',
    this.original = const <String, dynamic>{},
    this.receiptReadable = true,
    this.receiptError = '',
  });

  factory ConsoleEntry.fromMap(Map<String, dynamic> m) {
    final result = _mapOf(m['result']);
    final stack = (m['error_stack'] ?? result['error_stack'] ?? '').toString();
    return ConsoleEntry(
      id: (m['id'] ?? '').toString(),
      ts: (m['ts'] is num) ? (m['ts'] as num).toInt() : 0,
      origin: (m['origin'] ?? kConsoleOriginManual).toString(),
      tool: (m['tool'] ?? '').toString(),
      raw: (m['raw'] ?? '').toString(),
      args: _mapOf(m['args']),
      statusRaw: (m['status'] ?? 'unknown').toString(),
      error: (m['error'] ?? '').toString(),
      hint: (m['hint'] ?? '').toString(),
      needsAuth: (m['needs_auth'] ?? '').toString(),
      capabilityNote: (m['capability_note'] ?? '').toString(),
      result: result,
      recordKind: (m['record_kind'] ?? 'command').toString(),
      intentId: _nullableString(m['intent_id']),
      suggestionId: _nullableString(m['suggestion_id']),
      rawSha256: _nullableString(m['raw_sha256']),
      receiptId: _nullableString(m['receipt_id']),
      errorStack: stack,
      original: _mapOf(m),
      receiptReadable: m['receipt_readable'] != false,
      receiptError: (m['receipt_error'] ?? '').toString(),
    );
  }

  ConsoleStatus get status => ConsoleStatus.parse(statusRaw);
  bool get isAmoo => origin == kConsoleOriginAmoo;

  /// 时间戳 → 「14:03:22」。
  String get timeText {
    final d = DateTime.fromMillisecondsSinceEpoch(ts);
    String two(int n) => n.toString().padLeft(2, '0');
    return '${two(d.hour)}:${two(d.minute)}:${two(d.second)}';
  }

  /// The complete record, including unknown native fields. [raw] is copied
  /// verbatim; it is never parsed, normalized, or replaced with `{}`.
  Map<String, dynamic> toJson() {
    return <String, dynamic>{
      ...original,
      'id': id,
      if (ts != 0) 'ts': ts,
      'origin': origin,
      'record_kind': recordKind,
      'tool': tool,
      'raw': raw,
      'args': args,
      'status': statusRaw,
      'error': error,
      'hint': hint,
      'needs_auth': needsAuth,
      'capability_note': capabilityNote,
      'result': result,
      if (intentId != null) 'intent_id': intentId,
      if (suggestionId != null) 'suggestion_id': suggestionId,
      if (rawSha256 != null) 'raw_sha256': rawSha256,
      if (receiptId != null) 'receipt_id': receiptId,
      if (errorStack.isNotEmpty) 'error_stack': errorStack,
      if (!receiptReadable) 'receipt_readable': false,
      if (receiptError.isNotEmpty) 'receipt_error': receiptError,
    };
  }

  /// Raw JSON view. Encoding failures remain visible and retain the exact raw
  /// command; silently returning `{}` would destroy the only reproducible input.
  String get rawJson {
    try {
      return jsonEncode(toJson());
    } catch (error) {
      try {
        return jsonEncode(<String, dynamic>{
          'record_kind': recordKind,
          'raw': raw,
          'serialization_error': '$error',
        });
      } catch (_) {
        return '{"record_kind":"command","raw":"<unencodable>",'
            '"serialization_error":"rawJson encoding failed"}';
      }
    }
  }

  List<int> get stdoutBytes => _resultBytes('out_b64', 'out');
  List<int> get stderrBytes => _resultBytes('err_b64', 'err');
  String get stdoutText => _decodeUtf8(stdoutBytes);
  String get stderrText => _decodeUtf8(stderrBytes);

  /// Declared byte counts win when native supplied them: truncated output may
  /// have no decodable payload, and the count is still useful evidence.
  int get stdoutByteLength => _declaredBytes('out_bytes', stdoutBytes);
  int get stderrByteLength => _declaredBytes('err_bytes', stderrBytes);
  int get outBytes => stdoutByteLength;
  int get errBytes => stderrByteLength;
  String get outText => stdoutText;
  String get errText => stderrText;

  bool get stdoutTruncated =>
      result['out_truncated'] == true ||
      result['stdout_truncated'] == true ||
      result['truncated'] == true;
  bool get stderrTruncated =>
      result['err_truncated'] == true ||
      result['stderr_truncated'] == true ||
      result['truncated'] == true;
  int? get exitCode {
    final value = result['exit'] ?? result['exit_code'];
    return value is num ? value.toInt() : null;
  }

  bool get timedOut =>
      result['timed_out'] == true || result['timedOut'] == true;

  String get resultErrorStack => errorStack.isNotEmpty
      ? errorStack
      : (result['error_stack'] ?? '').toString();

  ConsoleEntry copyWithReceiptReadability({
    required bool readable,
    String error = '',
  }) {
    final next = Map<String, dynamic>.from(original)
      ..['receipt_readable'] = readable
      ..['receipt_error'] = error;
    return ConsoleEntry.fromMap(next);
  }

  List<int> _resultBytes(String b64Key, String textKey) {
    final b64 = result[b64Key];
    if (b64 is String && b64.isNotEmpty) {
      try {
        return base64Decode(base64.normalize(b64));
      } catch (_) {
        // Fall through to the textual representation. A bad base64 field must
        // not hide otherwise usable output.
      }
    }
    final text = result[textKey];
    if (text is String) return utf8.encode(text);
    if (text is List) {
      return text
          .whereType<num>()
          .map((v) => v.toInt())
          .toList(growable: false);
    }
    return const <int>[];
  }

  int _declaredBytes(String key, List<int> decoded) {
    final value = result[key];
    return value is num ? value.toInt() : decoded.length;
  }

  static String _decodeUtf8(List<int> bytes) {
    try {
      return utf8.decode(bytes, allowMalformed: true);
    } catch (_) {
      return '';
    }
  }

  static String? _nullableString(dynamic value) {
    if (value == null) return null;
    final text = value.toString();
    return text.isEmpty ? null : text;
  }

  static Map<String, dynamic> _mapOf(dynamic v) {
    if (v is Map) return Map<String, dynamic>.from(v);
    return <String, dynamic>{};
  }
}

/// 工具面板里的一项。
class ConsoleTool {
  final String name;
  final String desc;
  final String group;
  final List<String> required;
  final List<List<String>> optional;
  final List<String> oneOf;
  final bool needsA11y;
  final bool available;

  const ConsoleTool({
    required this.name,
    required this.desc,
    required this.group,
    required this.required,
    required this.optional,
    required this.oneOf,
    required this.needsA11y,
    required this.available,
  });

  factory ConsoleTool.fromMap(Map<String, dynamic> m) {
    // required 与 optional 都是 [name, type] 二元组：原生的 schema 给必填参数
    // 也带了类型，少了类型就没法在调用前挡住「数字传给了字符串参数」。
    List<String> reqNames(dynamic v) {
      if (v is! List) return const <String>[];
      final out = <String>[];
      for (final e in v) {
        if (e is List && e.isNotEmpty) {
          out.add(e[0].toString());
        } else if (e != null) {
          out.add(e.toString());
        }
      }
      return out;
    }

    final opt = <List<String>>[];
    final rawOpt = m['optional'];
    if (rawOpt is List) {
      for (final e in rawOpt) {
        if (e is List && e.isNotEmpty) {
          opt.add([e[0].toString(), e.length > 1 ? e[1].toString() : 'any']);
        }
      }
    }
    return ConsoleTool(
      name: (m['name'] ?? '').toString(),
      desc: (m['desc'] ?? '').toString(),
      group: (m['group'] ?? '').toString(),
      required: reqNames(m['required']),
      optional: opt,
      oneOf: reqNames(m['one_of']),
      needsA11y: m['needs_a11y'] == true,
      available: m['available'] != false,
    );
  }

  /// 一条可以直接粘进输入框的示例命令。
  String get sample {
    final args = <String, dynamic>{};
    for (final r in required) {
      args[r] = _sampleFor(r);
    }
    if (required.isEmpty && oneOf.isNotEmpty) {
      args[oneOf.first] = _sampleFor(oneOf.first);
    }
    return jsonEncode({'tool': name, 'args': args});
  }

  /// 示例取值。坐标类给数字、其余给字符串——给错了类型反而误导。
  Object _sampleFor(String arg) {
    switch (arg) {
      case 'path':
        return '/sdcard/khy-os';
      case 'dest':
        return '/sdcard/khy-os/copy.txt';
      case 'out':
        return '/sdcard/khy-os/out.zip';
      case 'cmd':
        return 'echo hello';
      case 'text':
        return '你好';
      case 'content':
        return 'hello';
      case 'url':
        return 'https://example.com';
      case 'package':
        return 'com.stepos.ailauncher';
      case 'name':
        return 'demo';
      case 'value':
        return 'demo-value';
      case 'code':
        return '000000';
      case 'prompt':
        return '现在手机电量多少？';
      case 'x':
      case 'y':
      case 'x1':
      case 'y1':
      case 'x2':
      case 'y2':
        return 100;
      default:
        return '';
    }
  }
}

/// 一条常用指令。
class ConsoleFavorite {
  final String id;
  final String label;
  final String json;
  final String tool;

  const ConsoleFavorite({
    required this.id,
    required this.label,
    required this.json,
    required this.tool,
  });

  factory ConsoleFavorite.fromMap(Map<String, dynamic> m) => ConsoleFavorite(
    id: (m['id'] ?? '').toString(),
    label: (m['label'] ?? '').toString(),
    json: (m['json'] ?? '').toString(),
    tool: (m['tool'] ?? '').toString(),
  );
}

/// 导出结果。
class ConsoleExport {
  final bool ok;
  final String path;
  final int lines;
  final String error;

  const ConsoleExport({
    required this.ok,
    required this.path,
    required this.lines,
    required this.error,
  });

  factory ConsoleExport.fromMap(Map<String, dynamic> m) => ConsoleExport(
    ok: m['ok'] == true,
    path: (m['path'] ?? '').toString(),
    lines: (m['lines'] is num) ? (m['lines'] as num).toInt() : 0,
    error: (m['error'] ?? '').toString(),
  );
}

/// 唤起 Amoo 的结果。
class AmooSummonResult {
  final bool ok;
  final bool loopRunning;
  final bool contextAttached;
  final List<String> notes;

  const AmooSummonResult({
    required this.ok,
    required this.loopRunning,
    required this.contextAttached,
    required this.notes,
  });

  factory AmooSummonResult.fromMap(Map<String, dynamic> m) {
    final notes = <String>[];
    final raw = m['notes'];
    if (raw is List) {
      for (final e in raw) {
        notes.add(e.toString());
      }
    }
    return AmooSummonResult(
      ok: m['ok'] == true,
      loopRunning: m['loop_running'] == true,
      contextAttached: m['context_attached'] == true,
      notes: notes,
    );
  }
}

/// 重置令牌的回执。
///
/// 只有指纹（前 8 位 + 生效时间戳）过这条通道——完整令牌只存在于设备上的
/// token.txt，PC 侧自己读。把全文送进界面或日志，等于给截图和日志 readers
/// 发一份凭证。
class ConsoleTokenReset {
  final bool ok;
  final String oldFingerprint;
  final String newFingerprint;
  final int oldFpAt;
  final int newFpAt;
  final int oldAgeMs;

  /// 新令牌是否落盘。false = 只在手机内存里，PC 侧拿到的还是盘上的旧值。
  final bool persisted;
  final String error;

  const ConsoleTokenReset({
    required this.ok,
    required this.oldFingerprint,
    required this.newFingerprint,
    required this.oldFpAt,
    required this.newFpAt,
    required this.oldAgeMs,
    required this.persisted,
    required this.error,
  });

  factory ConsoleTokenReset.fromMap(Map<String, dynamic> m) =>
      ConsoleTokenReset(
        ok: m['ok'] == true,
        oldFingerprint: (m['old_fingerprint'] ?? '').toString(),
        newFingerprint: (m['new_fingerprint'] ?? '').toString(),
        oldFpAt: (m['old_fp_at'] is num) ? (m['old_fp_at'] as num).toInt() : 0,
        newFpAt: (m['new_fp_at'] is num) ? (m['new_fp_at'] as num).toInt() : 0,
        oldAgeMs: (m['old_age_ms'] is num)
            ? (m['old_age_ms'] as num).toInt()
            : -1,
        persisted: m['persisted'] == true,
        error: (m['error'] ?? '').toString(),
      );

  String get oldTimeText => _fmt(oldFpAt);
  String get newTimeText => _fmt(newFpAt);

  static String _fmt(int ms) {
    if (ms <= 0) return '未知';
    final d = DateTime.fromMillisecondsSinceEpoch(ms);
    String two(int n) => n.toString().padLeft(2, '0');
    return '${two(d.hour)}:${two(d.minute)}:${two(d.second)}';
  }
}

/// 一页历史记录，连同它的存储位置一起返回。///
/// 为什么要把 path/shared 带出来：共享目录（/sdcard/bridge-amoobridge）不可写时，
/// 原生侧会静默回退到 App 私有目录。那时「khy-os 与 Amoo 读写同一份记录」这个
/// 前提已经不成立，而界面上看不出任何差别——正是最难查的那类静默失败。
/// 所以这两个字段必须原样送到界面，让用户能看见。
class ConsoleHistoryPage {
  final List<ConsoleEntry> entries;

  /// 历史文件的实际绝对路径。
  final String path;

  /// 是否落在共享目录（false = 已回退到 App 私有目录，Amoo 侧读不到）。
  final bool shared;

  const ConsoleHistoryPage({
    required this.entries,
    required this.path,
    required this.shared,
  });
}

const String kConsoleRecordKindCommand = 'command';
const String kConsoleRecordKindAiTurn = 'console_ai_turn';
const String kConsoleRecordKindExecReceipt = 'console_exec_receipt';
const String kConsoleRecordKindAiAudit = 'console_ai_audit';

/// Strict model-output contract. The model may only return this shape; local
/// ids are generated here and never accepted from model-authored fields.
class ConsoleIntentTarget {
  final String? conversationId;
  final String? workspace;
  final List<String> selection;
  final List<String> entryIds;

  const ConsoleIntentTarget({
    this.conversationId,
    this.workspace,
    this.selection = const <String>[],
    this.entryIds = const <String>[],
  });

  ConsoleIntentTarget copyWith({String? workspace}) => ConsoleIntentTarget(
    conversationId: conversationId,
    workspace: workspace ?? this.workspace,
    selection: selection,
    entryIds: entryIds,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    if (conversationId != null) 'conversationId': conversationId,
    if (workspace != null) 'workspace': workspace,
    if (selection.isNotEmpty) 'selection': selection,
    'entryIds': entryIds,
  };
}

class ConsoleIntentFinding {
  final String severity;
  final String title;
  final List<String> evidenceEntryIds;

  const ConsoleIntentFinding({
    required this.severity,
    required this.title,
    required this.evidenceEntryIds,
  });

  Map<String, dynamic> toJson() => <String, dynamic>{
    'severity': severity,
    'title': title,
    'evidenceEntryIds': evidenceEntryIds,
  };
}

class ConsoleIntentSuggestion {
  final String id;
  final String title;
  final String reason;
  final String tool;
  final Map<String, dynamic> args;

  const ConsoleIntentSuggestion({
    required this.id,
    required this.title,
    required this.reason,
    required this.tool,
    required this.args,
  });

  String get raw => jsonEncode(<String, dynamic>{'tool': tool, 'args': args});

  Map<String, dynamic> toModelJson() => <String, dynamic>{
    'title': title,
    'reason': reason,
    'tool': tool,
    'args': args,
  };

  Map<String, dynamic> toJson() => <String, dynamic>{
    'suggestion_id': id,
    ...toModelJson(),
  };
}

class ConsoleIntentParams {
  final String answer;
  final List<ConsoleIntentFinding> findings;
  final List<ConsoleIntentSuggestion> suggestions;
  final List<String> limitations;

  const ConsoleIntentParams({
    required this.answer,
    required this.findings,
    required this.suggestions,
    required this.limitations,
  });

  Map<String, dynamic> toModelJson() => <String, dynamic>{
    'answer': answer,
    'findings': findings.map((e) => e.toJson()).toList(growable: false),
    'suggestedCommands': suggestions
        .map((e) => e.toModelJson())
        .toList(growable: false),
    'limitations': limitations,
  };

  Map<String, dynamic> toJson() => <String, dynamic>{
    'answer': answer,
    'findings': findings.map((e) => e.toJson()).toList(growable: false),
    'suggestedCommands': suggestions
        .map((e) => e.toJson())
        .toList(growable: false),
    'limitations': limitations,
  };
}

class ConsoleIntent {
  final int version;
  final String intent;
  final ConsoleIntentTarget target;
  final ConsoleIntentParams params;
  final String risk;
  final bool needConfirm;
  final String snapshotId;
  final String intentId;

  const ConsoleIntent({
    required this.version,
    required this.intent,
    required this.target,
    required this.params,
    required this.risk,
    required this.needConfirm,
    required this.snapshotId,
    required this.intentId,
  });

  ConsoleIntent copyWithTarget(ConsoleIntentTarget target) => ConsoleIntent(
    version: version,
    intent: intent,
    target: target,
    params: params,
    risk: risk,
    needConfirm: needConfirm,
    snapshotId: snapshotId,
    intentId: intentId,
  );

  ConsoleIntent copyWithSnapshotId(String snapshotId) => ConsoleIntent(
    version: version,
    intent: intent,
    target: target,
    params: params,
    risk: risk,
    needConfirm: needConfirm,
    snapshotId: snapshotId,
    intentId: intentId,
  );

  Map<String, dynamic> toModelJson() => <String, dynamic>{
    'version': version,
    'intent': intent,
    'target': target.toJson(),
    'params': params.toModelJson(),
    'risk': risk,
    'need_confirm': needConfirm,
    'snapshot_id': snapshotId,
  };

  Map<String, dynamic> toJson() => <String, dynamic>{
    ...toModelJson(),
    'intent_id': intentId,
    'params': params.toJson(),
  };
}

class ConsoleIntentParseException implements Exception {
  const ConsoleIntentParseException(this.message);
  final String message;

  @override
  String toString() => 'ConsoleIntentParseException: $message';
}

abstract final class ConsoleIntentParser {
  static const int maxMessageChars = 262144;
  static const int maxAnswerChars = 12000;
  static const int maxSuggestions = 12;
  static const int maxFindings = 32;
  static const int maxLimitations = 32;
  static const int maxCommandBytes = 16384;
  static const int maxStringFieldChars = 2000;

  static int _idCounter = 0;

  static String newIntentId() => _newId('intent');
  static String newSuggestionId() => _newId('suggestion');

  static String _newId(String prefix) {
    _idCounter = (_idCounter + 1) & 0x7fffffff;
    return '${prefix}_${DateTime.now().microsecondsSinceEpoch}_$_idCounter';
  }

  static ConsoleIntent parse(String message, {String? intentId}) {
    final text = message.trim();
    if (text.isEmpty) {
      throw const ConsoleIntentParseException('模型回复为空');
    }
    if (text.length > maxMessageChars) {
      throw const ConsoleIntentParseException('模型回复超过大小上限');
    }
    if (!text.startsWith('{') || !text.endsWith('}')) {
      throw const ConsoleIntentParseException('模型回复必须是单个 JSON 对象，不能包含说明或代码围栏');
    }

    final Object? decoded;
    try {
      decoded = jsonDecode(text);
    } catch (error) {
      throw ConsoleIntentParseException('模型回复不是合法 JSON：$error');
    }
    _rejectDuplicateKeys(text);
    if (decoded is! Map) {
      throw const ConsoleIntentParseException('模型回复顶层必须是对象');
    }
    final root = Map<String, dynamic>.from(decoded);
    if (root.containsKey('tool_calls') || root.containsKey('function_call')) {
      throw const ConsoleIntentParseException('模型回复包含工具调用，而不是意图 JSON');
    }
    _exactKeys(root, const <String>{
      'version',
      'intent',
      'target',
      'params',
      'risk',
      'need_confirm',
      'snapshot_id',
    }, 'root');

    if (root['version'] is! int || root['version'] != 1) {
      throw const ConsoleIntentParseException('version 必须是整数 1');
    }
    final intent = _enumString(root['intent'], const {
      'qa',
      'diagnose',
    }, 'intent');
    final risk = _enumString(root['risk'], const {
      'low',
      'medium',
      'high',
    }, 'risk');
    if (root['need_confirm'] is! bool) {
      throw const ConsoleIntentParseException('need_confirm 必须是布尔值');
    }
    final snapshotId = _string(root['snapshot_id'], 'snapshot_id');

    final target = _object(root['target'], 'target');
    _exactKeys(
      target,
      const {'conversationId', 'workspace', 'selection', 'entryIds'},
      'target',
      required: const {'entryIds'},
    );
    final targetModel = ConsoleIntentTarget(
      conversationId: target.containsKey('conversationId')
          ? _string(target['conversationId'], 'target.conversationId')
          : null,
      workspace: target.containsKey('workspace')
          ? _string(target['workspace'], 'target.workspace')
          : null,
      selection: target.containsKey('selection')
          ? _stringList(target['selection'], 'target.selection')
          : const <String>[],
      entryIds: _stringList(target['entryIds'], 'target.entryIds'),
    );

    final params = _object(root['params'], 'params');
    _exactKeys(params, const {
      'answer',
      'findings',
      'suggestedCommands',
      'limitations',
    }, 'params');
    final answer = _string(params['answer'], 'params.answer');
    if (answer.length > maxAnswerChars) {
      throw const ConsoleIntentParseException('params.answer 超过大小上限');
    }

    final findingsRaw = _list(params['findings'], 'params.findings');
    if (findingsRaw.length > maxFindings) {
      throw const ConsoleIntentParseException('params.findings 数量超过上限');
    }
    final findings = <ConsoleIntentFinding>[];
    for (var i = 0; i < findingsRaw.length; i++) {
      final item = _object(findingsRaw[i], 'params.findings[$i]');
      _exactKeys(item, const {
        'severity',
        'title',
        'evidenceEntryIds',
      }, 'params.findings[$i]');
      findings.add(
        ConsoleIntentFinding(
          severity: _enumString(item['severity'], const {
            'info',
            'warning',
            'error',
          }, 'params.findings[$i].severity'),
          title: _boundedString(item['title'], 'params.findings[$i].title'),
          evidenceEntryIds: _stringList(
            item['evidenceEntryIds'],
            'params.findings[$i].evidenceEntryIds',
          ),
        ),
      );
    }

    final suggestionsRaw = _list(
      params['suggestedCommands'],
      'params.suggestedCommands',
    );
    if (suggestionsRaw.length > maxSuggestions) {
      throw const ConsoleIntentParseException(
        'params.suggestedCommands 数量超过上限',
      );
    }
    final suggestions = <ConsoleIntentSuggestion>[];
    for (var i = 0; i < suggestionsRaw.length; i++) {
      final item = _object(suggestionsRaw[i], 'params.suggestedCommands[$i]');
      _exactKeys(item, const {
        'title',
        'reason',
        'tool',
        'args',
      }, 'params.suggestedCommands[$i]');
      final args = _object(item['args'], 'params.suggestedCommands[$i].args');
      final encodedArgs = utf8.encode(jsonEncode(args));
      if (encodedArgs.length > maxCommandBytes) {
        throw const ConsoleIntentParseException('建议命令超过大小上限');
      }
      suggestions.add(
        ConsoleIntentSuggestion(
          id: newSuggestionId(),
          title: _boundedString(
            item['title'],
            'params.suggestedCommands[$i].title',
          ),
          reason: _boundedString(
            item['reason'],
            'params.suggestedCommands[$i].reason',
          ),
          tool: _boundedString(
            item['tool'],
            'params.suggestedCommands[$i].tool',
          ),
          args: args,
        ),
      );
    }

    final limitations = _stringList(
      params['limitations'],
      'params.limitations',
    );
    if (limitations.length > maxLimitations) {
      throw const ConsoleIntentParseException('params.limitations 数量超过上限');
    }

    return ConsoleIntent(
      version: 1,
      intent: intent,
      target: targetModel,
      params: ConsoleIntentParams(
        answer: answer,
        findings: findings,
        suggestions: suggestions,
        limitations: limitations,
      ),
      risk: risk,
      needConfirm: root['need_confirm'] as bool,
      snapshotId: snapshotId,
      intentId: intentId ?? newIntentId(),
    );
  }

  static Map<String, dynamic> _object(Object? value, String path) {
    if (value is! Map) {
      throw ConsoleIntentParseException('$path 必须是对象');
    }
    return Map<String, dynamic>.from(value);
  }

  static List<dynamic> _list(Object? value, String path) {
    if (value is! List) {
      throw ConsoleIntentParseException('$path 必须是数组');
    }
    return value;
  }

  static String _string(Object? value, String path) {
    if (value is! String) {
      throw ConsoleIntentParseException('$path 必须是字符串');
    }
    return value;
  }

  static String _boundedString(Object? value, String path) {
    final text = _string(value, path);
    if (text.length > maxStringFieldChars) {
      throw ConsoleIntentParseException('$path 超过大小上限');
    }
    return text;
  }

  static String _enumString(Object? value, Set<String> allowed, String path) {
    final text = _string(value, path);
    if (!allowed.contains(text)) {
      throw ConsoleIntentParseException('$path 必须是 ${allowed.join('/')} 之一');
    }
    return text;
  }

  static List<String> _stringList(Object? value, String path) {
    final list = _list(value, path);
    final out = <String>[];
    for (var i = 0; i < list.length; i++) {
      if (list[i] is! String) {
        throw ConsoleIntentParseException('$path[$i] 必须是字符串');
      }
      out.add(list[i] as String);
    }
    return out;
  }

  static void _exactKeys(
    Map<String, dynamic> value,
    Set<String> allowed,
    String path, {
    Set<String> required = const <String>{},
  }) {
    for (final key in value.keys) {
      if (!allowed.contains(key)) {
        throw ConsoleIntentParseException('$path 包含未允许字段 $key');
      }
    }
    for (final key in required) {
      if (!value.containsKey(key)) {
        throw ConsoleIntentParseException('$path 缺少字段 $key');
      }
    }
    if (required.length == allowed.length) {
      for (final key in allowed) {
        if (!value.containsKey(key)) {
          throw ConsoleIntentParseException('$path 缺少字段 $key');
        }
      }
    }
  }

  /// Dart's jsonDecode keeps the last duplicate key. Scan the original text as
  /// well so `{"a":1,"a":2}` can never be accepted as `{"a":2}`.
  static void _rejectDuplicateKeys(String text) {
    _DuplicateKeyScanner(text).scan();
  }
}

class _DuplicateKeyScanner {
  _DuplicateKeyScanner(this.source);

  final String source;
  int index = 0;

  void scan() {
    _ws();
    _value();
    _ws();
    if (index != source.length) {
      throw const ConsoleIntentParseException('JSON 对象后存在多余内容');
    }
  }

  void _value() {
    _ws();
    if (index >= source.length) _fail('缺少 JSON 值');
    switch (source[index]) {
      case '{':
        _object();
      case '[':
        _array();
      case '"':
        _string();
      default:
        _primitive();
    }
  }

  void _object() {
    index++;
    _ws();
    if (_take('}')) return;
    final keys = <String>{};
    while (true) {
      _ws();
      final key = _string();
      if (!keys.add(key)) {
        throw ConsoleIntentParseException('JSON 对象包含重复字段 $key');
      }
      _ws();
      _expect(':');
      _value();
      _ws();
      if (_take('}')) return;
      _expect(',');
    }
  }

  void _array() {
    index++;
    _ws();
    if (_take(']')) return;
    while (true) {
      _value();
      _ws();
      if (_take(']')) return;
      _expect(',');
    }
  }

  String _string() {
    final start = index;
    _expect('"');
    while (index < source.length) {
      final char = source[index++];
      if (char == r'\') {
        if (index >= source.length) _fail('字符串转义不完整');
        index++;
      } else if (char == '"') {
        return jsonDecode(source.substring(start, index)) as String;
      }
    }
    _fail('字符串未闭合');
  }

  void _primitive() {
    final start = index;
    while (index < source.length) {
      final char = source[index];
      if (char == ',' || char == '}' || char == ']' || _isWs(char)) break;
      index++;
    }
    if (start == index) _fail('JSON 值格式不正确');
  }

  void _ws() {
    while (index < source.length && _isWs(source[index])) {
      index++;
    }
  }

  bool _take(String char) {
    if (index < source.length && source[index] == char) {
      index++;
      return true;
    }
    return false;
  }

  void _expect(String char) {
    if (!_take(char)) _fail('期望字符 $char');
  }

  bool _isWs(String char) =>
      char == ' ' || char == '\n' || char == '\r' || char == '\t';

  Never _fail(String message) {
    throw ConsoleIntentParseException(message);
  }
}

ConsoleIntent parseConsoleIntent(String message, {String? intentId}) =>
    ConsoleIntentParser.parse(message, intentId: intentId);

enum ConsolePolicyDecision { allowed, denied, unknown }

class ConsoleReadOnlyPolicyResult {
  final ConsolePolicyDecision decision;
  final String reason;
  final String policyVersion;

  const ConsoleReadOnlyPolicyResult({
    required this.decision,
    required this.reason,
    required this.policyVersion,
  });

  bool get allowed => decision == ConsolePolicyDecision.allowed;
  bool get denied => decision == ConsolePolicyDecision.denied;
  bool get unknown => decision == ConsolePolicyDecision.unknown;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'decision': decision.name,
    'allowed': allowed,
    'reason': reason,
    'policy_version': policyVersion,
  };
}

abstract final class ConsoleReadOnlyPolicy {
  static const String policyVersion = 'console-readonly-v1';
  static const Set<String> phaseOneAllowlist = <String>{
    'info',
    'ls',
    'read',
    'stat',
    'a11y_dump',
    'ui_dump',
    'shot',
  };

  static ConsoleReadOnlyPolicyResult evaluate(
    String tool,
    Map<String, dynamic> args,
  ) {
    final name = tool.trim().toLowerCase();
    if (name.isEmpty) {
      return const ConsoleReadOnlyPolicyResult(
        decision: ConsolePolicyDecision.denied,
        reason: '工具名为空',
        policyVersion: policyVersion,
      );
    }
    if (_isAssistantFamily(name)) {
      return ConsoleReadOnlyPolicyResult(
        decision: ConsolePolicyDecision.denied,
        reason: '协作助手族工具不能由模型建议直接执行',
        policyVersion: policyVersion,
      );
    }
    if (_knownMutating.contains(name)) {
      return ConsoleReadOnlyPolicyResult(
        decision: ConsolePolicyDecision.denied,
        reason: '第一阶段只允许只读工具',
        policyVersion: policyVersion,
      );
    }
    if (!phaseOneAllowlist.contains(name)) {
      return ConsoleReadOnlyPolicyResult(
        decision: ConsolePolicyDecision.unknown,
        reason: '工具不在第一阶段只读白名单内',
        policyVersion: policyVersion,
      );
    }
    final classifiedName = name == 'a11y_dump' ? 'ui_dump' : name;
    if (!AmooTools.isReadOnly(classifiedName, args)) {
      return ConsoleReadOnlyPolicyResult(
        decision: ConsolePolicyDecision.denied,
        reason: '现有只读分类没有把该工具及参数判为只读',
        policyVersion: policyVersion,
      );
    }
    return const ConsoleReadOnlyPolicyResult(
      decision: ConsolePolicyDecision.allowed,
      reason: '第一阶段只读白名单允许',
      policyVersion: policyVersion,
    );
  }

  static const Set<String> _knownMutating = <String>{
    'exec',
    'shell_exec',
    'write',
    'file_write',
    'delete',
    'remove',
    'rm',
    'mkdir',
    'copy',
    'move',
    'rename',
    'ui_tap',
    'ui_click',
    'ui_swipe',
    'ui_type',
    'input',
    'am',
    'pm',
  };

  static bool _isAssistantFamily(String tool) =>
      tool.contains('amoo') ||
      tool.startsWith('assistant') ||
      tool.startsWith('agent_') ||
      tool.startsWith('chat_');
}

const String kConsolePayloadPolicyVersion = 'console-payload-v1';

class ConsolePayloadOmission {
  final String path;
  final String reason;
  final String policyVersion;

  const ConsolePayloadOmission({
    required this.path,
    required this.reason,
    this.policyVersion = kConsolePayloadPolicyVersion,
  });

  Map<String, dynamic> toJson() => <String, dynamic>{
    'path': path,
    'reason': reason,
    'policy_version': policyVersion,
  };
}

class ConsoleModelPayload {
  final Map<String, dynamic> payload;
  final List<ConsolePayloadOmission> omissions;
  final String policyVersion;
  final String payloadSha256;

  ConsoleModelPayload._({
    required this.payload,
    required this.omissions,
    required this.policyVersion,
  }) : payloadSha256 = sha256
           .convert(utf8.encode(jsonEncode(payload)))
           .toString();

  String get modelPayloadDigest => payloadSha256;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'payload': payload,
    'omissions': omissions.map((e) => e.toJson()).toList(growable: false),
    'policy_version': policyVersion,
    'payload_sha256': payloadSha256,
  };
}

abstract final class ConsoleModelPayloadBuilder {
  static const int maxDepth = 8;
  static const int maxStringChars = 4096;
  static const int maxListItems = 64;
  static const int maxMapEntries = 128;
  static const int maxPayloadBytes = 65536;

  static ConsoleModelPayload build(
    Map<String, dynamic> snapshot, {
    int maxDepth = maxDepth,
    int maxStringChars = maxStringChars,
    int maxListItems = maxListItems,
    int maxMapEntries = maxMapEntries,
    int maxPayloadBytes = maxPayloadBytes,
  }) {
    final omissions = <ConsolePayloadOmission>[];
    final projected = _ProjectionBuilder(
      omissions: omissions,
      maxDepth: maxDepth,
      maxStringChars: maxStringChars,
      maxListItems: maxListItems,
      maxMapEntries: maxMapEntries,
    ).project(snapshot, r'$', 0);
    var payload = Map<String, dynamic>.from(projected as Map);
    if (utf8.encode(jsonEncode(payload)).length > maxPayloadBytes) {
      omissions.add(
        const ConsolePayloadOmission(path: r'$', reason: 'payload-too-large'),
      );
      payload = <String, dynamic>{'_omitted': 'payload-too-large'};
    }
    return ConsoleModelPayload._(
      payload: payload,
      omissions: omissions,
      policyVersion: kConsolePayloadPolicyVersion,
    );
  }
}

class _ProjectionBuilder {
  _ProjectionBuilder({
    required this.omissions,
    required this.maxDepth,
    required this.maxStringChars,
    required this.maxListItems,
    required this.maxMapEntries,
  });

  final List<ConsolePayloadOmission> omissions;
  final int maxDepth;
  final int maxStringChars;
  final int maxListItems;
  final int maxMapEntries;

  dynamic project(Object? value, String path, int depth) {
    if (depth > maxDepth) {
      _omit(path, 'depth-limited');
      return '[OMITTED]';
    }
    if (value is String) return _string(value, path);
    if (value is num || value is bool || value == null) return value;
    if (value is List) {
      final out = <dynamic>[];
      final count = value.length < maxListItems ? value.length : maxListItems;
      for (var i = 0; i < count; i++) {
        out.add(project(value[i], '$path[$i]', depth + 1));
      }
      if (value.length > count) {
        _omit(path, 'list-limited:${value.length - count}');
      }
      return out;
    }
    if (value is Map) {
      final out = <String, dynamic>{};
      final entries = value.entries.toList(growable: false);
      final count = entries.length < maxMapEntries
          ? entries.length
          : maxMapEntries;
      for (var i = 0; i < count; i++) {
        final entry = entries[i];
        final key = entry.key.toString();
        final childPath = '$path.${_safePathKey(key)}';
        if (_isSensitiveKey(key)) {
          out[key] = '[REDACTED]';
          _omit(childPath, 'credential-redacted');
        } else {
          out[key] = project(entry.value, childPath, depth + 1);
        }
      }
      if (entries.length > count) {
        _omit(path, 'map-limited:${entries.length - count}');
      }
      return out;
    }
    _omit(path, 'unsupported-type:${value.runtimeType}');
    return '[OMITTED]';
  }

  String _string(String value, String path) {
    final redacted = _redactString(value);
    if (redacted != value) _omit(path, 'credential-redacted');
    if (redacted.length <= maxStringChars) return redacted;
    _omit(path, 'string-truncated');
    return '${redacted.substring(0, maxStringChars)}…[truncated]';
  }

  void _omit(String path, String reason) {
    omissions.add(ConsolePayloadOmission(path: path, reason: reason));
  }

  static String _safePathKey(String key) =>
      key.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');

  static bool _isSensitiveKey(String key) {
    final normalized = key
        .replaceAllMapped(
          RegExp(r'([a-z0-9])([A-Z])'),
          (m) => '${m[1]}_${m[2]}',
        )
        .toLowerCase();
    const fragments = <String>{
      'password',
      'passwd',
      'secret',
      'token',
      'api_key',
      'apikey',
      'authorization',
      'credential',
      'private_key',
      'privatekey',
      'cookie',
    };
    return fragments.any(normalized.contains);
  }

  static String _redactString(String input) {
    var out = input.replaceAll(
      RegExp(
        r'-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----',
        caseSensitive: false,
      ),
      '[REDACTED_PRIVATE_KEY]',
    );
    out = out.replaceAllMapped(
      RegExp(r'\bBearer\s+[A-Za-z0-9._~+/=-]+', caseSensitive: false),
      (_) => 'Bearer [REDACTED]',
    );
    out = out.replaceAllMapped(
      RegExp(
        r'''(authorization\s*[:=]\s*)(?:bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)''',
        caseSensitive: false,
      ),
      (m) => '${m[1]}[REDACTED]',
    );
    out = out.replaceAllMapped(
      RegExp(
        r'''((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|client[_-]?secret|private[_-]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)''',
        caseSensitive: false,
      ),
      (m) => '${m[1]}[REDACTED]',
    );
    return out;
  }
}

ConsoleModelPayload buildConsoleModelPayload(Map<String, dynamic> snapshot) =>
    ConsoleModelPayloadBuilder.build(snapshot);

class ConsoleAuditRef {
  final String event;
  final String id;
  final bool ok;
  final String error;

  const ConsoleAuditRef({
    required this.event,
    required this.id,
    required this.ok,
    this.error = '',
  });

  Map<String, dynamic> toJson() => <String, dynamic>{
    'event': event,
    'id': id,
    'ok': ok,
    if (error.isNotEmpty) 'error': error,
  };
}

class ConsoleAiSuggestion {
  final String id;
  final String title;
  final String reason;
  final String tool;
  final Map<String, dynamic> args;
  final String raw;
  final String rawSha256;
  final ConsolePolicyDecision policyDecision;
  final String policyReason;
  final String policyVersion;

  const ConsoleAiSuggestion({
    required this.id,
    required this.title,
    required this.reason,
    required this.tool,
    required this.args,
    required this.raw,
    required this.rawSha256,
    required this.policyDecision,
    required this.policyReason,
    required this.policyVersion,
  });

  bool get allowed => policyDecision == ConsolePolicyDecision.allowed;

  Map<String, dynamic> toJson() => <String, dynamic>{
    'id': id,
    'title': title,
    'reason': reason,
    'tool': tool,
    'args': args,
    'raw': raw,
    'raw_sha256': rawSha256,
    'policy_decision': policyDecision.name,
    'policy_reason': policyReason,
    'policy_version': policyVersion,
  };
}

class ConsoleAiReply {
  final bool ok;
  final String error;
  final String answer;
  final List<ConsoleIntentFinding> findings;
  final List<ConsoleAiSuggestion> suggestions;
  final List<String> limitations;
  final String intentId;
  final String snapshotId;
  final String modelPayloadDigest;
  final String risk;
  final bool needConfirm;
  final List<ConsoleAuditRef> auditRefs;
  final List<ConsolePayloadOmission> payloadOmissions;

  const ConsoleAiReply({
    required this.ok,
    required this.error,
    required this.answer,
    required this.findings,
    required this.suggestions,
    required this.limitations,
    required this.intentId,
    required this.snapshotId,
    required this.modelPayloadDigest,
    required this.risk,
    required this.needConfirm,
    required this.auditRefs,
    required this.payloadOmissions,
  });

  Map<String, dynamic> toJson() => <String, dynamic>{
    'ok': ok,
    'error': error,
    'answer': answer,
    'findings': findings.map((e) => e.toJson()).toList(growable: false),
    'suggestions': suggestions.map((e) => e.toJson()).toList(growable: false),
    'limitations': limitations,
    'intent_id': intentId,
    'snapshot_id': snapshotId,
    'model_payload_digest': modelPayloadDigest,
    'risk': risk,
    'need_confirm': needConfirm,
    'audit_refs': auditRefs.map((e) => e.toJson()).toList(growable: false),
    'payload_omissions': payloadOmissions
        .map((e) => e.toJson())
        .toList(growable: false),
  };
}

class ConsoleAiCommandValidation {
  final bool ok;
  final bool allowed;
  final ConsolePolicyDecision decision;
  final String reason;
  final String policyVersion;
  final String tool;
  final Map<String, dynamic> args;
  final String rawSha256;
  final Map<String, dynamic> native;

  const ConsoleAiCommandValidation({
    required this.ok,
    required this.allowed,
    required this.decision,
    required this.reason,
    required this.policyVersion,
    required this.tool,
    required this.args,
    required this.rawSha256,
    required this.native,
  });

  Map<String, dynamic> toJson() => <String, dynamic>{
    'ok': ok,
    'allowed': allowed,
    'decision': decision.name,
    'reason': reason,
    'policy_version': policyVersion,
    'tool': tool,
    'args': args,
    'raw_sha256': rawSha256,
    'native': native,
  };
}

class ConsoleRecordWriteResult {
  final bool ok;
  final String id;
  final bool shared;
  final int recordBytes;
  final String error;
  final bool channelOk;

  const ConsoleRecordWriteResult({
    required this.ok,
    required this.id,
    required this.shared,
    required this.recordBytes,
    required this.error,
    required this.channelOk,
  });

  factory ConsoleRecordWriteResult.fromMap(
    Map<String, dynamic> map, {
    bool channelOk = true,
  }) => ConsoleRecordWriteResult(
    ok: map['ok'] == true,
    id: (map['id'] ?? '').toString(),
    shared: map['shared'] != false,
    recordBytes: map['record_bytes'] is num
        ? (map['record_bytes'] as num).toInt()
        : 0,
    error: (map['error'] ?? '').toString(),
    channelOk: channelOk,
  );

  static const channelFailure = ConsoleRecordWriteResult(
    ok: false,
    id: '',
    shared: false,
    recordBytes: 0,
    error: '控制台通道不可用',
    channelOk: false,
  );
}

class ConsoleExecResult {
  final ConsoleEntry? entry;
  final bool channelOk;
  final bool receiptReadable;
  final String? error;

  const ConsoleExecResult({
    required this.entry,
    required this.channelOk,
    required this.receiptReadable,
    this.error,
  });
}

const String consoleIntentSystemPrompt = r'''
You analyze a local device console viewport. Return exactly one JSON object and no prose, Markdown, or code fences.
Required shape:
{"version":1,"intent":"qa|diagnose","target":{"conversationId?:string,"workspace?:string,"selection?:string[],"entryIds":string[]},"params":{"answer":string,"findings":[{"severity":"info|warning|error","title":string,"evidenceEntryIds":string[]}],"suggestedCommands":[{"title":string,"reason":string,"tool":string,"args":object}],"limitations":string[]},"risk":"low|medium|high","need_confirm":bool,"snapshot_id":string}
The notation "field?:type" above means an optional field; omit optional fields when unknown. Do not add any other field. Never return tool_calls or function_call. Suggested commands are advice only and must use read-only tools: info, ls, read, stat, ui_dump/a11y_dump, or shot. Never suggest exec, write, delete, assistant, or agent tools. Model risk and need_confirm are advisory; local policy remains authoritative.
''';

/// 控制台服务：本地命令通道的 Dart 一侧。
///
/// 通道全部走本机 MethodChannel（`com.khyos.khy_os_client/device`），不经过任何
/// 云端：解析、校验、执行、回显都在手机上完成，断网可用是硬要求。
///
/// 三类失败在原生侧就已分好类，这里只做翻译，不重新判断——重新判断就等于
/// 有两份规则，迟早会不一致。
class ConsoleService {
  static const MethodChannel _channel = MethodChannel(
    'com.khyos.khy_os_client/device',
  );
  static String? _historyPath;
  static int _auditCounter = 0;

  // ── 调用 ────────────────────────────────────────────────────────────────

  /// Execute one command. Null means the MethodChannel itself failed; a non-null
  /// entry with `receiptReadable == false` means execution returned a lightweight
  /// receipt but the full shared record could not be read back.
  static Future<ConsoleEntry?> exec(
    String json, {
    String origin = kConsoleOriginManual,
    String? intentId,
    String? suggestionId,
    String? rawSha256,
  }) async => (await execWithReceipt(
    json,
    origin: origin,
    intentId: intentId,
    suggestionId: suggestionId,
    rawSha256: rawSha256,
  )).entry;

  static Future<ConsoleExecResult> execWithReceipt(
    String json, {
    String origin = kConsoleOriginManual,
    String? intentId,
    String? suggestionId,
    String? rawSha256,
  }) async {
    final hasBinding =
        intentId != null || suggestionId != null || rawSha256 != null;
    final effectiveRawSha256 =
        rawSha256 ??
        (hasBinding ? sha256.convert(utf8.encode(json)).toString() : null);
    final dynamic res;
    try {
      res = await _channel.invokeMethod('consoleExec', <String, dynamic>{
        'json': json,
        'origin': origin,
        'intent_id': ?intentId,
        'suggestion_id': ?suggestionId,
        'raw_sha256': ?effectiveRawSha256,
      });
    } catch (_) {
      return const ConsoleExecResult(
        entry: null,
        channelOk: false,
        receiptReadable: false,
        error: '控制台通道不可用',
      );
    }
    if (res is! Map) {
      return const ConsoleExecResult(
        entry: null,
        channelOk: true,
        receiptReadable: false,
        error: '控制台返回了无法识别的执行回执',
      );
    }

    final receipt = ConsoleEntry.fromMap(Map<String, dynamic>.from(res));
    if (receipt.id.isEmpty) {
      return ConsoleExecResult(
        entry: receipt.copyWithReceiptReadability(
          readable: false,
          error: '执行回执缺少记录 id',
        ),
        channelOk: true,
        receiptReadable: false,
        error: '执行回执缺少记录 id',
      );
    }
    final full = await _readFullRecord(receipt.id);
    if (full != null) {
      return ConsoleExecResult(
        entry: full,
        channelOk: true,
        receiptReadable: true,
      );
    }
    const error = '执行已返回，但完整命令记录暂时不可读';
    return ConsoleExecResult(
      entry: receipt.copyWithReceiptReadability(readable: false, error: error),
      channelOk: true,
      receiptReadable: false,
      error: error,
    );
  }

  /// 工具清单（含每个工具是否可用、是否需要无障碍）。
  static Future<List<ConsoleTool>> tools() async {
    try {
      final res = await _channel.invokeMethod('consoleTools');
      final out = <ConsoleTool>[];
      if (res is Map) {
        final list = res['tools'];
        if (list is List) {
          for (final e in list) {
            if (e is Map) {
              out.add(ConsoleTool.fromMap(Map<String, dynamic>.from(e)));
            }
          }
        }
      }
      return out;
    } catch (_) {
      return const [];
    }
  }

  /// 最近的历史记录（新的在前）。
  static Future<List<ConsoleEntry>> history({int limit = 100}) async {
    return (await historyPage(limit: limit)).entries;
  }

  /// 历史记录连同存储位置一起取。`kind` 由原生侧过滤，Dart 不再猜。
  static Future<ConsoleHistoryPage> historyPage({
    int limit = 100,
    String kind = kConsoleRecordKindCommand,
  }) async {
    try {
      final res = await _channel.invokeMethod('consoleHistory', {
        'limit': limit,
        'kind': kind,
      });
      final out = <ConsoleEntry>[];
      var path = '';
      var shared = true;
      if (res is Map) {
        final m = Map<String, dynamic>.from(res);
        path = (m['path'] ?? '').toString();
        shared = m['shared'] != false;
        final list = m['entries'];
        if (list is List) {
          for (final e in list) {
            if (e is Map) {
              out.add(ConsoleEntry.fromMap(Map<String, dynamic>.from(e)));
            }
          }
        }
      }
      if (path.isNotEmpty) _historyPath = path;
      return ConsoleHistoryPage(entries: out, path: path, shared: shared);
    } catch (_) {
      return const ConsoleHistoryPage(entries: [], path: '', shared: false);
    }
  }

  static Future<ConsoleHistoryPage> aiHistoryPage({int limit = 100}) =>
      historyPage(limit: limit, kind: 'ai');

  static Future<List<ConsoleEntry>> aiRecords({int limit = 100}) async =>
      (await aiHistoryPage(limit: limit)).entries;

  /// 历史文件落在哪里（共享目录 / 应用私有目录）。
  static Future<String> historyPath() async {
    try {
      final res = await _channel.invokeMethod('consoleHistory', {
        'limit': 1,
        'kind': kConsoleRecordKindCommand,
      });
      if (res is Map) {
        final path = (res['path'] ?? '').toString();
        if (path.isNotEmpty) _historyPath = path;
        return path;
      }
      return '';
    } catch (_) {
      return '';
    }
  }

  static Future<ConsoleEntry?> recordById(String id) => _readFullRecord(id);

  static Future<ConsoleEntry?> _readFullRecord(String id) async {
    if (id.isEmpty) return null;
    var path = _historyPath;
    if (path == null || path.isEmpty) {
      path = await historyPath();
    }
    if (path.isNotEmpty) {
      try {
        final lines = await File(path).readAsLines();
        for (var i = lines.length - 1; i >= 0; i--) {
          try {
            final decoded = jsonDecode(lines[i]);
            if (decoded is Map && (decoded['id'] ?? '').toString() == id) {
              return ConsoleEntry.fromMap(Map<String, dynamic>.from(decoded));
            }
          } catch (_) {
            // A torn final line must not hide older valid records.
          }
        }
      } catch (_) {
        // Shared storage can be unavailable to dart:io; consoleRecord is the
        // authoritative fallback and still goes through the native channel.
      }
    }
    try {
      final res = await _channel.invokeMethod('consoleRecord', {'id': id});
      if (res is Map && res['ok'] == true) {
        final entry = res['entry'];
        if (entry is Map) {
          return ConsoleEntry.fromMap(Map<String, dynamic>.from(entry));
        }
      }
    } catch (_) {
      // Return null so the caller can distinguish an unreadable receipt from a
      // channel failure that happened before consoleExec returned.
    }
    return null;
  }

  static Future<Map<String, dynamic>> validateCommand(String raw) async {
    try {
      final res = await _channel.invokeMethod('consoleValidate', {'json': raw});
      if (res is Map) return Map<String, dynamic>.from(res);
      return <String, dynamic>{
        'ok': false,
        'status': 'channel_error',
        'error': '控制台返回了无法识别的校验结果',
      };
    } catch (_) {
      return <String, dynamic>{
        'ok': false,
        'status': 'channel_error',
        'error': '控制台通道不可用',
      };
    }
  }

  static Future<ConsoleRecordWriteResult> appendAiTurn(
    Map<String, dynamic> record,
  ) => _appendRecord('consoleAiTurn', record);

  static Future<ConsoleRecordWriteResult> appendAudit(
    Map<String, dynamic> record,
  ) => _appendRecord('consoleAudit', record);

  static Future<ConsoleRecordWriteResult> _appendRecord(
    String method,
    Map<String, dynamic> record,
  ) async {
    try {
      final res = await _channel.invokeMethod(method, {'record': record});
      if (res is Map) {
        return ConsoleRecordWriteResult.fromMap(Map<String, dynamic>.from(res));
      }
      return const ConsoleRecordWriteResult(
        ok: false,
        id: '',
        shared: false,
        recordBytes: 0,
        error: '控制台返回了无法识别的写入回执',
        channelOk: true,
      );
    } catch (_) {
      return ConsoleRecordWriteResult.channelFailure;
    }
  }

  /// Validate an AI-suggested command against both the local phase-one policy
  /// and native validation. Model risk/need_confirm are deliberately absent.
  static Future<ConsoleAiCommandValidation> validateAiCommand(
    String raw,
  ) async {
    final digest = sha256.convert(utf8.encode(raw)).toString();
    try {
      final text = raw.trim();
      if (text.isEmpty || !text.startsWith('{') || !text.endsWith('}')) {
        throw const FormatException('命令必须是单个 JSON 对象');
      }
      final decoded = jsonDecode(text);
      if (decoded is! Map) throw const FormatException('命令顶层必须是对象');
      ConsoleIntentParser._rejectDuplicateKeys(text);
      final command = Map<String, dynamic>.from(decoded);
      if (command.containsKey('tool_calls') ||
          command.containsKey('function_call')) {
        throw const FormatException('命令包含工具调用字段');
      }
      for (final key in command.keys) {
        if (key != 'tool' && key != 'args') {
          throw FormatException('命令包含未允许字段 $key');
        }
      }
      final tool = command['tool'];
      if (tool is! String || tool.trim().isEmpty) {
        throw const FormatException('tool 必须是非空字符串');
      }
      final args = command['args'] is Map
          ? Map<String, dynamic>.from(command['args'] as Map)
          : <String, dynamic>{};
      final policy = ConsoleReadOnlyPolicy.evaluate(tool, args);
      if (!policy.allowed) {
        return ConsoleAiCommandValidation(
          ok: false,
          allowed: false,
          decision: policy.decision,
          reason: policy.reason,
          policyVersion: policy.policyVersion,
          tool: tool,
          args: args,
          rawSha256: digest,
          native: <String, dynamic>{},
        );
      }
      final native = await validateCommand(raw);
      return ConsoleAiCommandValidation(
        ok: native['ok'] == true && native['status'] == 'ok',
        allowed: true,
        decision: policy.decision,
        reason: policy.reason,
        policyVersion: policy.policyVersion,
        tool: tool,
        args: args,
        rawSha256: digest,
        native: native,
      );
    } catch (error) {
      return ConsoleAiCommandValidation(
        ok: false,
        allowed: false,
        decision: ConsolePolicyDecision.denied,
        reason: '$error',
        policyVersion: ConsoleReadOnlyPolicy.policyVersion,
        tool: '',
        args: <String, dynamic>{},
        rawSha256: digest,
        native: <String, dynamic>{},
      );
    }
  }

  /// Ask the configured direct provider for a strict console intent. This never
  /// uses AgentBus, port 8899, or the on-device assistant transport.
  static Future<ConsoleAiReply> askAi({
    required Map<String, dynamic> snapshot,
    required String question,
    String intent = 'qa',
    AppConfigData? config,
    FamilyVaultRuntime? familyRuntime,
    bool resolveFamilyProfile = true,
    Dio? dio,
    double temperature = 0,
    int maxTokens = 2048,
  }) async {
    if (intent != 'qa' && intent != 'diagnose') {
      throw ArgumentError.value(intent, 'intent', 'qa or diagnose');
    }
    final intentId = ConsoleIntentParser.newIntentId();
    final snapshotId =
        _nonEmptyString(snapshot['snapshot_id']) ??
        'snapshot_${DateTime.now().microsecondsSinceEpoch}';
    final audits = <ConsoleAuditRef>[];

    Future<bool> audit(String event, Map<String, dynamic> fields) async {
      _auditCounter++;
      final localId =
          'audit-${DateTime.now().microsecondsSinceEpoch}-$_auditCounter';
      final result = await appendAudit(<String, dynamic>{
        'record_kind': kConsoleRecordKindAiAudit,
        'id': localId,
        'event': event,
        'intent_id': intentId,
        'snapshot_id': snapshotId,
        ...fields,
      });
      audits.add(
        ConsoleAuditRef(
          event: event,
          id: result.id.isEmpty ? localId : result.id,
          ok: result.ok,
          error: result.error,
        ),
      );
      return result.ok && result.shared;
    }

    final askedOk = await audit('asked', <String, dynamic>{
      'question_sha256': sha256.convert(utf8.encode(question)).toString(),
      'intent': intent,
    });
    if (!askedOk) {
      return ConsoleAiReply(
        ok: false,
        error: '共享审计不可用，AI 请求未发送',
        answer: '',
        findings: const <ConsoleIntentFinding>[],
        suggestions: const <ConsoleAiSuggestion>[],
        limitations: const <String>[],
        intentId: intentId,
        snapshotId: snapshotId,
        modelPayloadDigest: '',
        risk: 'low',
        needConfirm: true,
        auditRefs: List<ConsoleAuditRef>.unmodifiable(audits),
        payloadOmissions: const <ConsolePayloadOmission>[],
      );
    }

    final conversationId = _nonEmptyString(snapshot['conversationId']);
    var workspace = _nonEmptyString(snapshot['workspace']);
    if (workspace == null && conversationId != null) {
      try {
        final conversation = await ConversationDB.load(conversationId);
        workspace = _nonEmptyString(conversation?.workspaceRoot);
      } catch (_) {
        // Workspace resolution is best-effort; the model can still answer from
        // the supplied viewport, and the omission is visible in the payload.
      }
    }
    final selection = snapshot['selectedPaths'] ?? snapshot['selection'];
    final entryIds = snapshot['entryIds'];
    final requestSnapshot = <String, dynamic>{
      ...snapshot,
      'question': question,
      'target': <String, dynamic>{
        'conversationId': ?conversationId,
        'workspace': ?workspace,
        'selection': selection is List ? selection : const <dynamic>[],
        'entryIds': entryIds is List ? entryIds : const <dynamic>[],
      },
    };
    final projection = buildConsoleModelPayload(requestSnapshot);
    final contextAuditOk = await audit('context_captured', <String, dynamic>{
      'model_payload_digest': projection.payloadSha256,
      'omission_count': projection.omissions.length,
      'policy_version': projection.policyVersion,
    });
    if (!contextAuditOk) {
      return ConsoleAiReply(
        ok: false,
        error: '共享审计不可用，AI 请求未发送',
        answer: '',
        findings: const <ConsoleIntentFinding>[],
        suggestions: const <ConsoleAiSuggestion>[],
        limitations: const <String>[],
        intentId: intentId,
        snapshotId: snapshotId,
        modelPayloadDigest: projection.payloadSha256,
        risk: 'low',
        needConfirm: true,
        auditRefs: List<ConsoleAuditRef>.unmodifiable(audits),
        payloadOmissions: List<ConsolePayloadOmission>.unmodifiable(
          projection.omissions,
        ),
      );
    }

    try {
      final content = await requestConsoleProviderText(
        messages: <Map<String, dynamic>>[
          {'role': 'system', 'content': consoleIntentSystemPrompt},
          {'role': 'user', 'content': jsonEncode(projection.payload)},
        ],
        config: config,
        familyRuntime: familyRuntime,
        resolveFamilyProfile: resolveFamilyProfile,
        dio: dio,
        temperature: temperature,
        maxTokens: maxTokens,
      );
      var parsed = parseConsoleIntent(content, intentId: intentId);
      if (workspace != null) {
        parsed = parsed.copyWithTarget(
          parsed.target.copyWith(workspace: workspace),
        );
      }
      parsed = parsed.copyWithSnapshotId(snapshotId);
      final modelAuditOk = await audit('model_returned', <String, dynamic>{
        'model_payload_digest': projection.payloadSha256,
        'model_snapshot_id': parsed.snapshotId,
      });
      if (!modelAuditOk) {
        throw const ConsoleProviderException('模型返回后共享审计写入失败');
      }

      final suggestions = <ConsoleAiSuggestion>[];
      for (final suggestion in parsed.params.suggestions) {
        final validation = await validateAiCommand(suggestion.raw);
        if (!validation.allowed || !validation.ok) {
          await audit('permission_denied', <String, dynamic>{
            'suggestion_id': suggestion.id,
            'tool': suggestion.tool,
            'reason': validation.reason,
            'policy_version': validation.policyVersion,
          });
          continue;
        }
        suggestions.add(
          ConsoleAiSuggestion(
            id: suggestion.id,
            title: suggestion.title,
            reason: suggestion.reason,
            tool: suggestion.tool,
            args: suggestion.args,
            raw: suggestion.raw,
            rawSha256: validation.rawSha256,
            policyDecision: validation.decision,
            policyReason: validation.reason,
            policyVersion: validation.policyVersion,
          ),
        );
      }

      return ConsoleAiReply(
        ok: true,
        error: '',
        answer: parsed.params.answer,
        findings: parsed.params.findings,
        suggestions: suggestions,
        limitations: parsed.params.limitations,
        intentId: parsed.intentId,
        snapshotId: parsed.snapshotId,
        modelPayloadDigest: projection.payloadSha256,
        risk: parsed.risk,
        needConfirm: parsed.needConfirm,
        auditRefs: List<ConsoleAuditRef>.unmodifiable(audits),
        payloadOmissions: List<ConsolePayloadOmission>.unmodifiable(
          projection.omissions,
        ),
      );
    } catch (error) {
      await audit('failed', <String, dynamic>{'error': '$error'});
      return ConsoleAiReply(
        ok: false,
        error: '$error',
        answer: '',
        findings: const <ConsoleIntentFinding>[],
        suggestions: const <ConsoleAiSuggestion>[],
        limitations: const <String>[],
        intentId: intentId,
        snapshotId: snapshotId,
        modelPayloadDigest: projection.payloadSha256,
        risk: 'low',
        needConfirm: true,
        auditRefs: List<ConsoleAuditRef>.unmodifiable(audits),
        payloadOmissions: List<ConsolePayloadOmission>.unmodifiable(
          projection.omissions,
        ),
      );
    }
  }

  static Future<Map<String, dynamic>> requestConsoleProviderResponse({
    required List<Map<String, dynamic>> messages,
    AppConfigData? config,
    FamilyVaultRuntime? familyRuntime,
    bool resolveFamilyProfile = true,
    Dio? dio,
    double temperature = 0,
    int maxTokens = 2048,
  }) async {
    final cfg = config ?? await AppConfig.loadEffective();
    FamilyStandaloneCredential? credential;
    if (resolveFamilyProfile) {
      final runtime = familyRuntime ?? FamilyVaultRuntime.instance;
      final status = await runtime.status();
      if (status.activeProfileId.isNotEmpty) {
        credential = await runtime.resolveStandaloneCredential();
      }
    }
    final requestConfig = credential == null
        ? cfg
        : cfg.copyWith(baseUrl: credential.endpoint, model: credential.model);
    if (requestConfig.isAmooLocalProvider) {
      throw const ConsoleProviderException(
        '当前提供商是本机协作传输；控制台模型请求不支持该传输，请选择直接 API 提供商',
      );
    }
    if (requestConfig.baseUrl.trim().isEmpty ||
        requestConfig.model.trim().isEmpty) {
      throw const ConsoleProviderException('模型提供商未配置完整');
    }
    final requestKey = credential?.secret ?? cfg.effectiveApiKey;
    final ownedDio = dio == null;
    final client =
        dio ??
        Dio(
          BaseOptions(
            connectTimeout: const Duration(seconds: 20),
            receiveTimeout: const Duration(seconds: 60),
            sendTimeout: const Duration(seconds: 20),
          ),
        );
    final boundedTokens = maxTokens.clamp(256, 4096).toInt();
    try {
      final response = await ZenGate.postChatCompletion(
        dio: client,
        baseUrl: requestConfig.baseUrl,
        apiKey: requestKey,
        body: <String, dynamic>{
          'model': requestConfig.model,
          'messages': messages,
          'temperature': temperature == 0.2 ? 0.2 : 0,
          'max_tokens': boundedTokens,
          'tool_choice': 'none',
        },
      );
      final choices = response['choices'];
      if (choices is! List || choices.isEmpty || choices.first is! Map) {
        throw const ConsoleProviderException('模型没有返回有效 choices');
      }
      final message = (choices.first as Map)['message'];
      if (message is! Map) {
        throw const ConsoleProviderException('模型没有返回有效 message');
      }
      if (message.containsKey('tool_calls') ||
          message.containsKey('function_call')) {
        throw const ConsoleProviderException('模型返回了工具调用；控制台只接受意图 JSON');
      }
      final content = message['content'];
      if (content is! String || content.trim().isEmpty) {
        throw const ConsoleProviderException('模型回复为空');
      }
      return Map<String, dynamic>.from(response);
    } finally {
      if (ownedDio) client.close(force: true);
    }
  }

  static Future<String> requestConsoleProviderText({
    required List<Map<String, dynamic>> messages,
    AppConfigData? config,
    FamilyVaultRuntime? familyRuntime,
    bool resolveFamilyProfile = true,
    Dio? dio,
    double temperature = 0,
    int maxTokens = 2048,
  }) async {
    final response = await requestConsoleProviderResponse(
      messages: messages,
      config: config,
      familyRuntime: familyRuntime,
      resolveFamilyProfile: resolveFamilyProfile,
      dio: dio,
      temperature: temperature,
      maxTokens: maxTokens,
    );
    final choices = response['choices'];
    final message =
        choices is List && choices.isNotEmpty && choices.first is Map
        ? (choices.first as Map)['message']
        : null;
    return message is Map ? (message['content'] ?? '').toString() : '';
  }

  static String? _nonEmptyString(Object? value) {
    if (value is! String) return null;
    final text = value.trim();
    return text.isEmpty ? null : text;
  }

  static Future<bool> clearHistory() async {
    try {
      final res = await _channel.invokeMethod('consoleClear');
      return res is Map && res['ok'] == true;
    } catch (_) {
      return false;
    }
  }

  /// 导出历史到文件。
  static Future<ConsoleExport?> export({String? path}) async {
    try {
      final res = await _channel.invokeMethod('consoleExport', {
        if (path != null && path.isNotEmpty) 'path': path,
      });
      if (res is Map) {
        return ConsoleExport.fromMap(Map<String, dynamic>.from(res));
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  /// 常用指令。
  static Future<List<ConsoleFavorite>> favorites() async {
    try {
      final res = await _channel.invokeMethod('consoleFavorites', {
        'op': 'get',
      });
      final out = <ConsoleFavorite>[];
      if (res is Map) {
        final list = res['items'];
        if (list is List) {
          for (final e in list) {
            if (e is Map) {
              out.add(ConsoleFavorite.fromMap(Map<String, dynamic>.from(e)));
            }
          }
        }
      }
      return out;
    } catch (_) {
      return const [];
    }
  }

  /// 存一条常用指令。原生侧会先校验，跑不通的存不进去。
  static Future<ConsoleFavorite?> addFavorite(String label, String json) async {
    try {
      final res = await _channel.invokeMethod('consoleFavorites', {
        'op': 'add',
        'label': label,
        'json': json,
      });
      if (res is Map && res['ok'] == true) {
        final item = res['item'];
        if (item is Map) {
          return ConsoleFavorite.fromMap(Map<String, dynamic>.from(item));
        }
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  static Future<bool> removeFavorite(String id) async {
    try {
      final res = await _channel.invokeMethod('consoleFavorites', {
        'op': 'remove',
        'id': id,
      });
      return res is Map && res['ok'] == true;
    } catch (_) {
      return false;
    }
  }

  /// 取一条外部带进来的待预填命令（intent extra `khy_console_cmd_b64`）。
  ///
  /// 只预填、不执行：执行永远要用户在面板上按一下，所以这不是一条绕过确认的
  /// 通道。它存在是为了快捷方式 / 通知 / 自动化验收能直接落到控制台里。
  static Future<String> pendingCommand() async {
    try {
      final res = await _channel.invokeMethod('consolePending');
      if (res is Map) return (res['command'] ?? '').toString();
      return '';
    } catch (_) {
      return '';
    }
  }

  /// 按需唤起 Amoo：打开它的聊天页，并让它产出的命令走同一条控制台通道。
  ///
  /// [withContext] 为真时会把当前命令与结果写进 Amoo 的输入框（不发送）。
  static Future<AmooSummonResult?> summonAmoo({
    bool withContext = true,
    String mode = 'bypass',
  }) async {
    try {
      final res = await _channel.invokeMethod('amooSummon', {
        'with_context': withContext,
        'mode': mode,
      });
      if (res is Map) {
        return AmooSummonResult.fromMap(Map<String, dynamic>.from(res));
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  /// 重置桥的访问令牌。旧令牌即刻失效，新令牌铸成并尝试落盘。
  ///
  /// 返回 null 表示通道本身断了（原生层不存在或抛异常）——与 exec 的语义一致：
  /// 那是「控制台不可用」，不是「重置失败」。
  static Future<ConsoleTokenReset?> resetToken() async {
    try {
      final res = await _channel.invokeMethod('consoleResetToken');
      if (res is Map) {
        return ConsoleTokenReset.fromMap(Map<String, dynamic>.from(res));
      }
      return null;
    } catch (_) {
      return null;
    }
  }
}

class ConsoleProviderException implements Exception {
  const ConsoleProviderException(this.message);
  final String message;

  @override
  String toString() => 'ConsoleProviderException: $message';
}
