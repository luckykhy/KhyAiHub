// khy-canary: Khy-20261101-132-VPGJTW20
import 'dart:io';

import 'package:flutter/material.dart';

import '../../core/agent/execution_log.dart';
import '../../core/services/audit_log.dart';
import '../../core/services/file_service.dart';
import '../../core/tools/write_diff.dart';
import '../../core/vfs/vfs_archive.dart';
import '../../core/vfs/vfs_route.dart';
import '../../core/vfs/vfs_service.dart';
import '../../data/models/models.dart';
import '../theme/app_colors.dart';
import '../theme/design_tokens.dart';
import 'vfs/vfs_archive_sheet.dart';

/// Structured data for a single tool execution card.
/// Immutable value object — create a new instance on every state transition.
class ToolCardData {
  /// Step index in the execution sequence (1-based)
  final int index;

  /// Raw tool name as registered in the engine (e.g. "exec_shell")
  final String toolName;

  /// Human-readable "verb + target" label for display (e.g. "执行命令: ls -la")
  final String label;

  /// Input arguments (displayed truncated in the card body)
  final Map<String, dynamic> args;

  /// Current execution state
  final ExecState state;

  /// Result output (populated on success)
  final String? output;

  /// Error message (populated on failure)
  final String? error;

  /// Execution duration in ms (null while running/queued)
  final int? durationMs;

  /// When this step started
  final DateTime timestamp;

  /// 写入/编辑类工具的红绿 ± 行；拿不到改动原文时为 null（卡片只说结果）。
  final WriteDiff? diff;

  const ToolCardData({
    required this.index,
    required this.toolName,
    required this.label,
    required this.state,
    this.args = const {},
    this.output,
    this.error,
    this.durationMs,
    required this.timestamp,
    this.diff,
  });

  // ─── Factories ─────────────────────────────────────────────────────

  /// Create a card in "running" state
  static ToolCardData running({
    required int index,
    required String toolName,
    required String label,
    required Map<String, dynamic> args,
    DateTime? at,
  }) {
    return ToolCardData(
      index: index,
      toolName: toolName,
      label: label,
      args: args,
      state: ExecState.running,
      timestamp: at ?? DateTime.now(),
    );
  }

  /// Create a card in "pending evidence" state.
  static ToolCardData pending({
    required int index,
    required String toolName,
    required String label,
    required Map<String, dynamic> args,
    required String output,
    DateTime? at,
  }) {
    return ToolCardData(
      index: index,
      toolName: toolName,
      label: label,
      args: args,
      state: ExecState.pending,
      output: output,
      timestamp: at ?? DateTime.now(),
    );
  }

  /// Create a card in "success" state
  static ToolCardData success({
    required int index,
    required String toolName,
    required String label,
    required Map<String, dynamic> args,
    required String output,
    required int durationMs,
    WriteDiff? diff,
    DateTime? at,
  }) {
    return ToolCardData(
      index: index,
      toolName: toolName,
      label: label,
      args: args,
      state: ExecState.success,
      output: output,
      durationMs: durationMs,
      timestamp: at ?? DateTime.now(),
      diff: diff,
    );
  }

  /// Create a card in "failed" state
  static ToolCardData failed({
    required int index,
    required String toolName,
    required String label,
    required Map<String, dynamic> args,
    required String error,
    required int durationMs,
    DateTime? at,
  }) {
    return ToolCardData(
      index: index,
      toolName: toolName,
      label: label,
      args: args,
      state: ExecState.failed,
      error: error,
      durationMs: durationMs,
      timestamp: at ?? DateTime.now(),
    );
  }

  /// Create a card in "timeout" state
  static ToolCardData timeout({
    required int index,
    required String toolName,
    required String label,
    required Map<String, dynamic> args,
    required int durationMs,
    DateTime? at,
  }) {
    return ToolCardData(
      index: index,
      toolName: toolName,
      label: label,
      args: args,
      state: ExecState.timeout,
      error: '执行超时',
      durationMs: durationMs,
      timestamp: at ?? DateTime.now(),
    );
  }

