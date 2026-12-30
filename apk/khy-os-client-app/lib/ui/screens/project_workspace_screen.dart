import 'package:flutter/material.dart';

import '../../core/projects/project_contract.dart';
import '../../core/projects/project_preview.dart';
import '../../core/projects/project_scope.dart';
import '../../core/projects/project_store.dart';
import '../../core/projects/project_sync_client.dart';
import '../theme/app_colors.dart';
import '../theme/design_tokens.dart';

/// Local project workbench: create/open/list projects, preview in an isolated
/// WebView, snapshot/restore, and export. It is the entry point that makes the
/// phone usable without the PC, while keeping the active-project selection
/// visible to the existing chat tools.
class ProjectWorkspaceScreen extends StatefulWidget {
  const ProjectWorkspaceScreen({super.key});

  @override
  State<ProjectWorkspaceScreen> createState() => _ProjectWorkspaceScreenState();
}

class _ProjectWorkspaceScreenState extends State<ProjectWorkspaceScreen> {
  ProjectStore? _store;
  List<ProjectInfo> _projects = const <ProjectInfo>[];
  bool _loading = true;
  String _error = '';

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final store = _store ?? await ProjectStore.defaultStore();
      final projects = await store.listProjects();
      if (!mounted) return;
      setState(() {
        _store = store;
        _projects = projects;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '读取项目列表失败：$e';
        _loading = false;
      });
    }
  }

  Future<void> _createProject() async {
    final controller = TextEditingController(text: '未命名项目');
    final name = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('新建项目'),
        content: TextField(
          controller: controller,
          autofocus: true,
          maxLength: 80,
          decoration: const InputDecoration(
            labelText: '项目名称',
            hintText: '例如：我的待办应用',
          ),
          onSubmitted: (v) => Navigator.of(ctx).pop(v),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(controller.text),
            child: const Text('创建'),
          ),
        ],
      ),
    );
    if (name == null || name.trim().isEmpty) return;
    try {
      final store = _store ?? await ProjectStore.defaultStore();
      final info = await store.createProject(name: name);
      ProjectScope.select(info);
      if (!mounted) return;
      await _load();
      if (!mounted) return;
      await _openDetail(info);
    } on ProjectException catch (e) {
      _showSnack(e.message);
    } catch (e) {
      _showSnack('创建项目失败：$e');
    }
  }

  Future<void> _openDetail(ProjectInfo info) async {
    ProjectScope.select(info);
    final store = _store ?? await ProjectStore.defaultStore();
    if (!mounted) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => ProjectDetailScreen(project: info, store: store),
      ),
    );
    await _load();
  }

  void _showSnack(String text) {
    if (!mounted) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(text)));
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Scaffold(
      backgroundColor: palette.pageBg,
      appBar: AppBar(
        title: const Text('项目工作台'),
        backgroundColor: palette.surface,
        foregroundColor: palette.textPrimary,
        actions: [
          IconButton(
            tooltip: '刷新',
            onPressed: _loading ? null : _load,
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: _loading ? null : _createProject,
        icon: const Icon(Icons.add),
        label: const Text('新建项目'),
      ),
      body: _buildBody(palette),
    );
  }

  Widget _buildBody(AppPalette palette) {
    if (_loading) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error.isNotEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(AppSpacing.page),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                _error,
                style: AppText.body.copyWith(color: palette.error),
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: AppSpacing.dense),
              OutlinedButton(onPressed: _load, child: const Text('重试')),
            ],
          ),
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        padding: const EdgeInsets.all(AppSpacing.page),
        children: [
          Text(
            '本机项目保存在 /sdcard/khy-os/projects；打开一个项目后，AI 对话可直接使用 project_* 工具修改它。',
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          const SizedBox(height: AppSpacing.cardGap),
          if (_projects.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 48),
              child: Column(
                children: [
                  Icon(Icons.folder_open_outlined, size: 48, color: palette.textFaint),
                  const SizedBox(height: AppSpacing.dense),
                  Text(
                    '还没有项目。点右下角「新建项目」开始。',
                    style: AppText.body.copyWith(color: palette.textSecondary),
                  ),
                ],
              ),
            )
          else
            for (final project in _projects)
              _ProjectCard(
                project: project,
                palette: palette,
                onOpen: () => _openDetail(project),
                onSelect: () {
                  ProjectScope.select(project);
                  _showSnack('当前项目已切换为「${project.name}」');
                },
              ),
        ],
      ),
    );
  }
}

