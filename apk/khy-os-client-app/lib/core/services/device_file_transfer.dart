// Direction-neutral file / directory transfer engine (F-04, phone side).
//
// Wire contract: `core/runtime/substrate/platform/packages/core/src/contracts/device-link.js`
// and the Dart mirror in `device_link_protocol.dart`. One engine handles both
// roles (sender and receiver) and both directions (`phone2pc` / `pc2phone`)
// so the same state machine is exercised on the phone and in loopback tests.
//
// State is isolated per device id: received files live under
// `<receivedBase>/<deviceId>/...` and checkpoints live under
// `<privateRoot>/checkpoints/<deviceId>/<transferId>/<relPathKey>.json`.
// No hard-coded absolute path lives here; production wiring resolves roots
// via path_provider in `DeviceFileTransferRuntime`.

import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;

import 'package:crypto/crypto.dart';
import 'package:flutter/services.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'package:khy_os_client/core/services/bridge_link.dart';
import 'package:khy_os_client/core/services/clipboard_sync.dart';
import 'package:khy_os_client/core/services/desktop_mirror.dart';
import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/notification_mirror.dart';

/// Which end of the link this engine represents. Direction is derived from
/// the role, never guessed from the environment.
enum FileTransferRole { phone, pc }

abstract final class FileTransferWire {
  static const String type = 'type';
  static const String direction = 'direction';
  static const String manifestId = 'manifest_id';
  static const String path = 'path';
  static const String msgId = 'msg_id';
  static const String replyTo = 'reply_to';
  static const String offset = 'offset';
  static const String size = 'size';
  static const String sha256Field = 'sha256';
  static const String chunkSize = 'chunk_size';
  static const String dataB64 = 'data_b64';
  static const String received = 'received';
  static const String savedPath = 'saved_path';
  static const String page = 'page';
  static const String pageCount = 'page_count';
  static const String totalEntries = 'total_entries';
  static const String totalBytes = 'total_bytes';
  static const String entries = 'entries';
  static const String isDir = 'is_dir';
  static const String finalPage = 'final';
  static const String partSuffix = '.khy-part';
}

/// Failure envelope returned by the engine instead of throwing at callers.
class FileTransferFailureInfo {
  const FileTransferFailureInfo(this.message, this.nextStep);

  final String message;
  final String nextStep;
}

FileTransferFailureInfo fileTransferFailureInfo(
  String code,
  String detail, {
  Map<String, dynamic>? details,
}) {
  final reason = details?['reason']?.toString() ?? '';
  final compact = detail.trim();
  switch (code) {
    case DeviceLinkErrorCodes.manifestTooLarge:
      return FileTransferFailureInfo(
        compact.isEmpty
            ? '传输清单超出上限：单次最多 5000 条目 / 5 GB，单页最多 500 条目 / 256 KB'
            : '传输清单超出上限：$compact',
        '请拆分目录或减少文件后重试',
      );
    case DeviceLinkErrorCodes.offsetMismatch:
      return FileTransferFailureInfo(
        compact.isEmpty ? '分片偏移不一致：接收端期望的 offset 与发出的分片不同' : '分片偏移不一致：$compact',
        '正在重新协商续传偏移，无需重发已完成分片',
      );
    case DeviceLinkErrorCodes.hashMismatch:
      return FileTransferFailureInfo(
        compact.isEmpty ? '文件校验失败：接收内容 SHA-256 与源文件不一致' : '文件校验失败：$compact',
        '请重新发送该文件；接收端已删除损坏的半成品',
      );
    case DeviceLinkErrorCodes.idleTimeout:
      return FileTransferFailureInfo(
        compact.isEmpty ? '传输空闲超时：60s 内没有收到分片或应答' : '传输空闲超时：$compact',
        '请检查网络或电脑端状态后重试',
      );
    case DeviceLinkErrorCodes.deviceNotConnected:
      return FileTransferFailureInfo(
        compact.isEmpty ? '电脑端未连接：出向链路当前不在线' : '电脑端未连接：$compact',
        '请等待链路恢复或重新配对后再发送',
      );
    case DeviceLinkErrorCodes.transferForbidden:
      if (reason == 'quota_exceeded') {
        return FileTransferFailureInfo(
          compact.isEmpty ? '接收配额不足：手机接收目录剩余空间小于本次文件大小' : compact,
          '请清理手机接收目录（Download/KhyOS）后重试',
        );
      }
      if (reason == 'too_many_concurrent') {
        return FileTransferFailureInfo(
          compact.isEmpty ? '并发传输已满：已有 2 个文件正在接收' : compact,
          '请等待当前接收完成后重试',
        );
      }
      if (reason == 'file_too_large') {
        return FileTransferFailureInfo(
          compact.isEmpty ? '文件超过单文件上限：单文件最多 512 MB' : compact,
          '请压缩或拆分文件后重试',
        );
      }
      if (reason == 'path_unsafe') {
        return FileTransferFailureInfo(
          compact.isEmpty ? '目标路径不安全：包含越界、绝对路径或非法字符' : compact,
          '请修改文件名后重试',
        );
      }
      if (reason == 'device_mismatch') {
        return FileTransferFailureInfo(
          compact.isEmpty ? '设备身份不匹配：帧里的 deviceId 不属于当前连接' : compact,
          '请重新配对设备后再试',
        );
      }
      if (reason == 'receive_disabled') {
        return FileTransferFailureInfo(
          compact.isEmpty ? '接收文件已关闭：当前设备不允许接收传输' : compact,
          '请先在设置中开启文件接收后重试',
        );
      }
      return FileTransferFailureInfo(
        compact.isEmpty ? '传输被拒绝：当前通道或设备不允许本次传输' : compact,
        '请检查设备配对与接收开关后重试',
      );
    case DeviceLinkErrorCodes.fileManifestPageInvalid:
      return FileTransferFailureInfo(
        compact.isEmpty ? '清单分页无效：页码越界、顺序错误或分页字段不一致' : '清单分页无效：$compact',
        '将重新发送清单；若仍失败请拆分目录后重试',
      );
    case DeviceLinkErrorCodes.validationError:
      return FileTransferFailureInfo(
        compact.isEmpty ? '传输参数无效：帧字段或状态不符合契约' : '传输参数无效：$compact',
        '请确认两端版本一致后重试',
      );
    case DeviceLinkErrorCodes.invalidState:
      return FileTransferFailureInfo(
        compact.isEmpty ? '传输状态不一致：清单或文件尚未就绪' : '传输状态不一致：$compact',
        '请重新发起传输',
      );
    case DeviceLinkErrorCodes.notFound:
      return FileTransferFailureInfo(
        compact.isEmpty ? '源文件不存在或不可读' : '源文件不存在：$compact',
        '请检查文件是否被移动或权限是否足够后重试',
      );
    default:
      return FileTransferFailureInfo(
        compact.isEmpty ? '传输失败：$code' : '传输失败：$compact',
        '请查看两端的传输状态后重试',
      );
  }
}

class TransferException implements Exception {
  TransferException(this.code, [String detail = '', this.details])
      : message = fileTransferFailureInfo(code, detail, details: details).message,
        nextStep = fileTransferFailureInfo(code, detail, details: details).nextStep;

  final String code;
  final String message;
  final String nextStep;
  final Map<String, dynamic>? details;

  @override
  String toString() => 'TransferException($code): $message';
}

/// Progress snapshot pushed to the UI (`link_events` `fileProgress`).
class FileTransferProgress {
  const FileTransferProgress({
    required this.transferId,
    required this.direction,
    required this.deviceId,
    required this.phase,
    required this.status,
    required this.path,
    required this.label,
    required this.message,
    required this.nextStep,
    required this.errorCode,
    required this.savedAs,
    required this.bytesDone,
    required this.totalBytes,
    required this.filesDone,
    required this.totalFiles,
  });

  final String transferId;
  final String direction;
  final String deviceId;
  final String phase;
  final String status;
  final String path;
  final String label;
  final String message;
  final String nextStep;
  final String errorCode;
  final String savedAs;
  final int bytesDone;
  final int totalBytes;
  final int filesDone;
  final int totalFiles;

  bool get receiving => direction == DeviceLinkDirections.pcToPhone;
  bool get finished =>
      status == 'done' || status == 'failed' || status == 'canceled';
  double get ratio =>
      totalBytes <= 0
          ? (status == 'done' ? 1 : 0)
          : (bytesDone / totalBytes).clamp(0.0, 1.0).toDouble();

  Map<String, dynamic> toJson() => <String, dynamic>{
        'type': 'fileProgress',
        'transferId': transferId,
        'direction': direction,
        'deviceId': deviceId,
        'receiving': receiving,
        'phase': phase,
        'status': status,
        'path': path,
        'label': label,
        'message': message,
        'nextStep': nextStep,
        'errorCode': errorCode,
        'savedAs': savedAs,
        'bytesDone': bytesDone,
        'totalBytes': totalBytes,
        'filesDone': filesDone,
        'totalFiles': totalFiles,
      };
}

abstract final class FileTransferPathSafety {
  static const int maxPathLength = 1024;

  static final RegExp _drivePrefix = RegExp(r'^[A-Za-z]:');
  static final RegExp _reservedWin = RegExp(
    r'^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$',
    caseSensitive: false,
  );

  /// Returns null when [relPath] is a safe relative transfer path, otherwise a
  /// stable machine-readable reason.
  static String? invalidReason(String relPath) {
    if (relPath.isEmpty) return 'empty_path';
    if (relPath.length > maxPathLength) return 'path_too_long';
    if (relPath.startsWith('/') || relPath.startsWith('\\')) {
      return 'absolute_path';
    }
    if (_drivePrefix.hasMatch(relPath)) return 'drive_path';
    if (relPath.contains('\\')) return 'backslash_path';
    for (final unit in relPath.codeUnits) {
      if (unit < 0x20 || unit == 0x7f) return 'control_char';
    }
    final segments = relPath.split('/');
    for (final segment in segments) {
      if (segment.isEmpty) return 'empty_segment';
      if (segment == '.' || segment == '..') return 'traversal';
      if (segment.contains(':')) return 'colon_in_segment';
      if (segment.endsWith(' ') || segment.endsWith('.')) {
        return 'trailing_dot_or_space';
      }
      final stem = segment.split('.').first;
      if (_reservedWin.hasMatch(stem)) return 'reserved_name';
    }
    return null;
  }

  static String validateRelative(String relPath) {
    final reason = invalidReason(relPath);
    if (reason != null) {
      throw TransferException(
        DeviceLinkErrorCodes.transferForbidden,
        '路径「$relPath」不安全（$reason）',
        <String, dynamic>{'reason': 'path_unsafe', 'code': reason},
      );
    }
    return relPath;
  }

  /// Joins [relPath] under [rootPath] and refuses traversal / symlink parents.
  static String resolveUnderRoot(String rootPath, String relPath) {
    validateRelative(relPath);
    final normalizedRoot = p.normalize(rootPath);
    final target = p.normalize(p.join(normalizedRoot, relPath));
    final rootWithSep = normalizedRoot.endsWith(p.separator)
        ? normalizedRoot
        : '$normalizedRoot${p.separator}';
    if (!target.startsWith(rootWithSep) || target == normalizedRoot) {
      throw TransferException(
        DeviceLinkErrorCodes.transferForbidden,
        '路径「$relPath」越出接收目录',
        <String, dynamic>{'reason': 'path_unsafe', 'code': 'outside_root'},
      );
    }
    final segments = relPath.split('/');
    var cursor = normalizedRoot;
    for (var i = 0; i < segments.length; i++) {
      cursor = p.join(cursor, segments[i]);
      if (FileSystemEntity.isLinkSync(cursor)) {
        throw TransferException(
          DeviceLinkErrorCodes.transferForbidden,
          '路径「$relPath」包含符号链接',
          <String, dynamic>{'reason': 'path_unsafe', 'code': 'symlink'},
        );
      }
      if (i < segments.length - 1) {
        final type = FileSystemEntity.typeSync(cursor, followLinks: false);
        if (type == FileSystemEntityType.file) {
          throw TransferException(
            DeviceLinkErrorCodes.transferForbidden,
            '路径「$relPath」的上级是普通文件',
            <String, dynamic>{'reason': 'path_unsafe', 'code': 'parent_is_file'},
          );
        }
      }
    }
    return target;
  }
}

/// Private (checkpoint/outbox) and user-visible (received) storage, partitioned
/// by device id. Every path helper takes `deviceId` explicitly so two devices
/// sharing one process can never read each other's checkpoints or output.
class FileTransferStore {
  FileTransferStore({
    required Directory privateRoot,
    Directory? receivedBase,
    DateTime Function()? clock,
  })  : _privateRoot = privateRoot,
        _receivedBase = receivedBase ?? privateRoot,
        _clock = clock ?? DateTime.now;

  final Directory _privateRoot;
  final Directory _receivedBase;
  final DateTime Function() _clock;

  Directory get privateRoot => _privateRoot;
  Directory get receivedBase => _receivedBase;

  static String _safeSegment(String value) {
    final sanitized = value.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
    if (sanitized.isEmpty || sanitized == '.' || sanitized == '..') {
      return 'unknown';
    }
    if (sanitized.length > 120) {
      return '${sanitized.substring(0, 80)}-${sha256.convert(utf8.encode(value)).toString().substring(0, 16)}';
    }
    return sanitized;
  }

  static String _relKey(String relPath) {
    if (relPath.isEmpty) return '_manifest';
    final safe = relPath.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
    final tail = safe.length > 64 ? safe.substring(safe.length - 64) : safe;
    final hash = sha256.convert(utf8.encode(relPath)).toString().substring(0, 16);
    return '$tail-$hash';
  }

  Directory receivedRootFor(String deviceId) =>
      Directory(p.join(_receivedBase.path, _safeSegment(deviceId)));

  Directory checkpointRootFor(String deviceId) => Directory(
        p.join(_privateRoot.path, 'checkpoints', _safeSegment(deviceId)),
      );

  Directory outboxRootFor(String deviceId) => Directory(
        p.join(_privateRoot.path, 'outbox', _safeSegment(deviceId)),
      );

  File checkpointFileFor(String deviceId, String transferId, [String relPath = '']) {
    return File(
      p.join(
        checkpointRootFor(deviceId).path,
        _safeSegment(transferId),
        '${_relKey(relPath)}.json',
      ),
    );
  }