  /// Create from an [ExecutionStep]
  static ToolCardData fromStep(ExecutionStep step, String label) {
    final data = ToolCardData(
      index: step.index,
      toolName: step.toolName,
      label: label,
      args: step.args,
      state: step.state,
      output: step.output,
      error: step.error,
      timestamp: step.startTime,
    );
    return data.copyWith(durationMs: step.durationMs);
  }

  // ─── Immutability helpers ──────────────────────────────────────────

  ToolCardData copyWith({
    int? index,
    String? toolName,
    String? label,
    Map<String, dynamic>? args,
    ExecState? state,
    String? output,
    String? error,
    int? durationMs,
    DateTime? timestamp,
    WriteDiff? diff,
  }) {
    return ToolCardData(
      index: index ?? this.index,
      toolName: toolName ?? this.toolName,
      label: label ?? this.label,
      args: args ?? this.args,
      state: state ?? this.state,
      output: output ?? this.output,
      error: error ?? this.error,
      durationMs: durationMs ?? this.durationMs,
      timestamp: timestamp ?? this.timestamp,
      diff: diff ?? this.diff,
    );
  }

  bool get isCompleted =>
      state == ExecState.success ||
      state == ExecState.failed ||
      state == ExecState.timeout;

  bool get isRunning => state == ExecState.running;

  /// Status badge text
  String get statusText {
    switch (state) {
      case ExecState.queued:
        return '排队中';
      case ExecState.running:
        return '执行中';
      case ExecState.pending:
        return '待确认';
      case ExecState.success:
        return '${durationMs ?? 0}ms';
      case ExecState.failed:
        return '失败';
      case ExecState.timeout:
        return '超时';
    }
  }

  // ─── Serialization ────────────────────────────────────────────────

  Map<String, dynamic> toJson() => {
    'index': index,
    'tool': toolName,
    'label': label,
    'args': args,
    'state': state.name,
    if (output != null) 'output': output,
    if (error != null) 'error': error,
    if (durationMs != null) 'duration_ms': durationMs,
    'timestamp': timestamp.toIso8601String(),
  };

  factory ToolCardData.fromJson(Map<String, dynamic> json) {
    return ToolCardData(
      index: json['index'] as int? ?? 0,
      toolName: json['tool'] as String? ?? '',
      label: json['label'] as String? ?? json['tool'] as String? ?? '',
      args: (json['args'] as Map<String, dynamic>?) ?? {},
      state: ExecState.values.firstWhere(
        (e) => e.name == json['state'],
        orElse: () => ExecState.queued,
      ),
      output: json['output'] as String?,
      error: json['error'] as String?,
      durationMs: json['duration_ms'] as int?,
      timestamp: json['timestamp'] != null
          ? DateTime.parse(json['timestamp'] as String)
          : DateTime.now(),
    );
  }

  @override
  String toString() =>
      'ToolCardData(#$index $toolName $state ${durationMs ?? '-'}ms)';
}

// ═══════════════════════════════════════════════════════════════════════
// Artifact tile
// ═══════════════════════════════════════════════════════════════════════

/// 聊天产物卡：图片预览、压缩包清单预览、打开、保存、分享。
class ArtifactTile extends StatelessWidget {
  const ArtifactTile({super.key, required this.artifact});

  final MessageAttachment artifact;

  bool get _isRemote =>
      artifact.path.startsWith('http://') ||
      artifact.path.startsWith('https://');

