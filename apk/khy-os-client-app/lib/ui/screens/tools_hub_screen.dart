// khy-canary: Khy-20261101-122-T09CZB5Y
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../core/tools/builtin_tools.dart';
import '../../core/tools/tool_engine.dart';
import '../theme/design_tokens.dart';
import '../widgets/app_components.dart';
import '../widgets/aurora.dart';
import 'plugin_market_screen.dart';
import 'project_workspace_screen.dart';

/// 工具与智能体总览。
///
/// 三张清单都从活的对象取：本机工具来自 ToolEngine，桥工具经 MethodChannel
/// 获取，智能体使用带可用性条件的静态目录。原始名称与完整说明放在详情里，
/// 默认只回答「能做什么、现在能不能用、下一步做什么」。
class ToolsHubScreen extends StatefulWidget {
  const ToolsHubScreen({super.key});

  @override
  State<ToolsHubScreen> createState() => _ToolsHubScreenState();
}

class _ToolsHubScreenState extends State<ToolsHubScreen> {
  static const _channel = MethodChannel('com.khyos.khy_os_client/device');

  late final ToolEngine _engine;
  List<String> _bridgeTools = const [];
  bool _bridgeSidecar = false;
  String _bridgeWhy = '';
  bool _loadingBridge = true;

  @override
  void initState() {
    super.initState();
    _engine = ToolEngine();
    _engine.registerAll(createBuiltinTools());
    _loadBridge();
  }

