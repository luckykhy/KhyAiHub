import 'package:flutter/material.dart';
import 'package:dio/dio.dart';
import '../../core/config/app_config.dart';
import '../../core/config/built_in_keys.dart';
import '../../core/config/model_registry.dart';
import '../../core/config/provider_presets.dart';
import '../../core/gateway/khyos_api.dart';
import '../../core/services/app_logger.dart';
import '../../core/services/device_control.dart';
import '../../ui/theme/app_colors.dart';
import '../../ui/theme/design_tokens.dart';
import '../../ui/widgets/aurora.dart';
import 'network_diagnostic_screen.dart';
import 'log_viewer_screen.dart';

/// Redesigned settings screen - grouped sections
class SettingsScreenNew extends StatefulWidget {
  const SettingsScreenNew({super.key});

  @override
  State<SettingsScreenNew> createState() => _SettingsScreenNewState();
}

class _SettingsScreenNewState extends State<SettingsScreenNew>
    with WidgetsBindingObserver {
  AppConfigData? _config;
  late TextEditingController _baseUrl;
  late TextEditingController _apiKey;
  late TextEditingController _model;
  late TextEditingController _sysPrompt;
  final _baseUrlFocus = FocusNode();
  final _apiKeyFocus = FocusNode();
  final _sysPromptFocus = FocusNode();
  bool _showKey = false;
  bool _saving = false;
  String? _testResult;
  final _logger = AppLogger();
  bool _loadingModels = false;
  List<ModelInfo> _availableModels = [];
  BridgeStatus? _bridgeStatus;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _baseUrl = TextEditingController();
    _apiKey = TextEditingController();
    _model = TextEditingController();
    _sysPrompt = TextEditingController();
    // 聚焦光晕要跟焦点态切换，监听器只负责触发重建。
    _baseUrlFocus.addListener(_focusChanged);
    _apiKeyFocus.addListener(_focusChanged);
    _sysPromptFocus.addListener(_focusChanged);
    _load();
    _refreshBridgeStatus();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _baseUrl.dispose();
    _apiKey.dispose();
    _model.dispose();
    _sysPrompt.dispose();
    _baseUrlFocus.dispose();
    _apiKeyFocus.dispose();
    _sysPromptFocus.dispose();
    super.dispose();
  }

  void _focusChanged() {
    if (mounted) setState(() {});
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // 从系统设置页（「所有文件访问」等）回来必须复测：一次性 FutureBuilder
    // 只在 build 时拉一次，授完权回来界面不变、不知是否生效。
    if (state == AppLifecycleState.resumed) {
      _refreshBridgeStatus();
    }
  }

  Future<void> _refreshBridgeStatus() async {
    final st = await DeviceControl.bridgeStatus();
    if (mounted) setState(() => _bridgeStatus = st);
  }

  Future<void> _load() async {
    final c = await AppConfig.load();
    setState(() {
      _config = c;
      _baseUrl.text = c.baseUrl;
      _apiKey.text = c.apiKey;
      _model.text = c.model;
      _sysPrompt.text = c.systemPrompt;
    });
  }

  Future<void> _save() async {
    setState(() => _saving = true);
    try {
      await AppConfig.save(
        baseUrl: _baseUrl.text.trim(),
        apiKey: _apiKey.text.trim(),
        model: _model.text.trim(),
        systemPrompt: _sysPrompt.text.trim(),
      );
      await _load();
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: const Text('配置已保存'),
            backgroundColor: AppPalette.of(context).success,
            duration: const Duration(seconds: 2),
            behavior: SnackBarBehavior.floating,
            shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(AppRadius.medium)),
          ),
        );
      }
    } finally {
      setState(() => _saving = false);
    }
  }

  Future<void> _test() async {
    setState(() => _testResult = null);
    final url = _baseUrl.text.trim();
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      setState(() => _testResult = 'URL 无效：需以 http:// 或 https:// 开头');
      return;
    }
    // Use the effective key (user key or built-in)
    final effectiveKey = _apiKey.text.trim().isNotEmpty
        ? _apiKey.text.trim()
        : BuiltInKeys.getBuiltInKey(url);
    try {
      final d = Dio(BaseOptions(
          connectTimeout: const Duration(seconds: 10),
          receiveTimeout: const Duration(seconds: 10)));
      await d.get('$url/models',
          options: Options(
            headers: {
              'Authorization': 'Bearer $effectiveKey'
            },
            validateStatus: (s) => s != null && s < 500,
          ));
      setState(() => _testResult = '连接成功');
    } on DioException catch (e) {
      final code = e.response?.statusCode;
      final errorCode = code != null
          ? ErrorCode.forHttpStatus(code)
          : (e.type == DioExceptionType.connectionTimeout
              ? ErrorCode.timeout
              : ErrorCode.connection);
      _logger.recordError(
        code: errorCode,
        message: '连接测试失败: $url',
        category: LogCategory.network,
        context: {
          'url': url,
          'type': e.type.name,
          'status': code?.toString() ?? '',
        },
        exception: e,
      );
      setState(() {
        if (code != null) {
          _testResult = 'HTTP $code：${_describeHttpStatus(code)}';
        } else if (e.type == DioExceptionType.connectionTimeout) {
          _testResult = '连接超时：服务器无响应';
        } else if (e.type == DioExceptionType.connectionError) {
          _testResult = '连接失败：请检查网络';
        } else {
          _testResult = '连接失败：${e.message}';
        }
      });
    } catch (e) {
      setState(() => _testResult = '连接失败：$e');
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Scaffold(
      appBar: AppBar(
        title: const Text('设置'),
        leading: IconButton(
            icon: const Icon(Icons.arrow_back),
            onPressed: () => Navigator.pop(context)),
      ),
      body: ListView(
        padding: const EdgeInsets.all(AppSpacing.page),
        children: [
          // ── Section: Provider Presets ──
          const SectionTitle(title: '内置提供商', icon: Icons.router),
          const SizedBox(height: AppSpacing.dense),
          Text(
            // 原来写死「已内置密钥」。仓库消毒后所有内置数组都是空的，这句话
            // 就会和下一行每张卡的「无内置密钥」互相打脸。改成按实际数量说。
            BuiltInKeys.providers.values.where((p) => p.hasKey).isEmpty
                ? '当前构建没有内置密钥：选中提供商后，在下方 API 配置里填写 Key 即可使用'
                : '带绿点的提供商已内置密钥，选中即可用；其余选中后在下方 API 配置里填写 Key',
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          const SizedBox(height: AppSpacing.dense),
          ...BuiltInKeys.providers.entries.map(
            (entry) => _presetTile(entry.key, entry.value, palette),
          ),
          const SizedBox(height: AppSpacing.section),

          // ── Section: API Config ──
          const SectionTitle(title: 'API 配置', icon: Icons.key),
          const SizedBox(height: AppSpacing.dense),
          // Built-in key indicator
          if (_config != null && !_config!.hasUserKey && _config!.hasBuiltInKey)
            Container(
              margin: const EdgeInsets.only(bottom: AppSpacing.dense),
              padding: const EdgeInsets.all(AppSpacing.dense),
              decoration: BoxDecoration(
                color: palette.success.withValues(alpha: 0.08),
                borderRadius: BorderRadius.circular(AppRadius.small),
                border: Border.all(
                    color: palette.success.withValues(alpha: 0.35),
                    width: AppStroke.thin),
              ),
              child: Row(
                children: [
                  Icon(Icons.lock, size: 16, color: palette.success),
                  const SizedBox(width: AppSpacing.dense),
                  Expanded(
                    child: Text(
                      '当前使用内置密钥（${_config!.maskedEffectiveKey}）',
                      style: AppText.secondary.copyWith(color: palette.success),
                    ),
                  ),
                ],
              ),
            ),
          if (_config != null &&
              !_config!.hasUserKey &&
              !_config!.hasBuiltInKey &&
              _config!.baseUrl.isNotEmpty)
            Container(
              margin: const EdgeInsets.only(bottom: AppSpacing.dense),
              padding: const EdgeInsets.all(AppSpacing.dense),
              decoration: BoxDecoration(
                color: palette.warning.withValues(alpha: 0.08),
                borderRadius: BorderRadius.circular(AppRadius.small),
                border: Border.all(
                    color: palette.warning.withValues(alpha: 0.35),
                    width: AppStroke.thin),
              ),
              child: Row(
                children: [
                  Icon(Icons.warning_amber_rounded,
                      size: 16, color: palette.warning),
                  const SizedBox(width: AppSpacing.dense),
                  Expanded(
                    child: Text(
                      '未配置密钥：请填写 API Key 或选择上方提供商',
                      style: AppText.secondary.copyWith(color: palette.warning),
                    ),
                  ),
                ],
              ),
            ),
          _card(palette, [
            _labeledField('Base URL', _baseUrl,
                hint: 'https://api.example.com/v1',
                palette: palette,
                focusNode: _baseUrlFocus),
            const SizedBox(height: AppSpacing.cardGap),
            _labeledFieldWithToggle('API Key', _apiKey,
                hint: 'sk-...',
                palette: palette,
                visible: _showKey,
                onToggle: () => setState(() => _showKey = !_showKey)),
            const SizedBox(height: AppSpacing.cardGap),
            _modelSelector(palette),
            const SizedBox(height: AppSpacing.cardGap),
            _labeledField('System Prompt', _sysPrompt,
                hint: '可选 - 自定义系统提示词',
                palette: palette,
                focusNode: _sysPromptFocus,
                multiline: true),
          ]),
          const SizedBox(height: AppSpacing.dense),
          Row(
            children: [
              Expanded(
                child: Container(
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(AppRadius.medium),
                    boxShadow: _saving ? null : AppShadows.glowPrimary,
                  ),
                  child: ElevatedButton(
                    style: ElevatedButton.styleFrom(
                      backgroundColor: palette.primary,
                      foregroundColor: Colors.white,
                      minimumSize: const Size(0, 48),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(AppRadius.medium),
                      ),
                    ),
                    onPressed: _saving ? null : _save,
                    child: _saving
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(
                                strokeWidth: 2, color: Colors.white))
                        : Text('保存配置', style: AppText.cardTitle),
                  ),
                ),
              ),
              const SizedBox(width: AppSpacing.cardGap),
              Expanded(
                child: OutlinedButton(
                  style: OutlinedButton.styleFrom(
                    foregroundColor: palette.primary,
                    side: BorderSide(color: palette.primary, width: 1.2),
                    minimumSize: const Size(0, 48),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(AppRadius.medium),
                    ),
                  ),
                  onPressed: _test,
                  child: Text('测试连接', style: AppText.cardTitle),
                ),
              ),
            ],
          ),
          if (_testResult != null)
            Padding(
              padding: const EdgeInsets.only(top: AppSpacing.dense),
              child: Text(
                _testResult!,
                maxLines: 3,
                overflow: TextOverflow.ellipsis,
                style: AppText.secondary.copyWith(
                  color: _testResult!.startsWith('连接成功')
                      ? palette.success
                      : palette.error,
                ),
              ),
            ),
          // 作为第 4 Tab 嵌入时给玻璃底栏让位，否则尾排按钮被压住一半。
          const SizedBox(height: 48),

          // ── Section: Diagnostics ──
          const SectionTitle(title: '诊断工具', icon: Icons.network_check),
          const SizedBox(height: AppSpacing.dense),
          _card(palette, [
            _listTileAction(
              palette, Icons.wifi_find, '网络诊断',
              '检查 DNS / 连接 / 自动修复',
              () => Navigator.push(context,
                  MaterialPageRoute(builder: (_) => const NetworkDiagnosticScreen())),
            ),
            _listTileAction(
              palette, Icons.bug_report, '日志查看',
              '按天查看运行日志，错误优先',
              () => Navigator.push(context,
                  MaterialPageRoute(builder: (_) => const LogViewerScreen())),
            ),
          ]),
          const SizedBox(height: AppSpacing.section),

          // ── Section: Device ──
          const SectionTitle(title: '设备控制', icon: Icons.devices),
          const SizedBox(height: AppSpacing.dense),
          _card(palette, [
            FutureBuilder<bool>(
              future: DeviceControl.isAccessibilityReady(),
              builder: (_, snap) {
                final ready = snap.data ?? false;
                return ListTile(
                  leading: _leadingDisc(Icons.accessibility_new, palette,
                      ready ? palette.success : palette.textFaint),
                  title: Text('无障碍服务', style: _tileTitle(palette)),
                  subtitle: Text(ready ? '已启用' : '未启用',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: _tileSubtitle(palette)),
                  trailing: ready
                      ? Icon(Icons.check_circle,
                          color: palette.success, size: 20)
                      : _actionCapsule(
                          context, '去开启', DeviceControl.openAccessibilitySettings),
                );
              },
            ),
            const Divider(height: 1),
            FutureBuilder<bool>(
              future: DeviceControl.isScreenCaptureReady(),
              builder: (_, snap) {
                final ready = snap.data ?? false;
                return ListTile(
                  leading: _leadingDisc(Icons.screenshot, palette,
                      ready ? palette.success : palette.textFaint),
                  title: Text('屏幕捕获', style: _tileTitle(palette)),
                  subtitle: Text(ready ? '运行中' : '未运行',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: _tileSubtitle(palette)),
                  trailing: _actionCapsule(
                    context,
                    ready ? '停止' : '启动',
                    () async {
                      if (ready) {
                        await DeviceControl.stopScreenCapture();
                      } else {
                        await DeviceControl.startScreenCapture();
                      }
                      setState(() {});
                    },
                  ),
                );
              },
            ),
          ]),
          const SizedBox(height: AppSpacing.cardGap),
          // ── 手机桥（khy-os 桥，原 StepBridge 并入本 App） ──
          _card(palette, [
            Builder(builder: (_) {
              final st = _bridgeStatus ?? const BridgeStatus();
              final ok = st.online;
              return Column(
                children: [
                  ListTile(
                    leading: _leadingDisc(Icons.cable, palette,
                        ok ? palette.success : palette.textFaint),
                    title: Text('手机桥（khy-os 桥）', style: _tileTitle(palette)),
                    subtitle: Text(
                        ok
                            ? '在线 · 端口 ${st.port} · ${st.toolCount} 个工具'
                            : '离线',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: _tileSubtitle(palette)),
                    trailing: _actionCapsule(
                      context,
                      ok ? '停止' : '启动',
                      () async {
                        if (ok) {
                          await DeviceControl.bridgeStop();
                        } else {
                          await DeviceControl.bridgeStart();
                        }
                        await _refreshBridgeStatus();
                      },
                    ),
                  ),
                  const Divider(height: 1),
                  ListTile(
                    leading: _leadingDisc(Icons.picture_in_picture_alt, palette,
                        st.overlayRunning ? palette.success : palette.textFaint),
                    title: Text('工作悬浮框', style: _tileTitle(palette)),
                    subtitle: Text(
                        st.overlayRunning
                            ? '显示中（可拖拽，点按展开）'
                            : st.overlayGranted
                                ? '未显示'
                                : '需要悬浮窗权限',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: _tileSubtitle(palette)),
                    trailing: st.overlayGranted
                        ? null
                        : _actionCapsule(
                            context, '去授权', DeviceControl.requestOverlay),
                  ),
                  const Divider(height: 1),
                  ListTile(
                    leading: _leadingDisc(
                        st.tokenPersisted == false
                            ? Icons.warning_amber_rounded
                            : Icons.vpn_key,
                        palette,
                        st.tokenPersisted == false
                            ? palette.warning
                            : ok
                                ? palette.success
                                : palette.textFaint),
                    title: Text('访问令牌', style: _tileTitle(palette)),
                    subtitle: Text(_tokenSubtitle(st),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: _tileSubtitle(palette)),
                  ),
                  if (!st.allFiles) ...[
                    const Divider(height: 1),
                    ListTile(
                      leading: _leadingDisc(
                          Icons.folder_off, palette, palette.warning),
                      title: Text('所有文件访问', style: _tileTitle(palette)),
                      subtitle: Text('桥的令牌落盘与文件信箱前提；缺了它 PC 侧拿不到令牌',
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: _tileSubtitle(palette)),
                      trailing: _actionCapsule(
                          context, '去授权', DeviceControl.requestAllFilesAccess),
                    ),
                  ],
                  if (!st.uiReady) ...[
                    const Divider(height: 1),
                    ListTile(
                      leading: _leadingDisc(
                          Icons.accessibility_new, palette, palette.warning),
                      title: Text('无障碍服务', style: _tileTitle(palette)),
                      subtitle: Text('UI 自动化与截图需要它（下方「无障碍服务」去开启）',
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: _tileSubtitle(palette)),
                    ),
                  ],
                ],
              );
            }),
          ]),
          const SizedBox(height: AppSpacing.section),
          // 版本号是全 app 唯一落点（首页顶栏不再重复显示）。
          Center(
            child: Text('v1.1',
                style: AppText.micro.copyWith(color: palette.textFaint)),
          ),
        ],
      ),
    );
  }

  /// 令牌行：把「是否落盘」说成人能动手的一句话。PC 侧只认 token.txt，
  /// 令牌只在内存时桥看着在线、每个请求却 401。
  String _tokenSubtitle(BridgeStatus st) {
    if (st.tokenMasked.isEmpty) {
      return '启动后生成（完整值在本机 token.txt）';
    }
    if (st.tokenPersisted == false) {
      return '令牌未落盘（PC 会一直 401）——去授「所有文件访问」后重启桥';
    }
    final persisted = st.tokenPersisted == null ? '未知（旧版桥未上报）' : '是';
    return '令牌已落盘：$persisted · ${st.tokenMasked}';
  }

  String _describeHttpStatus(int code) {
    switch (code) {
      case 400: return '请求参数错误';
      case 401: return 'API Key 无效或过期';
      case 403: return '权限不足';
      case 404: return '模型或路径不存在';
      case 429: return '请求过频，请稍后重试';
      case 500: return '服务器内部错误';
      case 502: return '网关错误';
      case 503: return '服务不可用';
      case 504: return '网关超时';
      default: return '未知错误';
    }
  }

  Widget _card(AppPalette palette, List<Widget> children) {
    return Container(
      padding: const EdgeInsets.all(AppSpacing.dense),
      decoration: BoxDecoration(
        color: palette.surface,
        borderRadius: BorderRadius.circular(AppRadius.medium),
        border: Border.all(color: palette.stroke, width: AppStroke.thin),
      ),
      child: Column(children: children),
    );
  }

  Widget _presetTile(String name, BuiltInProvider p, AppPalette palette) {
    final isActive = _config?.baseUrl == p.baseUrl;
    final hasKey = p.hasKey;
    return PressableScale(
      onTap: () {
        setState(() {
          _baseUrl.text = p.baseUrl;
          _model.text = p.defaultModel;
          if (hasKey) {
            _apiKey.text = ''; // Clear user key → use built-in
          }
        });
      },
      child: Container(
        margin: const EdgeInsets.only(bottom: AppSpacing.cardGap),
        padding: const EdgeInsets.symmetric(
            horizontal: AppSpacing.cardPadNarrow,
            vertical: AppSpacing.cardPadNarrow),
        decoration: BoxDecoration(
          color: isActive
              ? palette.primary.withValues(alpha: 0.10)
              : palette.surface,
          borderRadius: BorderRadius.circular(AppRadius.medium),
          border: Border.all(
            color: isActive ? palette.primary : palette.stroke,
            width: isActive ? 1.2 : AppStroke.thin,
          ),
        ),
        child: Row(
          children: [
            if (!isActive && hasKey) ...<Widget>[
              Container(
                width: 8,
                height: 8,
                decoration: BoxDecoration(
                    color: palette.success, shape: BoxShape.circle),
              ),
              const SizedBox(width: AppSpacing.inner),
            ],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: AppText.body.copyWith(
                          fontWeight: FontWeight.w600,
                          color: palette.textPrimary)),
                  Text(
                    // 原来是 '需填写密钥'。那句话在 R2 之下恒真——没有任何内置供应商
                    // 携带明文 key（这是红线要求的）——于是每一行都显示"需填写密钥"，
                    // 包括用户明明已经填好自己的 key 的那些。标签描述的是"有没有内置
                    // 密钥"，读起来却像"你还没配"，两件事被混成了一件。
                    //
                    // 改成陈述事实：没有内置密钥，模型数照给。
                    hasKey
                        ? '内置密钥 · ${p.models.length} 个模型'
                        : '无内置密钥 · ${p.models.length} 个模型',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.secondary.copyWith(
                        // 九行全是橙色警示等于没有警示：只有"当前选中的这个还没配
                        // 密钥"才需要用户马上动手，其余保持中性。
                        color: (!hasKey && isActive)
                            ? palette.warning
                            : palette.textSecondary),
                  ),
                ],
              ),
            ),
            if (isActive) ...<Widget>[
              const SizedBox(width: AppSpacing.dense),
              Container(
                padding: const EdgeInsets.symmetric(
                    horizontal: AppSpacing.dense, vertical: 2),
                decoration: BoxDecoration(
                  color: palette.primary.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(AppRadius.pill),
                ),
                child: Text('使用中',
                    style: AppText.label.copyWith(color: palette.primary)),
              ),
            ] else if (!hasKey) ...<Widget>[
              const SizedBox(width: AppSpacing.dense),
              Icon(Icons.chevron_right, size: 18, color: palette.textFaint),
            ],
          ],
        ),
      ),
    );
  }

  Widget _modelSelector(AppPalette palette) {
    final currentModel = _model.text.isEmpty ? '选择模型' : _model.text;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('Model',
            style: AppText.secondary.copyWith(color: palette.textSecondary)),
        const SizedBox(height: 4),
        GestureDetector(
          onTap: () => _showModelDialog(palette),
          child: Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(
                horizontal: AppSpacing.cardPadNarrow, vertical: 12),
            decoration: BoxDecoration(
              color: palette.surfaceHigh,
              borderRadius: BorderRadius.circular(AppRadius.medium),
              border: Border.all(
                  color: palette.stroke, width: AppStroke.thin),
            ),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    currentModel,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.body.copyWith(
                      color: _model.text.isEmpty
                          ? palette.textFaint
                          : palette.textPrimary,
                    ),
                  ),
                ),
                if (_loadingModels)
                  SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(
                        strokeWidth: 2, color: palette.primary),
                  )
                else
                  Icon(Icons.expand_more, size: 20, color: palette.textSecondary),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Future<void> _showModelDialog(AppPalette palette) async {
    await _loadModels();
    if (!mounted) return;

    showDialog(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialogState) => AlertDialog(
          title: Row(
            children: [
              const Text('选择模型'),
              const Spacer(),
              IconButton(
                icon: const Icon(Icons.refresh, size: 20),
                onPressed: _loadingModels
                    ? null
                    : () async {
                        setDialogState(() => _loadingModels = true);
                        await _loadModels(forceRefresh: true);
                        setDialogState(() => _loadingModels = false);
                      },
                tooltip: '刷新模型列表',
              ),
            ],
          ),
          content: SizedBox(
            width: double.maxFinite,
            height: 400,
            child: _loadingModels
                ? const Center(child: CircularProgressIndicator())
                : _availableModels.isEmpty
                    ? Center(
                        child: Column(
                          mainAxisAlignment: MainAxisAlignment.center,
                          children: [
                            Icon(Icons.cloud_off,
                                size: 40, color: palette.textFaint),
                            const SizedBox(height: AppSpacing.dense),
                            Text('无法加载模型列表',
                                style: TextStyle(color: palette.textSecondary)),
                            const SizedBox(height: 4),
                            Text('请检查网络后刷新',
                                style: TextStyle(
                                    fontSize: 11,
                                    color: palette.textFaint)),
                          ],
                        ),
                      )
                    : ListView.builder(
                        itemCount: _availableModels.length,
                        itemBuilder: (_, i) {
                          final m = _availableModels[i];
                          final isSelected = _model.text == m.id;
                          return ListTile(
                            dense: true,
                            title: Text(m.name,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                    fontSize: 13,
                                    fontWeight: isSelected
                                        ? FontWeight.w600
                                        : FontWeight.normal)),
                            subtitle: m.name != m.id
                                ? Text(m.id,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(fontSize: 11))
                                : null,
                            trailing: isSelected
                                ? Icon(Icons.check,
                                    size: 18, color: palette.primary)
                                : null,
                            onTap: () {
                              setState(() => _model.text = m.id);
                              Navigator.pop(ctx);
                            },
                          );
                        },
                      ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('取消'),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _loadModels({bool forceRefresh = false}) async {
    if (_loadingModels && !forceRefresh) return;
    setState(() => _loadingModels = true);

    final baseUrl = _baseUrl.text.trim();
    final apiKey = _apiKey.text.trim().isEmpty
        ? BuiltInKeys.getBuiltInKey(baseUrl)
        : _apiKey.text.trim();

    if (baseUrl.isNotEmpty && apiKey.isNotEmpty) {
      final models = await ModelRegistry.fetchModels(baseUrl, apiKey);
      if (models.isNotEmpty) {
        setState(() {
          _availableModels = models;
          _loadingModels = false;
        });
        return;
      }
    }

    // 降级：使用内置默认模型列表
    final providerName = BuiltInKeys.matchBaseUrl(baseUrl);
    if (providerName != null) {
      setState(() {
        _availableModels = ModelRegistry.getDefaultModels(providerName);
        _loadingModels = false;
      });
    } else {
      setState(() {
        _availableModels = [];
        _loadingModels = false;
      });
    }
  }

  Widget _labeledField(String label, TextEditingController ctrl,
      {String hint = '',
      required AppPalette palette,
      required FocusNode focusNode,
      bool multiline = false}) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label,
            style: AppText.secondary.copyWith(color: palette.textSecondary)),
        const SizedBox(height: 4),
        _focusGlow(
          focusNode,
          TextField(
            controller: ctrl,
            focusNode: focusNode,
            maxLines: multiline ? 3 : 1,
            decoration: InputDecoration(
              hintText: hint,
              isDense: true,
            ),
          ),
        ),
      ],
    );
  }

  Widget _labeledFieldWithToggle(String label, TextEditingController ctrl,
      {String hint = '',
      required AppPalette palette,
      bool visible = false,
      required VoidCallback onToggle}) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label,
            style: AppText.secondary.copyWith(color: palette.textSecondary)),
        const SizedBox(height: 4),
        Row(
          children: [
            Expanded(
              child: _focusGlow(
                _apiKeyFocus,
                TextField(
                  controller: ctrl,
                  focusNode: _apiKeyFocus,
                  obscureText: !visible,
                  decoration: InputDecoration(
                    hintText: hint,
                    isDense: true,
                  ),
                ),
              ),
            ),
            IconButton(
              icon: Icon(
                  visible ? Icons.visibility : Icons.visibility_off,
                  size: 20,
                  color: palette.textSecondary),
              onPressed: onToggle,
            ),
          ],
        ),
      ],
    );
  }

  Widget _listTileAction(AppPalette palette, IconData icon,
      String title, String subtitle, VoidCallback onTap) {
    return ListTile(
      leading: _leadingDisc(icon, palette, palette.primary),
      title: Text(title,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: _tileTitle(palette)),
      subtitle: Text(subtitle,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: _tileSubtitle(palette)),
      trailing: Icon(Icons.chevron_right, color: palette.textFaint),
      onTap: onTap,
    );
  }

  /// 焦点光晕包在输入框外层：主题只接管描边与底色，glowSoft 得自己挂。
  Widget _focusGlow(FocusNode node, Widget child) {
    return AnimatedContainer(
      duration: AppDuration.micro,
      curve: AppCurves.standard,
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(AppRadius.medium),
        boxShadow: node.hasFocus ? AppShadows.glowSoft : null,
      ),
      child: child,
    );
  }

  /// ListTile 行首统一 36dp 圆盘；状态只染图标，盘底恒为 primary 10%。
  Widget _leadingDisc(IconData icon, AppPalette palette, Color iconColor) {
    return Container(
      width: 36,
      height: 36,
      decoration: BoxDecoration(
        color: palette.primary.withValues(alpha: 0.10),
        shape: BoxShape.circle,
      ),
      child: Icon(icon, size: 18, color: iconColor),
    );
  }

  /// 行尾动作统一为高 32 的描边胶囊。
  Widget _actionCapsule(BuildContext context, String label, VoidCallback onTap) {
    final palette = AppPalette.of(context);
    return SizedBox(
      height: 32,
      child: OutlinedButton(
        onPressed: onTap,
        style: OutlinedButton.styleFrom(
          foregroundColor: palette.primary,
          side: BorderSide(color: palette.primary.withValues(alpha: 0.35)),
          shape: const StadiumBorder(),
          padding: const EdgeInsets.symmetric(horizontal: AppSpacing.dense),
          minimumSize: const Size(0, 32),
          textStyle: AppText.secondary.copyWith(fontWeight: FontWeight.w600),
        ),
        child: Text(label),
      ),
    );
  }

  /// 列表行的统一字号：标题走 body 14/w600，说明走 secondary 12。
  TextStyle _tileTitle(AppPalette palette) =>
      AppText.body.copyWith(color: palette.textPrimary, fontWeight: FontWeight.w600);

  TextStyle _tileSubtitle(AppPalette palette) =>
      AppText.secondary.copyWith(color: palette.textSecondary);
}