  bool get _isDirectory => artifact.type == AttachmentType.project;

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final canTransfer = !_isRemote && !_isDirectory;
    return Container(
      margin: const EdgeInsets.only(bottom: AppSpacing.dense),
      decoration: BoxDecoration(
        color: palette.surfaceHigh,
        borderRadius: BorderRadius.circular(AppRadius.small),
        border: Border.all(color: palette.stroke, width: AppStroke.thin),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          InkWell(
            onTap: () => _open(context),
            borderRadius: BorderRadius.circular(AppRadius.small),
            child: Padding(
              padding: const EdgeInsets.all(AppSpacing.cardPadNarrow),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  ClipRRect(
                    borderRadius: BorderRadius.circular(AppRadius.small),
                    child: SizedBox(
                      width: 72,
                      height: 72,
                      child: _preview(palette),
                    ),
                  ),
                  const SizedBox(width: AppSpacing.dense),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          artifact.fileName,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: AppText.cardTitleNarrow,
                        ),
                        const SizedBox(height: 2),
                        Text(
                          _metadata(),
                          style: AppText.secondary.copyWith(fontSize: 10),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 4),
                  Icon(
                    Icons.open_in_new,
                    size: 14,
                    color: palette.textSecondary,
                  ),
                ],
              ),
            ),
          ),
          if (canTransfer)
            Padding(
              padding: const EdgeInsets.fromLTRB(4, 0, 4, 4),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton.icon(
                    onPressed: () => _save(context),
                    icon: const Icon(Icons.save_alt_outlined, size: 16),
                    label: const Text('保存'),
                  ),
                  TextButton.icon(
                    onPressed: () => _share(context),
                    icon: const Icon(Icons.share_outlined, size: 16),
                    label: const Text('分享'),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Widget _preview(AppPalette palette) {
    if (artifact.type == AttachmentType.image) {
      if (_isRemote) {
        return Image.network(
          artifact.path,
          fit: BoxFit.cover,
          errorBuilder: (_, _, _) => _placeholder(palette),
        );
      }
      final file = File(artifact.path);
      if (file.existsSync()) {
        return Image.file(
          file,
          fit: BoxFit.cover,
          errorBuilder: (_, _, _) => _placeholder(palette),
        );
      }
    }
    return Icon(_icon(), size: 30, color: palette.primary);
  }

  Widget _placeholder(AppPalette palette) => Icon(
    Icons.image_not_supported_outlined,
    size: 26,
    color: palette.textFaint,
  );

  IconData _icon() {
    if (artifact.type == AttachmentType.archive ||
        VfsArchive.isArchivePath(artifact.path)) {
      return Icons.folder_zip_outlined;
    }
    return switch (artifact.type) {
      AttachmentType.archive => Icons.folder_zip_outlined,
      AttachmentType.project => Icons.folder_outlined,
      AttachmentType.audio => Icons.audiotrack_outlined,
      AttachmentType.video => Icons.videocam_outlined,
      AttachmentType.image => Icons.image_outlined,
      AttachmentType.file => switch (artifact.extension) {
        'pdf' => Icons.picture_as_pdf_outlined,
        'apk' => Icons.android_outlined,
        'txt' || 'md' || 'doc' || 'docx' => Icons.description_outlined,
        'json' ||
        'yaml' ||
        'yml' ||
        'xml' ||
        'dart' ||
        'js' ||
        'ts' ||
        'py' ||
        'java' ||
        'kt' ||
        'html' ||
        'css' => Icons.code,
        _ => Icons.insert_drive_file_outlined,
      },
    };
  }

  String _metadata() {
    final parts = <String>[artifact.formatLabel];
    if (artifact.width != null && artifact.height != null) {
      parts.add('${artifact.width}×${artifact.height}');
    }
    if (artifact.type == AttachmentType.project && artifact.itemCount != null) {
      parts.add('${artifact.itemCount} 项');
    } else if (artifact.type == AttachmentType.archive &&
        artifact.itemCount != null) {
      parts.add('${artifact.itemCount} 项');
    }
    if (artifact.size != null) parts.add(_bytes(artifact.size!));
    if (artifact.verified == false) parts.add('未验证');
    return parts.join(' · ');
  }

  String _bytes(int value) {
    if (value < 1024) return '$value B';
    const units = ['KB', 'MB', 'GB'];
    var n = value / 1024;
    var i = 0;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i++;
    }
    return '${n.toStringAsFixed(n >= 100 ? 0 : 1)} ${units[i]}';
  }

  Future<void> _open(BuildContext context) async {
    if (_isRemote) {
      final result = await FileService.openUrl(artifact.path);
      if (!context.mounted) return;
      if (result['success'] == false) {
        _snack(context, result['message']?.toString() ?? '打开失败');
      }
      return;
    }
    if (_isDirectory) {
      final result = await FileService.openDirectory(artifact.path);
      if (!context.mounted) return;
      if (result['opened'] == false) {
        _snack(context, '没有应用可以打开该目录');
      }
      return;
    }
    if (artifact.type == AttachmentType.archive ||
        VfsArchive.isArchivePath(artifact.path)) {
      await VfsArchiveSheet.show(
        context,
        archivePath: artifact.path,
        parentDir: VfsPath.parent(artifact.path),
      );
      return;
    }
    if (artifact.type == AttachmentType.image) {
      await _showImagePreview(context);
      return;
    }
    final result = await FileService.openFile(artifact.path);
    if (!context.mounted) return;
    if (result['opened'] == false) {
      _snack(context, '没有应用可以打开该产物');
    }
  }

  Future<void> _showImagePreview(BuildContext context) async {
    if (!_isRemote && !File(artifact.path).existsSync()) {
      _snack(context, '图片文件已不存在');
      return;
    }
    final palette = AppPalette.of(context);
    await showDialog<void>(
      context: context,
      builder: (ctx) => Dialog(
        backgroundColor: palette.surface,
        child: SizedBox(
          width: MediaQuery.sizeOf(ctx).width * 0.9,
          height: MediaQuery.sizeOf(ctx).height * 0.72,
          child: Column(
            children: [
              AppBar(
                title: Text(artifact.fileName),
                backgroundColor: Colors.transparent,
                elevation: 0,
              ),
              Expanded(
                child: InteractiveViewer(
                  minScale: 0.5,
                  maxScale: 6,
                  child: _isRemote
                      ? Image.network(
                          artifact.path,
                          fit: BoxFit.contain,
                          errorBuilder: (_, _, _) => _placeholder(palette),
                        )
                      : Image.file(
                          File(artifact.path),
                          fit: BoxFit.contain,
                          errorBuilder: (_, _, _) => _placeholder(palette),
                        ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _save(BuildContext context) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('保存产物副本'),
        content: Text(
          '将复制到 Download/KhyOS，并自动使用不冲突的新文件名。\n\n来源：${artifact.path}',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          ElevatedButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('保存'),
          ),
        ],
      ),
    );
    if (confirmed != true || !context.mounted) return;
    try {
      final result = await VfsService.instance.saveArtifact(
        artifact.path,
        source: AuditSource.user,
      );
      if (context.mounted) {
        _snack(context, result['message']?.toString() ?? '已保存');
      }
    } catch (error) {
      if (context.mounted) {
        _snack(context, '保存失败：$error');
      }
    }
  }

  Future<void> _share(BuildContext context) async {
    try {
      final result = await VfsService.instance.shareArtifact(
        artifact.path,
        source: AuditSource.user,
      );
      if (context.mounted) {
        _snack(context, result['message']?.toString() ?? '已打开分享');
      }
    } catch (error) {
      if (context.mounted) {
        _snack(context, '分享失败：$error');
      }
    }
  }

  void _snack(BuildContext context, String message) {
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(message)));
  }
}

// ═══════════════════════════════════════════════════════════════════════
// Widget
// ═══════════════════════════════════════════════════════════════════════

/// A structured card that displays a single tool execution.
///
/// Usage:
/// ```
/// ToolCard(data: ToolCardData.running(index: 1, ...))
/// ```
class ToolCard extends StatelessWidget {
  final ToolCardData data;
  final bool expandable;

  const ToolCard({super.key, required this.data, this.expandable = true});

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final body = data.isCompleted;

    final card = AnimatedContainer(
      duration: AppDuration.micro,
      curve: AppCurves.standard,
      width: double.infinity,
      decoration: BoxDecoration(
        color: palette.surface,
        borderRadius: BorderRadius.circular(AppRadius.medium),
        border: Border.all(color: _borderColor(palette), width: AppStroke.thin),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // ── Header row ──
          Padding(
            padding: const EdgeInsets.symmetric(
              horizontal: AppSpacing.cardPadNarrow,
              vertical: AppSpacing.inner,
            ),
            child: Row(
              children: [
                _statusIcon(data.state, palette),
                const SizedBox(width: AppSpacing.dense),
                Expanded(
                  child: Text(
                    data.label,
                    style: AppText.cardTitleNarrow.copyWith(
                      color: palette.textPrimary,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                const SizedBox(width: AppSpacing.dense),
                // Duration / status badge
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: AppSpacing.dense,
                    vertical: 2,
                  ),
                  decoration: BoxDecoration(
                    color: _badgeColor(
                      data.state,
                      palette,
                    ).withValues(alpha: 0.12),
                    borderRadius: BorderRadius.circular(AppRadius.pill),
                  ),
                  child: Text(
                    data.statusText,
                    style: AppText.label.copyWith(
                      color: _badgeColor(data.state, palette),
                    ),
                  ),
                ),
                if (expandable && body) ...[
                  const SizedBox(width: 4),
                  Icon(Icons.expand_more, size: 16, color: palette.textFaint),
                ],
              ],
            ),
          ),

          // ── Body (args + output/error) ──
          Padding(
            padding: const EdgeInsets.fromLTRB(
              AppSpacing.cardPadNarrow,
              0,
              AppSpacing.cardPadNarrow,
              AppSpacing.inner,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (data.args.isNotEmpty) _argsRow(data.args, palette),
                // 红绿 ± 行：写入/编辑类工具把改了什么直接摊开，不再只剩一句
                // 「已写入 x」。拿不到改动原文时这里是空的，卡片照常显示结果。
                if (data.diff != null) _diffSection(data.diff!, palette),
                if (data.output != null &&
                    (data.state == ExecState.success || data.state == ExecState.pending))
                  _outputSection(data.output!, palette),
                if (data.error != null) _errorSection(data.error!, palette),
                if (data.isRunning) _runningIndicator(palette),
              ],
            ),
          ),
        ],
      ),
    );

    // 运行态是全 app 唯一发光的卡：光晕只在 running 挂载，节奏在 _BreatheHalo。
    return Padding(
      padding: const EdgeInsets.only(bottom: AppSpacing.dense),
      child: data.isRunning ? _BreatheHalo(child: card) : card,
    );
  }

  // ── Status icon ───────────────────────────────────────────────────

  Widget _statusIcon(ExecState state, AppPalette palette) {
    switch (state) {
      case ExecState.queued:
        return Icon(Icons.schedule, size: 18, color: palette.textFaint);
      case ExecState.running:
        return SizedBox(
          width: 18,
          height: 18,
          child: CircularProgressIndicator(
            strokeWidth: 2,
            color: palette.primary,
          ),
        );
      case ExecState.pending:
        return Icon(Icons.help_outline, size: 18, color: palette.warning);
      case ExecState.success:
        return Icon(Icons.check_circle, size: 18, color: palette.success);
      case ExecState.failed:
        return Icon(Icons.error, size: 18, color: palette.error);
      case ExecState.timeout:
        return Icon(Icons.timer_off, size: 18, color: palette.warning);
    }
  }

  // ── Args row ──────────────────────────────────────────────────────

  Widget _argsRow(Map<String, dynamic> args, AppPalette palette) {
    final text = args.entries.map((e) => '${e.key}: ${e.value}').join('  ');
    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Text(
        text.length > 80 ? '${text.substring(0, 80)}...' : text,
        style: AppText.secondary.copyWith(color: palette.textSecondary),
      ),
    );
  }

  // ── Diff section ──────────────────────────────────────────────────

  Widget _diffSection(WriteDiff diff, AppPalette palette) {
    final mono = AppText.mono;
    return Container(
      margin: const EdgeInsets.only(bottom: 6),
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: palette.surfaceHigh,
        borderRadius: BorderRadius.circular(AppRadius.small),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    diff.filePath.isEmpty ? '改动' : diff.filePath,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppText.label.copyWith(color: palette.textSecondary),
                  ),
                ),
                if (diff.added > 0)
                  Text(
                    '+${diff.added}',
                    style: AppText.label.copyWith(color: palette.success),
                  ),
                if (diff.added > 0 && diff.removed > 0)
                  const SizedBox(width: 6),
                if (diff.removed > 0)
                  Text(
                    '-${diff.removed}',
                    style: AppText.label.copyWith(color: palette.error),
                  ),
              ],
            ),
          ),
          for (final row in diff.rows) _diffRow(row, mono, palette),
        ],
      ),
    );
  }

  Widget _diffRow(WriteDiffRow row, TextStyle mono, AppPalette palette) {
    if (row.kind == 'add' || row.kind == 'del' || row.kind == 'ctx') {
      final isAdd = row.kind == 'add';
      final isDel = row.kind == 'del';
      final num = isAdd ? (row.numNew ?? row.num) : row.num;
      return Container(
        color: isAdd
            ? palette.success.withValues(alpha: 0.10)
            : isDel
            ? palette.error.withValues(alpha: 0.10)
            : null,
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 1),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SizedBox(
              width: 34,
              child: Text(
                num == null ? '' : '$num',
                textAlign: TextAlign.right,
                style: mono.copyWith(color: palette.textFaint),
              ),
            ),
            SizedBox(
              width: 12,
              child: Text(
                isAdd ? '+' : (isDel ? '-' : ' '),
                style: mono.copyWith(
                  color: isAdd
                      ? palette.success
                      : (isDel ? palette.error : palette.textFaint),
                ),
              ),
            ),
            Expanded(
              child: Text(
                row.text.isEmpty ? ' ' : row.text,
                style: mono.copyWith(color: palette.textPrimary),
              ),
            ),
          ],
        ),
      );
    }
    // gap / more / meta：不参与红绿，灰字一行。
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 1),
      child: Text(row.text, style: mono.copyWith(color: palette.textFaint)),
    );
  }

  // ── Output section ────────────────────────────────────────────────

  Widget _outputSection(String output, AppPalette palette) {
    final truncated = output.length > 200
        ? output.substring(0, 200) + '…'
        : output;
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: double.infinity),
      child: Text(
        truncated,
        style: AppText.secondary.copyWith(
          color: palette.textPrimary.withValues(alpha: 0.75),
          height: 1.4,
          fontFamily: 'monospace',
        ),
        maxLines: 4,
        overflow: TextOverflow.ellipsis,
      ),
    );
  }

  // ── Error section ─────────────────────────────────────────────────

  Widget _errorSection(String error, AppPalette palette) {
    return Container(
      padding: const EdgeInsets.all(AppSpacing.dense),
      margin: const EdgeInsets.only(top: 4),
      decoration: BoxDecoration(
        color: palette.error.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(AppRadius.small),
      ),
      child: Text(
        error.length > 200 ? '${error.substring(0, 200)}…' : error,
        style: AppText.secondary.copyWith(color: palette.error, height: 1.4),
        maxLines: 3,
        overflow: TextOverflow.ellipsis,
      ),
    );
  }

  // ── Running indicator ─────────────────────────────────────────────

  Widget _runningIndicator(AppPalette palette) {
    return Row(
      children: [
        SizedBox(
          width: 12,
          height: 12,
          child: CircularProgressIndicator(
            strokeWidth: 2,
            color: palette.primary,
          ),
        ),
        const SizedBox(width: AppSpacing.inner),
        Text(
          '执行中 · 第 ${data.index} 步',
          style: AppText.label.copyWith(color: palette.textSecondary),
        ),
      ],
    );
  }

  // ── Colors ────────────────────────────────────────────────────────

  Color _borderColor(AppPalette palette) {
    switch (data.state) {
      case ExecState.running:
        // 运行中是唯一实色描边 + 呼吸光晕的卡，其余态走状态色 35%。
        return palette.primary;
      case ExecState.success:
        return palette.success.withValues(alpha: 0.35);
      case ExecState.failed:
        return palette.error.withValues(alpha: 0.35);
      case ExecState.timeout:
        return palette.warning.withValues(alpha: 0.35);
      case ExecState.pending:
        return palette.warning.withValues(alpha: 0.35);
      case ExecState.queued:
        return palette.stroke;
    }
  }

  Color _badgeColor(ExecState state, AppPalette palette) {
    switch (state) {
      case ExecState.success:
        return palette.success;
      case ExecState.failed:
        return palette.error;
      case ExecState.timeout:
        return palette.warning;
      case ExecState.pending:
        return palette.warning;
      case ExecState.running:
        return palette.primary;
      case ExecState.queued:
        return palette.textSecondary;
    }
  }
}

