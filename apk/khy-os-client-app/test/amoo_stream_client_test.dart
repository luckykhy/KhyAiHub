import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/config/built_in_keys.dart';
import 'package:khy_os_client/core/services/amoo_local_credential.dart';
import 'package:khy_os_client/core/services/amoo_stream_client.dart';

class _Adapter implements HttpClientAdapter {
  _Adapter(this.handler);
  final Future<ResponseBody> Function(RequestOptions options) handler;
  int calls = 0;

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    calls += 1;
    return handler(options);
  }

  @override
  void close({bool force = false}) {}
}

ResponseBody _sse(String text, {int status = 200}) => ResponseBody.fromString(
  text,
  status,
  headers: {
    Headers.contentTypeHeader: ['text/event-stream'],
  },
);

String _chunk(Map<String, dynamic> delta, {String? finish}) =>
    'data: ${jsonEncode({
      'choices': [
        {'delta': delta, 'finish_reason': ?finish},
      ],
    })}\n\n';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Dio dio;
  late _Adapter adapter;
  late AmooLocalCredential credential;
  late AmooStreamClient client;
  var loads = 0;
  var kicks = 0;

  setUp(() {
    loads = 0;
    kicks = 0;
    credential = AmooLocalCredential(
      loader: () async {
        loads += 1;
        return 'native-test-token-$loads';
      },
    );
    dio = Dio();
    client = AmooStreamClient(
      dio: dio,
      credential: credential,
      listenerWait: Duration.zero,
      kickNative: () async => kicks += 1,
    );
  });

  tearDown(() => client.dispose());

  Future<Map<String, dynamic>> send({
    String apiKey = '',
    Map<String, dynamic> extraBody = const {},
    CancelToken? token,
    void Function(Map<String, dynamic>)? onEvent,
  }) => client.postChatCompletion(
    baseUrl: kAmooLocalBaseUrl,
    apiKey: apiKey,
    body: {'model': 'test', 'messages': const [], ...extraBody},
    cancelToken: token ?? CancelToken(),
    onEvent: onEvent,
  );

  test('SSE comments reset the idle watchdog and [DONE] completes', () async {
    late Timer timer;
    adapter = _Adapter((_) async {
      final stream = StreamController<Uint8List>();
      var tick = 0;
      timer = Timer.periodic(const Duration(milliseconds: 100), (_) {
        tick += 1;
        if (tick == 5) {
          stream.add(utf8.encode('data: [DONE]\n\n'));
          stream.close();
        } else {
          stream.add(utf8.encode(': keepalive\n\n'));
        }
      });
      stream.onCancel = () => timer.cancel();
      return ResponseBody(
        stream.stream,
        200,
        headers: {
          Headers.contentTypeHeader: ['text/event-stream'],
        },
      );
    });
    dio.httpClientAdapter = adapter;
    client = AmooStreamClient(
      dio: dio,
      credential: credential,
      idleTimeout: const Duration(milliseconds: 300),
    );
    try {
      final result = await send();
      expect(result['choices'][0]['message']['content'], isEmpty);
    } finally {
      timer.cancel();
    }
  });

  test(
    '[DONE] completes even when the server leaves the stream open',
    () async {
      adapter = _Adapter((_) async {
        final stream = StreamController<Uint8List>();
        stream.add(utf8.encode('data: [DONE]\n\n'));
        return ResponseBody(stream.stream, 200);
      });
      dio.httpClientAdapter = adapter;
      final result = await send();
      expect(result['choices'][0]['message']['content'], isEmpty);
    },
  );

  test(
    'content, reasoning and fragmented tool calls aggregate before [DONE]',
    () async {
      adapter = _Adapter(
        (_) async => _sse(
          ': keepalive\n'
          '${_chunk({'content': '你好', 'reasoning_content': '想'})}'
          '${_chunk({'content': '。', 'reasoning_content': '一下'})}'
          '${_chunk({
            'tool_calls': [
              {
                'index': 0,
                'id': 'call_1',
                'function': {'name': 'read', 'arguments': '{"path":'},
              },
            ],
          })}'
          '${_chunk({
            'tool_calls': [
              {
                'index': 0,
                'function': {'arguments': '"a"}'},
              },
            ],
          })}'
          'data: [DONE]\n\n',
        ),
      );
      dio.httpClientAdapter = adapter;
      final result = await send();
      final message = result['choices'][0]['message'];
      expect(message['content'], '你好。');
      expect(message['reasoning_content'], '想一下');
      expect(message['tool_calls'], [
        {
          'id': 'call_1',
          'type': 'function',
          'function': {'name': 'read', 'arguments': '{"path":"a"}'},
        },
      ]);
    },
  );

  test('top-level Amoo diagnostics survive without sensitive bodies', () async {
    adapter = _Adapter(
      (_) async => _sse(
        'data: ${jsonEncode({
          'choices': [
            {
              'delta': {'content': '可见回复'},
              'finish_reason': 'stop',
            },
          ],
          'amoo_contract_version': 2,
          'amoo_run_id': 'run-1',
          'amoo_tools': ['exec_shell', 'read_file'],
          'amoo_tool_names': ['exec_shell', 'read_file'],
          'amoo_tool_call_count': 2,
          'amoo_raw_tool_call_count': 3,
          'amoo_adapted_tool_call_count': 2,
          'amoo_tool_contract': 'flutter',
          'amoo_tool_drop_reasons': {'unknown_tool': 1},
          'amoo_tool_receipts': [
            {'id': 'c1', 'name': 'text_to_image', 'status': 'pending', 'native_only': true, 'summary': 'claimed'},
          ],
          'amoo_completion_reason': 'terminal',
          'amoo_history_poll_count': 4,
          'amoo_terminal_observed': true,
          'amoo_completion': {'basis': 'native_terminal', 'terminal': true, 'unresolved_tool_calls': 0, 'prompt': 'secret-prompt', 'output_text': 'secret-output'},
          'amoo_artifacts': [
            {'path': 'notes/result.txt', 'size': 12, 'sha256': 'abc123', 'content': 'secret-file-body'},
          ],
          'amoo_prompt': 'secret-top-level-prompt',
        })}\n\n'
        'data: [DONE]\n\n',
      ),
    );
    dio.httpClientAdapter = adapter;

    final result = await send();
    expect(result['amoo_contract_version'], 2);
    expect(result['amoo_run_id'], 'run-1');
    expect(result['amoo_tools'], ['exec_shell', 'read_file']);
    expect(result['amoo_tool_names'], ['exec_shell', 'read_file']);
    expect(result['amoo_tool_call_count'], 2);
    expect(result['amoo_raw_tool_call_count'], 3);
    expect(result['amoo_adapted_tool_call_count'], 2);
    expect(result['amoo_tool_contract'], 'flutter');
    expect(result['amoo_tool_drop_reasons']['unknown_tool'], 1);
    expect(result['amoo_tool_receipts'].single['name'], 'text_to_image');
    expect(result['amoo_tool_receipts'].single['status'], 'pending');
    expect(result['amoo_tool_receipts'].single['native_only'], isTrue);
    expect(result['amoo_completion_reason'], 'terminal');
    expect(result['amoo_history_poll_count'], 4);
    expect(result['amoo_terminal_observed'], isTrue);
    expect(result['amoo_completion']['terminal'], isTrue);
    expect(result['amoo_artifacts'].single['path'], 'notes/result.txt');
    final encoded = jsonEncode(result);
    expect(encoded, isNot(contains('secret-prompt')));
    expect(encoded, isNot(contains('secret-output')));
    expect(encoded, isNot(contains('secret-file-body')));
    expect(encoded, isNot(contains('secret-top-level-prompt')));
  });

  test(
    'native agent mode rejects tool calls as a protocol violation',
    () async {
      final events = <Map<String, dynamic>>[];
      adapter = _Adapter((options) async {
        expect(options.data['amoo_execution_mode'], 'native_agent');
        return _sse(
          'data: ${jsonEncode({
            'choices': [
              {
                'delta': {
                  'content': '原生执行完成',
                  'tool_calls': [
                    {
                      'id': 'should-not-leak',
                      'function': {'name': 'exec_shell', 'arguments': '{}'},
                    },
                  ],
                },
                'finish_reason': 'stop',
              },
            ],
            'amoo_contract_version': 2,
            'amoo_run_id': 'native-run',
            'amoo_completion': {'basis': 'native_terminal', 'terminal': true},
          })}\n\n'
          'data: [DONE]\n\n',
        );
      });
      dio.httpClientAdapter = adapter;

      await expectLater(
        send(
          extraBody: const {'amoo_execution_mode': 'native_agent'},
          onEvent: events.add,
        ),
        throwsA(
          isA<AmooStreamException>()
              .having((e) => e.unknown, 'unknown', true)
              .having((e) => e.message, 'message', contains('tool_calls')),
        ),
      );
      expect(events, isEmpty);
    },
  );

  test('native agent mode without completion envelope is unknown', () async {
    adapter = _Adapter(
      (_) async => _sse('${_chunk({'content': 'partial'})}data: [DONE]\n\n'),
    );
    dio.httpClientAdapter = adapter;

    await expectLater(
      send(extraBody: const {'amoo_execution_mode': 'native_agent'}),
      throwsA(
        isA<AmooStreamException>().having((e) => e.unknown, 'unknown', true),
      ),
    );
    expect(adapter.calls, 1);
  });

  test('unknown error type preserves ambiguous outcome', () async {
    adapter = _Adapter(
      (_) async => _sse(
        'data: ${jsonEncode({
          'error': {'message': 'remote execution unknown', 'type': 'amoo_outcome_unknown'},
        })}\n\n'
        'data: [DONE]\n\n',
      ),
    );
    dio.httpClientAdapter = adapter;

    await expectLater(
      send(),
      throwsA(
        isA<AmooStreamException>().having((e) => e.unknown, 'unknown', true),
      ),
    );
  });

  test('UTF-8 characters split across chunks are not corrupted', () async {
    final payload = utf8.encode('${_chunk({'content': '你'})}data: [DONE]\n\n');
    adapter = _Adapter(
      (_) async => ResponseBody(
        Stream.fromIterable(
          payload.map((byte) => Uint8List.fromList(<int>[byte])),
        ),
        200,
      ),
    );
    dio.httpClientAdapter = adapter;
    final result = await send();
    expect(result['choices'][0]['message']['content'], '你');
  });

  test('final message tool calls replace fragmented aggregates', () async {
    adapter = _Adapter(
      (_) async => _sse(
        '${_chunk({
          'tool_calls': [
            {
              'index': 0,
              'function': {'name': 'partial'},
            },
          ],
        })}'
        'data: ${jsonEncode({
          'choices': [
            {
              'message': {
                'tool_calls': [
                  {
                    'id': 'final',
                    'function': {'name': 'final_tool', 'arguments': '{}'},
                  },
                ],
              },
            },
          ],
        })}\n\n'
        'data: [DONE]\n\n',
      ),
    );
    dio.httpClientAdapter = adapter;
    final result = await send();
    expect(result['choices'][0]['message']['tool_calls'][0]['id'], 'final');
  });

  test('EOF without [DONE] is unknown and never retried', () async {
    adapter = _Adapter((_) async => _sse(_chunk({'content': 'partial'})));
    dio.httpClientAdapter = adapter;
    await expectLater(
      send(),
      throwsA(
        isA<AmooStreamException>().having((e) => e.unknown, 'unknown', true),
      ),
    );
    expect(adapter.calls, 1);
  });

  test('cancellation stops waiting without retry', () async {
    adapter = _Adapter((_) async {
      final stream = StreamController<Uint8List>();
      final timer = Timer.periodic(const Duration(milliseconds: 20), (_) {
        stream.add(utf8.encode(': keepalive\n\n'));
      });
      stream.onCancel = () => timer.cancel();
      return ResponseBody(stream.stream, 200);
    });
    dio.httpClientAdapter = adapter;
    final token = CancelToken();
    final future = send(token: token);
    await Future<void>.delayed(const Duration(milliseconds: 80));
    token.cancel();
    await expectLater(future, throwsA(isA<AmooStreamException>()));
    expect(adapter.calls, 1);
  });

  test(
    '401 reloads the native token once and retries before dispatch',
    () async {
      adapter = _Adapter((options) async {
        final auth = options.headers['Authorization'];
        if (auth == 'Bearer native-test-token-1') {
          return ResponseBody.fromString(
            '{}',
            401,
            headers: {
              Headers.contentTypeHeader: ['application/json'],
            },
          );
        }
        expect(auth, 'Bearer native-test-token-2');
        return _sse('data: [DONE]\n\n');
      });
      dio.httpClientAdapter = adapter;
      await send();
      expect(loads, 2);
      expect(adapter.calls, 2);
    },
  );

  test('a user key is not reloaded on 401', () async {
    adapter = _Adapter((_) async => ResponseBody.fromString('{}', 401));
    dio.httpClientAdapter = adapter;
    await expectLater(
      send(apiKey: 'user-test-key'),
      throwsA(isA<AmooStreamException>()),
    );
    expect(loads, 0);
    expect(adapter.calls, 1);
  });

  test('connection refusal kicks native and retries once', () async {
    adapter = _Adapter((_) async {
      if (adapter.calls == 1) {
        throw DioException.connectionError(
          requestOptions: RequestOptions(path: '/'),
          reason: 'refused',
        );
      }
      return _sse('data: [DONE]\n\n');
    });
    dio.httpClientAdapter = adapter;
    await send();
    expect(kicks, 1);
    expect(adapter.calls, 2);
  });

  test('a second connection refusal does not loop', () async {
    adapter = _Adapter(
      (_) async => throw DioException.connectionError(
        requestOptions: RequestOptions(path: '/'),
        reason: 'refused',
      ),
    );
    dio.httpClientAdapter = adapter;
    await expectLater(send(), throwsA(isA<AmooStreamException>()));
    expect(kicks, 1);
    expect(adapter.calls, 2);
  });

  test('accepted-body disconnect is ambiguous and never retried', () async {
    adapter = _Adapter((_) async {
      final stream = StreamController<Uint8List>();
      stream.add(utf8.encode(_chunk({'content': 'accepted'})));
      stream.addError(const SocketException('reset'));
      unawaited(stream.close());
      return ResponseBody(stream.stream, 200);
    });
    dio.httpClientAdapter = adapter;
    await expectLater(
      send(),
      throwsA(
        isA<AmooStreamException>().having((e) => e.unknown, 'unknown', true),
      ),
    );
    expect(adapter.calls, 1);
    expect(kicks, 0);
  });

  test('native kick uses the dedicated keepalive channel', () async {
    const channel = MethodChannel('com.khyos.khy_os_client/amoo_keepalive');
    final methods = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          methods.add(call.method);
          return {'ok': true};
        });
    addTearDown(() {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, null);
    });
    adapter = _Adapter((_) async => ResponseBody.fromString('{}', 401));
    dio.httpClientAdapter = adapter;
    await expectLater(send(), throwsA(isA<AmooStreamException>()));
    expect(methods, isEmpty); // 401 reloads credentials, not the listener.

    adapter = _Adapter(
      (_) async => throw DioException.connectionError(
        requestOptions: RequestOptions(path: '/'),
        reason: 'refused',
      ),
    );
    dio.httpClientAdapter = adapter;
    client = AmooStreamClient(
      dio: dio,
      credential: credential,
      listenerWait: Duration.zero,
    );
    await expectLater(send(), throwsA(isA<AmooStreamException>()));
    expect(methods, ['amooKeepaliveKick']);
  });

  test('a stream with no bytes times out as unknown', () async {
    adapter = _Adapter((_) async {
      final stream = StreamController<Uint8List>();
      final timer = Timer(const Duration(milliseconds: 80), () {
        stream.add(utf8.encode(': first byte\n\n'));
      });
      stream.onCancel = () => timer.cancel();
      return ResponseBody(stream.stream, 200);
    });
    dio.httpClientAdapter = adapter;
    client = AmooStreamClient(
      dio: dio,
      credential: credential,
      idleTimeout: const Duration(milliseconds: 150),
    );
    await expectLater(
      send(),
      throwsA(
        isA<AmooStreamException>().having((e) => e.unknown, 'unknown', true),
      ),
    );
    expect(adapter.calls, 1);
  });

  test('non-Amu URLs are rejected before network access', () async {
    await expectLater(
      client.postChatCompletion(
        baseUrl: 'https://example.invalid/v1',
        apiKey: '',
        body: const {},
        cancelToken: CancelToken(),
      ),
      throwsArgumentError,
    );
    expect(loads, 0);
  });
}
