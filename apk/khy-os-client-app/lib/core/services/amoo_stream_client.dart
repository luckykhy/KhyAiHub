import 'dart:async';
import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';

import '../config/built_in_keys.dart';
import '../gateway/amoo_keepalive.dart';
import 'amoo_local_credential.dart';

/// A stopped or incomplete stream is not a successful chat response.
class AmooStreamException implements Exception {
  const AmooStreamException(this.message, {this.unknown = false});

  final String message;
  final bool unknown;

  @override
  String toString() => 'AmooStreamException: $message';
}

/// OpenAI-compatible SSE transport for the exact on-device Amoo endpoint.
///
/// Retries are limited to failures before HTTP headers were received. Once the
/// server has accepted the request, a disconnect is ambiguous and never replayed.
class AmooStreamClient {
  AmooStreamClient({
    Dio? dio,
    AmooLocalCredential? credential,
    Future<void> Function()? kickNative,
    this.idleTimeout = kAmooStreamIdleTimeout,
    this.listenerWait = kAmooListenerRetryWait,
  }) : _ownedDio = dio == null,
       dio =
           dio ??
           Dio(
             BaseOptions(
               connectTimeout: const Duration(seconds: 30),
               sendTimeout: const Duration(seconds: 30),
             ),
           ),
       credential = credential ?? AmooLocalCredential.instance,
       _kickNative = kickNative ?? _defaultKick;

  final Dio dio;
  final AmooLocalCredential credential;
  final Future<void> Function() _kickNative;
  final bool _ownedDio;
  final Duration idleTimeout;
  final Duration listenerWait;

  static const _channel = MethodChannel(
    'com.khyos.khy_os_client/amoo_keepalive',
  );

  /// Emits raw decoded SSE event maps while aggregating the final OpenAI reply.
  Future<Map<String, dynamic>> postChatCompletion({
    required String baseUrl,
    required String apiKey,
    required Map<String, dynamic> body,
    required CancelToken cancelToken,
    void Function(Map<String, dynamic> event)? onEvent,
  }) async {
    if (!isAmooLocalBaseUrl(baseUrl)) {
      throw ArgumentError.value(
        baseUrl,
        'baseUrl',
        'not the exact Amoo loopback URL',
      );
    }
    final userKey = apiKey.trim();
    var bearer = userKey.isNotEmpty ? userKey : await credential.token();
    var refusedRetried = false;
    var unauthorizedRetried = false;

    while (true) {
      var receivedHeaders = false;
      try {
        final response = await dio.post<dynamic>(
          '$baseUrl/chat/completions',
          data: {...body, 'stream': true},
          cancelToken: cancelToken,
          options: Options(
            responseType: ResponseType.stream,
            headers: {
              'Authorization': 'Bearer $bearer',
              'Content-Type': 'application/json',
              'Accept': 'text/event-stream',
            },
          ),
        );
        receivedHeaders = true;
        if (response.statusCode != 200) {
          throw AmooStreamException(
            'Amoo 流式连接失败 (HTTP ${response.statusCode})',
          );
        }
        final bytes = response.data?.stream;
        if (bytes == null) {
          throw const AmooStreamException('Amoo 流式响应为空', unknown: true);
        }
        return await _consumeSse(
          bytes.cast<List<int>>(),
          cancelToken: cancelToken,
          onEvent: onEvent,
          nativeAgent: body['amoo_execution_mode'] == 'native_agent',
        );
      } on DioException catch (error) {
        if (cancelToken.isCancelled) {
          throw AmooStreamException('已停止等待；Amoo 可能仍在处理，未自动重发。', unknown: true);
        }
        final status = error.response?.statusCode;
        if (!receivedHeaders &&
            status == null &&
            error.type == DioExceptionType.connectionError &&
            !refusedRetried) {
          refusedRetried = true;
          await _kickNative();
          await _waitForListener(cancelToken);
          continue;
        }
        if (status == 401 && userKey.isEmpty && !unauthorizedRetried) {
          unauthorizedRetried = true;
          bearer = await credential.reload();
          continue;
        }
        if (status != null) {
          throw AmooStreamException('Amoo 请求失败 (HTTP $status)');
        }
        throw AmooStreamException('Amoo 连接中断，执行结果未知，未自动重发。', unknown: true);
      }
    }
  }