/// 运行态呼吸光晕：primary 0.18↔0.38，半程 [AppDuration.breathe]；
/// 系统减弱动效时停在中点，保留「运行中」的静态信号不闪动。
class _BreatheHalo extends StatefulWidget {
  const _BreatheHalo({required this.child});

  final Widget child;

  @override
  State<_BreatheHalo> createState() => _BreatheHaloState();
}

class _BreatheHaloState extends State<_BreatheHalo>
    with SingleTickerProviderStateMixin {
  late final AnimationController _breathe = AnimationController(
    vsync: this,
    duration: AppDuration.breathe,
  );

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final reduced = MediaQuery.maybeOf(context)?.disableAnimations ?? false;
    if (reduced) {
      _breathe.stop();
      _breathe.value = 0.5;
    } else if (!_breathe.isAnimating) {
      _breathe.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    _breathe.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = AppCurves.loop.transform(_breathe.value);
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(AppRadius.medium),
        boxShadow: AppShadows.breathe(t),
      ),
      child: widget.child,
    );
  }
}

/// A summary strip showing the overall execution progress.
/// Displays above the individual cards when multiple tools are running.
class ToolExecutionSummary extends StatelessWidget {
  final List<ToolCardData> cards;

  const ToolExecutionSummary({super.key, required this.cards});

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    if (cards.isEmpty) return const SizedBox.shrink();

