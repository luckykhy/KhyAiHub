import 'package:flutter/services.dart';

import 'project_contract.dart';
import 'project_store.dart';

/// Opens the isolated WebView preview for a local project.
///
/// The native side serves files from the project root on a fake HTTPS origin,
/// blocks network by default, and never injects a JS bridge. It must stay a
/// pure view shell: generated code cannot call back into the app.
class ProjectPreview {
  ProjectPreview._();

  static const String channelName = 'com.khyos.khy_os_client/project_preview';
  static const MethodChannel _channel = MethodChannel(channelName);

  static Future<void> open(ProjectInfo project, {bool allowNetwork = false}) async {
    try {
      await _channel.invokeMethod<void>('open', <String, dynamic>{
        'rootPath': project.rootPath,
        'entry': project.entry,
        'allowNetwork': allowNetwork,
      });
    } on MissingPluginException {
      throw const ProjectException('preview_unavailable', '当前版本不支持本机预览');
    } on PlatformException catch (e) {
      throw ProjectException('preview_failed', e.message ?? '预览启动失败');
    }
  }
}