class _ProjectCard extends StatelessWidget {
  const _ProjectCard({
    required this.project,
    required this.palette,
    required this.onOpen,
    required this.onSelect,
  });

  final ProjectInfo project;
  final AppPalette palette;
  final VoidCallback onOpen;
  final VoidCallback onSelect;

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<ProjectInfo?>(
      valueListenable: ProjectScope.active,
      builder: (context, active, _) {
        final selected = active?.id == project.id;
        return Padding(
          padding: const EdgeInsets.only(bottom: AppSpacing.cardGap),
          child: Material(
            color: palette.surface,
            clipBehavior: Clip.antiAlias,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(AppRadius.medium),
              side: BorderSide(
                color: selected ? palette.primary : palette.stroke,
                width: selected ? 1.5 : 1,
              ),
            ),
            child: ListTile(
              key: ValueKey('project-card-${project.id}'),
            leading: Icon(
              Icons.web_asset,
              color: selected ? palette.primary : palette.textSecondary,
            ),
            title: Text(
              project.name,
              style: AppText.cardTitle.copyWith(color: palette.textPrimary),
            ),
            subtitle: Text(
              '${project.id} · ${project.entry}${selected ? ' · 当前项目' : ''}',
              style: AppText.label.copyWith(color: palette.textSecondary),
            ),
            trailing: IconButton(
              tooltip: '设为当前项目',
              onPressed: onSelect,
              icon: Icon(
                selected ? Icons.check_circle : Icons.radio_button_unchecked,
                color: selected ? palette.primary : palette.textSecondary,
              ),
            ),
            onTap: onOpen,
            ),
          ),
        );
      },
    );
  }
}

class ProjectDetailScreen extends StatefulWidget {
  const ProjectDetailScreen({
    super.key,
    required this.project,
    required this.store,
  });

  final ProjectInfo project;
  final ProjectStore store;

  @override
  State<ProjectDetailScreen> createState() => _ProjectDetailScreenState();
}

class _ProjectDetailScreenState extends State<ProjectDetailScreen> {
  late ProjectInfo _project;
  List<ProjectFileEntry> _files = const <ProjectFileEntry>[];
  List<ProjectSnapshot> _snapshots = const <ProjectSnapshot>[];
  bool _loading = true;
  bool _busy = false;
  String _error = '';
  String _status = '';
  String _sessionHolder = '';
  final ProjectSyncClient _syncClient = ProjectSyncClient();

