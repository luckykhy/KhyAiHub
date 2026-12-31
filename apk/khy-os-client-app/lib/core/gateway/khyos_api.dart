// khy-canary: Khy-20261101-074-5VWTWB50
import 'dart:async';
import 'dart:convert';
import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../../data/models/models.dart';
import '../family_vault/profile/family_vault_runtime.dart';
import '../family_vault/sync/family_vault_sync_client.dart';
import 'endpoint_memory.dart';

/// 远程流式对话期间后端明确报的错（SSE `type=error`）。
///
/// 与网络异常分开：后者是"没连上"，前者是"连上了、但这次失败了，原话在
/// [message] 里"。界面对两者的下一步不同，吞成同一种就分不出来了。
class KhyOsStreamException implements Exception {
  final String message;

  const KhyOsStreamException(this.message);

  @override
  String toString() => 'KhyOsStreamException: $message';
}

/// 后端 `/api/ai/chat/stream` 的 SSE 事件类型全集。
///
/// 真源在 `core/runtime/node/backend/src/routes/ai.js` 的 sendEvent 调用处。这里抄
/// 一份，是为了让 Dart 侧不再拿字符串字面量散着比对——`'thinking_content'`
/// 拼错一个字母的后果是思维链静默丢失，而那种丢失在界面上与"模型没思考"
/// 一模一样，没有一方会报错。
class KhyOsStreamEvent {
  static const String start = 'start';
  static const String status = 'status';
  static const String heartbeat = 'heartbeat';
  static const String controlRequest = 'control_request';
  static const String chunk = 'chunk';

  /// 思维链增量。后端在 routes/ai.js 的 onChunk 里把网关的 `{type:'thinking'}`
  /// 转成这个类型下发，正文在 `text` 字段。
  static const String thinking = 'thinking_content';
  static const String done = 'done';
  static const String error = 'error';

  /// 这个事件是不是思维链 delta。
  static bool isReasoning(Map<String, dynamic> event) =>
      event['type'] == thinking;

  /// 取思维链正文；不是思维链事件返回 null。
  ///
  /// 认 `text`（后端与 Web 前端都用这个键），另外两个键名是防御：同一条链路上
  /// 的其它转发层 historically 换过叫法，认不出来时返回 null 而不是空串——
  /// 空串会被上层理解成"有思维链但内容为空"，于是渲染出一个空块。
  static String? reasoningOf(Map<String, dynamic> event) {
    if (!isReasoning(event)) return null;
    for (final key in const ['text', 'reasoning', 'content']) {
      final value = event[key];
      if (value is String && value.isNotEmpty) return value;
    }
    return null;
  }

  /// 一个事件对「正文」和「思维链」各自的增量贡献。
  ///
  /// 两者永远分开：它们在 UI 上是两个区块，混过一次就再也分不开，而且混进
  /// 正文的思维链会随对话历史上传，等于把"怎么想的"固化成"说过什么"。
  static KhyOsEventDelta deltaOf(Map<String, dynamic> event) {
    switch (event['type']) {
      case chunk:
        return KhyOsEventDelta(content: _text(event['content']));
      case thinking:
        // 走 reasoningOf 而不是直接读 'text'：两个函数认的键名必须同一套，
        // 否则「reasoningOf 认得出来、折叠时读不到」的事件会被静默丢掉——
        // 而那正是这段代码要防的那种无声失败。
        return KhyOsEventDelta(reasoning: reasoningOf(event) ?? '');
      default:
        // start / status / heartbeat / control_request / done / error：
        // 都不携带正文或思维链增量。
        return const KhyOsEventDelta();
    }
  }

  static String _text(Object? value) => value == null ? '' : value.toString();
}

/// 一个 SSE 事件的增量贡献。两个字段默认空串，相加即"无贡献"。
class KhyOsEventDelta {
  final String content;
  final String reasoning;

  const KhyOsEventDelta({this.content = '', this.reasoning = ''});
}

/// khy-os 后端连接配置
class KhyOsConnection {
  final String apiBaseUrl;
  final String? accessToken;
  final String? refreshToken;
  final Map<String, dynamic>? user;
  final String deviceId;

  const KhyOsConnection({
    required this.apiBaseUrl,
    this.accessToken,
    this.refreshToken,
    this.user,
    this.deviceId = '',
  });

