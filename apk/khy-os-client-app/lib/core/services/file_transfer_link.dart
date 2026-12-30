// UI-side client for the F-04 file transfer bridge.
//
// UI engine -> native `link_bg` MethodChannel (`fileSend` / `fileCancel`) and
// native `link_events` EventChannel (`fileProgress`). Background engine details
// (checkpoints, .part files, offsets) never leak into the widget layer: the UI
// only sees the progress facts it renders and the two RPC verbs it can call.
import 'dart:async';

import 'package:flutter/services.dart';

import 'package:khy_os_client/core/services/device_link_protocol.dart';
import 'package:khy_os_client/core/services/link_events.dart';

class FileTransferUiItem {
  const FileTransferUiItem({
    required this.transferId,
    required this.direction,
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
    required this.deviceId,
  });

  final String transferId;
  final String direction;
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
  final String deviceId;

  bool get receiving => direction == DeviceLinkDirections.pcToPhone;
  bool get inProgress => status == 'running' || status == 'paused';
  bool get finished =>
      status == 'done' || status == 'failed' || status == 'canceled' || status == 'partial';
  bool get retryable => status == 'failed' || status == 'partial';
  bool get failed => status == 'failed' || status == 'partial';

  double get progress {
    if (totalBytes <= 0) return status == 'done' ? 1 : 0;
    return (bytesDone / totalBytes).clamp(0.0, 1.0).toDouble();
  }

  /// Problem + reason + next step for the UI failure line.
  String get failureText {
    if (!failed) return '';
    final parts = <String>[];
    if (message.isNotEmpty) parts.add(message);
    if (nextStep.isNotEmpty) parts.add('下一步：$nextStep');
    if (errorCode.isNotEmpty) parts.add('[$errorCode]');
    return parts.join('；');
  }

  static FileTransferUiItem? fromEvent(dynamic event) {
    if (event is! Map) return null;
    final map = <String, dynamic>{};
    for (final entry in event.entries) {
      map[entry.key.toString()] = entry.value;
    }
    if (map['type']?.toString() == 'fileProgress') {
      return fromMap(map);
    }
    final inner = map['progress'];
    if (inner is Map && inner['type']?.toString() == 'fileProgress') {
      return fromMap(<String, dynamic>{
        for (final entry in inner.entries) entry.key.toString(): entry.value,
      });
    }
    return null;
  }

  static FileTransferUiItem fromMap(Map<String, dynamic> map) {
    int intOf(Object? value) {
      if (value is num) return value.toInt();
      return int.tryParse(value?.toString() ?? '') ?? 0;
    }

    String stringOf(Object? value) => value?.toString() ?? '';
    return FileTransferUiItem(
      transferId: stringOf(map['transferId']),
      direction: stringOf(map['direction']),
      phase: stringOf(map['phase']),
      status: stringOf(map['status']),
      path: stringOf(map['path']),
      label: stringOf(map['label']),
      message: stringOf(map['message']),
      nextStep: stringOf(map['nextStep']),
      errorCode: stringOf(map['errorCode']),
      savedAs: stringOf(map['savedAs']),
      bytesDone: intOf(map['bytesDone']),
      totalBytes: intOf(map['totalBytes']),
      filesDone: intOf(map['filesDone']),
      totalFiles: intOf(map['totalFiles']),
      deviceId: stringOf(map['deviceId']),
    );
  }
}

class FileTransferRpcResult {
  const FileTransferRpcResult({
    required this.ok,
    this.transferId = '',
    this.code = '',
    this.message = '',
    this.nextStep = '',
  });

  final bool ok;
  final String transferId;
  final String code;
  final String message;
  final String nextStep;
}

class FileTransferLinkClient {
  FileTransferLinkClient({
    MethodChannel? channel,
    EventChannel? eventChannel,
  })  : _channel = channel ?? const MethodChannel('com.khyos.khy_os_client/link_bg'),
        _eventChannel = eventChannel;

  static final FileTransferLinkClient instance = FileTransferLinkClient();

  static const Duration _rpcTimeout = Duration(seconds: 3);

  final MethodChannel _channel;
  final EventChannel? _eventChannel;
  final Map<String, FileTransferUiItem> _items = <String, FileTransferUiItem>{};
  final Map<String, List<String>> _outgoingPaths = <String, List<String>>{};
  final Set<void Function()> _listeners = <void Function()>{};
  StreamSubscription<dynamic>? _eventSub;
  bool _listening = false;
  int _seq = 0;

  bool get listening => _listening;
  int get _seqNext => _seq++;