    final total = cards.length;
    final done = cards.where((c) => c.isCompleted).length;
    final failed = cards.where((c) => c.state == ExecState.failed).length;
    final running = cards.any((c) => c.isRunning);

    final totalMs = cards
        .map((c) => c.durationMs ?? 0)
        .fold<int>(0, (a, b) => a + b);

    // 底色随整体态势走，跟单卡（surface 底 + 状态描边）拉开层次。
    final Color tone = running
        ? palette.primary
        : failed > 0
        ? palette.error
        : palette.success;

    return AnimatedContainer(
      duration: AppDuration.micro,
      curve: AppCurves.standard,
      padding: const EdgeInsets.symmetric(
        horizontal: AppSpacing.cardPadNarrow,
        vertical: AppSpacing.dense,
      ),
      margin: const EdgeInsets.only(bottom: AppSpacing.dense),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: 0.06),
        borderRadius: BorderRadius.circular(AppRadius.small),
        border: Border.all(color: palette.stroke, width: AppStroke.thin),
      ),
      child: Row(
        children: [
          if (running)
            SizedBox(
              width: 14,
              height: 14,
              child: CircularProgressIndicator(
                strokeWidth: 2,
                color: palette.primary,
              ),
            )
          else
            Icon(
              failed > 0 ? Icons.error_outline : Icons.check_circle_outline,
              size: 14,
              color: tone,
            ),
          const SizedBox(width: AppSpacing.dense),
          Expanded(
            child: Text(
              '工具执行 $done/$total${failed > 0 ? ' · $failed 失败' : ''}',
              style: AppText.secondary.copyWith(
                color: palette.textPrimary.withValues(alpha: 0.85),
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          if (!running && total > 0) ...[
            const SizedBox(width: AppSpacing.dense),
            Text(
              '${totalMs ~/ 1000}.${(totalMs % 1000) ~/ 100}s',
              style: AppText.micro.copyWith(color: palette.textFaint),
            ),
          ],
        ],
      ),
    );
  }
}
