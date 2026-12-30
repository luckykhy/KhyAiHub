import 'dart:convert';

import 'package:flutter/services.dart';

class PluginRuntimeResult {
  const PluginRuntimeResult({required this.ok, this.value, this.error = ''});

  final bool ok;
  final Object? value;
  final String error;
}

class PluginRuntimeService {
  const PluginRuntimeService();

  static const _channel = MethodChannel('com.khyos.khy_os_client/device');

  Future<PluginRuntimeResult> install(String path) async {
    try {
      final result = await _channel.invokeMethod<Object?>(
        'pluginInstall',
        <String, dynamic>{'path': path},
      );
      return _parse(result);
    } on PlatformException catch (error) {
      return PluginRuntimeResult(ok: false, error: error.message ?? '插件装载失败');
    }
  }

  Future<List<Map<String, dynamic>>> list() async {
    try {
      final result = await _channel.invokeMethod<Object?>('pluginList');
      if (result is! Map || result['ok'] != true) {
        throw StateError(result is Map ? result['error'] : result);
      }
      final rows = result['plugins'];
      if (rows is! List) return const <Map<String, dynamic>>[];
      return rows
          .whereType<Map>()
          .map(
            (row) => row.map((key, value) => MapEntry(key.toString(), value)),
          )
          .toList(growable: false);
    } on PlatformException catch (error) {
      throw StateError(error.message ?? '读取插件列表失败');
    }
  }

  Future<PluginRuntimeResult> invoke({
    required String id,
    required String action,
    Map<String, dynamic> arguments = const <String, dynamic>{},
  }) async {
    try {
      final result = await _channel.invokeMethod<Object?>(
        'pluginInvoke',
        <String, dynamic>{
          'id': id,
          'action': action,
          'arguments': jsonEncode(arguments),
        },
      );
      return _parse(result);
    } on PlatformException catch (error) {
      return PluginRuntimeResult(ok: false, error: error.message ?? '插件调用失败');
    }
  }

  Future<PluginRuntimeResult> unload(String id) async {
    try {
      final result = await _channel.invokeMethod<Object?>(
        'pluginUnload',
        <String, dynamic>{'id': id},
      );
      return _parse(result);
    } on PlatformException catch (error) {
      return PluginRuntimeResult(ok: false, error: error.message ?? '插件卸载失败');
    }
  }

  PluginRuntimeResult _parse(Object? raw) {
    if (raw is! Map)
      return const PluginRuntimeResult(ok: false, error: '原生返回了非预期结果');
    return PluginRuntimeResult(
      ok: raw['ok'] == true,
      value: raw['value'] ?? raw,
      error: raw['error']?.toString() ?? '',
    );
  }
}