  Future<void> writeCheckpoint(
    String deviceId,
    String transferId,
    String relPath,
    Map<String, dynamic> payload,
  ) async {
    final file = checkpointFileFor(deviceId, transferId, relPath);
    await file.parent.create(recursive: true);
    final body = jsonEncode(<String, dynamic>{
      ...payload,
      'transferId': transferId,
      'path': relPath,
      'updatedAt': _clock().millisecondsSinceEpoch,
    });
    final tmp = File(
      '${file.path}.tmp-${DateTime.now().microsecondsSinceEpoch}-${math.Random().nextInt(1 << 20)}',
    );
    await tmp.writeAsString(body, flush: true);
    Object? lastError;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        if (await file.exists()) {
          await file.delete();
        }
        await tmp.rename(file.path);
        return;
      } catch (error) {
        lastError = error;
        await Future<void>.delayed(Duration(milliseconds: 10 * (attempt + 1)));
      }
    }
    try {
      if (await tmp.exists()) await tmp.delete();
    } catch (_) {}
    throw lastError!;
  }

  Future<Map<String, dynamic>?> readCheckpoint(
    String deviceId,
    String transferId,
    String relPath,
  ) async {
    final file = checkpointFileFor(deviceId, transferId, relPath);
    if (!await file.exists()) return null;
    try {
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is Map) return Map<String, dynamic>.from(decoded);
    } catch (_) {
      // Crash mid-write can leave garbage; treat it as no checkpoint and let
      // the sender re-offer from what the .part length proves.
    }
    return null;
  }

  Future<void> deleteCheckpoint(
    String deviceId,
    String transferId,
    String relPath,
  ) async {
    final file = checkpointFileFor(deviceId, transferId, relPath);
    if (await file.exists()) {
      try {
        await file.delete();
      } catch (_) {}
    }
  }

  Future<void> deleteTransferCheckpoints(String deviceId, String transferId) async {
    final dir = Directory(p.join(checkpointRootFor(deviceId).path, _safeSegment(transferId)));
    if (await dir.exists()) {
      try {
        await dir.delete(recursive: true);
      } catch (_) {}
    }
  }

  Future<int> usedBytes(String deviceId) async {
    final root = receivedRootFor(deviceId);
    if (!await root.exists()) return 0;
    var total = 0;
    await for (final entity in root.list(recursive: true, followLinks: false)) {
      if (entity is File) {
        try {
          total += await entity.length();
        } catch (_) {}
      }
    }
    return total;
  }
}

/// Pure manifest paging policy shared by sender and receiver validation.
class FileTransferManifestPlanner {
  static const String _sizePlaceholderId =
      'manifest-0000000000000000-0000000000000000';

  static Map<String, dynamic> pageFrame({
    required String direction,
    required String manifestId,
    required int page,
    required int pageCount,
    required int totalEntries,
    required int totalBytes,
    required List<Map<String, dynamic>> entries,
    required bool finalPage,
    required String msgId,
  }) {
    return <String, dynamic>{
      'type': DeviceLinkFrames.fileManifest,
      FileTransferWire.direction: direction,
      FileTransferWire.manifestId: manifestId,
      FileTransferWire.page: page,
      FileTransferWire.pageCount: pageCount,
      FileTransferWire.totalEntries: totalEntries,
      FileTransferWire.totalBytes: totalBytes,
      FileTransferWire.entries: entries,
      FileTransferWire.finalPage: finalPage,
      FileTransferWire.msgId: msgId,
    };
  }

  static int frameBytes(Map<String, dynamic> frame) =>
      utf8.encode(jsonEncode(frame)).length;

  static (int totalEntries, int totalBytes) totalsOf(
    List<Map<String, dynamic>> entries,
  ) {
    var bytes = 0;
    for (final entry in entries) {
      final isDir = entry[FileTransferWire.isDir] == true;
      if (!isDir) {
        final size = entry[FileTransferWire.size];
        if (size is num && size > 0) bytes += size.toInt();
      }
    }
    return (entries.length, bytes);
  }

  static void validateTotals({
    required int totalEntries,
    required int totalBytes,
    required int maxTotalEntries,
    required int maxTotalBytes,
  }) {
    if (totalEntries > maxTotalEntries || totalBytes > maxTotalBytes) {
      throw TransferException(
        DeviceLinkErrorCodes.manifestTooLarge,
        '共 $totalEntries 个条目、$totalBytes 字节，超过单次上限 '
            '$maxTotalEntries 条目 / $maxTotalBytes 字节',
        <String, dynamic>{
          'reason': 'total_exceeded',
          'total_entries': totalEntries,
          'total_bytes': totalBytes,
          'max_total_entries': maxTotalEntries,
          'max_total_bytes': maxTotalBytes,
        },
      );
    }
  }

  static List<List<Map<String, dynamic>>> buildPages({
    required List<Map<String, dynamic>> entries,
    required String direction,
    required String manifestId,
    required int maxPageEntries,
    required int maxPageBytes,
  }) {
    if (entries.isEmpty) {
      throw TransferException(
        DeviceLinkErrorCodes.validationError,
        '清单没有任何条目',
      );
    }
    final totals = totalsOf(entries);
    final baseFrame = pageFrame(
      direction: direction,
      manifestId: manifestId,
      page: 99,
      pageCount: 99,
      totalEntries: totals.$1,
      totalBytes: totals.$2,
      entries: const <Map<String, dynamic>>[],
      finalPage: false,
      msgId: _sizePlaceholderId,
    );
    final baseBytes = frameBytes(baseFrame);
    final pages = <List<Map<String, dynamic>>>[];
    var current = <Map<String, dynamic>>[];
    var currentBytes = baseBytes;
    for (final entry in entries) {
      final entryBytes = utf8.encode(jsonEncode(entry)).length + 1;
      if (entryBytes + baseBytes > maxPageBytes) {
        throw TransferException(
          DeviceLinkErrorCodes.manifestTooLarge,
          '单个条目序列化后超过单页上限 $maxPageBytes 字节',
          <String, dynamic>{
            'reason': 'page_too_large',
            'entry': entry[FileTransferWire.path],
            'max_page_bytes': maxPageBytes,
          },
        );
      }
      final mustBreak = current.isNotEmpty &&
          (current.length >= maxPageEntries ||
              currentBytes + entryBytes > maxPageBytes);
      if (mustBreak) {
        pages.add(current);
        current = <Map<String, dynamic>>[];
        currentBytes = baseBytes;
      }
      current.add(entry);
      currentBytes += entryBytes;
    }
    if (current.isNotEmpty) pages.add(current);
    return pages;
  }
}

// ---------------------------------------------------------------------------
// Internal engine helpers
// ---------------------------------------------------------------------------

class _LinkClosedException implements Exception {
  const _LinkClosedException();
}

class _CanceledException implements Exception {
  const _CanceledException();
}

class _IdleTimeoutException implements Exception {
  const _IdleTimeoutException();
}

class _OffsetMismatchException implements Exception {
  _OffsetMismatchException(this.expectedOffset, this.receivedOffset);
  final int expectedOffset;
  final int receivedOffset;
}

class _ProtocolFailure implements Exception {
  _ProtocolFailure(this.code, this.detail, {this.details, this.messageOverride});
  final String code;
  final String detail;
  final Map<String, dynamic>? details;
  final String? messageOverride;

  FileTransferFailureInfo get info =>
      fileTransferFailureInfo(code, detail, details: details);
}

class _SourceEntry {
  const _SourceEntry({
    required this.relPath,
    required this.sourcePath,
    required this.size,
    required this.isDir,
  });

  final String relPath;
  final String sourcePath;
  final int size;
  final bool isDir;

  Map<String, dynamic> toManifestEntry() => <String, dynamic>{
        FileTransferWire.path: relPath,
        FileTransferWire.size: size,
        FileTransferWire.isDir: isDir,
      };
}

class _OutgoingState {
  _OutgoingState({
    required this.transferId,
    required this.direction,
    required this.entries,
    required this.pages,
    required this.totalEntries,
    required this.totalBytes,
    required this.totalFiles,
  });

  final String transferId;
  final String direction;
  final List<_SourceEntry> entries;
  final List<List<Map<String, dynamic>>> pages;
  final int totalEntries;
  final int totalBytes;
  final int totalFiles;

  final Set<String> completedFiles = <String>{};
  final Set<String> checkpointedPaths = <String>{};
  final List<Map<String, dynamic>> failedEntries = <Map<String, dynamic>>[];
  final Completer<FileTransferProgress> completion = Completer<FileTransferProgress>();
  Completer<void>? resumeSignal;
  bool paused = false;
  bool canceled = false;
  String currentPath = '';
  int completedBytes = 0;
  int currentAckedBytes = 0;
  int filesDone = 0;
  String savedAs = '';

  List<String> get filePaths => entries
      .where((entry) => !entry.isDir)
      .map((entry) => entry.relPath)
      .toList(growable: false);

  String get rootName {
    if (entries.length == 1) return entries.first.relPath;
    return entries.first.relPath.split('/').first;
  }
}

class _IncomingManifest {
  _IncomingManifest({
    required this.id,
    required this.direction,
    required this.pageCount,
    required this.totalEntries,
    required this.totalBytes,
  });

  final String id;
  final String direction;
  final int pageCount;
  final int totalEntries;
  final int totalBytes;
  int nextPage = 1;
  bool complete = false;
  int receivedEntries = 0;
  int persistedBytes = 0;
  final Map<String, Map<String, dynamic>> entriesByPath =
      <String, Map<String, dynamic>>{};
  final Set<String> completedPaths = <String>{};
  final Map<String, Map<String, dynamic>> completedResults =
      <String, Map<String, dynamic>>{};

  int get totalFiles => entriesByPath.values
      .where((entry) => entry[FileTransferWire.isDir] != true)
      .length;
}

class _IncomingActive {
  _IncomingActive({
    required this.manifestId,
    required this.path,
    required this.direction,
    required this.size,
    required this.chunkSize,
    required this.sha256,
    required this.targetPath,
    required this.partPath,
  });

  final String manifestId;
  final String path;
  final String direction;
  final int size;
  final int chunkSize;
  final String sha256;
  final String targetPath;
  final String partPath;
  int expectedOffset = 0;
  RandomAccessFile? raf;
  bool hasCheckpoint = false;
}

class _CachedReply {
  _CachedReply(this.expiresAtMs, this.replies);
  final int expiresAtMs;
  final List<Map<String, dynamic>> replies;
}

class _SendFileOutcome {
  _SendFileOutcome._({
    this.savedAs,
    this.failureCode = '',
    this.failureDetail = '',
    this.failureDetails,
    this.failure,
    this.fatal = false,
  });

  factory _SendFileOutcome.completed(String savedAs) =>
      _SendFileOutcome._(savedAs: savedAs);

  factory _SendFileOutcome.failed(
    String code,
    String detail, {
    Map<String, dynamic>? details,
    String? message,
    bool fatal = false,
  }) {
    final info = fileTransferFailureInfo(code, detail, details: details);
    return _SendFileOutcome._(
      failureCode: code,
      failureDetail: detail,
      failureDetails: details,
      failure: FileTransferFailureInfo(message ?? info.message, info.nextStep),
      fatal: fatal,
    );
  }

  final String? savedAs;
  final String failureCode;
  final String failureDetail;
  final Map<String, dynamic>? failureDetails;
  final FileTransferFailureInfo? failure;
  final bool fatal;
}

abstract final class _FrameUtil {
  static bool isError(Map<String, dynamic> frame) =>
      frame['type']?.toString() == DeviceLinkFrames.error;

  static String errorCodeOf(Map<String, dynamic> frame) {
    final code = frame['code']?.toString() ?? '';
    if (code.isNotEmpty) return code;
    final legacy = frame['error']?.toString() ?? '';
    return legacy.isEmpty ? 'unknown_error' : legacy;
  }

  static String errorMessageOf(Map<String, dynamic> frame) {
    final message = frame['message']?.toString() ?? '';
    if (message.isNotEmpty) return message;
    final legacy = frame['error']?.toString() ?? '';
    return legacy;
  }

  static String newMsgId(String prefix, int seq) =>
      '$prefix-${DateTime.now().microsecondsSinceEpoch}-$seq';
}

/// Direction-neutral transfer engine: one instance per authenticated device
/// connection (or per loopback peer in tests).
class DeviceFileTransferEngine {
  DeviceFileTransferEngine({
    required this.deviceId,
    required this.role,
    required this.store,
    required Stream<Map<String, dynamic>> incoming,
    required void Function(Map<String, dynamic> frame) sendFrame,
    void Function(Map<String, dynamic> progress)? onProgress,
    int chunkSize = DeviceLinkLimits.fileChunk,
    this.idleTimeoutMs = DeviceLinkLimits.fileIdleMs,
    this.quotaBytes = DeviceLinkLimits.fileQuota,
    this.maxConcurrent = DeviceLinkLimits.fileMaxConcurrent,
    this.maxEntryBytes = DeviceLinkLimits.fileMaxBytes,
    this.maxManifestPageEntries = DeviceLinkLimits.manifestMaxEntries,
    this.maxManifestPageBytes = DeviceLinkLimits.manifestMaxBytes,
    this.maxManifestTotalEntries = DeviceLinkLimits.manifestMaxTotalEntries,
    this.idempotencyCapacity = DeviceLinkLimits.idempotencyLru,
    this.idempotencyTtlMs = DeviceLinkLimits.idempotencyTtlMs,
    this.allowReceive = true,
    this.isOnline,
    DateTime Function()? clock,
  })  : _incoming = incoming,
        _sendFrame = sendFrame,
        _onProgress = onProgress,
        _chunkSize = chunkSize.clamp(1, DeviceLinkLimits.fileMaxChunk),
        _clock = clock ?? DateTime.now;

  final String deviceId;
  final FileTransferRole role;
  final FileTransferStore store;
  final Stream<Map<String, dynamic>> _incoming;
  final void Function(Map<String, dynamic> frame) _sendFrame;
  final void Function(Map<String, dynamic> progress)? _onProgress;
  final int _chunkSize;
  final int idleTimeoutMs;
  final int quotaBytes;
  final int maxConcurrent;
  final int maxEntryBytes;
  final int maxManifestPageEntries;
  final int maxManifestPageBytes;
  final int maxManifestTotalEntries;
  final int idempotencyCapacity;
  final int idempotencyTtlMs;
  final bool allowReceive;
  final bool Function()? isOnline;
  final DateTime Function() _clock;

  StreamSubscription<Map<String, dynamic>>? _subscription;
  Future<void> _inboundPump = Future<void>.value();
  Future<void> _sendChain = Future<void>.value();
  int _msgSeq = 0;
  bool _linkDown = false;
  bool _disposed = false;

  _OutgoingState? _outgoing;
  final Map<String, Completer<Map<String, dynamic>>> _replyWaiters =
      <String, Completer<Map<String, dynamic>>>{};

