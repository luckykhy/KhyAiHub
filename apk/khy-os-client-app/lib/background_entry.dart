// Background Flutter entrypoint owned by the dedicated background engine
// (`LinkEngineHolder`, engine cache id `khy_bg_engine`).
//
// Why a separate file: the background isolate never touches UI code and never
// mounts a widget tree. MainActivity owns its own UI engine; the background
// engine executes only this entrypoint and runs BridgeLink, file transfer,
// clipboard sync and notification mirror controllers. Plugins are registered by
// GeneratedPluginRegistrant BEFORE executeDartEntrypoint runs (see
// LinkEngineHolder.java); path_provider / flutter_secure_storage are therefore
// available here without an Activity.
import 'dart:async';

import 'package:flutter/widgets.dart';

import 'core/projects/project_sync_runtime.dart';
import 'core/services/app_logger.dart';
import 'core/services/bridge_link.dart';
import 'core/services/clipboard_sync.dart';
import 'core/services/desktop_mirror.dart';
import 'core/services/device_file_transfer.dart';
import 'core/services/notification_mirror.dart';
import 'core/services/remote_control.dart';
import 'core/services/screen_stream.dart';
import 'core/services/sensitive_data.dart';

@pragma('vm:entry-point')
void backgroundMain() async {
  WidgetsFlutterBinding.ensureInitialized();
  try {
    await AppLogger().init();
  } catch (_) {
    // Log directory unavailable must not block the outbound link: link state
    // still lands in native BridgeLinkState / status.json.
  }
  unawaited(BridgeLink.instance.ensureStarted());
  unawaited(DeviceFileTransferRuntime.instance.ensureStarted());
  unawaited(ProjectSyncRuntime.instance.ensureStarted());
  unawaited(ClipboardSyncRuntime.instance.ensureStarted());
  unawaited(NotificationMirrorRuntime.instance.ensureStarted());
  unawaited(ScreenStreamRuntime.instance.ensureStarted());
  unawaited(RemoteControlRuntime.instance.ensureStarted());
  unawaited(DesktopMirrorRuntime.instance.ensureStarted());
  SensitiveDataRuntime.instance.enableNativeToggleRefresh();
  unawaited(SensitiveDataRuntime.instance.ensureStarted());
}
