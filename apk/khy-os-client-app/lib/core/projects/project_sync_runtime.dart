import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:path/path.dart' as p;

import '../services/bridge_link.dart';
import '../services/device_file_transfer.dart';
import '../services/device_link_protocol.dart';
import '../workspace/workspace_paths.dart';
import 'project_contract.dart';
import 'project_store.dart';
import 'project_sync_executor.dart';
import 'project_sync_protocol.dart';

/// Background-isolate sync coordinator for ADR-0006 P2.
///
/// Transport: `dev:project.sync.*` control frames on BridgeLink; file bytes
/// move over the existing `file:*` frames via DeviceFileTransferEngine.
/// The UI isolate calls this through the `link_bg` MethodChannel.
class ProjectSyncRuntime {
  ProjectSyncRuntime._();
  static final ProjectSyncRuntime instance = ProjectSyncRuntime._();

  bool _started = false;

  Future<void> ensureStarted() async {
    if (_started) return;
    _started = true;
    DeviceFileTransferRuntime.extraBackgroundHandler = (MethodCall call) async {
      const supported = <String>{
        'projectSync',
        'projectSessionLease',
        'projectSessionHandoff',
        'projectBuild',
      };
      if (!supported.contains(call.method)) return null;
      return handleLinkBgCall(call);
    };
  }

  Future<Map<String, dynamic>> handleLinkBgCall(MethodCall call) async {
    final raw = call.arguments;
    final args = raw is Map
        ? raw.map((key, value) => MapEntry('$key', value))
        : const <String, dynamic>{};
    try {
      if (call.method == 'projectSessionLease') {
        return await _leaseSession(args);
      }
      if (call.method == 'projectSessionHandoff') {
        return await _handoffSession(args);
      }
      if (call.method == 'projectBuild') {
        return await _buildProject(args);
      }
      final projectId = '${args['projectId'] ?? ''}'.trim();
      if (projectId.isEmpty) {
        return <String, dynamic>{'ok': false, 'status': 'failed', 'message': '缺少项目标识'};
      }
      return await sync(projectId);
    } catch (e) {
      return <String, dynamic>{
        'ok': false,
        'status': 'failed',
        'message': call.method.startsWith('projectSession')
            ? '$e'
            : call.method == 'projectBuild'
            ? '构建失败：$e'
            : '同步失败：$e',
      };
    }
  }

  Future<Map<String, dynamic>> _leaseSession(Map<String, dynamic> args) async {
    final sessionId = '${args['sessionId'] ?? ''}'.trim();
    if (sessionId.isEmpty) throw StateError('缺少会话标识');
    final projectId = '${args['projectId'] ?? ''}'.trim();
    final msgId = 'lease-${DateTime.now().microsecondsSinceEpoch}';
    final reply = await _waitDevFrame(
      type: DeviceLinkFrames.devSessionLeaseGrant,
      replyTo: msgId,
      send: () => _sendFrame(<String, dynamic>{
        'type': DeviceLinkFrames.devSessionLeaseRequest,
        'protocol': DeviceLinkProtocol.protocolVersion,
        'session_id': sessionId,
        'holder': 'phone',
        if (projectId.isNotEmpty) 'project_id': projectId,
        'ttl_ms': 120000,
        'msg_id': msgId,
      }),
    );
    return <String, dynamic>{
      'ok': true,
      'sessionId': reply['session_id']?.toString() ?? sessionId,
      'holder': reply['holder']?.toString() ?? 'phone',
      'leaseId': reply['lease_id']?.toString() ?? '',
      'expiresAt': reply['expires_at'],
      'message': '手机已取得会话租约',
    };
  }