  final LinkedHashMap<String, _CachedReply> _idempotency =
      LinkedHashMap<String, _CachedReply>();
  List<Map<String, dynamic>>? _replyCollector;

  final Map<String, _IncomingManifest> _manifests = <String, _IncomingManifest>{};
  final Map<String, _IncomingActive> _activeIncoming = <String, _IncomingActive>{};

  int _lastActivityMs = 0;
  Timer? _idleTimer;
  int? _usedBytes;

  String get outboundDirection => role == FileTransferRole.phone
      ? DeviceLinkDirections.phoneToPc
      : DeviceLinkDirections.pcToPhone;

  String get inboundTransferDirection => role == FileTransferRole.phone
      ? DeviceLinkDirections.pcToPhone
      : DeviceLinkDirections.phoneToPc;

  int get activeIncomingCount => _activeIncoming.length;

  int _nextSeq() => _msgSeq++;

  String _newMsgId(String prefix) => _FrameUtil.newMsgId(prefix, _nextSeq());

  void start() {
    if (_subscription != null) return;
    _subscription = _incoming.listen(
      (Map<String, dynamic> frame) {
        if (_disposed) return;
        _inboundPump = _inboundPump
            .then((_) => _dispatchInbound(frame))
            .catchError((Object _) {});
      },
      onError: (Object _) {
        // Transport owns reconnect; the engine only reacts to handleLinkClosed.
      },
    );
  }

  Future<void> dispose() async {
    _disposed = true;
    _idleTimer?.cancel();
    _idleTimer = null;
    final sub = _subscription;
    _subscription = null;
    try {
      await sub?.cancel();
    } catch (_) {}
    const canceled = _CanceledException();
    for (final waiter in _replyWaiters.values) {
      if (!waiter.isCompleted) waiter.completeError(canceled);
    }
    _replyWaiters.clear();
    for (final active in _activeIncoming.values) {
      try {
        await active.raf?.close();
      } catch (_) {}
      active.raf = null;
    }
    final outgoing = _outgoing;
    if (outgoing != null && !outgoing.completion.isCompleted) {
      final signal = outgoing.resumeSignal;
      if (signal != null && !signal.isCompleted) signal.complete();
    }
  }

  /// Link dropped: fail in-flight requests but keep checkpoint + `.part` files.
  void handleLinkClosed() {
    _linkDown = true;
    _idleTimer?.cancel();
    _idleTimer = null;
    final outgoing = _outgoing;
    if (outgoing != null && !outgoing.completion.isCompleted) {
      outgoing.paused = true;
      if (outgoing.resumeSignal == null || outgoing.resumeSignal!.isCompleted) {
        outgoing.resumeSignal = Completer<void>();
      }
    }
    const closed = _LinkClosedException();
    for (final waiter in List<Completer<Map<String, dynamic>>>.of(_replyWaiters.values)) {
      if (!waiter.isCompleted) waiter.completeError(closed);
    }
    _replyWaiters.clear();
    for (final active in _activeIncoming.values) {
      try {
        active.raf?.close();
      } catch (_) {}
      active.raf = null;
    }
  }

  /// Reconnected: resume the paused outgoing transfer from checkpoint/offset.
  Future<FileTransferProgress?> resumePending() {
    _linkDown = false;
    final outgoing = _outgoing;
    if (outgoing == null) {
      _touchActivity();
      return Future<FileTransferProgress?>.value(null);
    }
    if (outgoing.paused) {
      outgoing.paused = false;
      final signal = outgoing.resumeSignal ??= Completer<void>();
      if (!signal.isCompleted) signal.complete();
      if (!outgoing.completion.isCompleted) _touchActivity();
      return outgoing.completion.future;
    }
    return outgoing.completion.isCompleted
        ? Future<FileTransferProgress?>.value(null)
        : outgoing.completion.future;
  }

  void _emitProgress(FileTransferProgress progress) {
    final cb = _onProgress;
    if (cb == null) return;
    try {
      cb(progress.toJson());
    } catch (_) {}
  }

  FileTransferProgress _progress(
    _OutgoingState state, {
    required String phase,
    required String status,
    String? path,
    required String label,
    String message = '',
    String nextStep = '',
    String errorCode = '',
    String? savedAs,
    int? bytesDone,
  }) {
    return FileTransferProgress(
      transferId: state.transferId,
      direction: state.direction,
      deviceId: deviceId,
      phase: phase,
      status: status,
      path: path ?? state.currentPath,
      label: label,
      message: message,
      nextStep: nextStep,
      errorCode: errorCode,
      savedAs: savedAs ?? state.savedAs,
      bytesDone: bytesDone ?? (state.completedBytes + state.currentAckedBytes),
      totalBytes: state.totalBytes,
      filesDone: state.filesDone,
      totalFiles: state.totalFiles,
    );
  }

  String _pctLabel(String action, String target, int done, int total) {
    final pct = total <= 0 ? 0 : ((done * 100) / total).floor().clamp(0, 100);
    return '$action $target $done/$total 字节 ($pct%)';
  }

  // -------------------------------------------------------------------------
  // Outgoing (sender) side
  // -------------------------------------------------------------------------

  Future<FileTransferProgress> sendPaths(List<String> sourcePaths, {String? transferId}) {
    final run = _sendChain.then(
      (_) => _sendPathsInternal(sourcePaths, transferId: transferId),
    );
    _sendChain = run.then((_) {}, onError: (Object _) {});
    return run;
  }

  Future<FileTransferProgress> _sendPathsInternal(
    List<String> sourcePaths, {
    String? transferId,
  }) async {
    final id = _sanitizeId(transferId ?? _newMsgId('m'));
    final direction = outboundDirection;
    FileTransferProgress failProgress(String code, String detail, {Map<String, dynamic>? details}) {
      final info = fileTransferFailureInfo(code, detail, details: details);
      final snapshot = FileTransferProgress(
        transferId: id,
        direction: direction,
        deviceId: deviceId,
        phase: 'failed',
        status: 'failed',
        path: sourcePaths.isEmpty ? '' : p.basename(sourcePaths.first),
        label: '发送失败：${sourcePaths.isEmpty ? '未选择文件' : p.basename(sourcePaths.first)}（$code）',
        message: info.message,
        nextStep: info.nextStep,
        errorCode: code,
        savedAs: '',
        bytesDone: 0,
        totalBytes: 0,
        filesDone: 0,
        totalFiles: 0,
      );
      _emitProgress(snapshot);
      return snapshot;
    }

    if (isOnline != null && isOnline!() == false) {
      return failProgress(DeviceLinkErrorCodes.deviceNotConnected, '出向链路未处于已鉴权状态');
    }
    if (sourcePaths.isEmpty) {
      return failProgress(DeviceLinkErrorCodes.validationError, '没有可发送的文件路径');
    }
    if (transferId != null &&
        transferId.isNotEmpty &&
        !RegExp(r'^[A-Za-z0-9._-]{1,80}$').hasMatch(transferId)) {
      return failProgress(DeviceLinkErrorCodes.validationError, 'transferId 含非法字符');
    }

    late final List<_SourceEntry> entries;
    try {
      entries = await _collectSourceEntries(sourcePaths);
      final totalEntries = entries.length;
      final totalBytes = entries
          .where((e) => !e.isDir)
          .fold<int>(0, (sum, e) => sum + e.size);
      FileTransferManifestPlanner.validateTotals(
        totalEntries: totalEntries,
        totalBytes: totalBytes,
        maxTotalEntries: maxManifestTotalEntries,
        maxTotalBytes: quotaBytes,
      );
      for (final entry in entries) {
        if (!entry.isDir && entry.size > maxEntryBytes) {
          throw TransferException(
            DeviceLinkErrorCodes.manifestTooLarge,
            '单个文件 ${entry.relPath} 为 ${entry.size} 字节，超过单文件上限 $maxEntryBytes 字节',
            <String, dynamic>{
              'reason': 'file_too_large',
              'path': entry.relPath,
              'size': entry.size,
              'max_entry_bytes': maxEntryBytes,
            },
          );
        }
      }
    } on TransferException catch (error) {
      final info = fileTransferFailureInfo(error.code, error.message, details: error.details);
      final snapshot = FileTransferProgress(
        transferId: id,
        direction: direction,
        deviceId: deviceId,
        phase: 'failed',
        status: 'failed',
        path: sourcePaths.isEmpty ? '' : p.basename(sourcePaths.first),
        label: '发送失败：${sourcePaths.isEmpty ? '未选择文件' : p.basename(sourcePaths.first)}（${error.code}）',
        message: error.message,
        nextStep: info.nextStep,
        errorCode: error.code,
        savedAs: '',
        bytesDone: 0,
        totalBytes: 0,
        filesDone: 0,
        totalFiles: 0,
      );
      _emitProgress(snapshot);
      return snapshot;
    } catch (error) {
      return failProgress(DeviceLinkErrorCodes.notFound, '$error');
    }

    final entriesJson =
        entries.map((entry) => entry.toManifestEntry()).toList(growable: false);
    final totalBytes = entriesJson.fold<int>(
      0,
      (sum, entry) =>
          sum +
          (entry[FileTransferWire.isDir] == true
              ? 0
              : (entry[FileTransferWire.size] as int? ?? 0)),
    );
    final totalFiles = entries.where((entry) => !entry.isDir).length;

    late final List<List<Map<String, dynamic>>> pages;
    try {
      pages = FileTransferManifestPlanner.buildPages(
        entries: entriesJson,
        direction: direction,
        manifestId: id,
        maxPageEntries: maxManifestPageEntries,
        maxPageBytes: maxManifestPageBytes,
      );
      for (var i = 0; i < pages.length; i++) {
        final probe = FileTransferManifestPlanner.pageFrame(
          direction: direction,
          manifestId: id,
          page: i + 1,
          pageCount: pages.length,
          totalEntries: entries.length,
          totalBytes: totalBytes,
          entries: pages[i],
          finalPage: i == pages.length - 1,
          msgId: 'manifest-0000000000000000-0000000000000000',
        );
        if (FileTransferManifestPlanner.frameBytes(probe) > maxManifestPageBytes) {
          throw TransferException(
            DeviceLinkErrorCodes.manifestTooLarge,
            '清单第 ${i + 1} 页序列化后超过 $maxManifestPageBytes 字节上限',
            <String, dynamic>{
              'reason': 'page_too_large',
              'page': i + 1,
              'max_page_bytes': maxManifestPageBytes,
            },
          );
        }
      }
    } on TransferException catch (error) {
      final info = fileTransferFailureInfo(error.code, error.message, details: error.details);
      final snapshot = FileTransferProgress(
        transferId: id,
        direction: direction,
        deviceId: deviceId,
        phase: 'failed',
        status: 'failed',
        path: entries.isEmpty ? '' : entries.first.relPath,
        label: '发送失败：${entries.isEmpty ? id : entries.first.relPath}（${error.code}）',
        message: error.message,
        nextStep: info.nextStep,
        errorCode: error.code,
        savedAs: '',
        bytesDone: 0,
        totalBytes: totalBytes,
        filesDone: 0,
        totalFiles: totalFiles,
      );
      _emitProgress(snapshot);
      return snapshot;
    }

    final state = _OutgoingState(
      transferId: id,
      direction: direction,
      entries: entries,
      pages: pages,
      totalEntries: entries.length,
      totalBytes: totalBytes,
      totalFiles: totalFiles,
    );
    _outgoing = state;
    _touchActivity();
    await store.writeCheckpoint(deviceId, id, '', <String, dynamic>{
      'direction': direction,
      'totalEntries': entries.length,
      'totalBytes': totalBytes,
      'entries': entriesJson,
      'sources': sourcePaths,
      'completedFiles': <String>[],
    });
    _emitProgress(
      _progress(
        state,
        phase: 'manifest',
        status: 'running',
        label: '发送清单：${state.rootName} 共 ${entries.length} 条目 / $totalBytes 字节（${pages.length} 页）',
        bytesDone: 0,
      ),
    );

    FileTransferProgress finish({
      required String status,
      required String phase,
      required String label,
      String errorCode = '',
      String message = '',
      String nextStep = '',
    }) {
      final result = _progress(
        state,
        phase: phase,
        status: status,
        label: label,
        errorCode: errorCode,
        message: message,
        nextStep: nextStep,
      );
      if (!state.completion.isCompleted) state.completion.complete(result);
      if (identical(_outgoing, state)) _outgoing = null;
      _idleTimer?.cancel();
      _idleTimer = null;
      return result;
    }

    try {
      while (true) {
        try {
          for (var pageIndex = 0; pageIndex < state.pages.length; pageIndex++) {
            if (_linkDown) throw const _LinkClosedException();
            final pageNo = pageIndex + 1;
            final frame = FileTransferManifestPlanner.pageFrame(
              direction: direction,
              manifestId: id,
              page: pageNo,
              pageCount: state.pages.length,
              totalEntries: state.totalEntries,
              totalBytes: state.totalBytes,
              entries: state.pages[pageIndex],
              finalPage: pageNo == state.pages.length,
              msgId: _newMsgId('manifest'),
            );
            final reply = await _request(frame);
            if (_FrameUtil.isError(reply)) {
              throw _fromErrorFrame(reply);
            }
            if (reply['type']?.toString() != DeviceLinkFrames.fileManifestAck) {
              throw _ProtocolFailure(
                DeviceLinkErrorCodes.fileManifestPageInvalid,
                '期望 file:manifest:ack，收到 ${reply['type']}',
              );
            }
            _validateReplyEnvelope(reply, state, expectedType: DeviceLinkFrames.fileManifestAck);
            if ((reply[FileTransferWire.page] as num?)?.toInt() != pageNo ||
                reply[FileTransferWire.manifestId]?.toString() != id) {
              throw _ProtocolFailure(
                DeviceLinkErrorCodes.fileManifestPageInvalid,
                '清单确认的页码或 manifest_id 不匹配',
              );
            }
            _emitProgress(
              _progress(
                state,
                phase: 'manifest',
                status: 'running',
                label: '发送清单：${state.rootName} 第 $pageNo/${state.pages.length} 页'
                    '（${state.pages[pageIndex].length} 条目，累计 ${_pageEntryCount(state.pages, pageIndex)}/${state.totalEntries} 条目）',
                bytesDone: state.completedBytes,
              ),
            );
          }

          for (final path in state.filePaths) {
            if (state.completedFiles.contains(path)) continue;
            if (_linkDown) throw const _LinkClosedException();
            final entry = state.entries.firstWhere(
              (item) => item.relPath == path,
              orElse: () => _SourceEntry(relPath: path, sourcePath: '', size: 0, isDir: true),
            );
            state.currentPath = path;
            state.currentAckedBytes = 0;
            _emitProgress(
              _progress(
                state,
                phase: 'offer',
                status: 'running',
                path: path,
                label: _pctLabel('发送', path, state.completedBytes, state.totalBytes),
                bytesDone: state.completedBytes,
              ),
            );

            final outcome = await _sendOneFile(state, entry);
            if (outcome.failure != null) {
              final failureInfo = outcome.failure!;
              state.failedEntries.add(<String, dynamic>{
                'path': path,
                'code': outcome.failureCode,
                'message': failureInfo.message,
              });
              state.currentAckedBytes = 0;
              if (state.checkpointedPaths.remove(path)) {
                await store.deleteCheckpoint(deviceId, id, path);
              }
              _emitProgress(
                _progress(
                  state,
                  phase: 'transfer',
                  status: 'running',
                  path: path,
                  label: '发送失败：$path（${outcome.failureCode}）',
                  message: failureInfo.message,
                  nextStep: failureInfo.nextStep,
                  errorCode: outcome.failureCode,
                ),
              );
              if (!outcome.fatal && state.totalFiles > 1) {
                continue;
              }
              throw _ProtocolFailure(
                outcome.failureCode,
                outcome.failureDetail,
                details: outcome.failureDetails,
                messageOverride: failureInfo.message,
              );
            }
            state.completedFiles.add(path);
            state.completedBytes += entry.size;
            state.filesDone += 1;
            state.currentAckedBytes = 0;
            final savedAs = outcome.savedAs ?? path;
            state.savedAs = savedAs;
            if (state.checkpointedPaths.remove(path)) {
              await store.deleteCheckpoint(deviceId, id, path);
            }
            _emitProgress(
              _progress(
                state,
                phase: 'transfer',
                status: 'running',
                path: path,
                savedAs: savedAs,
                label: '已发送：$path → $savedAs（${state.filesDone}/${state.totalFiles} 个文件，${state.completedBytes}/${state.totalBytes} 字节）',
              ),
            );
          }

          await store.deleteTransferCheckpoints(deviceId, id);
          if (state.failedEntries.isEmpty) {
            return finish(
              status: 'done',
              phase: 'done',
              label: '发送完成：${state.rootName}（${state.totalFiles} 个文件 / ${state.totalBytes} 字节）',
            );
          }
          final first = state.failedEntries.first;
          final partial = state.filesDone > 0;
          final code = first['code'] as String? ?? DeviceLinkErrorCodes.internal;
          final info = fileTransferFailureInfo(code, first['message'] as String? ?? '');
          return finish(
            status: partial ? 'partial' : 'failed',
            phase: partial ? 'done' : 'failed',
            errorCode: code,
            message: partial
                ? '部分文件发送失败：${state.failedEntries.length}/${state.totalFiles} 个失败（首个：${first['message']}）'
                : info.message,
            nextStep: partial ? '请对失败的文件单独重试' : info.nextStep,
            label: partial
                ? '发送部分完成：${state.rootName} ${state.filesDone}/${state.totalFiles} 个文件已发送'
                : '发送失败：${state.rootName}（$code）',
          );
        } on _LinkClosedException {
          state.paused = true;
          if (state.resumeSignal == null || state.resumeSignal!.isCompleted) {
            state.resumeSignal = Completer<void>();
          }
          final signal = state.resumeSignal!;
          _emitProgress(
            _progress(
              state,
              phase: 'paused',
              status: 'paused',
              label: '发送暂停：${state.currentPath.isEmpty ? state.rootName : state.currentPath} '
                  '已完成 ${state.completedBytes + state.currentAckedBytes}/${state.totalBytes} 字节，等待重连后续传',
            ),
          );
          if (!_disposed) {
            await signal.future;
          }
          if (_disposed) throw const _CanceledException();
          if (state.canceled) throw const _CanceledException();
          state.paused = false;
          state.currentAckedBytes = 0;
          _linkDown = false;
          _touchActivity();
          continue;
        }
      }
    } on _CanceledException {
      await store.deleteTransferCheckpoints(deviceId, id);
      state.filesDone = 0;
      state.currentAckedBytes = 0;
      return finish(
        status: 'canceled',
        phase: 'canceled',
        label: '已取消发送：${state.rootName}（已传 ${state.completedBytes}/${state.totalBytes} 字节）',
        message: '用户取消了传输',
        nextStep: '可重新选择文件发送',
      );
    } on _IdleTimeoutException {
      _sendBestEffort(<String, dynamic>{
        'type': DeviceLinkFrames.fileCancel,
        FileTransferWire.direction: direction,
        FileTransferWire.manifestId: id,
        if (state.currentPath.isNotEmpty) FileTransferWire.path: state.currentPath,
        'reason': DeviceLinkErrorCodes.idleTimeout,
        FileTransferWire.msgId: _newMsgId('cancel'),
      });
      final info = fileTransferFailureInfo(
        DeviceLinkErrorCodes.idleTimeout,
        state.currentPath.isEmpty ? state.rootName : state.currentPath,
      );
      return finish(
        status: 'failed',
        phase: 'failed',
        errorCode: DeviceLinkErrorCodes.idleTimeout,
        message: info.message,
        nextStep: info.nextStep,
        label: '发送失败：${state.rootName} 空闲超时（${idleTimeoutMs}ms 无进展）',
      );
    } on _ProtocolFailure catch (error) {
      if (error.code != DeviceLinkErrorCodes.hashMismatch) {
        _sendBestEffort(<String, dynamic>{
          'type': DeviceLinkFrames.fileCancel,
          FileTransferWire.direction: direction,
          FileTransferWire.manifestId: id,
          if (state.currentPath.isNotEmpty) FileTransferWire.path: state.currentPath,
          'reason': error.code,
          FileTransferWire.msgId: _newMsgId('cancel'),
        });
      }
      final info = fileTransferFailureInfo(error.code, error.detail, details: error.details);
      return finish(
        status: 'failed',
        phase: 'failed',
        errorCode: error.code,
        message: error.messageOverride ?? info.message,
        nextStep: info.nextStep,
        label: '发送失败：${state.currentPath.isEmpty ? state.rootName : state.currentPath}（${error.code}）',
      );
    } catch (error) {
      final info = fileTransferFailureInfo(DeviceLinkErrorCodes.internal, '$error');
      return finish(
        status: 'failed',
        phase: 'failed',
        errorCode: DeviceLinkErrorCodes.internal,
        message: info.message,
        nextStep: info.nextStep,
        label: '发送失败：${state.rootName}（INTERNAL）',
      );
    }
  }