  List<FileTransferUiItem> get items {
    final entries = _items.values.toList(growable: false);
    final index = <String, int>{
      for (var i = 0; i < entries.length; i++) entries[i].transferId: i,
    };
    entries.sort((a, b) {
      if (a.receiving != b.receiving) return a.receiving ? -1 : 1;
      final aActive = a.inProgress ? 0 : 1;
      final bActive = b.inProgress ? 0 : 1;
      if (aActive != bActive) return aActive.compareTo(bActive);
      return (index[a.transferId] ?? 0).compareTo(index[b.transferId] ?? 0);
    });
    return List<FileTransferUiItem>.unmodifiable(entries);
  }

  void addListener(void Function() listener) => _listeners.add(listener);
  void removeListener(void Function() listener) => _listeners.remove(listener);

  void _notify() {
    for (final listener in List<void Function()>.of(_listeners)) {
      try {
        listener();
      } catch (_) {
        // A broken widget listener must not kill progress updates.
      }
    }
  }

  /// Subscribe to `link_events` (`fileProgress`). Fail-soft when the native
  /// event channel is not registered (unit tests / partial builds).
  Future<void> ensureListening() async {
    if (_listening) return;
    _listening = true;
    try {
      final Stream<dynamic> events = _eventChannel != null
          ? _eventChannel.receiveBroadcastStream()
          : LinkEvents.stream;
      _eventSub ??= events.listen(
        _onEvent,
        onError: (Object _) {
          // No native engine: no events; the screen still reports channel errors.
        },
      );
    } catch (_) {
      _listening = false;
    }
  }

  Future<void> dispose() async {
    final sub = _eventSub;
    _eventSub = null;
    _listening = false;
    try {
      await sub?.cancel();
    } catch (_) {}
  }

  void _onEvent(dynamic event) {
    final item = FileTransferUiItem.fromEvent(event);
    if (item == null || item.transferId.isEmpty) return;
    _items[item.transferId] = item;
    if (item.status == 'done' || item.status == 'canceled') {
      _outgoingPaths.remove(item.transferId);
    }
    while (_items.length > 80) {
      final removable = _items.values
          .where((entry) => entry.finished && !entry.failed)
          .map((entry) => entry.transferId)
          .toList();
      if (removable.isEmpty) break;
      _items.remove(removable.first);
    }
    _notify();
  }

  /// Queue a send of files/directories. Returns immediately once the background
  /// engine accepted the request; progress arrives through [items].
  Future<FileTransferRpcResult> sendPaths(List<String> paths, {String? transferId}) async {
    final cleaned = paths
        .map((path) => path.trim())
        .where((path) => path.isNotEmpty)
        .toList(growable: false);
    if (cleaned.isEmpty) {
      return const FileTransferRpcResult(
        ok: false,
        code: DeviceLinkErrorCodes.validationError,
        message: '发送失败：没有可发送的文件或目录',
        nextStep: '请先选中文件后再次发送',
      );
    }
    final id = transferId ?? 'tx-${DateTime.now().millisecondsSinceEpoch}-${_seqNext}';    Map<Object?, Object?>? result;
    try {
      result = await _channel.invokeMethod<Map<Object?, Object?>>('fileSend', {
        'paths': cleaned,
        'transferId': id,
      }).timeout(_rpcTimeout);
    } on TimeoutException {
      return const FileTransferRpcResult(
        ok: false,
        code: 'link_bg_timeout',
        message: '发送失败：后台传输通道 3s 内没有应答',
        nextStep: '请确认 App 正在前台运行后重试',
      );
    } catch (_) {
      return const FileTransferRpcResult(
        ok: false,
        code: 'link_bg_unavailable',
        message: '发送失败：后台传输通道未就绪（当前构建未注册 link_bg 或后台引擎未启动）',
        nextStep: '请重新打开 App 或更新版本后重试',
      );
    }
    if (result == null) {
      return const FileTransferRpcResult(
        ok: false,
        code: 'link_bg_empty',
        message: '发送失败：后台传输通道返回了空结果',
        nextStep: '请重新打开 App 后重试',
      );
    }
    final ok = result['ok'] == true;
    if (!ok) {
      final message = result['message']?.toString() ?? '发送失败：后台传输引擎拒绝了本次请求';
      final nextStep = result['nextStep']?.toString() ?? '请检查链路状态后重试';
      return FileTransferRpcResult(
        ok: false,
        code: result['code']?.toString() ?? DeviceLinkErrorCodes.internal,
        message: message,
        nextStep: nextStep,
      );
    }
    final acceptedId = result['transferId']?.toString() ?? '';
    final effectiveId = acceptedId.isEmpty ? id : acceptedId;
    _outgoingPaths[effectiveId] = cleaned;
    return FileTransferRpcResult(ok: true, transferId: effectiveId);
  }