  Future<void> _loadBridge() async {
    try {
      final r = await _channel.invokeMethod('bridgeTools');
      if (r is Map && mounted) {
        final tools = r['tools'];
        setState(() {
          _bridgeTools = tools is List
              ? tools.map((e) => e.toString()).toList(growable: false)
              : const [];
          _bridgeSidecar = r['sidecar'] == true;
          _bridgeWhy = r['sidecar_why']?.toString() ?? '';
          _loadingBridge = false;
        });
        return;
      }
    } catch (_) {
      // Older native shells do not expose this method.
    }
    if (mounted) {
      setState(() {
        _bridgeTools = const [];
        _loadingBridge = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return DefaultTabController(
      length: 4,
      child: Scaffold(
        body: SafeArea(
          child: Column(
            children: [
              _header(palette),
              TabBar(
                labelColor: palette.primary,
                unselectedLabelColor: palette.textSecondary,
                indicatorColor: palette.primary,
                tabs: const [
                  Tab(text: '本机工具'),
                  Tab(text: '桥'),
                  Tab(text: '插件市场'),
                  Tab(text: '智能体'),
                ],
              ),
              const Divider(height: 1),
              Expanded(
                child: TabBarView(
                  children: [
                    _localToolsTab(palette),
                    _bridgeTab(palette),
                    const PluginMarketScreen(),
                    _agentsTab(palette),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _header(AppPalette palette) {
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: AppSpacing.page,
        vertical: AppSpacing.cardGap,
      ),
      decoration: BoxDecoration(
        color: palette.surface,
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.04),
            blurRadius: 4,
            offset: const Offset(0, 2),
          ),
        ],
      ),
      child: Row(
        children: [
          const GradientTile(icon: Icons.handyman_outlined, size: 36),
          const SizedBox(width: AppSpacing.inner),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '工具与智能体',
                  style: AppText.cardTitle.copyWith(color: palette.textPrimary),
                ),
                Text(
                  '本机 ${_engine.allTools.length} 个 · '
                  '桥 ${_loadingBridge ? '…' : _bridgeTools.length} 个 · '
                  '智能体 ${_borrowedAgents.length + _subagents.length} 个',
                  style: AppText.label.copyWith(color: palette.textSecondary),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  // ---------------- Local tools ----------------

  Widget _projectWorkspaceEntry(AppPalette palette) {
    return Material(
      color: palette.surface,
      clipBehavior: Clip.antiAlias,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: palette.stroke),
      ),
      child: ListTile(
        key: const ValueKey('tools-hub-project-workspace'),
        leading: Icon(Icons.web_asset, color: palette.primary),
        title: Text(
          '项目工作台',
          style: AppText.cardTitle.copyWith(color: palette.textPrimary),
        ),
        subtitle: Text(
          '本机项目 · AI 改代码 · 隔离预览 · 快照 · 导出',
          style: AppText.label.copyWith(color: palette.textSecondary),
        ),
        trailing: Icon(Icons.chevron_right, color: palette.textSecondary),
        onTap: () {
          Navigator.of(context).push(
            MaterialPageRoute<void>(
              builder: (_) => const ProjectWorkspaceScreen(),
            ),
          );
        },
      ),
    );
  }

  Widget _localToolsTab(AppPalette palette) {
    final grouped = <String, List<ToolDef>>{};
    for (final d in _engine.allTools) {
      grouped.putIfAbsent(_groupOf(d.name), () => <ToolDef>[]).add(d);
    }
    return ListView(
      padding: const EdgeInsets.all(AppSpacing.page),
      children: [
        _projectWorkspaceEntry(palette),
        const SizedBox(height: AppSpacing.cardGap),
        for (final entry in grouped.entries) ...[
          _sectionTitle(palette, entry.key, '${entry.value.length} 项'),
          for (final d in entry.value)
            _toolCard(palette, d, semanticPrefix: '本机工具'),
          const SizedBox(height: AppSpacing.cardGap),
        ],
        _ExpandableCard(
          title: '执行说明',
          summary: '无需桥；涉及屏幕操作时仍需系统授权。',
          semanticPrefix: '本机工具执行说明',
          icon: Icons.info_outline,
          details: const Text(
            '这些工具由 khy-os 自己在 App 进程内执行，不需要桥、不需要提权。'
            '涉及点按和截屏的仍要无障碍/录屏授权。',
            style: AppText.secondary,
          ),
        ),
      ],
    );
  }

  // ---------------- Bridge ----------------

  Widget _bridgeTab(AppPalette palette) {
    return ListView(
      padding: const EdgeInsets.all(AppSpacing.page),
      children: [
        _sectionTitle(palette, '提权状态', null),
        InlineNotice(
          message: _loadingBridge
              ? '正在读取桥状态…'
              : _bridgeSidecar
              ? '桥已就绪 · shell 层级 · 系统操作可用'
              : (_bridgeWhy.isEmpty ? '桥未就绪 · 请重启手机或重跑 adb 提权命令' : _bridgeWhy),
          tone: _loadingBridge
              ? NoticeTone.info
              : (_bridgeSidecar ? NoticeTone.success : NoticeTone.warning),
        ),
        const SizedBox(height: AppSpacing.section),
        _sectionTitle(
          palette,
          '桥提供的工具',
          _loadingBridge ? null : '${_bridgeTools.length} 项',
        ),
        if (_loadingBridge)
          const Padding(
            padding: EdgeInsets.all(AppSpacing.cardPad),
            child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
          )
        else if (_bridgeTools.isEmpty)
          const InlineNotice(
            message: '取不到桥的工具清单 · 原生壳可能太旧，请更新 App',
            tone: NoticeTone.warning,
          )
        else
          for (final t in _bridgeTools)
            _bridgeToolCard(palette, t, semanticPrefix: '桥工具'),
        if (!_loadingBridge && _bridgeTools.isNotEmpty)
          _ExpandableCard(
            title: '桥的权限边界',
            summary: '权限高于 App，但不是 root；重启后可能需要恢复。',
            semanticPrefix: '桥权限说明',
            icon: Icons.info_outline,
            details: const Text(
              '桥跑在 uid 2000（shell），比 App 自身权限高，但还不是 root。'
              '重启手机后提权会掉，需要重跑 PC 侧的提权命令。',
              style: AppText.secondary,
            ),
          ),
      ],
    );
  }

  // ---------------- Agents ----------------

  Widget _agentsTab(AppPalette palette) {
    return ListView(
      padding: const EdgeInsets.all(AppSpacing.page),
      children: [
        _sectionTitle(palette, '可调用的智能体', '${_borrowedAgents.length} 个'),
        for (final a in _borrowedAgents) _agentCard(palette, a),
        const SizedBox(height: AppSpacing.section),
        _sectionTitle(palette, '内置子智能体', '${_subagents.length} 个'),
        for (final s in _subagents) _subagentCard(palette, s),
        const SizedBox(height: AppSpacing.section),
        _sectionTitle(palette, '怎么用', null),
        _ExpandableCard(
          title: '从配置到执行',
          summary: '配好 API → 在 AI 页对话 → 按提示完成授权',
          semanticPrefix: '智能体使用步骤',
          icon: Icons.route_outlined,
          details: const Text(
            '1. 设置页配好 API（ Agnes 是默认提供商，key 自备）。\n'
            '2. AI 页直接对话，用的是本机助手。\n'
            '3. 要动手机（点、滑、读写文件）就说出来，本机助手或 amoo 会把命令交给桥。\n'
            '4. 想直接问 amoo，用 AI 页顶部那张「问 amoo」卡片。\n'
            '5. 长时间盯着屏幕的操作，先开能力条上的「常亮」——熄一次屏，'
            '无障碍树就过期了，后面的操作全建立在旧状态上。',
            style: AppText.secondary,
          ),
        ),
        const SizedBox(height: AppSpacing.cardGap),
        _ExpandableCard(
          title: '内置子智能体怎么分工',
          summary: '读取、写入、检查、规划；结论必须带证据。',
          semanticPrefix: '内置子智能体分工说明',
          icon: Icons.account_tree_outlined,
          details: const Text(
            '读：只观察，不改状态。一次最多 8 个工具调用、64KB 证据，超了就停'
            '并在报告里说清停了——静默截断会被当成"看的是全量"。\n'
            '写：只写工作空间内（/sdcard/khy-os/workspace 或 tasks/<任务名>/）。'
            '路径规范化之后仍越界的一律拒；只写不删，删除只走临时目录的焚毁。\n'
            '查：核对声明与证据。没证据=无法验证，证据说失败=被推翻，两者不同。\n'
            '划：计划里每个工具名必须真实注册过。模型编出来的名字在**执行前**'
            '就会被挡住，而不是跑到一半才报 Tool not found。\n\n'
            '共同规矩：一条"已验证"的观察在类型上就必然带着证据 JSON。'
            '没有任何代码路径能造出不带证据的已验证——所以 amoo 说"完成了"'
            '不等于任务完成了，报告里会写明几条有证据、几条没有。',
            style: AppText.secondary,
          ),
        ),
      ],
    );
  }

  // ---------------- Cards ----------------

  Widget _toolCard(
    AppPalette palette,
    ToolDef d, {
    required String semanticPrefix,
  }) {
    final info = _toolInfo(d.name);
    return _ExpandableCard(
      key: ValueKey('tool-${d.name}'),
      title: info.capability,
      summary: info.summary,
      status: info.availability,
      tone: info.tone,
      nextAction: info.nextAction,
      icon: _groupIcon(_groupOf(d.name)),
      semanticPrefix: semanticPrefix,
      details: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text('原始工具名', style: AppText.label),
          const SizedBox(height: AppSpacing.micro),
          SelectableText(d.name, style: AppText.mono),
          const SizedBox(height: AppSpacing.inner),
          const Text('完整说明', style: AppText.label),
          const SizedBox(height: AppSpacing.micro),
          SelectableText(d.description, style: AppText.secondary),
          const SizedBox(height: AppSpacing.inner),
          Text(
            '权限：${_permissionLabel(d.permission)}'
            '${d.tags.isEmpty ? '' : ' · 标签：${d.tags.join('、')}'}',
            style: AppText.secondary,
          ),
        ],
      ),
    );
  }

  Widget _bridgeToolCard(
    AppPalette palette,
    String name, {
    required String semanticPrefix,
  }) {
    final info = _bridgeInfo(name);
    return _ExpandableCard(
      key: ValueKey('bridge-$name'),
      title: info.capability,
      summary: info.summary,
      status: _bridgeSidecar ? info.availability : '需恢复桥',
      tone: _bridgeSidecar ? info.tone : StatusPillTone.warning,
      nextAction: info.nextAction,
      icon: info.icon,
      semanticPrefix: semanticPrefix,
      details: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text('桥工具名', style: AppText.label),
          const SizedBox(height: AppSpacing.micro),
          SelectableText(name, style: AppText.mono),
          const SizedBox(height: AppSpacing.inner),
          Text(
            _bridgeSidecar ? '由当前桥提供，实际参数与权限以桥端契约为准。' : '工具名来自桥清单；恢复桥后才能执行。',
            style: AppText.secondary,
          ),
        ],
      ),
    );
  }

  Widget _agentCard(AppPalette palette, _Agent a) {
    final (label, tone, action) = switch (a.state) {
      _AgentState.ready => (
        '可用',
        StatusPillTone.success,
        '在 AI 页选择 amoo；等待时保持它的页面在前台',
      ),
      _AgentState.needsSetup => (
        '需部署',
        StatusPillTone.warning,
        '先部署界面模型；动作文法仍可通过桥使用',
      ),
      _AgentState.needsKey => (
        '需配置',
        StatusPillTone.warning,
        '到设置页配置 API，然后回到 AI 页对话',
      ),
      _AgentState.conditional => (
        '需恢复桥',
        StatusPillTone.neutral,
        '先在「桥」页确认提权状态，再执行手机操作',
      ),
    };
    return _ExpandableCard(
      title: a.name,
      summary: a.role,
      status: label,
      tone: tone,
      nextAction: action,
      icon: a.icon,
      semanticPrefix: '智能体',
      details: SelectableText(a.note, style: AppText.secondary),
    );
  }

  Widget _subagentCard(AppPalette palette, _Subagent s) {
    final info = _subagentInfo(s.name);
    return _ExpandableCard(
      title: '${s.name}子智能体',
      summary: info.summary,
      status: '内置',
      tone: StatusPillTone.info,
      nextAction: info.nextAction,
      icon: info.icon,
      semanticPrefix: '内置子智能体',
      details: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('实现标识：${s.tag}', style: AppText.mono),
          const SizedBox(height: AppSpacing.inner),
          const Text('实现边界', style: AppText.label),
          const SizedBox(height: AppSpacing.micro),
          SelectableText(s.note, style: AppText.secondary),
        ],
      ),
    );
  }

  Widget _sectionTitle(AppPalette palette, String text, String? count) {
    return Padding(
      padding: const EdgeInsets.only(bottom: AppSpacing.dense),
      child: Row(
        children: [
          Expanded(
            child: Text(
              text,
              style: AppText.cardTitle.copyWith(color: palette.textPrimary),
            ),
          ),
          if (count != null)
            Text(
              count,
              style: AppText.label.copyWith(color: palette.textSecondary),
            ),
        ],
      ),
    );
  }

  String _permissionLabel(PermissionLevel permission) => switch (permission) {
    PermissionLevel.auto => '可自动执行',
    PermissionLevel.ask => '执行前确认',
    PermissionLevel.deny => '不可执行',
  };

  IconData _groupIcon(String group) => switch (group) {
    '屏幕与手势' => Icons.touch_app_outlined,
    '剪贴板' => Icons.content_paste_outlined,
    '执行' => Icons.terminal_outlined,
    '文件' => Icons.folder_outlined,
    '应用' => Icons.apps_outlined,
    '网络' => Icons.public,
    '技能' => Icons.auto_awesome_outlined,
    _ => Icons.build_outlined,
  };

  /// User-facing presentation only. Execution still uses the live ToolDef.
  _ToolInfo _toolInfo(String name) {
    final ready = const _ToolInfo(
      capability: '手机能力',
      summary: '由 khy-os 注册的可用能力。',
      nextAction: '在对话中说明目标',
      tone: StatusPillTone.success,
      availability: '无需桥',
    );
    const conditional = _ToolInfo(
      capability: '屏幕操作',
      summary: '通过无障碍服务操作当前界面。',
      nextAction: '先启用无障碍服务',
      tone: StatusPillTone.warning,
      availability: '需授权',
    );
    return switch (name) {
      'open_app' => ready.copyWith(
        capability: '打开应用',
        summary: '按名称、拼音或包名启动手机应用。',
        nextAction: '在对话中说出要打开的应用',
      ),
      'open_url' => ready.copyWith(
        capability: '打开网页',
        summary: '调用系统浏览器访问网址。',
        nextAction: '在对话中提供完整网址',
      ),
      'search_apps' => ready.copyWith(
        capability: '查找已安装应用',
        summary: '列出应用，支持名称或包名筛选。',
        nextAction: '在对话中说出应用名称',
      ),
      'read_clipboard' => ready.copyWith(
        capability: '读取剪贴板',
        summary: '取得系统剪贴板中的文本。',
        nextAction: '先复制文本，再让助手读取',
      ),
      'write_clipboard' => ready.copyWith(
        capability: '写入剪贴板',
        summary: '把文本复制到系统剪贴板。',
        nextAction: '告诉助手要复制的内容',
      ),
      'calculator' => ready.copyWith(
        capability: '计算表达式',
        summary: '计算加减乘除、括号与幂运算。',
        nextAction: '直接说出要计算的式子',
      ),
      'device_info' => ready.copyWith(
        capability: '查看设备信息',
        summary: '读取当前平台、App 与版本信息。',
        nextAction: '让助手查询设备信息',
      ),
      'http_request' => const _ToolInfo(
        capability: 'HTTP 请求',
        summary: '请求接口的展示位，当前实现尚未接入真实网络请求。',
        availability: '尚未接入',
        tone: StatusPillTone.neutral,
        nextAction: '暂时使用已接入的网页搜索或网页抓取',
      ),
      'search_notes' => const _ToolInfo(
        capability: '搜索笔记',
        summary: '笔记搜索的展示位，当前实现尚未接入本地笔记。',
        availability: '尚未接入',
        tone: StatusPillTone.neutral,
        nextAction: '使用文件搜索查找工作空间中的文本',
      ),
      'a11y_tap' => conditional.copyWith(
        capability: '点击屏幕位置',
        summary: '按坐标模拟一次点击。',
        nextAction: '先在系统设置中启用无障碍服务',
      ),
      'a11y_swipe' => conditional.copyWith(
        capability: '滑动屏幕',
        summary: '从起点滑到终点，避开底部返回手势区域。',
        nextAction: '先启用无障碍服务，再说明滑动方向',
      ),
      'a11y_find_and_click' => conditional.copyWith(
        capability: '查找并点击控件',
        summary: '按文字、ID 或类型定位并点击界面元素。',
        nextAction: '先启用无障碍服务，再说明要找的内容',
      ),
      'a11y_dump_ui' => conditional.copyWith(
        capability: '读取当前界面',
        summary: '获取屏幕上的文字、ID 与控件结构。',
        nextAction: '先启用无障碍服务',
      ),
      'a11y_list_clickable' => conditional.copyWith(
        capability: '列出可点击控件',
        summary: '查看当前界面的可点击元素与坐标。',
        nextAction: '先启用无障碍服务',
      ),
      'a11y_type_text' => conditional.copyWith(
        capability: '输入文字',
        summary: '在当前焦点输入框中填入文本。',
        nextAction: '先启用无障碍服务并聚焦输入框',
      ),
      'a11y_global_action' => conditional.copyWith(
        capability: '返回、主页或打开通知栏',
        summary: '执行返回、主页、最近任务、通知栏操作。',
        nextAction: '先启用无障碍服务，再说明目标操作',
      ),
      'capture_screen' => conditional.copyWith(
        capability: '截取屏幕',
        summary: '捕获当前屏幕画面。',
        nextAction: '按系统弹窗授权屏幕捕获',
      ),
      'exec_shell' => const _ToolInfo(
        capability: '执行 shell 命令',
        summary: '执行白名单内的系统命令。',
        availability: '受限执行',
        tone: StatusPillTone.warning,
        nextAction: '在对话中说明命令；系统级操作需先恢复桥',
      ),
      'elevate' => const _ToolInfo(
        capability: '配对并启用提权',
        summary: '通过无线调试配对，启动 shell 提权代理。',
        availability: '需配对',
        tone: StatusPillTone.warning,
        nextAction: '准备手机上的 6 位配对码，再执行配对',
      ),
      'install_apk' => const _ToolInfo(
        capability: '安装本地 APK',
        summary: '安装下载目录或 khy-os 目录中的安装包。',
        availability: '需提权',
        tone: StatusPillTone.warning,
        nextAction: '先把 APK 放到本机，再恢复桥并安装',
      ),
      'elevation_status' => const _ToolInfo(
        capability: '检查提权状态',
        summary: '确认当前执行层级与提权代理是否就绪。',
        availability: '可检查',
        tone: StatusPillTone.info,
        nextAction: '执行系统操作前先查询一次',
      ),
      'exec_shell_elevated' => const _ToolInfo(
        capability: '执行系统级命令',
        summary: '优先经 shell 代理执行 am、pm、input 等命令。',
        availability: '需提权',
        tone: StatusPillTone.warning,
        nextAction: '先恢复桥，再执行系统命令',
      ),
      'web_search' => const _ToolInfo(
        capability: '搜索网络',
        summary: '从多个搜索端点获取摘要与结果链接。',
        availability: '需联网',
        tone: StatusPillTone.info,
        nextAction: '确认网络可用后说出搜索主题',
      ),
      'web_fetch' => const _ToolInfo(
        capability: '抓取网页内容',
        summary: '读取网页正文，取得可处理的文本。',
        availability: '需联网',
        tone: StatusPillTone.info,
        nextAction: '确认网络可用后提供网页网址',
      ),
      'execute_skill' => ready.copyWith(
        capability: '执行内置技能',
        summary: '运行回主页、返回、计算等快捷技能。',
        nextAction: '在对话中说出要执行的技能',
      ),
      'analyze_screen' => const _ToolInfo(
        capability: '理解屏幕内容',
        summary: '截屏后交给视觉模型分析按钮与页面内容。',
        availability: '需配置',
        tone: StatusPillTone.warning,
        nextAction: '配置视觉模型并授权屏幕捕获',
      ),
      'list_files' => ready.copyWith(
        capability: '列出工作空间文件',
        summary: '查看工作目录下的文件与文件夹。',
        nextAction: '在对话中说明目录，默认查看根目录',
      ),
      'read_file' => ready.copyWith(
        capability: '读取工作空间文件',
        summary: '读取工作目录内的文本文件。',
        nextAction: '在对话中提供文件路径',
      ),
      'write_file' => ready.copyWith(
        capability: '写入工作空间文件',
        summary: '创建或覆盖工作目录内的文件。',
        nextAction: '说明文件路径与要写入的内容',
      ),
      'create_dir' => ready.copyWith(
        capability: '创建工作空间文件夹',
        summary: '在工作目录下新建文件夹。',
        nextAction: '在对话中提供新文件夹路径',
      ),
      'edit_file' => ready.copyWith(
        capability: '精确修改文件',
        summary: '用指定的原文替换为目标文本。',
        nextAction: '说明文件路径、原文与替换内容',
      ),
      'find_files' => ready.copyWith(
        capability: '按模式查找文件',
        summary: '用 glob 模式定位工作空间中的文件。',
        nextAction: '在对话中提供文件名模式',
      ),
      'grep_files' => ready.copyWith(
        capability: '搜索文件内容',
        summary: '用正则表达式查找文本并返回行号。',
        nextAction: '说明搜索内容与文件范围',
      ),
      'amoo_ask' => const _ToolInfo(
        capability: '向手机助手提问',
        summary: '借用手机内置助手的设备视角与账号额度。',
        availability: '需前台等待',
        tone: StatusPillTone.info,
        nextAction: '确认可等待数分钟，并把助手页面留在前台',
      ),
      _ => _ToolInfo(
        capability: '手机工具',
        summary: '由 khy-os 注册的可用能力，完整说明见详情。',
        availability: '按条件执行',
        tone: StatusPillTone.neutral,
        nextAction: '展开详情确认能力与使用条件',
      ),
    };
  }

  _BridgeInfo _bridgeInfo(String name) {
    const ready = _BridgeInfo(
      capability: '桥能力',
      summary: '当前桥提供的设备能力。',
      nextAction: '说明目标与所需参数',
      tone: StatusPillTone.success,
      availability: '桥可用',
    );
    return switch (name) {
      'ping' => ready.copyWith(
        capability: '检查桥连接',
        summary: '确认桥能否响应请求。',
        nextAction: '连接异常时先执行连通性检查',
        icon: Icons.network_check,
      ),
      'info' => ready.copyWith(
        capability: '查看桥信息',
        summary: '读取桥的身份与运行状态。',
        nextAction: '排查连接或版本问题时查看',
        icon: Icons.info_outline,
      ),
      'tools' => ready.copyWith(
        capability: '查看桥能力清单',
        summary: '获取当前桥支持的工具。',
        nextAction: '需要确认能力范围时查看',
        icon: Icons.list_alt_outlined,
      ),
      'elevate' => const _BridgeInfo(
        capability: '管理提权',
        summary: '查询、配对或切换 shell 提权状态。',
        availability: '需配对',
        tone: StatusPillTone.warning,
        nextAction: '准备 6 位配对码后执行',
        icon: Icons.verified_user_outlined,
      ),
      'ls' => ready.copyWith(
        capability: '列出目录',
        summary: '查看桥允许访问目录下的文件。',
        nextAction: '提供要查看的目录',
        icon: Icons.folder_open_outlined,
      ),
      'read' => ready.copyWith(
        capability: '读取文件',
        summary: '通过桥读取文件内容。',
        nextAction: '提供文件路径与读取上限',
        icon: Icons.description_outlined,
      ),
      'write' => ready.copyWith(
        capability: '写入文件',
        summary: '通过桥创建文件或追加内容。',
        nextAction: '提供路径、内容与是否追加',
        icon: Icons.edit_outlined,
      ),
      'mkdir' => ready.copyWith(
        capability: '创建目录',
        summary: '通过桥创建文件夹。',
        nextAction: '提供新目录路径',
        icon: Icons.create_new_folder_outlined,
      ),
      'rm' => const _BridgeInfo(
        capability: '删除文件或目录',
        summary: '通过桥删除指定路径，支持递归删除。',
        availability: '需确认',
        tone: StatusPillTone.warning,
        nextAction: '核对路径后明确确认删除',
        icon: Icons.delete_outline,
      ),
      'mv' => ready.copyWith(
        capability: '移动文件',
        summary: '把文件或目录移动到目标路径。',
        nextAction: '提供源路径与目标路径',
        icon: Icons.drive_file_move_outlined,
      ),
      'cp' => ready.copyWith(
        capability: '复制文件',
        summary: '复制文件或目录。',
        nextAction: '提供源路径与目标路径',
        icon: Icons.file_copy_outlined,
      ),
      'stat' => ready.copyWith(
        capability: '查看文件属性',
        summary: '读取路径的大小、类型与时间信息。',
        nextAction: '提供要检查的路径',
        icon: Icons.fact_check_outlined,
      ),
      'zip' => ready.copyWith(
        capability: '压缩文件',
        summary: '把文件或目录打包为压缩包。',
        nextAction: '提供源路径与输出路径',
        icon: Icons.folder_zip_outlined,
      ),
      'unzip' => ready.copyWith(
        capability: '解压文件',
        summary: '把压缩包解压到指定目录。',
        nextAction: '提供压缩包路径与目标目录',
        icon: Icons.unarchive_outlined,
      ),
      'wechat_send' => conditionalBridge.copyWith(
        capability: '发送微信消息',
        summary: '一次完成拉起、搜索、输入、发送与回读；无障碍不可用时自动切换截图 OCR。',
        nextAction: '提供联系人精确名称与消息正文',
        icon: Icons.chat_bubble_outline,
      ),
      'shot' || 'screencap' => conditionalBridge.copyWith(
        capability: '截取屏幕',
        summary: '通过桥捕获屏幕画面。',
        nextAction: '确认屏幕捕获权限可用',
        icon: Icons.screenshot_outlined,
      ),
      'ui_dump' => conditionalBridge.copyWith(
        capability: '读取界面结构',
        summary: '获取当前界面的控件树。',
        nextAction: '确认界面处于可读取状态',
        icon: Icons.account_tree_outlined,
      ),
      'ui_tap' => conditionalBridge.copyWith(
        capability: '点击界面',
        summary: '通过桥执行屏幕点击。',
        nextAction: '确认目标位置与操作授权',
        icon: Icons.touch_app_outlined,
      ),
      'ui_swipe' => conditionalBridge.copyWith(
        capability: '滑动界面',
        summary: '通过桥执行滑动手势。',
        nextAction: '说明起点、终点与方向',
        icon: Icons.swipe_outlined,
      ),
      'input' => conditionalBridge.copyWith(
        capability: '输入文字或按键',
        summary: '通过 shell 输入文本与系统按键。',
        nextAction: '先聚焦输入框，再说明输入内容',
        icon: Icons.keyboard_outlined,
      ),
      'am' => conditionalBridge.copyWith(
        capability: '启动 Android 组件',
        summary: '通过 shell 启动 Activity 或发送系统动作。',
        nextAction: '说明要启动的应用或动作',
        icon: Icons.launch_outlined,
      ),
      'pm' => conditionalBridge.copyWith(
        capability: '管理应用包',
        summary: '通过 shell 查询或管理已安装应用。',
        nextAction: '说明应用包名与目标操作',
        icon: Icons.android_outlined,
      ),
      'exec' => const _BridgeInfo(
        capability: '执行桥命令',
        summary: '在桥的权限与白名单范围内执行命令。',
        availability: '受限执行',
        tone: StatusPillTone.warning,
        nextAction: '说明命令并确认权限范围',
        icon: Icons.terminal_outlined,
      ),
      'toast' => ready.copyWith(
        capability: '显示提示',
        summary: '在手机上显示一条短提示。',
        nextAction: '提供要显示的提示文字',
        icon: Icons.notifications_none,
      ),
      _ => _BridgeInfo(
        capability: '桥能力',
        summary: '当前桥提供此项能力，具体说明以桥端契约为准。',
        availability: '桥可用',
        tone: StatusPillTone.info,
        nextAction: '展开详情查看工具名，再确认调用参数',
        icon: Icons.build_outlined,
      ),
    };
  }

  _SubagentInfo _subagentInfo(String name) => switch (name) {
    '读取' => const _SubagentInfo(
      summary: '只观察屏幕与证据，不改变设备状态。',
      nextAction: '需要了解当前状态时交给读取子智能体',
      icon: Icons.visibility_outlined,
    ),
    '写入' => const _SubagentInfo(
      summary: '只在工作空间内创建或修改文件。',
      nextAction: '明确文件路径与内容后交给写入子智能体',
      icon: Icons.edit_note_outlined,
    ),
    '检查' => const _SubagentInfo(
      summary: '用证据核对结果，区分无法验证与已失败。',
      nextAction: '任务完成后交给检查子智能体复核',
      icon: Icons.fact_check_outlined,
    ),
    _ => const _SubagentInfo(
      summary: '先校验工具名，再生成最多 12 步的计划。',
      nextAction: '复杂任务先交给规划子智能体拆解',
      icon: Icons.account_tree_outlined,
    ),
  };

  /// Stable, user-facing groups; execution tags are not presentation contracts.
  String _groupOf(String name) {
    if (name.startsWith('a11y') || name == 'capture_screen') return '屏幕与手势';
    if (name.contains('clipboard')) return '剪贴板';
    if (name.contains('shell') ||
        name.contains('elevation') ||
        name == 'elevate') {
      return '执行';
    }
    if (name.contains('file') ||
        name.contains('dir') ||
        name == 'edit_file' ||
        name == 'find_files' ||
        name == 'grep_files') {
      return '文件';
    }
    if (name == 'open_app' || name == 'open_url' || name == 'search_apps') {
      return '应用';
    }
    if (name.startsWith('web')) return '网络';
    if (name == 'analyze_screen' || name == 'execute_skill') return '技能';
    return '其他';
  }
}

/// Keeps progressive disclosure state local to each stable tool/agent row.
class _ExpandableCard extends StatefulWidget {
  const _ExpandableCard({
    super.key,
    required this.title,
    required this.summary,
    required this.semanticPrefix,
    required this.details,
    this.status,
    this.tone = StatusPillTone.neutral,
    this.nextAction,
    this.icon,
  });

  final String title;
  final String summary;
  final String? status;
  final StatusPillTone tone;
  final String? nextAction;
  final IconData? icon;
  final String semanticPrefix;
  final Widget details;

  @override
  State<_ExpandableCard> createState() => _ExpandableCardState();
}

class _ExpandableCardState extends State<_ExpandableCard> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final semanticLabel = '${widget.semanticPrefix}：${widget.title}详情';
    return Padding(
      padding: const EdgeInsets.only(bottom: AppSpacing.dense),
      child: AppCard(
        padding: const EdgeInsets.all(AppSpacing.cardPadNarrow),
        child: Semantics(
          container: true,
          label: '${widget.title}，${widget.summary}',
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  if (widget.icon != null) ...[
                    Icon(widget.icon, size: 20, color: palette.primary),
                    const SizedBox(width: AppSpacing.dense),
                  ],
                  Expanded(
                    child: Text(
                      widget.title,
                      style: AppText.cardTitle.copyWith(
                        color: palette.textPrimary,
                      ),
                    ),
                  ),
                  if (widget.status != null) ...[
                    const SizedBox(width: AppSpacing.dense),
                    StatusPill(label: widget.status!, tone: widget.tone),
                  ],
                ],
              ),
              const SizedBox(height: AppSpacing.micro),
              Text(
                widget.summary,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: AppText.secondary.copyWith(color: palette.textSecondary),
              ),
              if (widget.nextAction != null) ...[
                const SizedBox(height: AppSpacing.micro),
                Text(
                  '下一步：${widget.nextAction}',
                  style: AppText.label.copyWith(color: palette.textPrimary),
                ),
              ],
              Align(
                alignment: Alignment.centerRight,
                child: Semantics(
                  label: semanticLabel,
                  expanded: _expanded,
                  child: ActionCapsule(
                    key: ValueKey('details-${widget.semanticPrefix}-${widget.title}'),
                    label: _expanded ? '收起详情' : '查看详情',
                    icon: _expanded ? Icons.expand_less : Icons.expand_more,
                    onPressed: () => setState(() => _expanded = !_expanded),
                  ),
                ),
              ),
              if (_expanded) ...[
                const Divider(height: AppSpacing.section),
                widget.details,
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _ToolInfo {
  const _ToolInfo({
    required this.capability,
    required this.summary,
    required this.availability,
    required this.tone,
    required this.nextAction,
  });

  final String capability;
  final String summary;
  final String availability;
  final StatusPillTone tone;
  final String nextAction;

  _ToolInfo copyWith({
    String? capability,
    String? summary,
    String? nextAction,
  }) => _ToolInfo(
    capability: capability ?? this.capability,
    summary: summary ?? this.summary,
    availability: availability,
    tone: tone,
    nextAction: nextAction ?? this.nextAction,
  );
}

class _BridgeInfo {
  const _BridgeInfo({
    required this.capability,
    required this.summary,
    required this.availability,
    required this.tone,
    required this.nextAction,
    this.icon,
  });

  final String capability;
  final String summary;
  final String availability;
  final StatusPillTone tone;
  final String nextAction;
  final IconData? icon;

  _BridgeInfo copyWith({
    String? capability,
    String? summary,
    String? nextAction,
    IconData? icon,
  }) => _BridgeInfo(
    capability: capability ?? this.capability,
    summary: summary ?? this.summary,
    availability: availability,
    tone: tone,
    nextAction: nextAction ?? this.nextAction,
    icon: icon ?? this.icon,
  );
}

class _SubagentInfo {
  const _SubagentInfo({
    required this.summary,
    required this.nextAction,
    required this.icon,
  });

  final String summary;
  final String nextAction;
  final IconData icon;
}

const conditionalBridge = _BridgeInfo(
  capability: '桥能力',
  summary: '通过 shell 桥执行此项操作。',
  availability: '需桥权限',
  tone: StatusPillTone.warning,
  nextAction: '先确认桥已就绪',
);

class _Agent {
  final IconData icon;
  final String name;
  final String role;
  final _AgentState state;
  final String note;

  const _Agent({
    required this.icon,
    required this.name,
    required this.role,
    required this.state,
    required this.note,
  });
}

enum _AgentState { ready, needsSetup, needsKey, conditional }

/// External agents are not running in this process; their conditions are shown.
const List<_Agent> _borrowedAgents = <_Agent>[
  _Agent(
    icon: Icons.chat_bubble_outline,
    name: 'amoo',
    role: '手机内置助手',
    state: _AgentState.ready,
    note:
        '经桥反代。提问期间它必须留在前台（回复从它的气泡读），'
        '所以一次约 6 分钟不能切走。',
  ),
  _Agent(
    icon: Icons.smart_toy_outlined,
    name: 'gelab / STEP-GUI',
    role: '界面操作智能体',
    state: _AgentState.needsSetup,
    note:
        '模型不随包分发，需要时才拉取部署。未部署时只有动作文法可用，'
        '点按仍走桥。',
  ),
  _Agent(
    icon: Icons.psychology_outlined,
    name: '本机助手',
    role: 'AI 页的对话',
    state: _AgentState.needsKey,
    note: '走设置页里配的 API。配好后每次发送前会重新读一次配置。',
  ),
  _Agent(
    icon: Icons.terminal,
    name: '桥执行器',
    role: '不是智能体，是执行底座',
    state: _AgentState.conditional,
    note: 'uid 2000 的 shell。上面三个凡是真要落到手机上的动作，最后都过它。',
  ),
];

class _Subagent {
  final String tag;
  final String name;
  final String note;

  const _Subagent({required this.tag, required this.name, required this.note});
}

const List<_Subagent> _subagents = <_Subagent>[
  _Subagent(
    tag: 'reader',
    name: '读取',
    note:
        '只观察不改状态。一次最多 8 个工具调用、64KB 证据；'
        '每步都带回原始 JSON，没有证据的观察在类型上造不出来。',
  ),
  _Subagent(
    tag: 'writer',
    name: '写入',
    note:
        '只写工作空间内，路径规范化后仍越界的一律拒。'
        '单次上限 256KB。只写不删；删除只走临时目录的用完即焚。',
  ),
  _Subagent(
    tag: 'checker',
    name: '检查',
    note:
        '核对声明与证据。没证据=无法验证，证据说失败=被推翻，'
        '两者在报告里分开显示。amoo 说"完成了"在这里过一遍才算数。',
  ),
  _Subagent(
    tag: 'planner',
    name: '规划',
    note:
        '一次最多 12 步。计划里每个工具名必须真实注册过，'
        '模型编出来的名字在执行前就被挡住并点名。',
  ),
];
