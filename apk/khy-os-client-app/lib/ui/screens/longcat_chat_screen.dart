// khy-canary: Khy-20261101-115-RFQ96Z25
import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:dio/dio.dart';
import '../../core/config/app_config.dart';
import '../../core/gateway/khyos_api.dart';
import '../../core/family_vault/crypto/family_vault_crypto.dart';
import '../../core/family_vault/profile/family_vault_runtime.dart';
import '../../core/family_vault/sync/family_vault_sync_client.dart';
import '../../core/network/dns_resolver.dart';
import '../../core/network/network_autofix.dart';
import '../../core/network/smart_dns.dart';
import '../../core/services/app_logger.dart';
import '../../data/models/models.dart' hide Conversation;
import '../screens/settings_screen.dart';
import '../screens/log_viewer_screen.dart';
import '../screens/network_diagnostic_screen.dart';
import '../../core/agent/tool_verdict.dart';
import '../../core/tools/tool_engine.dart';
import '../../core/tools/builtin_tools.dart';
import '../../core/authz/dialog_approval_channel.dart';
import '../../core/authz/tool_approval_dialog.dart';
import '../../core/wechat/wechat_approval_bridge.dart' show ApprovalGatedToolEngine;
import '../../core/tools/skills.dart';
import '../../core/services/conversation_db.dart';
import '../../core/services/conversation_message_id.dart';
import '../widgets/thinking_block.dart';

enum AppMode { remote, standalone }

class KhyOsChatScreen extends ConsumerStatefulWidget {
  final KhyOsApi? api;
  const KhyOsChatScreen({super.key, this.api});
  @override
  ConsumerState<KhyOsChatScreen> createState() => _KhyOsChatScreenState();
}