  bool get isConnected => apiBaseUrl.isNotEmpty;
  bool get isAuthenticated => accessToken?.isNotEmpty == true;

  Map<String, dynamic> toJson() => {
        'apiBaseUrl': apiBaseUrl,
        'accessToken': accessToken,
        'refreshToken': refreshToken,
        'user': user,
        'deviceId': deviceId,
      };

  factory KhyOsConnection.fromJson(Map<String, dynamic> json) => KhyOsConnection(
        apiBaseUrl: json['apiBaseUrl'] ?? '',
        accessToken: json['accessToken'],
        refreshToken: json['refreshToken'],
        user: json['user'],
        deviceId: json['deviceId']?.toString() ?? '',
      );

  KhyOsConnection copyWith({
    String? apiBaseUrl,
    String? accessToken,
    String? refreshToken,
    Map<String, dynamic>? user,
    String? deviceId,
  }) =>
      KhyOsConnection(
        apiBaseUrl: apiBaseUrl ?? this.apiBaseUrl,
        accessToken: accessToken ?? this.accessToken,
        refreshToken: refreshToken ?? this.refreshToken,
        user: user ?? this.user,
        deviceId: deviceId ?? this.deviceId,
      );
}

/// khy-os 后端 API 服务
class KhyOsApi {
  static const _storage = FlutterSecureStorage();
  static const _keyConnection = 'khyos_connection';
  static const _keyEndpoints = 'khyos_endpoints';

  KhyOsConnection? _connection;
  final _connectionController = StreamController<KhyOsConnection?>.broadcast();

  Stream<KhyOsConnection?> get connectionStream => _connectionController.stream;
  KhyOsConnection? get connection => _connection;
  bool get isConnected => _connection?.isConnected == true;
  bool get isAuthenticated => _connection?.isAuthenticated == true;

  /// 加载保存的连接配置
  Future<KhyOsConnection?> loadConnection() async {
    final raw = await _storage.read(key: _keyConnection);
    if (raw == null) {
      _connection = null;
      await _configureFamilyRemote(null);
      return null;
    }
    try {
      _connection = KhyOsConnection.fromJson(jsonDecode(raw));
      _connectionController.add(_connection);
      await _configureFamilyRemote(_connection);
      return _connection;
    } catch (_) {
      _connection = null;
      await _configureFamilyRemote(null);
      return null;
    }
  }

  /// 保存连接配置
  Future<void> saveConnection(KhyOsConnection conn) async {
    _connection = conn;
    await _storage.write(key: _keyConnection, value: jsonEncode(conn.toJson()));
    _connectionController.add(_connection);
    await _configureFamilyRemote(conn);
  }

  Future<void> _configureFamilyRemote(KhyOsConnection? conn) async {
    try {
      await const MethodChannel('com.khyos.khy_os_client/device').invokeMethod(
        'configureImageGen',
        {
          'baseUrl': conn?.apiBaseUrl ?? '',
          'token': conn?.accessToken ?? '',
        },
      );
    } catch (_) {}
    await FamilyVaultRuntime.instance.initialize();
    if (conn != null && conn.deviceId.isNotEmpty) {
      final client = FamilyVaultSyncClient(
        baseUrl: conn.apiBaseUrl,
        token: conn.accessToken ?? '',
        deviceId: FamilyVaultRuntime.instance.store.deviceId,
      );
      FamilyVaultRuntime.instance.configureRemote(
        client: client,
        gate: RemoteVaultGate(
          probe: HttpRemoteVaultStatusProbe(client),
          isTrustedDevice: (deviceId) => deviceId == conn.deviceId,
        ),
      );
    } else {
      FamilyVaultRuntime.instance.configureRemote(client: null, gate: null);
    }
  }

  /// 清除连接配置
  Future<void> clearConnection() async {
    _connection = null;
    await _storage.delete(key: _keyConnection);
    _connectionController.add(null);
    await _configureFamilyRemote(null);
  }

  /// 验证并保存后端地址
  Future<void> verifyAndSave(String apiBaseUrl, {String? deviceId}) async {
    final dio = Dio(BaseOptions(
      connectTimeout: const Duration(seconds: 15),
      receiveTimeout: const Duration(seconds: 15),
    ));

    // 验证后端是否可达
    final response = await dio.get('$apiBaseUrl/api/health');
    if (response.statusCode != 200) {
      throw Exception('后端不可达 (HTTP ${response.statusCode})');
    }

    await saveConnection(KhyOsConnection(apiBaseUrl: apiBaseUrl, deviceId: deviceId ?? ''));
    await rememberEndpoint(apiBaseUrl);
  }

