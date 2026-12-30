import 'package:flutter/services.dart';

/// UI-side helper for PCMobile Studio build requests and APK inspection.
class ProjectBuildClient {
  ProjectBuildClient({
    MethodChannel? linkChannel,
    MethodChannel? deviceChannel,
  }) : _link = linkChannel ?? const MethodChannel('com.khyos.khy_os_client/link_bg'),
       _device = deviceChannel ?? const MethodChannel('com.khyos.khy_os_client/device');

  final MethodChannel _link;
  final MethodChannel _device;

  Future<Map<String, dynamic>> build(
    String projectId, {
    bool release = false,
  }) async {
    try {
      final raw = await _link
          .invokeMethod<dynamic>('projectBuild', <String, dynamic>{
            'projectId': projectId,
            'release': release,
          })
          .timeout(const Duration(minutes: 6));
      if (raw is Map) {
        return raw.map((k, v) => MapEntry('$k', v));
      }
      return <String, dynamic>{'ok': false, 'message': '构建通道未返回结果'};
    } on MissingPluginException {
      return <String, dynamic>{'ok': false, 'message': '当前版本不支持电脑构建通道'};
    } on PlatformException catch (e) {
      return <String, dynamic>{'ok': false, 'message': '构建失败：${e.message ?? e.code}'};
    } catch (e) {
      return <String, dynamic>{'ok': false, 'message': '构建失败：$e'};
    }
  }

  Future<Map<String, dynamic>> inspectApk(String path) async {
    try {
      final raw = await _device
          .invokeMethod<dynamic>('inspectApk', <String, dynamic>{'path': path})
          .timeout(const Duration(seconds: 15));
      if (raw is Map) {
        return raw.map((k, v) => MapEntry('$k', v));
      }
      return <String, dynamic>{'ok': false, 'message': 'APK 检查未返回结果'};
    } on MissingPluginException {
      return <String, dynamic>{'ok': false, 'message': '当前版本不支持 APK 检查'};
    } on PlatformException catch (e) {
      return <String, dynamic>{'ok': false, 'message': 'APK 检查失败：${e.message ?? e.code}'};
    } catch (e) {
      return <String, dynamic>{'ok': false, 'message': 'APK 检查失败：$e'};
    }
  }
}