  /// Optional MediaStore source: pick photos/videos in the system document
  /// picker (native stages sanitized private copies) and queue them for send.
  Future<FileTransferRpcResult> pickMediaAndSend() async {
    Map<Object?, Object?>? picked;
    try {
      picked = await const MethodChannel('com.khyos.khy_os_client/device')
          .invokeMethod<Map<Object?, Object?>>('mediaPickAndStage');
    } catch (_) {
      return const FileTransferRpcResult(
        ok: false,
        code: 'media_picker_unavailable',
        message: '选择失败：系统媒体选择器不可用（当前构建未注册 mediaPickAndStage）',
        nextStep: '可在文件管理器中长按照片/视频后选择「发送到电脑」',
      );
    }
    if (picked == null) {
      return const FileTransferRpcResult(
        ok: false,
        code: 'media_picker_empty',
        message: '选择失败：媒体选择器没有返回结果',
        nextStep: '请重新打开 App 后重试',
      );
    }
    if (picked['cancelled'] == true) {
      return const FileTransferRpcResult(
        ok: false,
        code: 'cancelled',
        message: '已取消选择照片/视频',
        nextStep: '可重新点击「从相册选择发送」',
      );
    }
    if (picked['ok'] != true) {
      return FileTransferRpcResult(
        ok: false,
        code: picked['code']?.toString() ?? 'media_stage_failed',
        message: picked['message']?.toString() ?? '媒体暂存失败：未选择有效的照片或视频',
        nextStep: picked['nextStep']?.toString() ?? '请重新选择照片/视频后重试',
      );
    }
    final paths = <String>[];
    final rawPaths = picked['paths'];
    if (rawPaths is List) {
      for (final item in rawPaths) {
        final path = item?.toString() ?? '';
        if (path.isNotEmpty) paths.add(path);
      }
    }
    if (paths.isEmpty) {
      return const FileTransferRpcResult(
        ok: false,
        code: DeviceLinkErrorCodes.validationError,
        message: '选择失败：媒体选择器没有返回可发送的文件',
        nextStep: '请重新选择照片/视频后重试',
      );
    }
    return sendPaths(paths);
  }

  /// Re-send the original paths of a failed transfer under a new transfer id.
  Future<FileTransferRpcResult> retry(FileTransferUiItem item) async {
    final paths = _outgoingPaths[item.transferId];
    if (paths == null || paths.isEmpty) {
      return const FileTransferRpcResult(
        ok: false,
        code: 'retry_unavailable',
        message: '重试失败：找不到该传输的原始路径列表',
        nextStep: '请重新长按文件并选择「发送到电脑」',
      );
    }
    final result = await sendPaths(paths);
    if (result.ok) {
      _items.remove(item.transferId);
      _notify();
    }
    return result;
  }

  Future<FileTransferRpcResult> cancel(String transferId) async {
    if (transferId.isEmpty) {
      return const FileTransferRpcResult(
        ok: false,
        code: DeviceLinkErrorCodes.validationError,
        message: '取消失败：缺少 transferId',
      );
    }
    try {
      final result = await _channel.invokeMethod<Map<Object?, Object?>>('fileCancel', {
        'transferId': transferId,
      }).timeout(_rpcTimeout);
      if (result == null || result['ok'] == true) {
        return FileTransferRpcResult(ok: true, transferId: transferId);
      }
      return FileTransferRpcResult(
        ok: false,
        code: result['code']?.toString() ?? DeviceLinkErrorCodes.internal,
        message: result['message']?.toString() ?? '取消失败：后台传输引擎未确认',
        nextStep: result['nextStep']?.toString() ?? '请稍后重试或等待传输结束',
      );
    } on TimeoutException {
      return const FileTransferRpcResult(
        ok: false,
        code: 'link_bg_timeout',
        message: '取消失败：后台传输通道 3s 内没有应答',
        nextStep: '请重新打开 App 后确认传输状态',
      );
    } catch (_) {
      return const FileTransferRpcResult(
        ok: false,
        code: 'link_bg_unavailable',
        message: '取消失败：后台传输通道未就绪',
        nextStep: '请重新打开 App 或更新版本后重试',
      );
    }
  }

  void dismiss(String transferId) {
    _items.remove(transferId);
    _outgoingPaths.remove(transferId);
    _notify();
  }
}