  @override
  void initState() {
    super.initState();
    _project = widget.project;
    ProjectScope.select(_project);
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final info = await widget.store.requireProject(widget.project.id);
      final files = await widget.store.listFiles(widget.project.id);
      final snapshots = await widget.store.listSnapshots(widget.project.id);
      if (!mounted) return;
      setState(() {
        _project = info;
        _files = files;
        _snapshots = snapshots;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = '读取项目失败：$e';
        _loading = false;
      });
    }
  }

  Future<void> _run(Future<void> Function() action) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _status = '';
    });
    try {
      await action();
    } on ProjectException catch (e) {
      if (mounted) setState(() => _status = e.message);
    } catch (e) {
      if (mounted) setState(() => _status = '操作失败：$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _preview({bool allowNetwork = false}) => _run(() async {
    await ProjectPreview.open(_project, allowNetwork: allowNetwork);
    if (mounted) setState(() => _status = '已打开隔离预览');
  });

  Future<void> _takeSnapshot() => _run(() async {
    final snap = await widget.store.snapshot(_project.id, reason: 'manual');
    if (mounted) setState(() => _status = '已创建快照 ${snap.id}');
    await _load();
  });

  Future<void> _restore(ProjectSnapshot snap) => _run(() async {
    final count = await widget.store.restoreSnapshot(_project.id, snap.id);
    if (mounted) setState(() => _status = '已恢复快照 ${snap.id}（$count 个文件）');
    await _load();
  });

  Future<void> _export() => _run(() async {
    final path = await widget.store.exportProject(_project.id);
    if (mounted) setState(() => _status = '已导出：$path');
  });

  Future<void> _handoffSession({required String from, required String to}) => _run(() async {
    final sessionId = 'project:${_project.id}';
    final result = await _syncClient.handoffSession(
      sessionId: sessionId,
      to: to,
      from: from,
      projectId: _project.id,
    );
    final message = result['message']?.toString() ?? '';
    final holder = result['holder']?.toString() ?? to;
    if (mounted) {
      setState(() {
        if (result['ok'] == true) _sessionHolder = holder;
        _status = result['ok'] == true
            ? (message.isEmpty ? '会话已交接' : message)
            : (message.isEmpty ? '交接失败' : message);
      });
    }
  });

  Future<void> _buildOnPc() => _run(() async {
    final result = await _syncClient.build(_project.id, release: false);
    final message = result['message']?.toString() ?? '';
    if (result['ok'] == true) {
      if (mounted) {
        setState(() {
          _status =
              '${message.isEmpty ? '电脑构建完成' : message}：${result['artifactPath'] ?? ''}';
        });
      }
      return;
    }
    if (mounted) setState(() => _status = message.isEmpty ? '电脑构建失败' : message);
  });

  Future<void> _syncWithPc() => _run(() async {
    final result = await _syncClient.sync(_project.id);
    final status = result['status']?.toString() ?? 'failed';
    final message = result['message']?.toString() ?? '';
    if (status == 'synced') {
      if (mounted) {
        setState(() {
          _sessionHolder = result['holder']?.toString() ?? 'phone';
          _status = message.isEmpty ? '已与电脑同步' : message;
        });
      }
      await _load();
      return;
    }
    if (status == 'conflicts') {
      final raw = result['conflicts'];
      final lines = <String>[];
      if (raw is List) {
        for (final item in raw) {
          if (item is Map) lines.add('- ${item['path']}');
        }
      }
      if (mounted) {
        await showDialog<void>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('同步冲突'),
            content: Text(
              '${message.isEmpty ? '两边都修改了同一文件，未覆盖任何一边' : message}'
              '${lines.isEmpty ? '' : '\n\n${lines.join('\n')}'}',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(),
                child: const Text('知道了'),
              ),
            ],
          ),
        );
      }
      return;
    }
    if (mounted) setState(() => _status = message.isEmpty ? '同步失败' : message);
  });

  Future<void> _delete() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('删除项目？'),
        content: Text('将删除「${_project.name}」的源码与快照，操作不可恢复。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    await _run(() async {
      await widget.store.deleteProject(_project.id);
      if (ProjectScope.current?.id == _project.id) ProjectScope.clear();
      if (!mounted) return;
      Navigator.of(context).pop();
    });
  }

  Future<void> _viewFile(ProjectFileEntry file) async {
    String content;
    try {
      final read = await widget.store.readTextFile(_project.id, file.path);
      content = read.truncated ? '${read.content}\n…（已截断）' : read.content;
    } catch (e) {
      content = '无法读取：$e';
    }
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(file.path),
        content: SizedBox(
          width: double.maxFinite,
          child: SingleChildScrollView(
            child: SelectableText(
              content,
              style: AppText.mono.copyWith(color: Theme.of(ctx).colorScheme.onSurface),
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('关闭'),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    return Scaffold(
      backgroundColor: palette.pageBg,
      appBar: AppBar(
        title: Text(_project.name),
        backgroundColor: palette.surface,
        foregroundColor: palette.textPrimary,
        actions: [
          IconButton(
            tooltip: '刷新',
            onPressed: _loading ? null : _load,
            icon: const Icon(Icons.refresh),
          ),
          IconButton(
            tooltip: '删除项目',
            onPressed: _busy ? null : _delete,
            icon: const Icon(Icons.delete_outline),
          ),
        ],
      ),
      body: _buildBody(palette),
    );
  }

  Widget _buildBody(AppPalette palette) {
    if (_loading) return const Center(child: CircularProgressIndicator());
    if (_error.isNotEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(AppSpacing.page),
          child: Text(_error, style: AppText.body.copyWith(color: palette.error)),
        ),
      );
    }
    return ListView(
      padding: const EdgeInsets.all(AppSpacing.page),
      children: [
        _infoCard(palette),
        const SizedBox(height: AppSpacing.cardGap),
        if (_status.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(bottom: AppSpacing.dense),
            child: Text(
              _status,
              style: AppText.secondary.copyWith(color: palette.primary),
            ),
          ),
        _sectionTitle(palette, '操作'),
        Wrap(
          spacing: AppSpacing.inner,
          runSpacing: AppSpacing.inner,
          children: [
            FilledButton.icon(
              onPressed: _busy ? null : () => _preview(),
              icon: const Icon(Icons.play_arrow),
              label: const Text('本机预览'),
            ),
            OutlinedButton.icon(
              onPressed: _busy ? null : () => _preview(allowNetwork: true),
              icon: const Icon(Icons.language),
              label: const Text('联网预览'),
            ),
            OutlinedButton.icon(
              onPressed: _busy ? null : _takeSnapshot,
              icon: const Icon(Icons.camera_alt_outlined),
              label: const Text('创建快照'),
            ),
            OutlinedButton.icon(
              onPressed: _busy ? null : _export,
              icon: const Icon(Icons.archive_outlined),
              label: const Text('导出 ZIP'),
            ),
            OutlinedButton.icon(
              onPressed: _busy ? null : _syncWithPc,
              icon: const Icon(Icons.sync),
              label: const Text('电脑同步'),
            ),
            OutlinedButton.icon(
              onPressed: _busy
                  ? null
                  : () => _handoffSession(
                      from: _sessionHolder == 'pc' ? 'pc' : 'phone',
                      to: _sessionHolder == 'pc' ? 'phone' : 'pc',
                    ),
              icon: Icon(_sessionHolder == 'pc' ? Icons.phone_android : Icons.computer),
              label: Text(_sessionHolder == 'pc' ? '手机继续' : '交给电脑继续'),
            ),
            OutlinedButton.icon(
              onPressed: _busy ? null : _buildOnPc,
              icon: const Icon(Icons.android),
              label: const Text('电脑构建 APK'),
            ),
          ],
        ),
        const SizedBox(height: AppSpacing.section),
        _sectionTitle(palette, '文件（${_files.length}）'),
        if (_files.isEmpty)
          Text('项目为空', style: AppText.secondary.copyWith(color: palette.textSecondary))
        else
          for (final file in _files)
            ListTile(
              dense: true,
              contentPadding: EdgeInsets.zero,
              leading: Icon(Icons.description_outlined, color: palette.textSecondary),
              title: Text(
                file.path,
                style: AppText.body.copyWith(color: palette.textPrimary),
              ),
              subtitle: Text(
                '${file.size} B',
                style: AppText.label.copyWith(color: palette.textSecondary),
              ),
              onTap: () => _viewFile(file),
            ),
        const SizedBox(height: AppSpacing.section),
        _sectionTitle(palette, '快照（${_snapshots.length}）'),
        if (_snapshots.isEmpty)
          Text('还没有快照', style: AppText.secondary.copyWith(color: palette.textSecondary))
        else
          for (final snap in _snapshots.take(8))
            ListTile(
              dense: true,
              contentPadding: EdgeInsets.zero,
              leading: Icon(Icons.history, color: palette.textSecondary),
              title: Text(
                '${snap.id} · ${snap.reason}',
                style: AppText.body.copyWith(color: palette.textPrimary),
              ),
              subtitle: Text(
                '${snap.hashes.length} 个文件',
                style: AppText.label.copyWith(color: palette.textSecondary),
              ),
              trailing: TextButton(
                onPressed: _busy ? null : () => _restore(snap),
                child: const Text('恢复'),
              ),
            ),
      ],
    );
  }

  Widget _infoCard(AppPalette palette) {
    return ValueListenableBuilder<ProjectInfo?>(
      valueListenable: ProjectScope.active,
      builder: (context, active, _) {
        final selected = active?.id == _project.id;
        return Container(
          padding: const EdgeInsets.all(AppSpacing.cardPad),
          decoration: BoxDecoration(
            color: palette.surface,
            borderRadius: BorderRadius.circular(AppRadius.medium),
            border: Border.all(
              color: selected ? palette.primary : palette.stroke,
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                selected ? '当前项目' : '未设为当前项目',
                style: AppText.label.copyWith(
                  color: selected ? palette.primary : palette.textSecondary,
                ),
              ),
              const SizedBox(height: AppSpacing.micro),
              SelectableText(
                _project.rootPath,
                style: AppText.label.copyWith(color: palette.textSecondary),
              ),
              if (_sessionHolder.isNotEmpty) ...[
                const SizedBox(height: AppSpacing.micro),
                Text(
                  '会话持有：${_sessionHolder == 'pc' ? '电脑' : '手机'}',
                  style: AppText.label.copyWith(color: palette.textSecondary),
                ),
              ],
              const SizedBox(height: AppSpacing.dense),
              Row(
                children: [
                  OutlinedButton(
                    onPressed: () {
                      ProjectScope.select(_project);
                      setState(() => _status = '已设为当前项目');
                    },
                    child: const Text('设为当前项目'),
                  ),
                ],
              ),
            ],
          ),
        );
      },
    );
  }

  Widget _sectionTitle(AppPalette palette, String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: AppSpacing.dense),
      child: Text(
        text,
        style: AppText.cardTitle.copyWith(color: palette.textPrimary),
      ),
    );
  }
}
