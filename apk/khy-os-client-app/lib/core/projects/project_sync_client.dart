import 'package:flutter/services.dart';

/// UI-side RPC to the background ProjectSyncRuntime (`link_bg.projectSync`).
class ProjectSyncClient {
  ProjectSyncClient({MethodChannel? channel})
    : _channel = channel ?? const MethodChannel('com.khyos.khy_os_client/link_bg');

  final MethodChannel _channel;

  Future<Map<String, dynamic>> sync(String projectId) {
    return _invoke('projectSync', {'projectId': projectId});
  }

  Future<Map<String, dynamic>> leaseSession({
    required String sessionId,
    String projectId = '',
  }) {
    return _invoke('projectSessionLease', {
      'sessionId': sessionId,
      'projectId': projectId,
    });
  }

  Future<Map<String, dynamic>> handoffSession({
    required String sessionId,
    String to = 'pc',
    String from = 'phone',
    String projectId = '',
  }) {
    return _invoke('projectSessionHandoff', {
      'sessionId': sessionId,
      'to': to,
      'from': from,
      'projectId': projectId,
    });
  }

  Future<Map<String, dynamic>> build(
    String projectId, {
    bool release = false,
  }) {
    return _invoke(
      'projectBuild',
      {'projectId': projectId, 'release': release},
      timeout: const Duration(minutes: 6),
    );
  }

  Future<Map<String, dynamic>> _invoke(
    String method,
    Map<String, dynamic> args, {
    Duration timeout = const Duration(seconds: 150),
  }) async {
    try {
      final raw = await _channel
          .invokeMethod<dynamic>(method, args)
          .timeout(timeout);
      if (raw is Map) {
        return raw.map((key, value) => MapEntry('$key', value));
      }
      return <String, dynamic>{
        'ok': false,
        'status': 'failed',
        'message': '通道未返回结果',
      };
    } on MissingPluginException {
      return <String, dynamic>{
        'ok': false,
        'status': 'failed',
        'message': '当前版本不支持电脑同步通道',
      };
    } on PlatformException catch (e) {
      return <String, dynamic>{
        'ok': false,
        'status': 'failed',
        'message': '操作失败：${e.message ?? e.code}',
      };
    } catch (e) {
      return <String, dynamic>{
        'ok': false,
        'status': 'failed',
        'message': '操作失败：$e',
      };
    }
  }
}