class _KhyOsChatScreenState extends ConsumerState<KhyOsChatScreen>
    with SingleTickerProviderStateMixin {
  final _input = TextEditingController();
  final _scroll = ScrollController();
  final List<ChatMessage> _msgs = [];
  bool _busy = false;

  /// 本轮请求的发起时刻。状态行用「等待 <模型> 返回首个 token（已 Ns）」，
  /// 时长就在这里量；没有它只能写「思考中」，既不说等谁也不说等了多久。
  DateTime? _busyStartedAt;

  /// 思维链正文，按消息 id 存。与 ChatScreenNew 同源同构：那一屏是局部重建
  /// （notifier），本屏整屏 setState 就够，所以只留这一份存档。
  ///
  /// 本文件在 lib/ 内已无任何引用（死代码，见 tool_protocol.dart 的模型名匹配
  /// 是唯一提到 longcat 的地方）。仍接线，是为了两屏不漂移：哪一天它被重新挂上
  /// 路由，思维链不会因为是"旧屏"而 silently 缺席。
  final Map<String, String> _reasoningById = {};
  AppConfigData? _cfg;
  FamilyStandaloneCredential? _familyCredential;
  String _familyProfileId = '';
  KhyOsApi? _api;
  AppMode _mode = AppMode.standalone;
  String? _connStatus;
  late AnimationController _anim;
  final _logger = AppLogger();
  final _autoFix = NetworkAutoFix();
  final _smartDns = SmartDns();
  late final ToolEngine _toolEngine;

  // Session management
  String _currentConvId = 'default';
  String _currentTitle = '新对话';
  List<ConversationSummary> _conversations = [];
  final GlobalKey<ScaffoldState> _scaffoldKey = GlobalKey<ScaffoldState>();

  @override
  void initState() {
    super.initState();
    _anim = AnimationController(duration: const Duration(seconds: 2), vsync: this)..repeat(reverse: true);
    _input.addListener(() => setState(() {}));
    _api = widget.api;
    if (_api != null && _api!.isConnected) _mode = AppMode.remote;
    _logger.i(LogCategory.system, '应用启动', details: {'mode': _mode.name});
    _loadConfig();
    // Initialize tool engine with built-in tools
    _toolEngine = ApprovalGatedToolEngine(
      approval: DialogApprovalChannel(confirm: _confirmTool),
    );
    _toolEngine.registerAll(createBuiltinTools());
    gateDangerousTools(_toolEngine);
    // Load conversations
    _loadConversations();
  }

  /// 带门引擎的授权回调：longcat 屏此前两处 execute 均无确认面。补上
  /// fail-closed 弹框——取消即拒绝，沉默不等于同意。
  Future<bool> _confirmTool({
    required String toolName,
    required Map<String, dynamic> params,
    String? reasoning,
  }) {
    if (!mounted) return Future.value(false);
    return showToolApprovalDialog(context, toolName: toolName, params: params);
  }

  @override
  void dispose() {
    _input.dispose();
    _scroll.dispose();
    _anim.dispose();
    super.dispose();
  }

  Future<void> _loadConfig() async {
    final c = await AppConfig.load();
    if (mounted) setState(() => _cfg = c);
    _logger.i(LogCategory.config, '配置加载完成', details: {'base_url': c.baseUrl, 'model': c.model});
    if (_mode == AppMode.standalone && c.isConfigured) _testConn();
  }

  // ==================== Session Management ====================

  Future<void> _loadConversations() async {
    final list = await ConversationDB.listAll();
    if (mounted) setState(() => _conversations = list);
  }

  Future<void> _saveCurrentConversation() async {
    if (_msgs.isEmpty) return;
    final conv = Conversation(
      id: _currentConvId,
      title: _currentTitle,
      messages: _msgs.map((m) => ChatMsg(
        role: m.role == MessageRole.user ? 'user' : 'assistant',
        content: m.content,
        timestamp: m.timestamp,
        id: m.id,
      )).toList(),
    );
    await ConversationDB.save(conv);
    await _loadConversations();
  }

  void _newConversation() {
    setState(() {
      _msgs.clear();
      _currentConvId = 'conv_${DateTime.now().millisecondsSinceEpoch}';
      _currentTitle = '新对话';
    });
    Navigator.pop(context); // close drawer
  }

  Future<void> _loadConversation(String id) async {
    final conv = await ConversationDB.load(id);
    if (conv == null) return;
    setState(() {
      _msgs.clear();
      _currentConvId = conv.id;
      _currentTitle = conv.title;
      for (var index = 0; index < conv.messages.length; index++) {
        final msg = conv.messages[index];
        _msgs.add(ChatMessage(
          id: conversationMessageId(
            conversationId: conv.id,
            index: index,
            role: msg.role,
            timestamp: msg.timestamp,
            storedId: msg.id,
          ),
          conversationId: conv.id,
          role: msg.role == 'user' ? MessageRole.user : MessageRole.assistant,
          content: msg.content,
          timestamp: msg.timestamp,
        ));
      }
    });
    Navigator.pop(context); // close drawer
  }

  Future<void> _deleteConversation(String id) async {
    await ConversationDB.delete(id);
    if (_currentConvId == id) {
      _newConversation();
    } else {
      await _loadConversations();
    }
  }

  void _updateTitleFromFirstMessage(String text) {
    if (_currentTitle == '新对话' && text.isNotEmpty) {
      setState(() {
        _currentTitle = text.length > 20 ? text.substring(0, 20) + '...' : text;
      });
    }
  }

  // ==================== Connection Test ====================

  Future<void> _testConn() async {
    if (_cfg == null) return;
    if (mounted) setState(() => _connStatus = 'testing');
    _logger.i(LogCategory.network, '开始测试连接', details: {'base_url': _cfg!.baseUrl});
    try {
      final d = Dio(BaseOptions(connectTimeout: const Duration(seconds: 10), receiveTimeout: const Duration(seconds: 10)));
      await d.get('${_cfg!.baseUrl}/models', options: Options(
        headers: {'Authorization': 'Bearer ${_cfg!.effectiveApiKey}'},
        validateStatus: (s) => s != null && s < 500,
      ));
      if (mounted) setState(() => _connStatus = 'connected');
      _logger.i(LogCategory.network, '连接测试成功');
    } on DioException catch (e) {
      if (!mounted) return;
      _logger.e(LogCategory.network, '连接测试失败', error: e, details: {'error_type': e.type.toString()});
      if (e.type == DioExceptionType.connectionError && e.message?.contains('Failed host lookup') == true) {
        _logger.i(LogCategory.dns, '运营商 DNS 失败，启动自动修复');
        final fixResult = await _autoFix.fix(_cfg!.baseUrl);
        _logger.i(LogCategory.system, '自动修复结果', details: {'method': fixResult.method, 'success': fixResult.success});
        if (fixResult.success && mounted) {
          setState(() => _connStatus = 'connected');
          return;
        }
      }
      String st = 'error';
      if (e.type == DioExceptionType.connectionError) {
        st = e.message?.contains('Failed host lookup') == true ? 'dns_error' : 'network_error';
      } else if (e.type == DioExceptionType.connectionTimeout) {
        st = 'timeout';
      }
      setState(() => _connStatus = st);
    } catch (e) {
      _logger.e(LogCategory.system, '未知连接错误', error: e);
      if (mounted) setState(() => _connStatus = 'error');
    }
  }

  void _scrollToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scroll.hasClients) {
        _scroll.animateTo(_scroll.position.maxScrollExtent, duration: const Duration(milliseconds: 300), curve: Curves.easeOut);
      }
    });
  }

  bool get _canSend => !_busy && _input.text.trim().isNotEmpty;

  Future<void> _sendMessage() async {
    final text = _input.text.trim();
    if (!_canSend || text.isEmpty) return;
    _familyCredential = null;
    _familyProfileId = '';
    final familyRuntime = FamilyVaultRuntime.instance;
    final vault = await familyRuntime.status();
    _familyProfileId = vault.activeProfileId;
    if (_mode == AppMode.remote) {
      if (_api == null || !_api!.isAuthenticated) {
        _showError('未连接', '请先连接到 khy-os 后端');
        return;
      }
      if (_familyProfileId.isNotEmpty) {
        final connection = await _api!.loadConnection();
        final deviceId = connection?.deviceId ?? '';
        if (deviceId.isEmpty) {
          _showError('可信节点未连接', '请重新配对支持家庭保险库的可信节点。');
          return;
        }
        try {
          await familyRuntime.assertRemoteNodeReady(deviceId);
        } on RemoteVaultReadyException catch (error) {
          _showError('远程家庭保险库不可用', error.message);
          return;
        } catch (_) {
          _showError('远程家庭保险库不可用', '可信节点未连接');
          return;
        }
      }
    }
    if (_mode == AppMode.standalone) {
      if (_familyProfileId.isNotEmpty) {
        try {
          _familyCredential = await familyRuntime.resolveStandaloneCredential();
        } on FamilyVaultException catch (error) {
          _showError('家庭保险库不可用', error.message);
          return;
        } catch (_) {
          _showError('家庭保险库不可用', '请先解锁家庭保险库并绑定可用 Key。');
          return;
        }
        if (_familyCredential!.endpoint.isEmpty || _familyCredential!.model.isEmpty) {
          _showError('家庭 Profile 未配置完整', '请设置 Endpoint 与默认模型。');
          return;
        }
      } else if (_cfg == null || !_cfg!.isConfigured) {
        _showError('API 未配置', '请在设置中配置 API Key');
        return;
      }
    }
    _logger.i(LogCategory.ui, '用户发送消息', details: {'text_length': text.length, 'mode': _mode.name});
    _updateTitleFromFirstMessage(text);
    setState(() {
      _msgs.add(ChatMessage(id: DateTime.now().millisecondsSinceEpoch.toString(), conversationId: _currentConvId, role: MessageRole.user, content: text, timestamp: DateTime.now()));
      _busy = true;
      _busyStartedAt = DateTime.now();
    });
    _input.clear();
    _scrollToBottom();
    final aid = 'a_${DateTime.now().millisecondsSinceEpoch}';
    setState(() => _msgs.add(ChatMessage(id: aid, conversationId: _currentConvId, role: MessageRole.assistant, content: '', timestamp: DateTime.now())));
    if (_mode == AppMode.remote) {
      await _sendRemote(text, aid);
    } else {
      await _sendStandalone(text, aid);
    }
    // Save conversation after response
    await _saveCurrentConversation();
  }

  Future<void> _sendRemote(String text, String id) async {
    try {
      final h = _msgs.where((m) => m.content.isNotEmpty && m.id != id).map((m) => {'role': m.role == MessageRole.user ? 'user' : 'assistant', 'content': m.content}).toList();
      await for (final ev in _api!.streamChat(question: text, history: h, profileId: _familyProfileId.isEmpty ? null : _familyProfileId)) {
        final t = ev['type'];
        if (t == 'chunk') { _appendContent(id, (ev['content'] ?? '').toString()); }
        else if (t == 'thinking_content') { _appendReasoning(id, (ev['text'] ?? '').toString()); }
        else if (t == 'done') { final c = ev['content']; if (c != null) _setContent(id, c.toString()); }
        else if (t == 'error') { _setError(id, (ev['message'] ?? 'AI 响应失败').toString()); return; }
      }
    } catch (e) {
      _logger.e(LogCategory.api, '远程请求失败', error: e);
      _setError(id, 'khy-os 连接失败: $e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _sendStandalone(String text, String id) async {
    final startTime = DateTime.now();
    final familyCredential = _familyCredential;
    final requestConfig = familyCredential == null
        ? _cfg!
        : _cfg!.copyWith(baseUrl: familyCredential.endpoint, model: familyCredential.model);
    final requestKey = familyCredential?.secret ?? _cfg!.effectiveApiKey;
    try {
      final h = _msgs.where((m) => m.content.isNotEmpty && m.id != id).map((m) => {'role': m.role == MessageRole.user ? 'user' : 'assistant', 'content': m.content}).toList();
      final basePrompt = requestConfig.systemPrompt.isNotEmpty
          ? requestConfig.systemPrompt
          : '你是 khy-os AI 助手，运行在用户的 Android 手机上。你可以帮用户打开应用、管理剪贴板、计算数学表达式、执行无障碍操作等。使用工具完成用户请求。';
      // Append skills summary for AI awareness
      final skillsSummary = _buildSkillsSummary();
      final sysPrompt = '$basePrompt\n\n$skillsSummary';
      final tools = _toolEngine.toFunctionSchemas();
      final dio = Dio(BaseOptions(connectTimeout: const Duration(seconds: 30), receiveTimeout: const Duration(minutes: 5)));

      // Agent loop: keep calling until no more tool calls
      final messages = <Map<String, dynamic>>[
        {'role': 'system', 'content': sysPrompt},
        ...h,
      ];

      for (var loop = 0; loop < 5; loop++) {
        final requestData = {
          'model': requestConfig.model,
          'messages': messages,
          'temperature': 0.7,
          'max_tokens': 4096,
        };
        if (tools.isNotEmpty) requestData['tools'] = tools;

        final resp = await dio.post('${requestConfig.baseUrl}/chat/completions',
          data: requestData,
          options: Options(
            headers: {'Authorization': 'Bearer $requestKey', 'Content-Type': 'application/json'},
          ),
        );

        final data = resp.data as Map<String, dynamic>;
        final choice = data['choices']?[0];
        final msg = choice?['message'];
        final content = msg?['content'] ?? '';
        final toolCalls = msg?['tool_calls'] as List?;

        // 本地（非流式）分支的思维链来源：reasoning_content / reasoning。原来只读
        // content，这一段被静默丢弃——DeepSeek / GLM 这类模型默认就吐。
        final reasoningRaw = msg?['reasoning_content'] ?? msg?['reasoning'];
        if (reasoningRaw != null) _setReasoning(id, reasoningRaw.toString());

        // Update display with text content
        if (content.isNotEmpty) {
          _setContent(id, content);
        }

        // No tool calls → done
        if (toolCalls == null || toolCalls.isEmpty) {
          if (content.isEmpty) _setError(id, '无响应内容');
          final duration = DateTime.now().difference(startTime).inMilliseconds;
          _logger.api(provider: requestConfig.baseUrl, model: requestConfig.model, action: 'chat', success: true, durationMs: duration, tokensOut: content.length);
          return;
        }

        // Add assistant message with tool calls to history
        messages.add({
          'role': 'assistant',
          'content': content,
          'tool_calls': toolCalls,
        });

        // Show tool execution status
        if (content.isEmpty) _setContent(id, '正在执行工具...');

        // Execute each tool call
        for (final tc in toolCalls) {
          final fn = tc['function'] ?? {};
          final toolName = fn['name'] ?? '';
          final argsStr = fn['arguments'] ?? '{}';
          Map<String, dynamic> args;
          try { args = jsonDecode(argsStr) as Map<String, dynamic>; } catch (_) { args = {}; }

          _logger.i(LogCategory.system, '执行工具: $toolName', details: {'args': args});

          // Show tool execution in UI
          final toolLabel = _getToolLabel(toolName, args);
          _setContent(id, '$content\n\n执行中：$toolLabel');

          final result = await _toolEngine.execute(toolName, args);

          // Show result
          final verdict = ToolVerdictFactory.of(toolName, result);
          _setContent(id, '$content\n\n${verdict.userLabel} $toolLabel: ${result.output}');

          // Add tool result to messages — 同一条核对收口，见 tool_verdict.dart。
          messages.add(ToolVerdictFactory.toolMessage(
            tool: toolName,
            result: result,
            useTextProtocol: false,
            callId: tc['id']?.toString() ?? '',
          ));
        }
      }

      // Max loops reached
      final duration = DateTime.now().difference(startTime).inMilliseconds;
      _logger.api(provider: requestConfig.baseUrl, model: requestConfig.model, action: 'chat', success: true, durationMs: duration);
    } on DioException catch (e) {
      if (e.type == DioExceptionType.connectionError && e.message?.contains('Failed host lookup') == true && familyCredential == null) {
        _logger.i(LogCategory.dns, 'DNS 失败，尝试 IP 直连');
        await _sendWithIpDirect(text, id, startTime);
        return;
      }
      if (familyCredential != null) {
        _setError(id, '家庭 Key 请求失败，请检查网络或节点状态');
      } else {
        _handleDioErr(e, id);
      }
    } catch (e) {
      if (familyCredential == null) _logger.e(LogCategory.api, '独立模式请求失败', error: e);
      _setError(id, familyCredential == null ? '错误: $e' : '家庭 Key 请求失败');
    } finally {
      _familyCredential = null;
      if (mounted) setState(() => _busy = false);
    }
  }

  String _getToolLabel(String toolName, Map<String, dynamic> args) {
    switch (toolName) {
      case 'open_app': return '打开应用: ${args['query'] ?? ''}';
      case 'open_url': return '打开网址: ${args['url'] ?? ''}';
      case 'search_apps': return '搜索应用: ${args['query'] ?? ''}';
      case 'read_clipboard': return '读取剪贴板';
      case 'write_clipboard': return '写入剪贴板';
      case 'calculator': return '计算: ${args['expression'] ?? ''}';
      case 'device_info': return '获取设备信息';
      case 'execute_skill': return '执行技能: ${args['skill_name'] ?? ''}';
      case 'a11y_tap': return '无障碍点击: (${args['x'] ?? 0}, ${args['y'] ?? 0})';
      case 'a11y_find_and_click': return '查找并点击: ${args['query'] ?? ''}';
      case 'a11y_dump_ui': return '获取屏幕UI树';
      case 'a11y_list_clickable': return '列出可点击元素';
      case 'a11y_type_text': return '输入文字: ${args['text'] ?? ''}';
      case 'a11y_global_action': return '全局操作: ${args['action'] ?? ''}';
      case 'capture_screen': return '截屏';
      case 'exec_shell': return '执行命令: ${args['command'] ?? ''}';
      default: return '执行: $toolName';
    }
  }

  String _buildSkillsSummary() {
    final delegationSkills = builtinSkills.where((s) => s.type == SkillType.delegation).toList();
    final utilitySkills = builtinSkills.where((s) => s.type == SkillType.prompt).toList();

    final buf = StringBuffer('## 可用技能\n');
    buf.write('你可以通过 execute_skill 工具快速执行以下预定义技能：\n\n');
    buf.write('### 应用启动类\n');
    for (final s in delegationSkills) {
      buf.write('- ${s.name}: ${s.description}\n');
    }
    buf.write('\n### 工具类\n');
    for (final s in utilitySkills) {
      buf.write('- ${s.name}: ${s.description}\n');
    }
    buf.write('\n### 使用方式\n');
    buf.write('当用户请求匹配某个技能时，直接调用 execute_skill 工具，传入 skill_name 参数。\n');
    buf.write('如果用户请求不匹配任何技能，使用 open_app/open_url/a11y_tap 等工具完成。\n');
    return buf.toString();
  }

  Future<void> _sendWithIpDirect(String text, String id, DateTime startTime) async {
    if (_familyCredential != null) {
      _setError(id, '家庭 Key 不允许通过 IP 直连降级发送，请检查 DNS 后重试');
      return;
    }
    final requestConfig = _cfg!;
    final requestKey = _cfg!.effectiveApiKey;
    try {
      final hostname = extractHostname(_cfg!.baseUrl);
      final ip = await _smartDns.resolveBest(hostname);
      if (ip == null) {
        _setError(id, '无法获取服务器 IP，请检查网络');
        return;
      }
      _logger.i(LogCategory.dns, '使用 IP 直连: $ip');

      final h = _msgs.where((m) => m.content.isNotEmpty && m.id != id).map((m) => {'role': m.role == MessageRole.user ? 'user' : 'assistant', 'content': m.content}).toList();
      final basePrompt = requestConfig.systemPrompt.isNotEmpty
          ? requestConfig.systemPrompt
          : '你是 khy-os AI 助手，运行在用户的 Android 手机上。你可以帮用户打开应用、管理剪贴板、计算数学表达式、执行无障碍操作等。使用工具完成用户请求。';
      final skillsSummary = _buildSkillsSummary();
      final sysPrompt = '$basePrompt\n\n$skillsSummary';
      final tools = _toolEngine.toFunctionSchemas();
      final dio = Dio(BaseOptions(connectTimeout: const Duration(seconds: 30), receiveTimeout: const Duration(minutes: 5)));

      (dio.httpClientAdapter as dynamic).onHttpClientCreate = (client) {
        client.badCertificateCallback = (cert, host, port) => true;
      };

      final messages = <Map<String, dynamic>>[
        {'role': 'system', 'content': sysPrompt},
        ...h,
      ];

      for (var loop = 0; loop < 5; loop++) {
        final requestData = {
          'model': requestConfig.model,
          'messages': messages,
          'temperature': 0.7,
          'max_tokens': 4096,
        };
        if (tools.isNotEmpty) requestData['tools'] = tools;

        final resp = await dio.post('https://$ip/chat/completions',
          data: requestData,
          options: Options(headers: {
            'Authorization': 'Bearer $requestKey',
            'Content-Type': 'application/json',
            'Host': hostname,
          }),
        );

        final data = resp.data as Map<String, dynamic>;
        final choice = data['choices']?[0];
        final msg = choice?['message'];
        final content = msg?['content'] ?? '';
        final toolCalls = msg?['tool_calls'] as List?;

        if (content.isNotEmpty) _setContent(id, content);

        if (toolCalls == null || toolCalls.isEmpty) {
          if (content.isEmpty) _setError(id, '无响应内容');
          final duration = DateTime.now().difference(startTime).inMilliseconds;
          _logger.api(provider: '$ip ($hostname)', model: requestConfig.model, action: 'chat', success: true, durationMs: duration, tokensOut: content.length);
          return;
        }

        messages.add({'role': 'assistant', 'content': content, 'tool_calls': toolCalls});

        if (content.isEmpty) _setContent(id, '正在执行工具...');

        for (final tc in toolCalls) {
          final fn = tc['function'] ?? {};
          final toolName = fn['name'] ?? '';
          final argsStr = fn['arguments'] ?? '{}';
          Map<String, dynamic> args;
          try { args = jsonDecode(argsStr) as Map<String, dynamic>; } catch (_) { args = {}; }

          final toolLabel = _getToolLabel(toolName, args);
          _setContent(id, '$content\n\n执行中：$toolLabel');

          final result = await _toolEngine.execute(toolName, args);
          final verdict = ToolVerdictFactory.of(toolName, result);
          _setContent(id, '$content\n\n${verdict.userLabel} $toolLabel: ${result.output}');

          messages.add(ToolVerdictFactory.toolMessage(
            tool: toolName,
            result: result,
            useTextProtocol: false,
            callId: tc['id']?.toString() ?? '',
          ));
        }
      }
    } catch (e) {
      _logger.e(LogCategory.api, 'IP 直连也失败', error: e);
      _setError(id, '网络连接失败，请检查网络设置');
    }
  }

  void _appendContent(String id, String chunk) { setState(() { final i = _msgs.indexWhere((m) => m.id == id); if (i >= 0) _msgs[i] = _msgs[i].copyWith(content: _msgs[i].content + chunk); }); _scrollToBottom(); }
  void _setContent(String id, String c) { setState(() { final i = _msgs.indexWhere((m) => m.id == id); if (i >= 0) _msgs[i] = _msgs[i].copyWith(content: c); }); _scrollToBottom(); }
  void _setError(String id, String e) { setState(() { final i = _msgs.indexWhere((m) => m.id == id); if (i >= 0) _msgs[i] = _msgs[i].copyWith(content: '错误: $e'); _busy = false; }); }

  /// 思维链增量（远程模式每个 thinking_content chunk）。
  void _appendReasoning(String id, String chunk) {
    if (chunk.isEmpty) return;
    setState(() => _reasoningById[id] = (_reasoningById[id] ?? '') + chunk);
    _scrollToBottom();
  }

  /// 思维链整段替换（本地非流式模式：随整个响应一起回来）。
  void _setReasoning(String id, String text) {
    if (text.trim().isEmpty) return;
    setState(() => _reasoningById[id] = text);
  }

  void _handleDioErr(DioException e, String id) {
    _logger.e(LogCategory.network, 'Dio 请求异常', error: e, details: {'error_type': e.type.toString()});
    String msg;
    switch (e.type) {
      case DioExceptionType.connectionError:
        msg = e.message?.contains('Failed host lookup') == true
            ? 'DNS 解析失败。\n\n无法解析 API 主机名。\n建议：点击网络诊断按钮修复'
            : '网络连接失败，请检查网络设置';
        break;
      case DioExceptionType.connectionTimeout: msg = '连接超时，服务器无响应'; break;
      case DioExceptionType.receiveTimeout: msg = '响应超时，请稍后重试'; break;
      case DioExceptionType.badResponse:
        final s = e.response?.statusCode;
        if (s == 401) msg = '认证失败 (401)：API Key 无效或已过期';
        else if (s == 429) msg = '请求过于频繁 (429)，请稍后重试';
        else msg = '服务器错误 ($s)';
        break;
      default: msg = '连接失败: ${e.message ?? '未知错误'}';
    }
    _setError(id, msg);
  }

  void _showError(String title, String msg) {
    showDialog(context: context, builder: (c) => AlertDialog(
      title: Text(title), content: Text(msg),
      actions: [TextButton(onPressed: () => Navigator.pop(c), child: const Text('确定')), TextButton(onPressed: () { Navigator.pop(c); _openSettings(); }, child: const Text('设置'))],
    ));
  }

  void _showDnsHelp() {
    showModalBottomSheet(context: context, isScrollControlled: true,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      builder: (c) => Padding(padding: const EdgeInsets.all(20), child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [const Icon(Icons.dns, color: Colors.red, size: 28), const SizedBox(width: 12), const Text('DNS 解析失败', style: TextStyle(fontSize: 20, fontWeight: FontWeight.bold))]),
        const SizedBox(height: 16), const Text('无法连接到 API 服务器。可能原因：', style: TextStyle(fontWeight: FontWeight.w600)),
        const SizedBox(height: 8), const Text(' • 未连接 WiFi 或移动数据'), const Text(' • DNS 服务器异常'), const Text(' • 域名被运营商屏蔽'),
        const SizedBox(height: 16), const Text('解决建议：', style: TextStyle(fontWeight: FontWeight.w600)),
        const SizedBox(height: 8), const Text(' 1. 点击顶部网络诊断按钮一键修复'), const Text(' 2. 切换到以下可用节点：'),
        const SizedBox(height: 12),
        _endpointOption('DeepSeek', 'https://api.deepseek.com/v1', c), _endpointOption('智谱 GLM', 'https://open.bigmodel.cn/api/coding/paas/v4', c),
        _endpointOption('阿里通义', 'https://dashscope.aliyuncs.com/compatible-mode/v1', c), _endpointOption('Moonshot', 'https://api.moonshot.cn/v1', c),
        _endpointOption('OpenRouter', 'https://openrouter.ai/api/v1', c), _endpointOption('OpenCode', 'https://opencode.ai/api/v1', c),
        const SizedBox(height: 16),
        Row(mainAxisAlignment: MainAxisAlignment.end, children: [
          TextButton(onPressed: () { Navigator.pop(c); _testConn(); }, child: const Text('重试')),
          const SizedBox(width: 8), TextButton(onPressed: () { Navigator.pop(c); _openSettings(); }, child: const Text('更多设置')),
        ]),
      ])),
    );
  }

  Widget _endpointOption(String name, String url, BuildContext parentContext) {
    return Padding(padding: const EdgeInsets.symmetric(vertical: 4),
      child: InkWell(onTap: () async { await AppConfig.save(baseUrl: url); await _loadConfig(); if (parentContext.mounted) Navigator.pop(parentContext); _testConn(); },
        child: Container(width: double.infinity, padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(color: Theme.of(context).colorScheme.surfaceContainerHighest.withValues(alpha: 0.5), borderRadius: BorderRadius.circular(8)),
          child: Row(children: [Icon(Icons.language, size: 18, color: Theme.of(context).colorScheme.primary), const SizedBox(width: 10), Expanded(child: Text(name, style: const TextStyle(fontSize: 14))), const Icon(Icons.chevron_right, size: 16, color: Colors.grey)]),
        ),
      ),
    );
  }

  Future<void> _openSettings() async { await Navigator.push(context, MaterialPageRoute(builder: (_) => const SettingsScreen())); await _loadConfig(); }

  Widget _buildDrawer(ColorScheme cs) {
    return Drawer(
      child: SafeArea(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            // Header
            Padding(
              padding: const EdgeInsets.all(16),
              child: Row(
                children: [
                  Icon(Icons.android, color: cs.primary, size: 24),
                  const SizedBox(width: 8),
                  Text('khy-os 会话', style: TextStyle(fontSize: 16, fontWeight: FontWeight.bold, color: cs.onSurface)),
                ],
              ),
            ),
            const Divider(height: 1),

            // New conversation button
            ListTile(
              leading: Icon(Icons.add_comment, color: cs.primary),
              title: const Text('新对话'),
              onTap: _newConversation,
            ),
            const Divider(height: 1),

            // Conversation list
            Expanded(
              child: _conversations.isEmpty
                  ? const Center(child: Text('暂无历史会话', style: TextStyle(color: Colors.grey)))
                  : ListView.builder(
                      itemCount: _conversations.length,
                      itemBuilder: (context, index) {
                        final conv = _conversations[index];
                        final isActive = conv.id == _currentConvId;
                        return ListTile(
                          leading: Icon(
                            isActive ? Icons.chat_bubble : Icons.chat_bubble_outline,
                            size: 18,
                            color: isActive ? cs.primary : Colors.grey,
                          ),
                          title: Text(
                            conv.title.isEmpty ? '新对话' : conv.title,
                            style: TextStyle(
                              fontSize: 13,
                              fontWeight: isActive ? FontWeight.bold : FontWeight.normal,
                              color: isActive ? cs.primary : cs.onSurface,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          subtitle: Text(
                            '${conv.messageCount} 条消息',
                            style: TextStyle(fontSize: 11, color: Colors.grey[500]),
                          ),
                          trailing: IconButton(
                            icon: Icon(Icons.delete, size: 16, color: Colors.grey[400]),
                            onPressed: () => _deleteConversation(conv.id),
                          ),
                          onTap: () => _loadConversation(conv.id),
                        );
                      },
                    ),
            ),

            const Divider(height: 1),

            // Footer
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              child: Text(
                '${_conversations.length} 个会话',
                style: TextStyle(fontSize: 11, color: Colors.grey[500]),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Color _statusColor() { switch (_connStatus) { case 'connected': return Colors.green; case 'testing': return Colors.orange; case 'dns_error': return Colors.red; default: return Colors.grey; } }
  String _statusText() { switch (_connStatus) { case 'connected': return '已连接'; case 'testing': return '测试中...'; case 'dns_error': return 'DNS 错误'; case 'network_error': return '网络错误'; case 'timeout': return '超时'; default: return '未测试'; } }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context); final cs = theme.colorScheme;
    return Scaffold(key: _scaffoldKey, backgroundColor: theme.scaffoldBackgroundColor, drawer: _buildDrawer(cs), body: SafeArea(child: Column(children: [
      Container(padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12), decoration: BoxDecoration(color: cs.surface, boxShadow: [BoxShadow(color: Colors.black.withValues(alpha: 0.05), blurRadius: 4, offset: const Offset(0, 2))]),
        child: Row(children: [
          IconButton(icon: const Icon(Icons.menu, size: 22), onPressed: () => _scaffoldKey.currentState?.openDrawer(), tooltip: '会话列表'),
          AnimatedBuilder(animation: _anim, builder: (_, _) => Opacity(opacity: 0.7 + _anim.value * 0.3, child: Icon(Icons.android, color: cs.primary, size: 28))),
          const SizedBox(width: 10),
          Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            const Text('khy-os', style: TextStyle(fontSize: 16, fontWeight: FontWeight.bold)),
            GestureDetector(onTap: _busy ? null : _testConn, child: Row(mainAxisSize: MainAxisSize.min, children: [
              Container(width: 8, height: 8, decoration: BoxDecoration(color: _statusColor(), shape: BoxShape.circle)), const SizedBox(width: 6),
              Text(_statusText(), style: TextStyle(fontSize: 11, color: cs.onSurface.withValues(alpha: 0.6))),
              if (_connStatus != 'testing') ...[const SizedBox(width: 4), Icon(Icons.refresh, size: 12, color: cs.onSurface.withValues(alpha: 0.4))],
            ])),
          ])),
          Container(decoration: BoxDecoration(color: cs.surfaceContainerHighest, borderRadius: BorderRadius.circular(20)), padding: const EdgeInsets.all(2),
            child: Row(mainAxisSize: MainAxisSize.min, children: [_modeBtn('独立', AppMode.standalone, Icons.phone_android), _modeBtn('远程', AppMode.remote, Icons.dns)])),
          const SizedBox(width: 4),
          IconButton(icon: const Icon(Icons.bug_report, size: 20), onPressed: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const LogViewerScreen())), tooltip: '日志'),
          IconButton(icon: const Icon(Icons.network_check, size: 20), onPressed: () => Navigator.push(context, MaterialPageRoute(builder: (_) => const NetworkDiagnosticScreen())), tooltip: '诊断'),
          IconButton(icon: const Icon(Icons.settings, size: 20), onPressed: _openSettings),
        ]),
      ),
      Expanded(child: _msgs.isEmpty ? _welcome(cs) : _msgList(cs)),
      _inputArea(cs),
    ])));
  }

  Widget _modeBtn(String label, AppMode mode, IconData icon) {
    final sel = _mode == mode;
    return GestureDetector(onTap: () => setState(() => _mode = mode),
      child: AnimatedContainer(duration: const Duration(milliseconds: 200), padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        decoration: BoxDecoration(color: sel ? Theme.of(context).colorScheme.primary : Colors.transparent, borderRadius: BorderRadius.circular(18)),
        child: Row(mainAxisSize: MainAxisSize.min, children: [Icon(icon, size: 14, color: sel ? Colors.white : Colors.grey), const SizedBox(width: 4), Text(label, style: TextStyle(fontSize: 12, color: sel ? Colors.white : Colors.grey, fontWeight: sel ? FontWeight.w600 : FontWeight.normal))]),
      ),
    );
  }

  Widget _msgList(ColorScheme cs) { return ListView.builder(controller: _scroll, padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12), itemCount: _msgs.length, itemBuilder: (_, i) => _bubble(_msgs[i], cs)); }

  Widget _welcome(ColorScheme cs) {
    return Center(child: SingleChildScrollView(padding: const EdgeInsets.all(32), child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
      AnimatedBuilder(animation: _anim, builder: (_, _) => Transform.scale(scale: 1.0 + _anim.value * 0.05, child: Icon(Icons.android, size: 72, color: cs.primary.withValues(alpha: 0.8)))),
      const SizedBox(height: 20), const Text('khy-os', style: TextStyle(fontSize: 28, fontWeight: FontWeight.bold)),
      const SizedBox(height: 8), Text(_mode == AppMode.standalone ? '独立模式 - 直连 API' : '远程模式 - khy-os 后端', style: TextStyle(fontSize: 14, color: cs.onSurface.withValues(alpha: 0.6))),
      const SizedBox(height: 32),
      _actionCard(Icons.chat_bubble_outline, '开始聊天', '发送消息开始对话', cs),
      const SizedBox(height: 12), _actionCard(Icons.wifi_find, '测试连接', '测试 API 连通性', cs, _testConn),
      const SizedBox(height: 12), _actionCard(Icons.settings_outlined, '配置', '设置 API Key 和模型', cs, _openSettings),
      if (_connStatus == 'dns_error') ...[const SizedBox(height: 12), _actionCard(Icons.dns, 'DNS 错误', '点击查看解决方案', cs, _showDnsHelp)],
    ])));
  }

  Widget _actionCard(IconData icon, String title, String subtitle, ColorScheme cs, [VoidCallback? onTap]) {
    return GestureDetector(onTap: onTap, child: Container(width: double.infinity, padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(color: cs.surface, borderRadius: BorderRadius.circular(12), border: Border.all(color: cs.outlineVariant.withValues(alpha: 0.3))),
      child: Row(children: [Icon(icon, color: cs.primary, size: 24), const SizedBox(width: 12),
        Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [Text(title, style: TextStyle(fontWeight: FontWeight.w600)), Text(subtitle, style: TextStyle(fontSize: 12, color: cs.onSurface.withValues(alpha: 0.5)))])),
        if (onTap != null) Icon(Icons.chevron_right, color: cs.onSurface.withValues(alpha: 0.3)),
      ]),
    ));
  }

  /// 等待首个 token 的中性文案。模型名来自配置；拿不到时只说「模型」。
  /// 不写「分析中」——首 token 未到可能只是排队/限流，我们并不知道它在想什么。
  String _waitingLabel() {
    final model = (_cfg?.model ?? '').trim();
    final target = model.isEmpty ? '模型' : model;
    final started = _busyStartedAt;
    final secs = started == null ? 0 : DateTime.now().difference(started).inSeconds;
    return '等待 $target 返回首个 token（已 ${secs < 0 ? 0 : secs}s）';
  }

  Widget _bubble(ChatMessage msg, ColorScheme cs) {
    final isUser = msg.role == MessageRole.user;
    // 思维 → 动作 → 答复 的阅读序：块在气泡之上，只对 assistant 生效。
    final reasoning = !isUser ? (_reasoningById[msg.id] ?? '') : '';
    final thinking = reasoning.trim().isNotEmpty
        ? ThinkingBlock(reasoning: reasoning, streaming: _busy)
        : null;
    final bubble = Container(padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      decoration: BoxDecoration(color: isUser ? cs.primary : cs.surface, borderRadius: BorderRadius.circular(16).copyWith(bottomLeft: isUser ? const Radius.circular(16) : const Radius.circular(4), bottomRight: isUser ? const Radius.circular(4) : const Radius.circular(16))),
      child: msg.content.isEmpty && _busy && !isUser
          ? AnimatedBuilder(
              animation: _anim,
              builder: (_, __) => Row(mainAxisSize: MainAxisSize.min, children: [
                SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2, color: cs.primary)),
                const SizedBox(width: 8),
                Text(_waitingLabel(), style: TextStyle(color: cs.onSurface.withValues(alpha: 0.5), fontSize: 13)),
              ]),
            )
          : SelectableText(msg.content, style: TextStyle(color: isUser ? Colors.white : cs.onSurface, fontSize: 14, height: 1.5)));
    // 有思维链时套一层 Column：块在气泡之上。没有时把气泡直接交给 Flexible，
    // 布局与本屏原有逐字节一致。注意 Flexible 只能是 Flex 的直接子节点——所以
    // 包在外面这一层，而不是把气泡本身先包成 Flexible 再塞进 Column（那样
    // mainAxisSize.min 的 Column 会分给它 0 高度）。
    final content = thinking == null
        ? bubble
        : Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [thinking, bubble]);
    return Padding(padding: const EdgeInsets.only(bottom: 12), child: Row(mainAxisAlignment: isUser ? MainAxisAlignment.end : MainAxisAlignment.start, crossAxisAlignment: CrossAxisAlignment.start, children: [
      if (!isUser) ...[Container(width: 32, height: 32, decoration: BoxDecoration(color: cs.primary.withValues(alpha: 0.1), shape: BoxShape.circle), child: Icon(Icons.android, size: 18, color: cs.primary)), const SizedBox(width: 8)],
      Flexible(child: content),
      if (isUser) ...[const SizedBox(width: 8), Container(width: 32, height: 32, decoration: BoxDecoration(color: cs.primary, shape: BoxShape.circle), child: const Icon(Icons.person, size: 18, color: Colors.white))],
    ]));
  }

  Widget _inputArea(ColorScheme cs) {
    return Container(padding: const EdgeInsets.all(12), decoration: BoxDecoration(color: cs.surface, boxShadow: [BoxShadow(color: Colors.black.withValues(alpha: 0.05), blurRadius: 4, offset: const Offset(0, -2))]),
      child: SafeArea(top: false, child: Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
        Expanded(child: Container(constraints: const BoxConstraints(minHeight: 44, maxHeight: 120), decoration: BoxDecoration(color: cs.surfaceContainerHighest.withValues(alpha: 0.5), borderRadius: BorderRadius.circular(22)), padding: const EdgeInsets.symmetric(horizontal: 16),
          child: TextField(controller: _input, maxLines: null, keyboardType: TextInputType.multiline, textInputAction: TextInputAction.send, style: TextStyle(color: cs.onSurface, fontSize: 15),
            decoration: InputDecoration(hintText: '输入消息...', hintStyle: TextStyle(color: cs.onSurface.withValues(alpha: 0.4)), border: InputBorder.none, contentPadding: const EdgeInsets.symmetric(vertical: 12)),
            onSubmitted: (_) { if (_canSend) _sendMessage(); },
          ),
        )),
        const SizedBox(width: 8),
        AnimatedContainer(duration: const Duration(milliseconds: 200), child: IconButton(icon: Icon(_busy ? Icons.stop_circle : Icons.send, color: _canSend ? cs.primary : cs.onSurface.withValues(alpha: 0.3)), onPressed: _canSend ? _sendMessage : null)),
      ])),
    );
  }
}