  Future<Map<String, dynamic>> _consumeSse(
    Stream<List<int>> bytes, {
    required CancelToken cancelToken,
    void Function(Map<String, dynamic> event)? onEvent,
    required bool nativeAgent,
  }) async {
    final decoder = Utf8Decoder(allowMalformed: true);
    final content = StringBuffer();
    final reasoning = StringBuffer();
    final toolCalls = <int, Map<String, dynamic>>{};
    final amooDiagnostics = <String, dynamic>{};
    String? id;
    String? model;
    Map<String, dynamic>? usage;
    var done = false;
    var sawData = false;
    var timedOut = false;
    var lastByteAt = DateTime.now();
    final watchdog = Timer.periodic(const Duration(milliseconds: 50), (_) {
      final elapsed = DateTime.now().difference(lastByteAt);
      if (elapsed >= idleTimeout && !timedOut) {
        timedOut = true;
        cancelToken.cancel('Amoo SSE idle timeout');
      }
    });

    Future<void> consumeLine(String line) async {
      if (done || !line.startsWith('data:')) return;
      final raw = line.substring(5).trim();
      if (raw.isEmpty) return;
      sawData = true;
      if (raw == '[DONE]') {
        done = true;
        return;
      }
      final Object? decoded = jsonDecode(raw);
      if (decoded is! Map) {
        throw const FormatException('SSE data must be an object');
      }
      final event = Map<String, dynamic>.from(decoded);
      for (final entry in event.entries) {
        if (!entry.key.startsWith('amoo_')) continue;
        final safe = _safeAmooDiagnostic(entry.key, entry.value);
        if (safe != null) amooDiagnostics[entry.key] = safe;
      }
      if (event['id'] is String) id = event['id'].toString();
      if (event['model'] is String) model = event['model'].toString();
      if (event['usage'] is Map) {
        usage = Map<String, dynamic>.from(event['usage'] as Map);
      }
      final error = event['error'];
      if (error is Map && error['message'] != null) {
        final type = error['type']?.toString() ?? '';
        final unknown = type.contains('unknown');
        throw AmooStreamException(error['message'].toString(), unknown: unknown);
      }
      final choices = event['choices'];
      if (choices is! List || choices.isEmpty) {
        onEvent?.call(nativeAgent ? _withoutToolCalls(event) : event);
        return;
      }
      final choice = choices.first;
      if (choice is! Map) return;
      final delta = choice['delta'] ?? choice['message'];
      if (delta is Map) {
        final text = delta['content'];
        if (text is String && text.isNotEmpty) content.write(text);
        final thought = delta['reasoning_content'] ?? delta['reasoning'];
        if (thought is String && thought.isNotEmpty) reasoning.write(thought);
        final calls = delta['tool_calls'];
        if (calls is List && calls.isNotEmpty) {
          if (nativeAgent) {
            throw const AmooStreamException(
              'Amoo native 模式违规返回了 tool_calls',
              unknown: true,
            );
          }
          for (var i = 0; i < calls.length; i++) {
            final call = calls[i];
            if (call is! Map) continue;
            final index = call['index'] is int ? call['index'] as int : i;
            final target = toolCalls.putIfAbsent(
              index,
              () => <String, dynamic>{
                'id': '',
                'type': 'function',
                'function': <String, dynamic>{'name': '', 'arguments': ''},
              },
            );
            if (call['id'] is String && (call['id'] as String).isNotEmpty) {
              target['id'] = call['id'];
            }
            final fn = call['function'];
            if (fn is Map) {
              final aggregate = target['function'] as Map<String, dynamic>;
              if (fn['name'] is String && (fn['name'] as String).isNotEmpty) {
                aggregate['name'] = fn['name'];
              }
              if (fn['arguments'] is String) {
                aggregate['arguments'] =
                    '${aggregate['arguments']}${fn['arguments']}';
              }
            }
          }
        }
      }
      final finalCalls = choice['message'] is Map
          ? (choice['message'] as Map)['tool_calls']
          : null;
      if (finalCalls is List && finalCalls.isNotEmpty) {
        if (nativeAgent) {
          throw const AmooStreamException(
            'Amoo native 模式违规返回了 tool_calls',
            unknown: true,
          );
        }
        toolCalls
          ..clear()
          ..addEntries(
            finalCalls.asMap().entries.map(
              (entry) => MapEntry(
                entry.key,
                Map<String, dynamic>.from(entry.value as Map),
              ),
            ),
          );
      }
      final finishReason = choice['finish_reason'];
      if (finishReason != null) event['finish_reason'] = finishReason;
      onEvent?.call(nativeAgent ? _withoutToolCalls(event) : event);
    }

    try {
      final watchedBytes = bytes.map((chunk) {
        if (chunk.isNotEmpty) lastByteAt = DateTime.now();
        return chunk;
      });
      final lines = decoder.bind(watchedBytes).transform(const LineSplitter());
      outer:
      await for (final line in lines) {
        await consumeLine(line);
        if (done) break outer;
      }
      if (cancelToken.isCancelled) {
        throw AmooStreamException(
          timedOut ? 'Amoo 超过 180 秒没有收到数据，执行结果未知。' : '已停止等待；Amoo 可能仍在处理，未自动重发。',
          unknown: true,
        );
      }
      if (!done || !sawData) {
        throw const AmooStreamException(
          'Amoo 数据流未以 [DONE] 结束，执行结果未知，未自动重发。',
          unknown: true,
        );
      }
      final nativeCompletion = amooDiagnostics['amoo_completion'];
      if (nativeAgent && (nativeCompletion is! Map || nativeCompletion.isEmpty)) {
        throw const AmooStreamException(
          'Amoo 原生执行缺少终态信封，执行结果未知，未自动重发。',
          unknown: true,
        );
      }
      final calls = toolCalls.keys.toList()..sort();
      return <String, dynamic>{
        'id': ?id,
        'model': ?model,
        'usage': ?usage,
        ...amooDiagnostics,
        'choices': <Map<String, dynamic>>[
          {
            'message': {
              'role': 'assistant',
              'content': content.toString(),
              if (reasoning.isNotEmpty)
                'reasoning_content': reasoning.toString(),
              if (calls.isNotEmpty)
                'tool_calls': calls.map((key) => toolCalls[key]).toList(),
            },
            'finish_reason': calls.isEmpty ? 'stop' : 'tool_calls',
          },
        ],
      };
    } on AmooStreamException {
      rethrow;
    } on FormatException {
      throw const AmooStreamException('Amoo 返回了无效的流式数据', unknown: true);
    } on Exception {
      throw const AmooStreamException(
        'Amoo 数据流中断，执行结果未知，未自动重发。',
        unknown: true,
      );
    } finally {
      watchdog.cancel();
    }
  }