  /// 记住多个连通过的地址（最近成功的在前）。
  ///
  /// PC 的局域网 IP 会变（换网段就换），只记一个地址的话，IP 一变自动连接就
  /// 失效、用户得手输——「装好即连」正是要消灭这个动作。
  Future<List<String>> loadRememberedEndpoints() async {
    try {
      final raw = await _storage.read(key: _keyEndpoints);
      return EndpointMemory.ordered(EndpointMemory.parse(raw));
    } catch (_) {
      return const [];
    }
  }

  /// 把一次连通过的地址并进记忆。
  Future<void> rememberEndpoint(String apiBaseUrl) async {
    final merged = EndpointMemory.merge(await loadRememberedEndpoints(), apiBaseUrl);
    try {
      await _storage.write(key: _keyEndpoints, value: EndpointMemory.serialize(merged));
    } catch (_) {
      // 记不住不影响这次连接——只是下次要手输。
    }
  }

  /// 快速探一个地址通不通（短超时）。
  ///
  /// 给「依次试记住的地址」用：死地址用 15 秒的 connectTimeout 去等，一轮下来
  /// 要等一分多钟，用户看着像卡住了。探活用 3 秒，探中了再走正式校验。
  Future<bool> probeEndpoint(String apiBaseUrl,
      {Duration timeout = const Duration(seconds: 3)}) async {
    final dio = Dio(BaseOptions(
      connectTimeout: timeout,
      receiveTimeout: timeout,
    ));
    try {
      final response = await dio.get('$apiBaseUrl/api/health');
      return response.statusCode == 200;
    } catch (_) {
      return false;
    }
  }

  /// 登录
  Future<Map<String, dynamic>> login(String username, String password) async {
    if (_connection == null) throw Exception('请先配置后端地址');

    final response = await apiFetch(
      '/api/auth/login',
      method: 'POST',
      data: <String, dynamic>{'username': username, 'password': password},
      auth: false,
    );

    final data = _authData(response.data);
    final conn = _connection!.copyWith(
      accessToken: (data['accessToken'] ?? data['token']) as String?,
      refreshToken: data['refreshToken'] as String?,
      user: data['user'] is Map
          ? Map<String, dynamic>.from(data['user'] as Map)
          : null,
      deviceId: data['deviceId']?.toString() ??
          (data['user'] is Map ? data['user']['deviceId']?.toString() : null) ??
          _connection!.deviceId,
    );
    await saveConnection(conn);

    return data;
  }

  /// 刷新 Token
  Future<void> refreshSession() async {
    if (_connection?.refreshToken == null) throw Exception('无刷新令牌');

    final response = await apiFetch(
      '/api/auth/refresh',
      method: 'POST',
      data: {'refreshToken': _connection!.refreshToken},
      auth: false,
    );

    final data = _authData(response.data);
    final conn = _connection!.copyWith(
      accessToken: (data['accessToken'] ?? data['token']) as String?,
      refreshToken:
          (data['refreshToken'] as String?) ?? _connection!.refreshToken,
    );
    await saveConnection(conn);
  }

  /// 后端统一响应是 `{success, data:{...}}`（`apiResponse.success`），旧版本
  /// 直接回扁平对象；两种都认。取不到就抛——把 null 静默存进连接，
  /// 之后的每个请求都会以 401 的形式失败，离真正的原因已经很远。
  static Map<String, dynamic> _authData(Object? raw) {
    final body =
        raw is Map ? Map<String, dynamic>.from(raw) : <String, dynamic>{};
    if (body['success'] == false) {
      throw Exception(
          (body['message'] ?? body['error'] ?? '登录失败').toString());
    }
    final inner = body['data'];
    final data = inner is Map ? Map<String, dynamic>.from(inner) : body;
    if (data['accessToken'] == null && data['token'] == null) {
      throw Exception('登录成功但后端未返回访问令牌：请升级 khy-os 后端后重试');
    }
    return data;
  }