  Future<Map<String, dynamic>> _handoffSession(Map<String, dynamic> args) async {
    final sessionId = '${args['sessionId'] ?? ''}'.trim();
    if (sessionId.isEmpty) throw StateError('缺少会话标识');
    final to = '${args['to'] ?? 'pc'}'.trim();
    if (to != 'pc' && to != 'phone') throw StateError('交接目标不合法：$to');
    final from = '${args['from'] ?? 'phone'}'.trim();
    final projectId = '${args['projectId'] ?? ''}'.trim();
    final msgId = 'handoff-${DateTime.now().microsecondsSinceEpoch}';
    final reply = await _waitDevFrame(
      type: DeviceLinkFrames.devSessionHandoff,
      replyTo: msgId,
      send: () => _sendFrame(<String, dynamic>{
        'type': DeviceLinkFrames.devSessionHandoff,
        'protocol': DeviceLinkProtocol.protocolVersion,
        'session_id': sessionId,
        'from': from,
        'to': to,
        if (projectId.isNotEmpty) 'project_id': projectId,
        'msg_id': msgId,
      }),
    );
    final holder = reply['holder']?.toString() ?? to;
    return <String, dynamic>{
      'ok': true,
      'sessionId': reply['session_id']?.toString() ?? sessionId,
      'holder': holder,
      'leaseId': reply['lease_id']?.toString() ?? '',
      'expiresAt': reply['expires_at'],
      'handedOff': reply['handed_off'] == true,
      'message': holder == 'pc' ? '已显式交接给电脑' : '已交接回手机',
    };
  }

  Future<Map<String, dynamic>> _buildProject(Map<String, dynamic> args) async {
    final projectId = '${args['projectId'] ?? ''}'.trim();
    if (projectId.isEmpty) throw StateError('缺少项目标识');
    await DeviceFileTransferRuntime.instance.ensureStarted();
    final transfer = DeviceFileTransferRuntime.instance;
    final msgId = 'build-${DateTime.now().microsecondsSinceEpoch}';
    final reply = await _waitDevFrame(
      type: DeviceLinkFrames.devBuildResult,
      replyTo: msgId,
      timeout: const Duration(minutes: 5),
      send: () => _sendFrame(<String, dynamic>{
        'type': DeviceLinkFrames.devBuildRequest,
        'protocol': DeviceLinkProtocol.protocolVersion,
        'project_id': projectId,
        'kind': 'capacitor',
        'options': <String, dynamic>{'release': args['release'] == true},
        'msg_id': msgId,
      }),
    );
    if (reply['ok'] != true) {
      throw StateError('${reply['message'] ?? '电脑构建失败'}');
    }
    final transferPath = reply['transfer_path']?.toString() ?? '';
    if (transferPath.isEmpty) {
      throw StateError('电脑已构建但未回传 APK');
    }
    final baseDir = transfer.receivedBase;
    final deviceId = transfer.deviceId;
    if (baseDir == null || deviceId.isEmpty) {
      throw StateError('无法定位手机接收目录');
    }
    final source = File(
      p.joinAll(<String>[baseDir.path, deviceId, ...transferPath.split('/')]),
    );
    var waited = 0;
    while (!source.existsSync() && waited < 120000) {
      await Future<void>.delayed(const Duration(milliseconds: 300));
      waited += 300;
    }
    if (!source.existsSync()) {
      throw StateError('等待电脑回传 APK 超时');
    }
    final bytes = await source.readAsBytes();
    final sha = ProjectContract.sha256Bytes(bytes);
    final expected = reply['sha256']?.toString() ?? '';
    if (expected.isNotEmpty && expected != sha) {
      throw StateError('APK 校验失败：SHA-256 与电脑端不一致');
    }
    final downloads = Directory(p.join(WorkspaceLayout.defaultRoot, 'downloads'));
    if (!downloads.existsSync()) await downloads.create(recursive: true);
    final name = p.basename(transferPath);
    final target = File(p.join(downloads.path, name));
    await target.writeAsBytes(bytes, flush: true);
    try {
      await source.delete();
    } catch (_) {}
    return <String, dynamic>{
      'ok': true,
      'jobId': reply['job_id']?.toString() ?? '',
      'artifactPath': target.path,
      'sha256': sha,
      'bytes': bytes.length,
      'package': reply['package']?.toString() ?? '',
      'message': '电脑构建完成，APK 已回传并校验 SHA-256',
    };
  }