  static const _amooDiagnosticKeys = <String>{
    'amoo_contract_version',
    'amoo_run_id',
    'amoo_tools',
    'amoo_completion',
    'amoo_artifacts',
    'amoo_tool_call_count',
    'amoo_tool_names',
    'amoo_raw_tool_call_count',
    'amoo_adapted_tool_call_count',
    'amoo_tool_contract',
    'amoo_tool_drop_reasons',
    'amoo_tool_receipts',
    'amoo_completion_reason',
    'amoo_history_poll_count',
    'amoo_terminal_observed',
    'amoo_trace_id',
    'amoo_request_id',
    'amoo_status',
    'amoo_code',
  };

  static final _sensitiveDiagnosticKey = RegExp(
    r'content|prompt|message|text|body|argument|response|request|secret|token|authorization|credential|payload|output|input',
    caseSensitive: false,
  );

  /// Keep terminal diagnostics without copying prompts, message bodies or tool
  /// arguments into the aggregated response.
  static Object? _safeAmooDiagnostic(String key, Object? value) {
    if (!_amooDiagnosticKeys.contains(key)) return null;
    if (key == 'amoo_artifacts') {
      if (value is! List) return null;
      final artifacts = <Map<String, dynamic>>[];
      for (final row in value.take(100)) {
        if (row is! Map) continue;
        final safe = <String, dynamic>{};
        final path = row['path'];
        final size = row['size'];
        final sha256 = row['sha256'];
        if (path is String && path.length <= 512) safe['path'] = path;
        if (size is num) safe['size'] = size;
        if (sha256 is String && sha256.length <= 128) safe['sha256'] = sha256;
        if (safe.isNotEmpty) artifacts.add(safe);
      }
      return artifacts;
    }
    if (key == 'amoo_tool_receipts') {
      if (value is! List) return null;
      final receipts = <Map<String, dynamic>>[];
      for (final row in value.take(100)) {
        if (row is! Map) continue;
        final safe = <String, dynamic>{};
        for (final field in const ['id', 'name', 'status', 'summary']) {
          final raw = row[field];
          if (raw is String) safe[field] = raw.length <= 500 ? raw : raw.substring(0, 500);
        }
        if (row['native_only'] is bool) safe['native_only'] = row['native_only'];
        if (safe.isNotEmpty) receipts.add(safe);
      }
      return receipts;
    }
    if (key == 'amoo_completion' || key == 'amoo_tool_drop_reasons') {
      return _safeDiagnosticMetadata(value, 0);
    }
    if (key == 'amoo_tools' || key == 'amoo_tool_names') {
      if (value is! List) return null;
      return value
          .whereType<String>()
          .take(100)
          .map((name) => name.length <= 200 ? name : name.substring(0, 200))
          .toList(growable: false);
    }
    if (value is bool || value is num) return value;
    if (value is String && value.length <= 512) return value;
    return null;
  }