  /// 登出
  Future<void> logout() async {
    if (_connection?.accessToken != null) {
      try {
        final dio = Dio();
        await dio.post(
          '${_connection!.apiBaseUrl}/api/auth/logout',
          options: Options(
            headers: {'Authorization': 'Bearer ${_connection!.accessToken}'},
          ),
        );
      } catch (_) {}
    }
    await clearConnection();
  }

  /// 获取可用模型列表
  Future<List<Map<String, dynamic>>> fetchModels() async {
    if (_connection == null) return [];

    final dio = Dio(BaseOptions(
      connectTimeout: const Duration(seconds: 15),
      headers: {'Authorization': 'Bearer ${_connection!.accessToken}'},
    ));

    final response = await dio.get('${_connection!.apiBaseUrl}/api/ai/models');
    if (response.data is List) {
      return List<Map<String, dynamic>>.from(response.data);
    }
    return [];
  }

  static Map<String, dynamic> chatRequestBody({
    required String question,
    required List<Map<String, String>> history,
    String? sessionId,
    String? profileId,
  }) => {
        'question': question,
        'conversationHistory': history,
        if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
        if (profileId != null && profileId.isNotEmpty) 'profileId': profileId,
      };

  /// SSE 流式聊天。
  ///
  /// 原样吐出后端事件，`type` 全集见 [KhyOsStreamEvent]。其中
  /// [KhyOsStreamEvent.thinking] 是思维链增量，调用方要自己按独立字段累加——
  /// 想要已经累加好的消息，用 [streamChatMessage]。
  /// [sessionId] 是本机对话 id。带上它，后端才会把这个回合写进 `.khy/sessions`，
  /// 于是电脑端/终端能在同一份会话里看到它；不带则整轮只存在于本机存储。
  /// 中途插话（steer）：回合进行中把纠偏文本注入当前回合，loop 在下一个模型
  /// 调用边界消费；模型调用进行中时后端 preempt 当前调用以缩短延迟。与桌面
  /// host 同语义；无 active turn → no_active_turn，空文本 → empty，安全拦截 → blocked。
  /// [sessionId] 用于反查活跃回合（后端 start 事件回显的那个 id）。
  Future<Map<String, dynamic>> steer({
    required String text,
    String? sessionId,
  }) async {
    if (_connection == null) throw Exception('未连接到 khy-os 后端');
    final dio = Dio(BaseOptions(
      connectTimeout: const Duration(seconds: 10),
      receiveTimeout: const Duration(seconds: 10),
      headers: {
        'Authorization': 'Bearer ${_connection!.accessToken}',
        'Content-Type': 'application/json',
      },
    ));
    try {
      final response = await dio.post(
        '${_connection!.apiBaseUrl}/api/ai/chat/steer',
        data: {'text': text, ...(sessionId != null && sessionId.isNotEmpty ? {'sessionId': sessionId} : {})},
      );
      return response.data is Map<String, dynamic>
          ? Map<String, dynamic>.from(response.data as Map)
          : {'success': false, 'code': 'bad_response', 'message': '后端响应异常'};
    } on DioException catch (e) {
      final code = e.response?.statusCode == 409
          ? 'no_active_turn'
          : e.response?.statusCode == 400
              ? (e.response?.data is Map ? (e.response?.data as Map)['code']?.toString() ?? '' : '')
              : 'network_error';
      return {'success': false, 'code': code, 'message': e.message ?? '插话发送失败'};
    }
  }

  /// 只放文件名安全字符——后端按 `^[a-zA-Z0-9_-]{1,64}$` 校验，其余一律不落盘。
  Stream<Map<String, dynamic>> streamChat({
    required String question,
    required List<Map<String, String>> history,
    String? sessionId,
    String? profileId,
  }) async* {
    if (_connection == null) throw Exception('未连接到 khy-os 后端');

    final dio = Dio(BaseOptions(
      connectTimeout: const Duration(seconds: 30),
      receiveTimeout: const Duration(minutes: 5),
      headers: {
        'Authorization': 'Bearer ${_connection!.accessToken}',
        'Content-Type': 'application/json',
      },
      responseType: ResponseType.stream,
    ));

    final response = await dio.post(
      '${_connection!.apiBaseUrl}/api/ai/chat/stream',
      data: chatRequestBody(
        question: question,
        history: history,
        sessionId: sessionId,
        profileId: profileId,
      ),
    );

    if (response.statusCode != 200) {
      throw Exception('流式连接失败 (HTTP ${response.statusCode})');
    }

    await for (final chunk in response.data.stream) {
      final text = utf8.decode(chunk);
      final lines = text.split('\n');
      for (final line in lines) {
        if (line.startsWith('data:')) {
          final raw = line.substring(5).trim();
          if (raw.isEmpty || raw == '[DONE]') continue;
          try {
            final event = jsonDecode(raw);
            if (event is Map) {
              // 思维链事件额外挂一个 reasoning 键（后端发的是 text）：上层按
              // reasoning 读更直白，也不必每个调用方都记得这个别名。其余事件
              // 一个字节都不动。
              final reasoning = KhyOsStreamEvent.reasoningOf(
                  Map<String, dynamic>.from(event));
              if (reasoning != null) event['reasoning'] = reasoning;
            }
            yield event as Map<String, dynamic>;
          } catch (_) {
            yield {'type': 'chunk', 'content': raw};
          }
        }
      }
    }
  }