  Future<bool> _linkOnline() async =>
      BridgeLink.instance.connected &&
      BridgeLink.status.authState == 'ok';

  Future<void> _sendFrame(Map<String, dynamic> frame) async {
    if (!await _linkOnline()) {
      throw StateError('电脑端未连接：请先在设置中完成配对并等待链路 auth:ok');
    }
    final ok = BridgeLink.instance.sendDeviceFrame(frame);
    if (!ok) throw StateError('出向链路不可用，无法发送同步帧');
  }

  Future<Map<String, dynamic>> _waitDevFrame({
    required String type,
    required String replyTo,
    required Future<void> Function() send,
    Duration timeout = const Duration(seconds: 20),
  }) async {
    final completer = Completer<Map<String, dynamic>>();
    final sub = BridgeLink.instance.devEvents.listen((frame) {
      if (completer.isCompleted) return;
      final frameType = frame['type']?.toString() ?? '';
      final reply = frame['reply_to']?.toString() ?? '';
      if (frameType == DeviceLinkFrames.error) {
        if (reply.isNotEmpty && reply == replyTo) {
          completer.completeError(
            StateError(
              '电脑端拒绝请求（${frame['code'] ?? 'ERROR'}）：${frame['message'] ?? ''}',
            ),
          );
        }
        return;
      }
      if (frameType != type) return;
      if (reply.isNotEmpty && reply != replyTo) return;
      completer.complete(frame);
    });
    try {
      await send();
      return await completer.future.timeout(timeout);
    } on TimeoutException {
      throw StateError('等待电脑响应超时（$type）');
    } finally {
      await sub.cancel();
    }
  }