  static Map<String, dynamic>? _safeDiagnosticMetadata(
    Object? value,
    int depth,
  ) {
    if (depth > 4 || value is! Map) return null;
    final safe = <String, dynamic>{};
    for (final entry in value.entries.take(100)) {
      final key = entry.key.toString();
      if (_sensitiveDiagnosticKey.hasMatch(key)) continue;
      final normalized = _safeDiagnosticValue(entry.value, depth + 1);
      if (normalized != null) safe[key] = normalized;
    }
    return safe;
  }

  static Object? _safeDiagnosticValue(Object? value, int depth) {
    if (depth > 5) return null;
    if (value is bool || value is num) return value;
    if (value is String) return value.length <= 512 ? value : null;
    if (value is List) {
      final safe = <Object?>[];
      for (final item in value.take(100)) {
        final normalized = _safeDiagnosticValue(item, depth + 1);
        if (normalized != null) safe.add(normalized);
      }
      return safe;
    }
    return _safeDiagnosticMetadata(value, depth);
  }

  static Map<String, dynamic> _withoutToolCalls(
    Map<String, dynamic> event,
  ) {
    final clean = Map<String, dynamic>.from(event);
    final choices = event['choices'];
    if (choices is! List) return clean;
    clean['choices'] = choices.map((choice) {
      if (choice is! Map) return choice;
      final next = Map<Object?, Object?>.from(choice);
      for (final field in const ['delta', 'message']) {
        final payload = next[field];
        if (payload is Map && payload.containsKey('tool_calls')) {
          next[field] = Map<Object?, Object?>.from(payload)
            ..remove('tool_calls');
        }
      }
      return next;
    }).toList(growable: false);
    return clean;
  }

  Future<void> _waitForListener(CancelToken cancelToken) async {
    await Future<void>.delayed(listenerWait);
    if (cancelToken.isCancelled) {
      throw const AmooStreamException(
        '已停止等待；Amoo 可能仍在处理，未自动重发。',
        unknown: true,
      );
    }
  }

  static Future<void> _defaultKick() async {
    try {
      await _channel.invokeMethod<void>('amooKeepaliveKick');
    } catch (_) {
      // Older native shells do not expose the supervisor kick. The one retry
      // still gives an already-starting listener a chance to become ready.
    }
  }

  void dispose() {
    if (_ownedDio) dio.close(force: true);
  }
}