  int _pageEntryCount(List<List<Map<String, dynamic>>> pages, int pageIndex) {
    var count = 0;
    for (var i = 0; i <= pageIndex && i < pages.length; i++) {
      count += pages[i].length;
    }
    return count;
  }

  String _sanitizeId(String raw) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty) return _newMsgId('m');
    return trimmed.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
  }

  Future<List<_SourceEntry>> _collectSourceEntries(List<String> sourcePaths) async {
    final entries = <_SourceEntry>[];
    final seen = <String>{};
    void addEntry(_SourceEntry entry) {
      FileTransferPathSafety.validateRelative(entry.relPath);
      if (!seen.add(entry.relPath)) {
        throw TransferException(
          DeviceLinkErrorCodes.validationError,
          '清单中存在重复路径：${entry.relPath}',
        );
      }
      entries.add(entry);
    }

    Future<void> walkDirectory(Directory dir, String relPrefix) async {
      final children = await dir.list(followLinks: false).toList();
      children.sort((a, b) => a.path.compareTo(b.path));
      for (final child in children) {
        final type = await FileSystemEntity.type(child.path, followLinks: false);
        if (type == FileSystemEntityType.link) {
          throw TransferException(
            DeviceLinkErrorCodes.transferForbidden,
            '源目录包含符号链接：${child.path}',
            <String, dynamic>{'reason': 'path_unsafe', 'code': 'symlink'},
          );
        }
        final name = p.basename(child.path);
        final rel = '$relPrefix/$name';
        if (type == FileSystemEntityType.directory) {
          addEntry(_SourceEntry(
            relPath: rel,
            sourcePath: child.path,
            size: 0,
            isDir: true,
          ));
          await walkDirectory(Directory(child.path), rel);
        } else if (type == FileSystemEntityType.file) {
          final length = await File(child.path).length();
          addEntry(_SourceEntry(
            relPath: rel,
            sourcePath: child.path,
            size: length,
            isDir: false,
          ));
        }
      }
    }

    for (final rawPath in sourcePaths) {
      if (rawPath.trim().isEmpty) {
        throw TransferException(DeviceLinkErrorCodes.validationError, '路径为空');
      }
      final type = await FileSystemEntity.type(rawPath, followLinks: false);
      if (type == FileSystemEntityType.notFound) {
        throw TransferException(DeviceLinkErrorCodes.notFound, rawPath);
      }
      if (type == FileSystemEntityType.link) {
        throw TransferException(
          DeviceLinkErrorCodes.transferForbidden,
          '源路径是符号链接：$rawPath',
          <String, dynamic>{'reason': 'path_unsafe', 'code': 'symlink'},
        );
      }
      if (type == FileSystemEntityType.directory) {
        final dir = Directory(rawPath);
        final base = p.basename(dir.path);
        addEntry(_SourceEntry(
          relPath: base,
          sourcePath: dir.path,
          size: 0,
          isDir: true,
        ));
        await walkDirectory(dir, base);
      } else if (type == FileSystemEntityType.file) {
        final file = File(rawPath);
        addEntry(_SourceEntry(
          relPath: p.basename(file.path),
          sourcePath: file.path,
          size: await file.length(),
          isDir: false,
        ));
      }
    }
    return entries;
  }

  Future<_SendFileOutcome> _sendOneFile(_OutgoingState state, _SourceEntry entry) async {
    late final String fileSha256;
    try {
      fileSha256 = await _sha256File(File(entry.sourcePath));
    } catch (error) {
      return _SendFileOutcome.failed(
        DeviceLinkErrorCodes.notFound,
        '读取源文件 ${entry.relPath} 失败：$error',
      );
    }
    var acceptOffset = 0;
    var recoveryAttempts = 0;
    while (true) {
      if (_linkDown) throw const _LinkClosedException();
      final offerMsgId = _newMsgId('offer');
      final offerFrame = <String, dynamic>{
        'type': DeviceLinkFrames.fileOffer,
        FileTransferWire.direction: state.direction,
        FileTransferWire.manifestId: state.transferId,
        FileTransferWire.path: entry.relPath,
        FileTransferWire.size: entry.size,
        FileTransferWire.sha256Field: fileSha256,
        FileTransferWire.chunkSize: _chunkSize,
        FileTransferWire.msgId: offerMsgId,
      };
      final offerReply = await _request(offerFrame);
      if (_FrameUtil.isError(offerReply)) {
        final failure = _fromErrorFrame(offerReply);
        return _SendFileOutcome.failed(
          failure.code,
          failure.detail,
          details: failure.details,
          message: failure.messageOverride,
        );
      }
      final replyType = offerReply['type']?.toString() ?? '';
      if (replyType == DeviceLinkFrames.fileReject) {
        final code = offerReply['code']?.toString() ?? DeviceLinkErrorCodes.transferForbidden;
        final message = offerReply['message']?.toString() ?? '';
        final details = offerReply['details'] is Map
            ? Map<String, dynamic>.from(offerReply['details'] as Map)
            : <String, dynamic>{};
        return _SendFileOutcome.failed(code, message, details: details);
      }
      if (replyType != DeviceLinkFrames.fileAccept) {
        return _SendFileOutcome.failed(
          DeviceLinkErrorCodes.validationError,
          '期望 file:accept，收到 $replyType',
          fatal: true,
        );
      }
      _validateReplyEnvelope(offerReply, state, expectedType: DeviceLinkFrames.fileAccept);
      final remoteOffset = (offerReply[FileTransferWire.offset] as num?)?.toInt();
      if (remoteOffset == null || remoteOffset < 0 || remoteOffset > entry.size) {
        return _SendFileOutcome.failed(
          DeviceLinkErrorCodes.validationError,
          'file:accept 的 offset 越界：$remoteOffset（文件 ${entry.size} 字节）',
          fatal: true,
        );
      }
      acceptOffset = remoteOffset;
      state.currentAckedBytes = acceptOffset;
      _emitProgress(
        _progress(
          state,
          phase: 'transfer',
          status: 'running',
          path: entry.relPath,
          label: _pctLabel(
            acceptOffset > 0 ? '续传' : '发送',
            entry.relPath,
            state.completedBytes + acceptOffset,
            state.totalBytes,
          ),
          bytesDone: state.completedBytes + acceptOffset,
        ),
      );

      try {
        await _streamFileChunks(state, entry, acceptOffset);
        if (_linkDown) throw const _LinkClosedException();
        final completeMsgId = _newMsgId('complete');
        final complete = await _request(<String, dynamic>{
          'type': DeviceLinkFrames.fileComplete,
          FileTransferWire.direction: state.direction,
          FileTransferWire.manifestId: state.transferId,
          FileTransferWire.path: entry.relPath,
          FileTransferWire.size: entry.size,
          FileTransferWire.sha256Field: fileSha256,
          FileTransferWire.msgId: completeMsgId,
        });
        if (_FrameUtil.isError(complete)) {
          final failure = _fromErrorFrame(complete);
          return _SendFileOutcome.failed(
            failure.code,
            failure.detail,
            details: failure.details,
            message: failure.messageOverride,
          );
        }
        if (complete['type']?.toString() != DeviceLinkFrames.fileDone) {
          return _SendFileOutcome.failed(
            DeviceLinkErrorCodes.validationError,
            '期望 file:done，收到 ${complete['type']}',
            fatal: true,
          );
        }
        _validateReplyEnvelope(complete, state, expectedType: DeviceLinkFrames.fileDone);
        final savedPath = complete[FileTransferWire.savedPath]?.toString();
        return _SendFileOutcome.completed(
          savedPath == null || savedPath.isEmpty ? entry.relPath : savedPath,
        );
      } on _OffsetMismatchException catch (mismatch) {
        recoveryAttempts += 1;
        if (recoveryAttempts > 8) {
          return _SendFileOutcome.failed(
            DeviceLinkErrorCodes.offsetMismatch,
            '重试 ${recoveryAttempts - 1} 次后仍收到 OFFSET_MISMATCH'
                '（期望 ${mismatch.expectedOffset}，收到 ${mismatch.receivedOffset}）',
          );
        }
        continue;
      } on _ProtocolFailure catch (error) {
        return _SendFileOutcome.failed(
          error.code,
          error.detail,
          details: error.details,
          message: error.messageOverride,
        );
      }
    }
  }

  Future<void> _streamFileChunks(
    _OutgoingState state,
    _SourceEntry entry,
    int startOffset,
  ) async {
    final file = File(entry.sourcePath);
    final raf = await file.open(mode: FileMode.read);
    final pending =
        <({Map<String, dynamic> frame, Future<Map<String, dynamic>> reply})>[];
    var offset = startOffset;
    try {
      await raf.setPosition(startOffset);
      while (offset < entry.size) {
        while (pending.length < 2 && offset < entry.size) {
          if (_linkDown) throw const _LinkClosedException();
          final remaining = entry.size - offset;
          final length = math.min(_chunkSize, remaining);
          final bytes = await _readExact(raf, length);
          if (bytes.length != length) {
            throw _ProtocolFailure(
              DeviceLinkErrorCodes.notFound,
              '读取源文件在 offset=$offset 处提前结束（期望 $length 字节，实际 ${bytes.length}）',
            );
          }
          final frame = <String, dynamic>{
            'type': DeviceLinkFrames.fileChunk,
            FileTransferWire.direction: state.direction,
            FileTransferWire.manifestId: state.transferId,
            FileTransferWire.path: entry.relPath,
            FileTransferWire.offset: offset,
            FileTransferWire.dataB64: base64Encode(bytes),
            FileTransferWire.msgId: _newMsgId('chunk'),
          };
          offset += length;
          final replyFuture = _request(frame);
          // Attach an error listener at creation: a link drop or idle timeout
          // completes every in-flight waiter at once, and a pipelined chunk
          // future that has not been awaited yet would otherwise escape as an
          // unhandled async error before _suppressPending can run.
          unawaited(replyFuture.then<void>((_) {}, onError: (Object _) {}));
          pending.add((frame: frame, reply: replyFuture));
        }
        final first = pending.removeAt(0);
        Map<String, dynamic> reply;
        try {
          reply = await first.reply;
        } catch (error) {
          _suppressPending(pending);
          rethrow;
        }
        if (_FrameUtil.isError(reply)) {
          _suppressPending(pending);
          final code = _FrameUtil.errorCodeOf(reply);
          if (code == DeviceLinkErrorCodes.offsetMismatch) {
            final details = reply['details'] is Map
                ? Map<String, dynamic>.from(reply['details'] as Map)
                : const <String, dynamic>{};
            throw _OffsetMismatchException(
              (details['expected_offset'] as num?)?.toInt() ?? -1,
              (first.frame[FileTransferWire.offset] as num?)?.toInt() ?? -1,
            );
          }
          throw _ProtocolFailure(
            code,
            _FrameUtil.errorMessageOf(reply),
            details: reply['details'] is Map
                ? Map<String, dynamic>.from(reply['details'] as Map)
                : null,
          );
        }
        if (reply['type']?.toString() != DeviceLinkFrames.fileAck) {
          _suppressPending(pending);
          throw _ProtocolFailure(
            DeviceLinkErrorCodes.validationError,
            '期望 file:ack，收到 ${reply['type']}',
          );
        }
        _validateReplyEnvelope(reply, state, expectedType: DeviceLinkFrames.fileAck);
        final chunkOffset = (first.frame[FileTransferWire.offset] as int?) ?? 0;
        final chunkBytes =
            base64Decode(first.frame[FileTransferWire.dataB64] as String).length;
        final chunkEnd = chunkOffset + chunkBytes;
        final ackOffset = (reply[FileTransferWire.offset] as num?)?.toInt();
        final ackLength = (reply['length'] as num?)?.toInt();
        if (ackOffset != chunkEnd ||
            reply[FileTransferWire.path]?.toString() != entry.relPath ||
            (ackLength != null && ackLength != chunkBytes)) {
          _suppressPending(pending);
          throw _ProtocolFailure(
            DeviceLinkErrorCodes.offsetMismatch,
            'file:ack 的 offset 或长度与分片不一致（发送 offset=$chunkOffset 结束=$chunkEnd，确认 offset=$ackOffset）',
          );
        }
        final ackedEnd = chunkEnd;
        state.currentAckedBytes = ackedEnd;
        if (ackedEnd < entry.size) {
          state.checkpointedPaths.add(entry.relPath);
          await store.writeCheckpoint(deviceId, state.transferId, entry.relPath, <String, dynamic>{
            'offset': ackedEnd,
            'size': entry.size,
            'completed': false,
          });
        }
        _emitProgress(
          _progress(
            state,
            phase: 'transfer',
            status: 'running',
            path: entry.relPath,
            label: _pctLabel('发送', entry.relPath, state.completedBytes + ackedEnd, state.totalBytes),
            bytesDone: state.completedBytes + ackedEnd,
          ),
        );
      }
      while (pending.isNotEmpty) {
        final item = pending.removeAt(0);
        Map<String, dynamic> reply;
        try {
          reply = await item.reply;
        } catch (error) {
          _suppressPending(pending);
          rethrow;
        }
        if (_FrameUtil.isError(reply)) {
          _suppressPending(pending);
          final code = _FrameUtil.errorCodeOf(reply);
          if (code == DeviceLinkErrorCodes.offsetMismatch) {
            throw _OffsetMismatchException(
              -1,
              (item.frame[FileTransferWire.offset] as num?)?.toInt() ?? -1,
            );
          }
          throw _ProtocolFailure(
            code,
            _FrameUtil.errorMessageOf(reply),
            details: reply['details'] is Map
                ? Map<String, dynamic>.from(reply['details'] as Map)
                : null,
          );
        }
        final chunkOffset = (item.frame[FileTransferWire.offset] as int?) ?? 0;
        final chunkBytes =
            base64Decode(item.frame[FileTransferWire.dataB64] as String).length;
        final chunkEnd = chunkOffset + chunkBytes;
        final ackOffset = (reply[FileTransferWire.offset] as num?)?.toInt();
        if (reply['type']?.toString() != DeviceLinkFrames.fileAck ||
            ackOffset != chunkEnd) {
          throw _ProtocolFailure(
            DeviceLinkErrorCodes.offsetMismatch,
            'file:ack 与分片不一致（发送 offset=$chunkOffset 结束=$chunkEnd，确认 offset=$ackOffset）',
          );
        }
        final ackedEnd = chunkEnd;
        state.currentAckedBytes = ackedEnd;
        if (ackedEnd < entry.size) {
          state.checkpointedPaths.add(entry.relPath);
          await store.writeCheckpoint(deviceId, state.transferId, entry.relPath, <String, dynamic>{
            'offset': ackedEnd,
            'size': entry.size,
            'completed': false,
          });
        }
        _emitProgress(
          _progress(
            state,
            phase: 'transfer',
            status: 'running',
            path: entry.relPath,
            label: _pctLabel('发送', entry.relPath, state.completedBytes + ackedEnd, state.totalBytes),
            bytesDone: state.completedBytes + ackedEnd,
          ),
        );
      }
    } finally {
      try {
        await raf.close();
      } catch (_) {}
    }
  }

  void _suppressPending(
    List<({Map<String, dynamic> frame, Future<Map<String, dynamic>> reply})> pending,
  ) {
    for (final item in pending) {
      item.reply.then<void>((_) {}, onError: (Object _) {});
    }
  }

  Future<List<int>> _readExact(RandomAccessFile raf, int length) async {
    final buffer = <int>[];
    while (buffer.length < length) {
      final chunk = await raf.read(length - buffer.length);
      if (chunk.isEmpty) break;
      buffer.addAll(chunk);
    }
    return buffer;
  }

  void _validateReplyEnvelope(
    Map<String, dynamic> reply,
    _OutgoingState state, {
    required String expectedType,
  }) {
    final direction = reply[FileTransferWire.direction]?.toString();
    if (direction != state.direction) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.validationError,
        '应答方向不匹配：期望 ${state.direction}，收到 $direction',
      );
    }
    final manifestId = reply[FileTransferWire.manifestId]?.toString();
    if (manifestId != state.transferId) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.validationError,
        '应答 manifest_id 不匹配：期望 ${state.transferId}，收到 $manifestId',
      );
    }
  }

  _ProtocolFailure _fromErrorFrame(Map<String, dynamic> frame) {
    final code = _FrameUtil.errorCodeOf(frame);
    final message = _FrameUtil.errorMessageOf(frame);
    final details = frame['details'] is Map
        ? Map<String, dynamic>.from(frame['details'] as Map)
        : null;
    return _ProtocolFailure(
      code,
      message,
      details: details,
      messageOverride: message.isEmpty ? null : message,
    );
  }

  Future<Map<String, dynamic>> _request(Map<String, dynamic> frame) async {
    if (_linkDown) throw const _LinkClosedException();
    if (_disposed) throw const _CanceledException();
    final msgId = frame[FileTransferWire.msgId]?.toString() ?? '';
    if (msgId.isEmpty) {
      frame[FileTransferWire.msgId] = _newMsgId('req');
    }
    final key = frame[FileTransferWire.msgId] as String;
    final completer = Completer<Map<String, dynamic>>();
    _replyWaiters[key] = completer;
    _touchActivity();
    try {
      _send(frame);
    } catch (error) {
      _replyWaiters.remove(key);
      rethrow;
    }
    return completer.future;
  }

  void _send(Map<String, dynamic> frame) {
    _sendFrame(frame);
    _touchActivity();
  }

  void _sendBestEffort(Map<String, dynamic> frame) {
    try {
      _sendFrame(frame);
    } catch (_) {}
  }

  Future<void> cancelSender([String? transferId]) async {
    final state = _outgoing;
    if (state == null) return;
    if (transferId != null && transferId.isNotEmpty && transferId != state.transferId) {
      return;
    }
    state.canceled = true;
    _sendBestEffort(<String, dynamic>{
      'type': DeviceLinkFrames.fileCancel,
      FileTransferWire.direction: state.direction,
      FileTransferWire.manifestId: state.transferId,
      if (state.currentPath.isNotEmpty) FileTransferWire.path: state.currentPath,
      'reason': 'user_canceled',
      FileTransferWire.msgId: _newMsgId('cancel'),
    });
    const canceled = _CanceledException();
    for (final waiter in List<Completer<Map<String, dynamic>>>.of(_replyWaiters.values)) {
      if (!waiter.isCompleted) waiter.completeError(canceled);
    }
    _replyWaiters.clear();
    final signal = state.resumeSignal;
    if (signal != null && !signal.isCompleted) signal.complete();
  }

  // -------------------------------------------------------------------------
  // Inbound dispatch
  // -------------------------------------------------------------------------

  Future<void> _dispatchInbound(Map<String, dynamic> frame) async {
    final type = frame['type']?.toString() ?? '';
    if (type == DeviceLinkFrames.fileManifestAck ||
        type == DeviceLinkFrames.fileAccept ||
        type == DeviceLinkFrames.fileReject ||
        type == DeviceLinkFrames.fileAck ||
        type == DeviceLinkFrames.fileDone ||
        type == DeviceLinkFrames.error) {
      _handleReplyFrame(frame);
      return;
    }
    if (type == DeviceLinkFrames.fileManifest ||
        type == DeviceLinkFrames.fileOffer ||
        type == DeviceLinkFrames.fileChunk ||
        type == DeviceLinkFrames.fileComplete ||
        type == DeviceLinkFrames.fileCancel) {
      _touchActivity();
      await _handleReceiverFrameCached(frame);
    }
  }

  void _handleReplyFrame(Map<String, dynamic> frame) {
    if (_FrameUtil.isError(frame)) {
      _touchActivity();
      final replyTo = frame[FileTransferWire.replyTo]?.toString() ?? '';
      final waiter = _replyWaiters.remove(replyTo);
      if (waiter != null && !waiter.isCompleted) {
        waiter.complete(frame);
      }
      return;
    }
    final replyTo = frame[FileTransferWire.replyTo]?.toString() ?? '';
    final waiter = _replyWaiters.remove(replyTo);
    if (waiter != null && !waiter.isCompleted) {
      _touchActivity();
      waiter.complete(frame);
    }
  }

  Future<void> _handleReceiverFrameCached(Map<String, dynamic> frame) async {
    final msgId = frame[FileTransferWire.msgId]?.toString() ?? '';
    if (msgId.isNotEmpty) {
      _pruneIdempotency();
      final cached = _idempotency[msgId];
      if (cached != null) {
        for (final reply in cached.replies) {
          _sendBestEffort(_cloneFrame(reply));
        }
        return;
      }
    }
    final collector = <Map<String, dynamic>>[];
    _replyCollector = collector;
    try {
      await _handleReceiverFrame(frame);
    } on _ProtocolFailure catch (error) {
      final info = error.info;
      _replyError(
        frame,
        error.code,
        error.messageOverride ?? info.message,
        details: error.details,
      );
    } catch (error) {
      final info = fileTransferFailureInfo(DeviceLinkErrorCodes.internal, '$error');
      _replyError(frame, DeviceLinkErrorCodes.internal, info.message);
    } finally {
      _replyCollector = null;
    }
    if (msgId.isNotEmpty) {
      _pruneIdempotency();
      _idempotency[msgId] = _CachedReply(_nowMs() + idempotencyTtlMs, collector);
      while (_idempotency.length > idempotencyCapacity) {
        _idempotency.remove(_idempotency.keys.first);
      }
    }
  }

  Map<String, dynamic> _cloneFrame(Map<String, dynamic> frame) =>
      jsonDecode(jsonEncode(frame)) as Map<String, dynamic>;

  void _pruneIdempotency() {
    final now = _nowMs();
    final expired = <String>[];
    for (final entry in _idempotency.entries) {
      if (entry.value.expiresAtMs <= now) {
        expired.add(entry.key);
      } else {
        break;
      }
    }
    for (final key in expired) {
      _idempotency.remove(key);
    }
  }

  void _reply(Map<String, dynamic> frame) {
    _send(frame);
    _replyCollector?.add(_cloneFrame(frame));
  }

  void _replyError(
    Map<String, dynamic> request,
    String code,
    String message, {
    Map<String, dynamic>? details,
  }) {
    final frame = <String, dynamic>{
      'type': DeviceLinkFrames.error,
      'protocol': DeviceLinkProtocol.protocolVersion,
      FileTransferWire.msgId: _newMsgId('error'),
      FileTransferWire.replyTo: request[FileTransferWire.msgId]?.toString() ?? '',
      'code': code,
      'message': message,
      'timestamp': _nowMs(),
      if (details != null && details.isNotEmpty) 'details': details,
    };
    _reply(frame);
  }

  Future<void> _handleReceiverFrame(Map<String, dynamic> frame) async {
    final type = frame['type']?.toString() ?? '';
    if (!allowReceive) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.transferForbidden,
        '接收文件已关闭',
        details: <String, dynamic>{'reason': 'receive_disabled'},
      );
    }
    final frameDeviceId = frame['deviceId']?.toString() ?? '';
    if (frameDeviceId.isNotEmpty && frameDeviceId != deviceId) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.transferForbidden,
        '帧里的 deviceId=$frameDeviceId 不属于当前设备 $deviceId',
        details: <String, dynamic>{'reason': 'device_mismatch'},
      );
    }
    final direction = frame[FileTransferWire.direction]?.toString() ?? '';
    if (direction != inboundTransferDirection) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.validationError,
        '传输方向不匹配：期望 $inboundTransferDirection，收到 $direction',
      );
    }
    switch (type) {
      case DeviceLinkFrames.fileManifest:
        await _handleManifestPage(frame);
      case DeviceLinkFrames.fileOffer:
        await _handleOffer(frame);
      case DeviceLinkFrames.fileChunk:
        await _handleChunk(frame);
      case DeviceLinkFrames.fileComplete:
        await _handleComplete(frame);
      case DeviceLinkFrames.fileCancel:
        await _handleCancel(frame);
    }
  }

  // -------------------------------------------------------------------------
  // Receiver handlers
  // -------------------------------------------------------------------------

  Future<void> _handleManifestPage(Map<String, dynamic> frame) async {
    final manifestId = frame[FileTransferWire.manifestId]?.toString() ?? '';
    final direction = frame[FileTransferWire.direction]?.toString() ?? '';
    if (manifestId.isEmpty) {
      throw _ProtocolFailure(DeviceLinkErrorCodes.fileManifestPageInvalid, '缺少 manifest_id');
    }
    final page = (frame[FileTransferWire.page] as num?)?.toInt();
    final pageCount = (frame[FileTransferWire.pageCount] as num?)?.toInt();
    final totalEntries = (frame[FileTransferWire.totalEntries] as num?)?.toInt();
    final totalBytes = (frame[FileTransferWire.totalBytes] as num?)?.toInt();
    final entriesRaw = frame[FileTransferWire.entries];
    if (page == null ||
        pageCount == null ||
        totalEntries == null ||
        totalBytes == null ||
        entriesRaw is! List) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.fileManifestPageInvalid,
        '清单页缺少 page/page_count/total_entries/total_bytes/entries',
      );
    }
    if (pageCount < 1 || page < 1 || page > pageCount) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.fileManifestPageInvalid,
        '页码越界：page=$page / page_count=$pageCount',
      );
    }
    if (entriesRaw.length > maxManifestPageEntries) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.manifestTooLarge,
        '单页 ${entriesRaw.length} 个条目，超过上限 $maxManifestPageEntries',
        details: <String, dynamic>{
          'reason': 'page_entries_exceeded',
          'entries': entriesRaw.length,
          'max_entries': maxManifestPageEntries,
        },
      );
    }
    if (FileTransferManifestPlanner.frameBytes(frame) > maxManifestPageBytes) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.manifestTooLarge,
        '单页序列化后超过 $maxManifestPageBytes 字节上限',
        details: <String, dynamic>{
          'reason': 'page_bytes_exceeded',
          'max_page_bytes': maxManifestPageBytes,
        },
      );
    }
    if (totalEntries > maxManifestTotalEntries) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.manifestTooLarge,
        '清单总条目 $totalEntries 超过上限 $maxManifestTotalEntries',
        details: <String, dynamic>{
          'reason': 'total_entries_exceeded',
          'total_entries': totalEntries,
          'max_total_entries': maxManifestTotalEntries,
        },
      );
    }
    if (totalBytes < 0 || totalBytes > quotaBytes) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.manifestTooLarge,
        '清单总字节 $totalBytes 超过配额 $quotaBytes',
        details: <String, dynamic>{
          'reason': 'total_bytes_exceeded',
          'total_bytes': totalBytes,
          'quota_bytes': quotaBytes,
        },
      );
    }
    final finalFlag = frame[FileTransferWire.finalPage];
    if (finalFlag != null && finalFlag is! bool) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.fileManifestPageInvalid,
        'final 字段必须是布尔值',
      );
    }
    if (finalFlag is bool && finalFlag != (page == pageCount)) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.fileManifestPageInvalid,
        'final=$finalFlag 与 page=$page/page_count=$pageCount 不一致',
      );
    }
    final entries = <Map<String, dynamic>>[];
    for (final raw in entriesRaw) {
      if (raw is! Map) {
        throw _ProtocolFailure(
          DeviceLinkErrorCodes.fileManifestPageInvalid,
          'entries 里存在非对象条目',
        );
      }
      final path = raw[FileTransferWire.path]?.toString() ?? '';
      final reason = FileTransferPathSafety.invalidReason(path);
      if (reason != null) {
        throw _ProtocolFailure(
          DeviceLinkErrorCodes.transferForbidden,
          '清单路径「$path」不安全（$reason）',
          details: <String, dynamic>{'reason': 'path_unsafe', 'code': reason, 'path': path},
        );
      }
      final size = (raw[FileTransferWire.size] as num?)?.toInt();
      final isDir = raw[FileTransferWire.isDir];
      if (size == null || size < 0 || isDir is! bool) {
        throw _ProtocolFailure(
          DeviceLinkErrorCodes.fileManifestPageInvalid,
          '条目字段非法：path=$path',
        );
      }
      if (!isDir && size > maxEntryBytes) {
        throw _ProtocolFailure(
          DeviceLinkErrorCodes.transferForbidden,
          '文件 $path 为 $size 字节，超过单文件上限 $maxEntryBytes 字节',
          details: <String, dynamic>{
            'reason': 'file_too_large',
            'path': path,
            'size': size,
            'max_entry_bytes': maxEntryBytes,
          },
        );
      }
      entries.add(<String, dynamic>{
        FileTransferWire.path: path,
        FileTransferWire.size: size,
        FileTransferWire.isDir: isDir,
      });
    }

    var manifest = _manifests[manifestId];
    if (manifest != null) {
      if (manifest.direction != direction ||
          manifest.pageCount != pageCount ||
          manifest.totalEntries != totalEntries ||
          manifest.totalBytes != totalBytes) {
        throw _ProtocolFailure(
          DeviceLinkErrorCodes.fileManifestPageInvalid,
          '同一 manifest_id 的分页字段不一致',
        );
      }
      if (page < manifest.nextPage) {
        _reply(<String, dynamic>{
          'type': DeviceLinkFrames.fileManifestAck,
          FileTransferWire.direction: direction,
          FileTransferWire.manifestId: manifestId,
          FileTransferWire.page: page,
          FileTransferWire.msgId: _newMsgId('mack'),
          FileTransferWire.replyTo: frame[FileTransferWire.msgId]?.toString() ?? '',
        });
        return;
      }
      if (page > manifest.nextPage) {
        throw _ProtocolFailure(
          DeviceLinkErrorCodes.fileManifestPageInvalid,
          '清单页乱序：期望第 ${manifest.nextPage} 页，收到第 $page 页',
        );
      }
    } else {
      if (page != 1) {
        throw _ProtocolFailure(
          DeviceLinkErrorCodes.fileManifestPageInvalid,
          '首包必须是清单第 1 页，收到第 $page 页',
        );
      }
      manifest = _IncomingManifest(
        id: manifestId,
        direction: direction,
        pageCount: pageCount,
        totalEntries: totalEntries,
        totalBytes: totalBytes,
      );
      _manifests[manifestId] = manifest;
    }

    for (final entry in entries) {
      manifest.entriesByPath[entry[FileTransferWire.path] as String] = entry;
    }
    manifest.receivedEntries += entries.length;
    manifest.nextPage = page + 1;
    if (page == pageCount) {
      if (manifest.receivedEntries != totalEntries ||
          manifest.entriesByPath.length != totalEntries) {
        _manifests.remove(manifestId);
        throw _ProtocolFailure(
          DeviceLinkErrorCodes.fileManifestPageInvalid,
          '清单汇总条目数不一致：声明 $totalEntries，实收 ${manifest.receivedEntries}',
        );
      }
      manifest.complete = true;
      final root = store.receivedRootFor(deviceId);
      await root.create(recursive: true);
      for (final entry in manifest.entriesByPath.values) {
        if (entry[FileTransferWire.isDir] != true) continue;
        final rel = entry[FileTransferWire.path] as String;
        final targetPath = FileTransferPathSafety.resolveUnderRoot(root.path, rel);
        await Directory(targetPath).create(recursive: true);
      }
    }
    _touchActivity();
    _reply(<String, dynamic>{
      'type': DeviceLinkFrames.fileManifestAck,
      FileTransferWire.direction: direction,
      FileTransferWire.manifestId: manifestId,
      FileTransferWire.page: page,
      FileTransferWire.msgId: _newMsgId('mack'),
      FileTransferWire.replyTo: frame[FileTransferWire.msgId]?.toString() ?? '',
    });
    _emitReceiverProgress(
      manifest,
      phase: 'manifest',
      status: 'running',
      label: '接收清单：第 $page/$pageCount 页（${manifest.receivedEntries}/$totalEntries 条目，${manifest.persistedBytes}/$totalBytes 字节）',
    );
  }

  String _activeKey(String manifestId, String path) => '$manifestId\u0000$path';

  Future<void> _handleOffer(Map<String, dynamic> frame) async {
    final manifestId = frame[FileTransferWire.manifestId]?.toString() ?? '';
    final path = frame[FileTransferWire.path]?.toString() ?? '';
    final size = (frame[FileTransferWire.size] as num?)?.toInt();
    final requestedChunk = (frame[FileTransferWire.chunkSize] as num?)?.toInt();
    final manifest = _manifests[manifestId];
    if (manifest == null || !manifest.complete) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.invalidState,
        '清单尚未接收完整，无法接受文件 $path',
      );
    }
    final pathReason = FileTransferPathSafety.invalidReason(path);
    if (pathReason != null) {
      _replyReject(frame, manifest, path, DeviceLinkErrorCodes.transferForbidden,
          '目标路径「$path」不安全（$pathReason）',
          details: <String, dynamic>{'reason': 'path_unsafe', 'code': pathReason});
      return;
    }
    final entry = manifest.entriesByPath[path];
    if (entry == null || entry[FileTransferWire.isDir] == true) {
      _replyReject(frame, manifest, path, DeviceLinkErrorCodes.validationError,
          '路径 $path 不在清单的文件条目中');
      return;
    }
    if (size == null || size < 0 || size != entry[FileTransferWire.size]) {
      _replyReject(frame, manifest, path, DeviceLinkErrorCodes.validationError,
          'offer 的 size=$size 与清单条目 ${entry[FileTransferWire.size]} 不一致');
      return;
    }
    if (size > maxEntryBytes) {
      _replyReject(frame, manifest, path, DeviceLinkErrorCodes.transferForbidden,
          '文件 $path 为 $size 字节，超过单文件上限 $maxEntryBytes 字节',
          details: <String, dynamic>{
            'reason': 'file_too_large',
            'path': path,
            'size': size,
            'max_entry_bytes': maxEntryBytes,
          });
      return;
    }
    final offerSha = frame[FileTransferWire.sha256Field]?.toString().trim().toLowerCase() ?? '';
    if (!RegExp(r'^[a-f0-9]{64}$').hasMatch(offerSha)) {
      _replyReject(frame, manifest, path, DeviceLinkErrorCodes.validationError,
          'offer 缺少合法的 sha256（需 64 位 hex）：请发送端重新计算校验和后再试');
      return;
    }
    if (requestedChunk == null ||
        requestedChunk <= 0 ||
        requestedChunk > DeviceLinkLimits.fileMaxChunk) {
      _replyReject(frame, manifest, path, DeviceLinkErrorCodes.transferForbidden,
          'chunk_size=$requestedChunk 非法（允许 1..${DeviceLinkLimits.fileMaxChunk}）',
          details: <String, dynamic>{
            'reason': 'invalid_chunk_size',
            'chunk_size': requestedChunk,
            'max_chunk_bytes': DeviceLinkLimits.fileMaxChunk,
          });
      return;
    }

    final key = _activeKey(manifestId, path);
    final existing = _activeIncoming[key];
    if (existing == null) {
      if (manifest.completedPaths.contains(path)) {
        final prior = manifest.completedResults[path];
        if (prior != null &&
            prior['size'] == size &&
            prior['sha256'] == offerSha) {
          _reply(<String, dynamic>{
            'type': DeviceLinkFrames.fileDone,
            FileTransferWire.direction: manifest.direction,
            FileTransferWire.manifestId: manifestId,
            FileTransferWire.path: path,
            FileTransferWire.savedPath: prior['saved_path'],
            FileTransferWire.size: size,
            FileTransferWire.sha256Field: prior['sha256'],
            FileTransferWire.msgId: _newMsgId('done'),
            FileTransferWire.replyTo: frame[FileTransferWire.msgId]?.toString() ?? '',
          });
          return;
        }
        _replyReject(frame, manifest, path, DeviceLinkErrorCodes.invalidState,
            '文件 $path 已完成接收，不能重复写入');
        return;
      }
      if (_activeIncoming.length >= maxConcurrent) {
        _replyReject(frame, manifest, path, DeviceLinkErrorCodes.transferForbidden,
            '并发接收已满（$maxConcurrent/$maxConcurrent），暂时拒绝 $path',
            details: <String, dynamic>{
              'reason': 'too_many_concurrent',
              'active': _activeIncoming.length,
              'max_concurrent': maxConcurrent,
            });
        return;
      }
      final root = store.receivedRootFor(deviceId);
      await root.create(recursive: true);
      late final String targetPath;
      try {
        targetPath = FileTransferPathSafety.resolveUnderRoot(root.path, path);
      } on TransferException catch (error) {
        _replyReject(frame, manifest, path, error.code, error.message, details: error.details);
        return;
      }
      final used = await _ensureUsedBytes();
      if (used + size > quotaBytes) {
        _replyReject(frame, manifest, path, DeviceLinkErrorCodes.transferForbidden,
            '接收配额不足：已占用 $used 字节，还需 $size 字节，上限 $quotaBytes 字节',
            details: <String, dynamic>{
              'reason': 'quota_exceeded',
              'used_bytes': used,
              'incoming_bytes': size,
              'quota_bytes': quotaBytes,
            });
        return;
      }
      final partPath = '$targetPath${FileTransferWire.partSuffix}';
      final partFile = File(partPath);
      if (!await partFile.exists()) {
        await partFile.parent.create(recursive: true);
        await partFile.writeAsBytes(const <int>[], flush: true);
      }
      var resumeOffset = await partFile.length();
      if (resumeOffset > size) {
        await partFile.delete();
        await partFile.writeAsBytes(const <int>[], flush: true);
        resumeOffset = 0;
      }
      final active = _IncomingActive(
        manifestId: manifestId,
        path: path,
        direction: manifest.direction,
        size: size,
        chunkSize: requestedChunk,
        sha256: offerSha,
        targetPath: targetPath,
        partPath: partPath,
      )..expectedOffset = resumeOffset;
      _activeIncoming[key] = active;
      manifest.persistedBytes += active.expectedOffset;
      if (active.expectedOffset > 0) {
        active.hasCheckpoint = true;
        await store.writeCheckpoint(deviceId, manifestId, path, <String, dynamic>{
          'offset': active.expectedOffset,
          'size': size,
          'chunk_size': requestedChunk,
          'completed': false,
        });
      }
      _replyAccept(frame, manifest, active);
      _emitReceiverProgress(
        manifest,
        phase: 'transfer',
        status: 'running',
        path: path,
        label: _pctLabel(
          active.expectedOffset > 0 ? '续传接收' : '接收',
          path,
          manifest.persistedBytes,
          manifest.totalBytes,
        ),
        bytesDone: manifest.persistedBytes,
      );
      return;
    }

    if (existing.sha256 != offerSha) {
      _replyReject(frame, manifest, path, DeviceLinkErrorCodes.hashMismatch,
          'offer 的 sha256 与当前接收中的文件不一致：请重新发送完整文件');
      return;
    }
    try {
      await existing.raf?.close();
    } catch (_) {}
    existing.raf = null;
    final partFile = File(existing.partPath);
    var offset = 0;
    if (await partFile.exists()) {
      final length = await partFile.length();
      offset = length > size ? 0 : length;
      if (length > size) {
        await partFile.delete();
        await partFile.writeAsBytes(const <int>[], flush: true);
      }
    } else {
      await partFile.parent.create(recursive: true);
      await partFile.writeAsBytes(const <int>[], flush: true);
    }
    manifest.persistedBytes =
        math.max(0, manifest.persistedBytes - existing.expectedOffset + offset);
    existing.expectedOffset = offset;
    existing.hasCheckpoint = true;
    await store.writeCheckpoint(deviceId, manifestId, path, <String, dynamic>{
      'offset': offset,
      'size': size,
      'chunk_size': requestedChunk,
      'completed': false,
    });
    _replyAccept(frame, manifest, existing);
    _emitReceiverProgress(
      manifest,
      phase: 'transfer',
      status: 'running',
      path: path,
      label: _pctLabel('续传接收', path, manifest.persistedBytes, manifest.totalBytes),
      bytesDone: manifest.persistedBytes,
    );
  }

  void _replyAccept(
    Map<String, dynamic> request,
    _IncomingManifest manifest,
    _IncomingActive active,
  ) {
    _reply(<String, dynamic>{
      'type': DeviceLinkFrames.fileAccept,
      FileTransferWire.direction: manifest.direction,
      FileTransferWire.manifestId: manifest.id,
      FileTransferWire.path: active.path,
      FileTransferWire.offset: active.expectedOffset,
      FileTransferWire.chunkSize: active.chunkSize,
      FileTransferWire.msgId: _newMsgId('acc'),
      FileTransferWire.replyTo: request[FileTransferWire.msgId]?.toString() ?? '',
    });
  }

  void _replyReject(
    Map<String, dynamic> request,
    _IncomingManifest manifest,
    String path,
    String code,
    String message, {
    Map<String, dynamic>? details,
  }) {
    _reply(<String, dynamic>{
      'type': DeviceLinkFrames.fileReject,
      FileTransferWire.direction: manifest.direction,
      FileTransferWire.manifestId: manifest.id,
      FileTransferWire.path: path,
      'code': code,
      'message': message,
      if (details != null && details.isNotEmpty) 'details': details,
      FileTransferWire.msgId: _newMsgId('rej'),
      FileTransferWire.replyTo: request[FileTransferWire.msgId]?.toString() ?? '',
    });
  }

  Future<void> _handleChunk(Map<String, dynamic> frame) async {
    final manifestId = frame[FileTransferWire.manifestId]?.toString() ?? '';
    final path = frame[FileTransferWire.path]?.toString() ?? '';
    final manifest = _manifests[manifestId];
    if (manifest == null) {
      throw _ProtocolFailure(DeviceLinkErrorCodes.invalidState, '清单 $manifestId 不存在');
    }
    final key = _activeKey(manifestId, path);
    final active = _activeIncoming[key];
    if (active == null) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.invalidState,
        '文件 $path 没有处于接收中的状态',
      );
    }
    final offset = (frame[FileTransferWire.offset] as num?)?.toInt();
    final dataB64 = frame[FileTransferWire.dataB64]?.toString() ?? '';
    List<int> bytes;
    try {
      bytes = base64Decode(dataB64);
    } catch (_) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.validationError,
        'chunk data_b64 不是合法的 base64',
      );
    }
    if (offset == null || offset < 0) {
      throw _ProtocolFailure(DeviceLinkErrorCodes.validationError, 'chunk offset 非法：$offset');
    }
    if (bytes.length > active.chunkSize || bytes.length > DeviceLinkLimits.fileMaxChunk) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.validationError,
        'chunk 长度 ${bytes.length} 超过 chunk_size=${active.chunkSize}',
      );
    }
    if (offset + bytes.length > active.size) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.validationError,
        'chunk 越过文件末尾：offset=$offset len=${bytes.length} size=${active.size}',
      );
    }
    if (offset + bytes.length <= active.expectedOffset && offset < active.expectedOffset) {
      _replyAck(frame, manifest, active, offset + bytes.length);
      return;
    }
    if (offset != active.expectedOffset) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.offsetMismatch,
        '分片偏移不一致：期望 offset=${active.expectedOffset}，收到 offset=$offset',
        details: <String, dynamic>{
          'expected_offset': active.expectedOffset,
          'offset': offset,
          'length': bytes.length,
          'path': path,
        },
      );
    }
    try {
      if (active.raf == null) {
        final part = File(active.partPath);
        await part.parent.create(recursive: true);
        active.raf = await part.open(mode: FileMode.append);
      }
      await active.raf!.writeFrom(bytes);
      await active.raf!.flush();
    } catch (error) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.internal,
        '写入半成品文件失败：$error',
      );
    }
    active.expectedOffset += bytes.length;
    manifest.persistedBytes += bytes.length;
    _usedBytes = (_usedBytes ?? 0) + bytes.length;
    if (active.expectedOffset < active.size) {
      active.hasCheckpoint = true;
      await store.writeCheckpoint(deviceId, manifestId, path, <String, dynamic>{
        'offset': active.expectedOffset,
        'size': active.size,
        'chunk_size': active.chunkSize,
        'completed': false,
      });
    }
    _replyAck(frame, manifest, active, active.expectedOffset);
    _emitReceiverProgress(
      manifest,
      phase: 'transfer',
      status: 'running',
      path: path,
      label: _pctLabel('接收', path, manifest.persistedBytes, manifest.totalBytes),
      bytesDone: manifest.persistedBytes,
    );
  }

  void _replyAck(
    Map<String, dynamic> request,
    _IncomingManifest manifest,
    _IncomingActive active,
    int endOffset,
  ) {
    _reply(<String, dynamic>{
      'type': DeviceLinkFrames.fileAck,
      FileTransferWire.direction: manifest.direction,
      FileTransferWire.manifestId: manifest.id,
      FileTransferWire.path: active.path,
      FileTransferWire.offset: endOffset,
      FileTransferWire.received: endOffset,
      FileTransferWire.size: active.size,
      FileTransferWire.msgId: _newMsgId('ack'),
      FileTransferWire.replyTo: request[FileTransferWire.msgId]?.toString() ?? '',
    });
  }

  Future<void> _handleComplete(Map<String, dynamic> frame) async {
    final manifestId = frame[FileTransferWire.manifestId]?.toString() ?? '';
    final path = frame[FileTransferWire.path]?.toString() ?? '';
    final manifest = _manifests[manifestId];
    if (manifest == null) {
      throw _ProtocolFailure(DeviceLinkErrorCodes.invalidState, '清单 $manifestId 不存在');
    }
    final key = _activeKey(manifestId, path);
    final active = _activeIncoming[key];
    if (active == null) {
      final prior = manifest.completedResults[path];
      if (prior != null) {
        _reply(<String, dynamic>{
          'type': DeviceLinkFrames.fileDone,
          FileTransferWire.direction: manifest.direction,
          FileTransferWire.manifestId: manifestId,
          FileTransferWire.path: path,
          FileTransferWire.savedPath: prior['saved_path'],
          FileTransferWire.size: prior['size'],
          FileTransferWire.sha256Field: prior['sha256'],
          FileTransferWire.msgId: _newMsgId('done'),
          FileTransferWire.replyTo: frame[FileTransferWire.msgId]?.toString() ?? '',
        });
        return;
      }
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.invalidState,
        '文件 $path 没有处于接收中的状态',
      );
    }
    final size = (frame[FileTransferWire.size] as num?)?.toInt();
    final declaredSha = frame[FileTransferWire.sha256Field]?.toString().trim().toLowerCase() ?? '';
    if (size != active.size || active.expectedOffset != active.size) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.validationError,
        'complete 时文件未收齐：已收 ${active.expectedOffset}/${active.size} 字节，complete size=$size',
      );
    }
    if (!RegExp(r'^[a-f0-9]{64}$').hasMatch(declaredSha)) {
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.validationError,
        'complete 缺少合法的 sha256（需 64 位 hex）',
      );
    }
    try {
      await active.raf?.close();
    } catch (_) {}
    active.raf = null;
    final partFile = File(active.partPath);
    final actualSha = await _sha256File(partFile);
    final expectedSha = active.sha256.isNotEmpty ? active.sha256 : declaredSha;
    if (actualSha != expectedSha || declaredSha != expectedSha) {
      try {
        if (await partFile.exists()) await partFile.delete();
      } catch (_) {}
      _activeIncoming.remove(key);
      manifest.persistedBytes = math.max(0, manifest.persistedBytes - active.size);
      _usedBytes = math.max(0, (_usedBytes ?? 0) - active.size);
      if (active.hasCheckpoint) {
        await store.deleteCheckpoint(deviceId, manifestId, path);
      }
      throw _ProtocolFailure(
        DeviceLinkErrorCodes.hashMismatch,
        '文件 $path 的 SHA-256 不一致（期望 ${expectedSha.substring(0, math.min(12, expectedSha.length))}…，实际 ${actualSha.substring(0, math.min(12, actualSha.length))}…）',
        details: <String, dynamic>{
          'path': path,
          'expected': expectedSha,
          'declared': declaredSha,
          'actual': actualSha,
        },
      );
    }
    final finalPath = _uniqueFinalTarget(active.targetPath);
    try {
      await partFile.rename(finalPath);
    } catch (error) {
      throw _ProtocolFailure(DeviceLinkErrorCodes.internal, '重命名半成品文件失败：$error');
    }
    final rootPath = store.receivedRootFor(deviceId).path;
    final savedPath = p.relative(finalPath, from: rootPath).replaceAll('\\', '/');
    _activeIncoming.remove(key);
    manifest.completedPaths.add(path);
    manifest.completedResults[path] = <String, dynamic>{
      'saved_path': savedPath,
      'size': active.size,
      'sha256': actualSha,
    };
    if (active.hasCheckpoint) {
      await store.deleteCheckpoint(deviceId, manifestId, path);
    }
    _reply(<String, dynamic>{
      'type': DeviceLinkFrames.fileDone,
      FileTransferWire.direction: manifest.direction,
      FileTransferWire.manifestId: manifestId,
      FileTransferWire.path: path,
      FileTransferWire.savedPath: savedPath,
      FileTransferWire.size: active.size,
      FileTransferWire.sha256Field: actualSha,
      FileTransferWire.msgId: _newMsgId('done'),
      FileTransferWire.replyTo: frame[FileTransferWire.msgId]?.toString() ?? '',
    });
    _emitReceiverProgress(
      manifest,
      phase: 'transfer',
      status: 'running',
      path: path,
      savedAs: savedPath,
      label: '接收完成：$savedPath（${active.size} 字节，${manifest.completedPaths.length}/${manifest.totalFiles} 个文件）',
      bytesDone: manifest.persistedBytes,
    );
    if (manifest.completedPaths.length >= manifest.totalFiles && manifest.totalFiles > 0) {
      _emitReceiverProgress(
        manifest,
        phase: 'done',
        status: 'done',
        path: path,
        savedAs: savedPath,
        label: '接收完成：${manifest.totalFiles} 个文件 / ${manifest.totalBytes} 字节已保存到 $deviceId 目录',
        bytesDone: manifest.totalBytes,
      );
    }
    _touchActivity();
  }

  Future<String> _sha256File(File file) async {
    final digest = await sha256.bind(file.openRead()).first;
    return digest.toString();
  }

  String _uniqueFinalTarget(String targetPath) {
    if (FileSystemEntity.typeSync(targetPath, followLinks: false) ==
        FileSystemEntityType.notFound) {
      return targetPath;
    }
    final dir = p.dirname(targetPath);
    final base = p.basename(targetPath);
    final ext = p.extension(base);
    final stem =
        (ext.isEmpty || ext == base) ? base : base.substring(0, base.length - ext.length);
    for (var i = 1; i <= 9999; i++) {
      final candidate = p.join(dir, '$stem ($i)$ext');
      if (FileSystemEntity.typeSync(candidate, followLinks: false) ==
          FileSystemEntityType.notFound) {
        return candidate;
      }
    }
    throw _ProtocolFailure(
      DeviceLinkErrorCodes.internal,
      '同名文件过多，无法为 ${p.basename(targetPath)} 生成不冲突的文件名',
    );
  }

  Future<void> _handleCancel(Map<String, dynamic> frame) async {
    final manifestId = frame[FileTransferWire.manifestId]?.toString() ?? '';
    final manifest = _manifests[manifestId];
    final canceledPaths = <String>[];
    final keys = _activeIncoming.keys
        .where((key) => key.startsWith('$manifestId\u0000'))
        .toList(growable: false);
    for (final key in keys) {
      final active = _activeIncoming.remove(key);
      if (active == null) continue;
      try {
        await active.raf?.close();
      } catch (_) {}
      active.raf = null;
      try {
        final part = File(active.partPath);
        if (await part.exists()) await part.delete();
      } catch (_) {}
      if (active.hasCheckpoint) {
        await store.deleteCheckpoint(deviceId, manifestId, active.path);
      }
      _usedBytes = math.max(0, (_usedBytes ?? 0) - active.expectedOffset);
      canceledPaths.add(active.path);
    }
    _manifests.remove(manifestId);
    await store.deleteTransferCheckpoints(deviceId, manifestId);
    if (manifest != null) {
      for (final path in canceledPaths) {
        _emitReceiverProgress(
          manifest,
          phase: 'canceled',
          status: 'canceled',
          path: path,
          label: '已取消接收：$path（已删除半成品）',
          message: '发送端取消了传输',
          nextStep: '可等待对方重新发送',
          bytesDone: manifest.persistedBytes,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Progress / idle timeout helpers
  // -------------------------------------------------------------------------

  void _emitReceiverProgress(
    _IncomingManifest manifest, {
    required String phase,
    required String status,
    required String label,
    String path = '',
    String savedAs = '',
    String message = '',
    String nextStep = '',
    String errorCode = '',
    int? bytesDone,
  }) {
    final progress = FileTransferProgress(
      transferId: manifest.id,
      direction: manifest.direction,
      deviceId: deviceId,
      phase: phase,
      status: status,
      path: path,
      label: label,
      message: message,
      nextStep: nextStep,
      errorCode: errorCode,
      savedAs: savedAs,
      bytesDone: bytesDone ?? manifest.persistedBytes,
      totalBytes: manifest.totalBytes,
      filesDone: manifest.completedPaths.length,
      totalFiles: manifest.totalFiles,
    );
    _emitProgress(progress);
  }

  Future<int> _ensureUsedBytes() async {
    final cached = _usedBytes;
    if (cached != null) return cached;
    final used = await store.usedBytes(deviceId);
    _usedBytes = used;
    return used;
  }

  int _nowMs() => _clock().millisecondsSinceEpoch;

  bool get _hasActiveWork =>
      (_outgoing != null && !_outgoing!.completion.isCompleted) ||
      _activeIncoming.isNotEmpty ||
      _manifests.values.any((manifest) => !manifest.complete);

  void _touchActivity() {
    _lastActivityMs = _nowMs();
    _rescheduleIdle();
  }

  void _rescheduleIdle() {
    _idleTimer?.cancel();
    _idleTimer = null;
    if (_disposed || _linkDown || idleTimeoutMs <= 0 || !_hasActiveWork) return;
    final elapsed = math.max(0, _nowMs() - _lastActivityMs);
    final remaining = idleTimeoutMs - elapsed;
    if (remaining <= 0) {
      _onIdleExpired();
      return;
    }
    _idleTimer = Timer(Duration(milliseconds: remaining), () {
      final idleFor = _nowMs() - _lastActivityMs;
      if (idleFor >= idleTimeoutMs) {
        _onIdleExpired();
      } else {
        _rescheduleIdle();
      }
    });
  }

  void _onIdleExpired() {
    _idleTimer?.cancel();
    _idleTimer = null;
    final outgoing = _outgoing;
    if (outgoing != null && !outgoing.completion.isCompleted) {
      const timeout = _IdleTimeoutException();
      for (final waiter in List<Completer<Map<String, dynamic>>>.of(_replyWaiters.values)) {
        if (!waiter.isCompleted) waiter.completeError(timeout);
      }
      _replyWaiters.clear();
      return;
    }
    final activeEntries = List<MapEntry<String, _IncomingActive>>.of(_activeIncoming.entries);
    for (final entry in activeEntries) {
      final key = entry.key;
      final active = entry.value;
      final manifest = _manifests[active.manifestId];
      _activeIncoming.remove(key);
      try {
        active.raf?.close();
      } catch (_) {}
      active.raf = null;
      try {
        final part = File(active.partPath);
        if (part.existsSync()) part.deleteSync();
      } catch (_) {}
      if (active.hasCheckpoint) {
        try {
          final checkpoint = store.checkpointFileFor(deviceId, active.manifestId, active.path);
          if (checkpoint.existsSync()) checkpoint.deleteSync();
        } catch (_) {}
      }
      _usedBytes = math.max(0, (_usedBytes ?? 0) - active.expectedOffset);
      if (manifest != null) {
        manifest.persistedBytes =
            math.max(0, manifest.persistedBytes - active.expectedOffset);
        final info = fileTransferFailureInfo(
          DeviceLinkErrorCodes.idleTimeout,
          '${active.path} 已 ${idleTimeoutMs}ms 无任何分片或应答',
        );
        _emitReceiverProgress(
          manifest,
          phase: 'failed',
          status: 'failed',
          path: active.path,
          label: '接收失败：${active.path} 空闲超时（${idleTimeoutMs}ms 无进展）',
          message: info.message,
          nextStep: info.nextStep,
          errorCode: DeviceLinkErrorCodes.idleTimeout,
          bytesDone: manifest.persistedBytes,
        );
      }
    }
    _manifests.removeWhere((_, manifest) =>
        !_activeIncoming.keys.any((key) => key.startsWith('${manifest.id}\u0000')));
  }
}

// ---------------------------------------------------------------------------
// Production runtime: BridgeLink <-> engine <-> native link_bg/link_events
// ---------------------------------------------------------------------------

/// Wires the engine to the outbound WSS link in the background isolate.
class DeviceFileTransferRuntime {
  DeviceFileTransferRuntime._();

  static final DeviceFileTransferRuntime instance = DeviceFileTransferRuntime._();

  static const MethodChannel _linkBgChannel =
      MethodChannel('com.khyos.khy_os_client/link_bg');

  DeviceFileTransferEngine? _engine;
  Timer? _linkPoll;
  bool _started = false;
  bool _lastOnline = false;
  Directory? _receivedBase;
  String _deviceId = '';
  Future<void>? _startFuture;
  final StreamController<Map<String, dynamic>> _progressController =
      StreamController<Map<String, dynamic>>.broadcast();

  static Future<dynamic> Function(MethodCall call)? extraBackgroundHandler;

  DeviceFileTransferEngine? get engine => _engine;
  Directory? get receivedBase => _receivedBase;
  String get deviceId => _deviceId;
  Stream<Map<String, dynamic>> get progressEvents => _progressController.stream;

  Future<void> ensureStarted() => _startFuture ??= _start();

  Future<void> _start() async {
    if (_started) return;
    _started = true;
    try {
      _linkBgChannel.setMethodCallHandler(_handleBackgroundCall);
      final root = await _resolveRoots();
      final deviceId = await _resolveDeviceId();
      _receivedBase = root.receivedBase;
      _deviceId = deviceId;
      final store = FileTransferStore(
        privateRoot: root.privateRoot,
        receivedBase: root.receivedBase,
      );
      final engine = DeviceFileTransferEngine(
        deviceId: deviceId,
        role: FileTransferRole.phone,
        store: store,
        incoming: BridgeLink.instance.fileEvents,
        sendFrame: BridgeLink.instance.sendMessageCenterFrame,
        onProgress: _emitProgress,
        isOnline: () =>
            BridgeLink.instance.connected &&
            BridgeLink.status.authState == 'ok',
      );
      _engine = engine;
      engine.start();
      _lastOnline = BridgeLink.instance.connected &&
          BridgeLink.status.authState == 'ok';
      // BridgeLink exposes status through a plain mutable holder; poll the
      // authenticated flag so link drops/reconnects reach the engine without
      // changing the link class API.
      _linkPoll = Timer.periodic(const Duration(seconds: 1), (_) => _checkLinkState());
      await _linkBgChannel
          .invokeMethod('backgroundReady')
          .timeout(const Duration(seconds: 2))
          .catchError((Object _) => null);
    } catch (_) {
      // Fail-soft: when plugins/channels are unavailable (unit tests) the
      // background engine does not start; UI reports the channel error.
    }
  }

  Future<void> _checkLinkState() async {
    final online = BridgeLink.instance.connected &&
        BridgeLink.status.authState == 'ok';
    if (online == _lastOnline) return;
    _lastOnline = online;
    final engine = _engine;
    if (engine == null) return;
    if (!online) {
      engine.handleLinkClosed();
    } else {
      unawaited(engine.resumePending());
    }
  }

  Future<void> _emitProgress(Map<String, dynamic> progress) async {
    if (!_progressController.isClosed) {
      _progressController.add(Map<String, dynamic>.from(progress));
    }
    try {
      await _linkBgChannel
          .invokeMethod('fileProgress', progress)
          .timeout(const Duration(seconds: 2));
    } catch (_) {
      // UI engine not attached (e.g. headless run): progress is best-effort.
    }
  }

  Future<dynamic> _handleBackgroundCall(MethodCall call) async {
    switch (call.method) {
      case 'fileSend':
        return _handleFileSend(call.arguments);
      case 'fileCancel':
        return _handleFileCancel(call.arguments);
      case 'getFileTransferSnapshot':
        final onlineNow = BridgeLink.instance.connected &&
            BridgeLink.status.authState == 'ok';
        _lastOnline = onlineNow;
        return <String, dynamic>{
          'ok': true,
          'online': onlineNow,
          'activeIncoming': _engine?.activeIncomingCount ?? 0,
        };
      // F-06 link controls from UI -> background engine.
      case 'linkTargetReload':
        BridgeLink.instance.reloadTarget();
        return <String, dynamic>{'ok': true, 'reloaded': true};
      case 'reconnect':
        BridgeLink.instance.probeNow();
        return <String, dynamic>{'ok': true, 'probeRequested': true};
    }
    // F-05 shares the same link_bg request channel; one Dart isolate can hold
    // only one method-call handler per channel name, so delegate its verbs.
    final clipboard = ClipboardSyncRuntime.instance;
    if (clipboard.handlesLinkBgMethod(call.method)) {
      return clipboard.handleLinkBgCall(call);
    }
    // F-06 notification mirror verbs ride the same background request channel.
    final mirror = NotificationMirrorRuntime.instance;
    if (mirror.handlesLinkBgMethod(call.method)) {
      return mirror.handleLinkBgCall(call);
    }
    // F-11 desktop mirroring verbs: UI isolate proxies through the background
    // link that actually owns the authenticated WebSocket.
    final desktop = DesktopMirrorRuntime.instance;
    if (desktop.handlesLinkBgMethod(call.method)) {
      return desktop.handleLinkBgCall(call);
    }
    final extra = extraBackgroundHandler;
    if (extra != null) {
      final result = await extra(call);
      if (result != null) return result;
    }
    return null;
  }

  Map<String, dynamic> _handleFileSend(Object? args) {
    final engine = _engine;
    if (engine == null) {
      return <String, dynamic>{
        'ok': false,
        'code': 'background_not_ready',
        'message': '发送失败：后台传输引擎未就绪，请重新打开 App 后重试',
        'nextStep': '重新打开 App 后再次发送',
      };
    }
    final onlineNow = BridgeLink.instance.connected &&
        BridgeLink.status.authState == 'ok';
    _lastOnline = onlineNow;
    if (!onlineNow) {
      return <String, dynamic>{
        'ok': false,
        'code': DeviceLinkErrorCodes.deviceNotConnected,
        'message': '发送失败：电脑端未连接，出向链路当前不在线',
        'nextStep': '请等待链路恢复或重新配对后再发送',
      };
    }
    final paths = <String>[];
    if (args is Map) {
      final rawPaths = args['paths'];
      if (rawPaths is List) {
        for (final item in rawPaths) {
          final value = item?.toString() ?? '';
          if (value.isNotEmpty) paths.add(value);
        }
      }
    }
    if (paths.isEmpty) {
      return <String, dynamic>{
        'ok': false,
        'code': DeviceLinkErrorCodes.validationError,
        'message': '发送失败：没有选择要发送的文件',
        'nextStep': '请长按文件或目录后选择「发送到电脑」',
      };
    }
    final transferId = _sanitizeTransferId(
      args is Map ? args['transferId']?.toString() : null,
    );
    unawaited(engine.sendPaths(paths, transferId: transferId));
    return <String, dynamic>{
      'ok': true,
      'transferId': transferId ?? '',
      'queued': paths.length,
    };
  }

  Map<String, dynamic> _handleFileCancel(Object? args) {
    final engine = _engine;
    final transferId = args is Map ? args['transferId']?.toString() : null;
    if (engine == null) {
      return <String, dynamic>{
        'ok': false,
        'code': 'background_not_ready',
        'message': '取消失败：后台传输引擎未就绪',
        'nextStep': '重新打开 App 后重试',
      };
    }
    unawaited(engine.cancelSender(transferId));
    return <String, dynamic>{'ok': true, 'transferId': transferId ?? ''};
  }

  String? _sanitizeTransferId(String? raw) {
    if (raw == null) return null;
    final trimmed = raw.trim();
    if (trimmed.isEmpty) return null;
    if (!RegExp(r'^[A-Za-z0-9._-]{1,80}$').hasMatch(trimmed)) return null;
    return trimmed;
  }

  Future<({Directory privateRoot, Directory receivedBase})> _resolveRoots() async {
    Directory privateRoot;
    try {
      final support = await getApplicationSupportDirectory();
      privateRoot = Directory(p.join(support.path, 'file_transfer'));
    } catch (_) {
      final docs = await getApplicationDocumentsDirectory();
      privateRoot = Directory(p.join(docs.path, 'file_transfer'));
    }
    Directory receivedBase;
    try {
      final downloads = await getDownloadsDirectory();
      if (downloads != null) {
        receivedBase = Directory(p.join(downloads.path, 'KhyOS'));
      } else {
        final external = await getExternalStorageDirectory();
        receivedBase = Directory(p.join(external!.path, 'KhyOS'));
      }
    } catch (_) {
      try {
        final external = await getExternalStorageDirectory();
        receivedBase = Directory(p.join(external!.path, 'KhyOS'));
      } catch (_) {
        receivedBase = Directory(p.join(privateRoot.path, 'received'));
      }
    }
    return (privateRoot: privateRoot, receivedBase: receivedBase);
  }

  Future<String> _resolveDeviceId() async {
    try {
      final config = await const MethodChannel('com.khyos.khy_os_client/device')
          .invokeMethod<Map<Object?, Object?>>('bridgeLinkConfig')
          .timeout(const Duration(seconds: 3));
      final id = config?['deviceId']?.toString() ?? '';
      if (id.isNotEmpty) return id.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
    } catch (_) {}
    return 'local-device';
  }

  /// Test hook: stop the polling timer and detach the engine.
  Future<void> disposeForTest() async {
    _linkPoll?.cancel();
    _linkPoll = null;
    extraBackgroundHandler = null;
    await _engine?.dispose();
    _engine = null;
    _started = false;
    _startFuture = null;
    _receivedBase = null;
    _deviceId = '';
  }
}