  /// 把 SSE 事件流折叠成一条**正在生长**的 assistant 消息。
  ///
  /// 与 `AIGateway.streamChatMessage` 同一语义：每次 emit 都是到目前为止的
  /// 完整快照，content 与 reasoning 各自累计。差别只有一处——`done` 事件带的
  /// 是**完整正文**而不是增量，所以这里按覆盖处理（后端在 dedup 命中时只发一个
  /// chunk，而那一个也是全文；按增量累加同样正确）。
  ///
  /// 静态、且不吃 [KhyOsConnection]，是为了能脱离设备单测：事件流的形状才是
  /// 容易错的那一半，而连接/鉴权错了会立刻抛，藏不住。
  static Stream<ChatMessage> foldEventStream(
    Stream<Map<String, dynamic>> events,
    ChatMessage seed,
  ) async* {
    var content = '';
    var reasoning = '';
    await for (final event in events) {
      switch (event['type']) {
        case KhyOsStreamEvent.done:
          // 覆盖而非追加：done.content 是整条回复。追加一遍会把全文写两遍。
          final full = event['content'];
          if (full != null) content = full.toString();
          break;
        case KhyOsStreamEvent.error:
          // 不吞。后端明确说这次失败了还继续 yield 的话，界面会停在一个
          // "已完成"的假象上：转圈停了，内容停在半句。
          throw KhyOsStreamException(
              (event['message'] ?? '远程请求失败').toString());
        default:
          final delta = KhyOsStreamEvent.deltaOf(event);
          content += delta.content;
          reasoning += delta.reasoning;
      }
      yield seed.copyWith(
        content: content,
        // 空串折算成 null：UI 判的是「有没有思维链」，空串会让它渲染一个空块。
        reasoning: reasoning.isEmpty ? null : reasoning,
      );
    }
  }

  /// 远程流式对话 → 一条正在生长的 assistant 消息。
  ///
  /// 思维链在这里第一次变成 [ChatMessage.reasoning]：后端从 routes/ai.js 的
  /// onChunk 起就一直在发 `thinking_content`，此前 Dart 侧只消费
  /// chunk/done/error 三种，它落在无形。
  Stream<ChatMessage> streamChatMessage({
    required String question,
    required List<Map<String, String>> history,
    required ChatMessage seed,
    String? profileId,
  }) =>
      foldEventStream(streamChat(question: question, history: history, profileId: profileId), seed);

  /// 通用 API 请求
  Future<Response> apiFetch(String path, {
    String method = 'GET',
    Map<String, dynamic>? data,
    bool auth = true,
  }) async {
    if (_connection == null) throw Exception('未连接到 khy-os 后端');

    final headers = <String, String>{};
    if (auth && _connection!.accessToken != null) {
      headers['Authorization'] = 'Bearer ${_connection!.accessToken}';
    }

    final dio = Dio(BaseOptions(
      baseUrl: '${_connection!.apiBaseUrl}/',
      headers: headers,
    ));

    return dio.request(
      path,
      data: data,
      options: Options(method: method, contentType: 'application/json'),
    );
  }

  /// 上报工具执行日志到 khy-os 后端
  Future<void> reportExecution(Map<String, dynamic> log) async {
    if (!isConnected) return;
    try {
      await apiFetch('/api/mobile/execution-log',
          method: 'POST', data: log);
    } catch (_) {
      // 上报失败不影响本地执行
    }
  }

  void dispose() {
    _connectionController.close();
  }
}