  Future<Map<String, dynamic>> sync(String projectId) async {
    final store = await ProjectStore.defaultStore();
    final info = await store.requireProject(projectId);
    await DeviceFileTransferRuntime.instance.ensureStarted();
    final transfer = DeviceFileTransferRuntime.instance;
    final engine = transfer.engine;
    if (engine == null) {
      return <String, dynamic>{
        'ok': false,
        'status': 'failed',
        'message': '文件传输引擎未就绪：请保持 App 前台并重试',
      };
    }
    if (!await _linkOnline()) {
      return <String, dynamic>{
        'ok': false,
        'status': 'failed',
        'message': '电脑端未连接：请先在设置中完成配对并等待链路恢复',
      };
    }
    final lease = await _leaseSession(<String, dynamic>{
      'sessionId': 'project:$projectId',
      'projectId': projectId,
    });
    if (lease['holder'] != 'phone') {
      return <String, dynamic>{
        'ok': false,
        'status': 'failed',
        'message': '会话由其他端持有：请先显式取回会话',
      };
    }

    var remoteManifest = <String, String>{};

    final executor = ProjectSyncExecutor(
      localHashes: () => store.hashes(projectId),
      readBase: () => store.readSyncBase(projectId),
      requestPlan: (local, base) async {
        final msgId = 'sync-${DateTime.now().microsecondsSinceEpoch}';
        final frame = ProjectSyncProtocol.buildRequestFrame(
          projectId: projectId,
          local: local,
          base: base,
          msgId: msgId,
        );
        final reply = await _waitDevFrame(
          type: DeviceLinkFrames.devProjectSyncPlan,
          replyTo: msgId,
          send: () => _sendFrame(frame),
        );
        final remoteRaw = reply['remote'];
        remoteManifest = <String, String>{};
        if (remoteRaw is Map) {
          remoteRaw.forEach((key, value) {
            if (value is String) remoteManifest['$key'] = value;
          });
        }
        return ProjectSyncProtocol.parsePlanFrame(reply);
      },
      pullFiles: (paths) async {
        if (paths.isEmpty) return;
        final savedPaths = <String, String>{};
        final done = Completer<void>();
        final sub = transfer.progressEvents.listen((event) {
          if (event['direction'] != DeviceLinkDirections.pcToPhone) return;
          if (event['status'] != 'done') return;
          final savedAs = event['savedAs']?.toString() ?? '';
          final prefix = 'sync-$projectId/';
          if (!savedAs.startsWith(prefix)) return;
          final rel = savedAs.substring(prefix.length);
          if (!paths.contains(rel)) return;
          savedPaths[rel] = savedAs;
          if (savedPaths.length >= paths.length && !done.isCompleted) {
            done.complete();
          }
        });
        try {
          final msgId = 'pull-${DateTime.now().microsecondsSinceEpoch}';
          final ack = await _waitDevFrame(
            type: DeviceLinkFrames.devProjectSyncPull,
            replyTo: msgId,
            send: () => _sendFrame(<String, dynamic>{
              'type': DeviceLinkFrames.devProjectSyncPull,
              'protocol': DeviceLinkProtocol.protocolVersion,
              'project_id': projectId,
              'paths': paths,
              'msg_id': msgId,
            }),
          );
          if (ack['ok'] == false) {
            throw StateError('电脑拒绝拉取请求：${ack['message'] ?? ''}');
          }
          await done.future.timeout(const Duration(seconds: 90));
          final baseDir = transfer.receivedBase;
          final deviceId = transfer.deviceId;
          if (baseDir == null || deviceId.isEmpty) {
            throw StateError('无法定位手机接收目录');
          }
          for (final rel in paths) {
            final saved = savedPaths[rel]!;
            final file = File(p.joinAll(<String>[baseDir.path, deviceId, ...saved.split('/')]));
            if (!file.existsSync()) {
              throw StateError('拉取文件未落盘：$rel');
            }
            final bytes = await file.readAsBytes();
            await store.writeReceivedBytes(
              projectId,
              rel,
              bytes,
              expectedSha256: remoteManifest[rel],
            );
            try {
              await file.delete();
            } catch (_) {}
          }
        } finally {
          await sub.cancel();
        }
      },
      pushFiles: (paths) async {
        if (paths.isEmpty) return;
        final stageRoot = Directory(
          p.join(store.stateRoot.path, projectId, 'sync_stage', 'sync-$projectId'),
        );
        if (stageRoot.existsSync()) {
          await stageRoot.delete(recursive: true);
        }
        try {
          for (final rel in paths) {
            final source = ProjectContract.resolveFile(Directory(info.rootPath), rel);
            if (!source.existsSync()) throw StateError('待推送文件不存在：$rel');
            final dest = File(p.joinAll(<String>[stageRoot.path, ...rel.split('/')]));
            await dest.parent.create(recursive: true);
            await source.copy(dest.path);
          }
          final result = await engine.sendPaths(
            <String>[stageRoot.path],
            transferId: 'sync-$projectId-${DateTime.now().millisecondsSinceEpoch}'.replaceAll(
              RegExp(r'[^A-Za-z0-9._-]'),
              '_',
            ),
          );
          if (result.status != 'done' || result.errorCode.isNotEmpty) {
            throw StateError(
              '推送文件失败：${result.message.isEmpty ? result.errorCode : result.message}',
            );
          }
        } finally {
          try {
            if (stageRoot.existsSync()) await stageRoot.delete(recursive: true);
          } catch (_) {}
        }
      },
      deleteLocal: (path) => store.deleteProjectFile(projectId, path),
      commitRemote: (base, pushed, deleted) async {
        final msgId = 'commit-${DateTime.now().microsecondsSinceEpoch}';
        final reply = await _waitDevFrame(
          type: DeviceLinkFrames.devProjectSyncCommit,
          replyTo: msgId,
          send: () => _sendFrame(<String, dynamic>{
            'type': DeviceLinkFrames.devProjectSyncCommit,
            'protocol': DeviceLinkProtocol.protocolVersion,
            'project_id': projectId,
            'base': base,
            'pushed': pushed,
            'deleted': deleted,
            'msg_id': msgId,
          }),
        );
        if (reply['ok'] == false) {
          throw StateError('电脑提交同步基线失败：${reply['message'] ?? ''}');
        }
      },
      writeLocalBase: (base) => store.writeSyncBase(projectId, base),
    );

    final result = await executor.run();
    return <String, dynamic>{...result.toJson(), 'holder': 'phone'};
  }
}
