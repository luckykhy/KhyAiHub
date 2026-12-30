import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';

import '../../core/services/desktop_mirror.dart';
import '../../core/services/device_link_protocol.dart';
import '../theme/app_colors.dart';
import '../theme/design_tokens.dart';

/// F-11 电脑桌面投屏页：确认后拉取电脑桌面 JPEG 帧，手势映射为归一化
/// `desktop:input`（tap/down/move/up/click/scroll），可随时停止并清空缓冲。
class DesktopMirrorScreen extends StatefulWidget {
  const DesktopMirrorScreen({super.key, this.controller});

  /// Injectable for tests; production uses [DesktopMirrorRuntime.instance].
  final DesktopMirrorController? controller;

  @override
  State<DesktopMirrorScreen> createState() => _DesktopMirrorScreenState();
}

class _DesktopMirrorScreenState extends State<DesktopMirrorScreen> {
  late final DesktopMirrorController _controller;
  DesktopMirrorSnapshot _snapshot = const DesktopMirrorSnapshot();
  DesktopMirrorFrame? _frame;
  StreamSubscription<DesktopMirrorFrame>? _frameSub;
  StreamSubscription<DesktopMirrorSnapshot>? _stateSub;
  String _localError = '';
  Size _surfaceSize = Size.zero;
  bool _panActive = false;
  Offset? _panPoint;
  Offset? _longPressPoint;
  int _lastMoveSentMs = 0;
  int _lastScaleSentMs = 0;

  int _nowMs() => DateTime.now().millisecondsSinceEpoch;

  @override
  void initState() {
    super.initState();
    _controller = widget.controller ?? DesktopMirrorLinkClient.instance;
    _snapshot = _controller.state;
    _frame = _controller.latestFrame;
    _frameSub = _controller.frames.listen((frame) {
      if (!mounted) return;
      setState(() => _frame = frame);
    });
    _stateSub = _controller.stateStream.listen((snapshot) {
      if (!mounted) return;
      setState(() {
        _snapshot = snapshot;
        if (!snapshot.isActive || snapshot.isStopped || snapshot.isError) {
          _frame = null;
        }
      });
    });
    final controller = _controller;
    if (controller is DesktopMirrorRuntime) {
      unawaited(controller.ensureStarted());
    }
  }

  @override
  void dispose() {
    _frameSub?.cancel();
    _stateSub?.cancel();
    if (_snapshot.isPending || _snapshot.isActive) {
      unawaited(_controller.stopMirror(reason: 'screen_closed'));
    }
    super.dispose();
  }

  Future<void> _confirmAndStart() async {
    if (!_snapshot.canStart) return;
    var allowControl = false;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setLocal) => AlertDialog(
          title: const Text('确认开始投屏'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                '电脑桌面画面将实时传到本机，仅在本页显示；停止后画面缓冲会立即清空。请确认这是你自己的电脑。',
              ),
              const SizedBox(height: 12),
              CheckboxListTile(
                key: const Key('desktop-mirror-allow-control'),
                contentPadding: EdgeInsets.zero,
                value: allowControl,
                onChanged: (value) => setLocal(() => allowControl = value == true),
                title: const Text('允许反向操控电脑（鼠标/键盘）'),
                subtitle: const Text('默认关闭；开启后本机手势会注入电脑键鼠'),
              ),
            ],
          ),
          actions: [
            TextButton(
              key: const Key('desktop-mirror-cancel'),
              onPressed: () => Navigator.of(ctx).pop(false),
              child: const Text('取消'),
            ),
            FilledButton(
              key: const Key('desktop-mirror-confirm'),
              onPressed: () => Navigator.of(ctx).pop(true),
              child: const Text('确认开始'),
            ),
          ],
        ),
      ),
    );
    if (confirmed != true) return;
    final result = await _controller.startMirror(
      confirmed: true,
      allowControl: allowControl,
      fps: DeviceLinkLimits.desktopDefaultFps,
      quality: 70,
      maxWidth: DeviceLinkLimits.desktopMaxLongSide,
    );
    if (!mounted) return;
    setState(() {
      _snapshot = _controller.state;
      if (!result.ok) {
        _localError = result.failureText;
      } else {
        _localError = '';
      }
    });
    if (!result.ok) _showSnack(result.failureText);
  }

  Future<void> _stop() async {
    final result = await _controller.stopMirror(reason: 'user_stop');
    if (!mounted) return;
    setState(() {
      _snapshot = _controller.state;
      _frame = null;
      if (!result.ok) _localError = result.failureText;
      _panActive = false;
      _panPoint = null;
    });
  }

  void _showSnack(String text) {
    if (text.trim().isEmpty) return;
    final messenger = ScaffoldMessenger.maybeOf(context);
    messenger?.showSnackBar(SnackBar(content: Text(text)));
  }

  ({double x, double y})? _normalize(Offset local) {
    if (_surfaceSize.width <= 0 || _surfaceSize.height <= 0) return null;
    return DesktopMirrorGeometry.normalizePoint(
      localX: local.dx,
      localY: local.dy,
      viewportWidth: _surfaceSize.width,
      viewportHeight: _surfaceSize.height,
      imageWidth: _snapshot.width,
      imageHeight: _snapshot.height,
    );
  }

  void _emitInput(
    String kind,
    double x,
    double y, {
    double? x2,
    double? y2,
    int? deltaX,
    int? deltaY,
    String? button,
  }) {
    if (!_controller.controlConfirmed) {
      if (mounted) {
        setState(() {
          _localError = '本次投屏未确认允许反向操控电脑（CONTROL_FORBIDDEN）：请停止后重新开始投屏并在确认弹窗中勾选「允许反向操控电脑」';
        });
      }
      return;
    }
    final result = _controller.sendInput(
      kind: kind,
      x: x,
      y: y,
      x2: x2,
      y2: y2,
      deltaX: deltaX,
      deltaY: deltaY,
      button: button,
    );
    if (!mounted) return;
    if (!result.ok) {
      setState(() => _localError = result.failureText);
    } else if (_localError.isNotEmpty) {
      setState(() => _localError = '');
    }
  }

  void _handleTapUp(TapUpDetails details) {
    final p = _normalize(details.localPosition);
    if (p == null) return;
    _emitInput('tap', p.x, p.y);
  }

  void _handleDoubleTapDown(TapDownDetails details) {
    final p = _normalize(details.localPosition);
    if (p == null) return;
    _emitInput('click', p.x, p.y, button: 'left');
  }

  void _handleLongPressStart(LongPressStartDetails details) {
    final p = _normalize(details.localPosition);
    if (p == null) return;
    final normalized = Offset(p.x, p.y);
    _longPressPoint = normalized;
    _emitInput('down', normalized.dx, normalized.dy, button: 'left');
  }

  void _handleLongPressEnd(LongPressEndDetails details) {
    final normalized = _normalize(details.localPosition);
    final point = normalized != null ? Offset(normalized.x, normalized.y) : _longPressPoint;
    _longPressPoint = null;
    if (point == null) return;
    _emitInput('up', point.dx, point.dy, button: 'left');
  }

  void _handleScaleStart(ScaleStartDetails details) {
    _lastScaleSentMs = 0;
    if (details.pointerCount >= 2) {
      _panActive = false;
      return;
    }
    final p = _normalize(details.localFocalPoint);
    if (p == null) return;
    _panActive = true;
    _panPoint = Offset(p.x, p.y);
    _emitInput('down', p.x, p.y, button: 'left');
  }

  void _handleScaleUpdate(ScaleUpdateDetails details) {
    if (details.pointerCount >= 2) {
      final now = _nowMs();
      if (now - _lastScaleSentMs < 50) return;
      final p = _normalize(details.localFocalPoint);
      if (p == null) return;
      final dy = (details.focalPointDelta.dy / 40).round().clamp(-10, 10).toInt();
      final dx = (details.focalPointDelta.dx / 40).round().clamp(-10, 10).toInt();
      if (dy == 0 && dx == 0) return;
      _lastScaleSentMs = now;
      _emitInput('scroll', p.x, p.y, deltaX: dx, deltaY: dy);
      return;
    }
    if (!_panActive) return;
    final now = _nowMs();
    if (now - _lastMoveSentMs < 33) return;
    final p = _normalize(details.localFocalPoint);
    if (p == null) return;
    _lastMoveSentMs = now;
    _panPoint = Offset(p.x, p.y);
    _emitInput('move', p.x, p.y);
  }

  void _handleScaleEnd(ScaleEndDetails details) {
    if (!_panActive) return;
    _panActive = false;
    final point = _panPoint;
    _panPoint = null;
    if (point == null) return;
    _emitInput('up', point.dx, point.dy, button: 'left');
  }

  void _handlePointerSignal(PointerSignalEvent event) {
    if (event is! PointerScrollEvent) return;
    final p = _normalize(event.localPosition);
    if (p == null) return;
    final dy = (event.scrollDelta.dy / 40).round().clamp(-10, 10).toInt();
    final dx = (event.scrollDelta.dx / 40).round().clamp(-10, 10).toInt();
    if (dy == 0 && dx == 0) return;
    _emitInput('scroll', p.x, p.y, deltaX: dx, deltaY: dy);
  }

  String _stateLabel(String state) {
    switch (state) {
      case DesktopMirrorStates.pending:
        return '等待电脑端采集';
      case DesktopMirrorStates.active:
        return '正在投屏';
      case DesktopMirrorStates.stopped:
        return '已停止';
      case DesktopMirrorStates.error:
        return '出错';
      default:
        return '未开始（默认关闭）';
    }
  }

  String get _errorSummary {
    if (_localError.isNotEmpty) return _localError;
    if (_snapshot.lastErrorMessage.isNotEmpty) return _snapshot.lastErrorMessage;
    if (!_snapshot.lastAckOk && _snapshot.lastAckCode.isNotEmpty) {
      final msg = _snapshot.lastAckMessage.isEmpty ? '电脑端拒绝了输入' : _snapshot.lastAckMessage;
      return '输入回执失败（seq=${_snapshot.lastAckSeq}，${_snapshot.lastAckCode}）：$msg';
    }
    return '无';
  }

  @override
  Widget build(BuildContext context) {
    final palette = AppPalette.of(context);
    final busy = _snapshot.isPending || _snapshot.isActive;
    return Scaffold(
      appBar: AppBar(title: const Text('电脑投屏到手机')),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(AppSpacing.page),
          children: [
            _statusCard(palette),
            const SizedBox(height: AppSpacing.dense),
            Row(
              children: [
                Expanded(
                  child: FilledButton.icon(
                    key: const Key('desktop-mirror-start'),
                    onPressed: _snapshot.canStart ? _confirmAndStart : null,
                    icon: const Icon(Icons.desktop_windows_outlined, size: 18),
                    label: const Text('开始投屏'),
                  ),
                ),
                const SizedBox(width: AppSpacing.dense),
                Expanded(
                  child: OutlinedButton.icon(
                    key: const Key('desktop-mirror-stop'),
                    onPressed: busy ? _stop : null,
                    icon: const Icon(Icons.stop_circle_outlined, size: 18),
                    label: const Text('停止投屏'),
                  ),
                ),
              ],
            ),
            const SizedBox(height: AppSpacing.dense),
            _metricsCard(palette),
            const SizedBox(height: AppSpacing.dense),
            _surface(palette),
            const SizedBox(height: AppSpacing.page),
          ],
        ),
      ),
    );
  }

  Widget _statusCard(AppPalette palette) {
    final tone = _snapshot.isError
        ? palette.error
        : (_snapshot.isActive
            ? palette.success
            : (_snapshot.isPending ? palette.warning : palette.textSecondary));
    return Container(
      padding: const EdgeInsets.all(AppSpacing.cardPad),
      decoration: BoxDecoration(
        color: tone.withValues(alpha: AppAlpha.weakFill),
        borderRadius: BorderRadius.circular(AppRadius.medium),
        border: Border.all(
          color: tone.withValues(alpha: AppAlpha.strokeWeak),
          width: AppStroke.thin,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                _snapshot.isActive
                    ? Icons.desktop_windows_outlined
                    : (_snapshot.isError
                        ? Icons.error_outline
                        : (_snapshot.isPending
                            ? Icons.hourglass_top_outlined
                            : Icons.visibility_off_outlined)),
                size: 22,
                color: tone,
              ),
              const SizedBox(width: AppSpacing.dense),
              Expanded(
                child: Text(
                  '桌面投屏：${_stateLabel(_snapshot.state)}',
                  key: const Key('desktop-mirror-state'),
                  style: AppText.cardTitle.copyWith(color: tone),
                ),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.dense),
          Text(
            _snapshot.noticeText,
            key: const Key('desktop-mirror-notice'),
            style: AppText.secondary.copyWith(color: palette.textSecondary),
          ),
          const SizedBox(height: AppSpacing.dense),
          Wrap(
            spacing: AppSpacing.dense,
            runSpacing: AppSpacing.micro,
            children: [
              _pill(palette, '状态：${_snapshot.state}'),
              _pill(palette, '帧率目标：${_snapshot.fps} fps'),
              _pill(palette, '尺寸：${_snapshot.width}x${_snapshot.height}'),
              _pill(
                palette,
                '操控授权：${_controller.controlConfirmed ? '已允许' : '未允许（默认）'}',
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _metricsCard(AppPalette palette) {
    return _card(palette, [
      Padding(
        padding: const EdgeInsets.symmetric(vertical: AppSpacing.dense),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'fps=${_snapshot.fps} · 质量=${_snapshot.quality} · 最大长边=${_snapshot.maxWidth} · '
              '尺寸=${_snapshot.width}x${_snapshot.height} · 帧=${_snapshot.frames} · '
              'seq=${_snapshot.lastSeq} · 字节=${_snapshot.frameBytes}',
              key: const Key('desktop-mirror-metrics'),
              style: AppText.micro.copyWith(color: palette.textSecondary),
            ),
            const SizedBox(height: AppSpacing.micro),
            Text(
              '最近错误：$_errorSummary',
              key: const Key('desktop-mirror-last-error'),
              style: AppText.micro.copyWith(color: palette.textSecondary),
            ),
          ],
        ),
      ),
    ]);
  }

  Widget _surface(AppPalette palette) {
    final frame = _frame;
    final showImage = frame != null && frame.bytes.isNotEmpty && _snapshot.isActive;
    final decoration = BoxDecoration(
      color: palette.surface,
      borderRadius: BorderRadius.circular(AppRadius.medium),
      border: Border.all(color: palette.stroke, width: AppStroke.thin),
    );
    if (!showImage) {
      return Container(
        key: const Key('desktop-mirror-surface'),
        constraints: const BoxConstraints(minHeight: 240),
        decoration: decoration,
        clipBehavior: Clip.antiAlias,
        child: _placeholder(palette),
      );
    }
    final rawAspect = _snapshot.width > 0 && _snapshot.height > 0
        ? _snapshot.width / _snapshot.height
        : 16 / 9;
    final aspect = rawAspect.clamp(0.5, 3.0).toDouble();
    return Container(
      key: const Key('desktop-mirror-surface'),
      decoration: decoration,
      clipBehavior: Clip.antiAlias,
      child: AspectRatio(
        aspectRatio: aspect,
        child: LayoutBuilder(
          builder: (context, constraints) {
            _surfaceSize = Size(constraints.maxWidth, constraints.maxHeight);
            return Listener(
              onPointerSignal: _handlePointerSignal,
              child: GestureDetector(
                key: const Key('desktop-mirror-gesture-layer'),
                behavior: HitTestBehavior.opaque,
                onTapUp: _handleTapUp,
                onDoubleTapDown: _handleDoubleTapDown,
                onDoubleTap: () {},
                onLongPressStart: _handleLongPressStart,
                onLongPressEnd: _handleLongPressEnd,
                onScaleStart: _handleScaleStart,
                onScaleUpdate: _handleScaleUpdate,
                onScaleEnd: _handleScaleEnd,
                child: Image.memory(
                  frame.bytes,
                  key: const Key('desktop-mirror-image'),
                  fit: BoxFit.contain,
                  gaplessPlayback: true,
                  errorBuilder: (context, error, stackTrace) => Center(
                    child: Padding(
                      padding: const EdgeInsets.all(AppSpacing.dense),
                      child: Text(
                        '桌面帧解码失败：收到的 JPEG 无法解码，请等待下一帧或检查电脑端采集质量',
                        key: const Key('desktop-mirror-image-error'),
                        style: AppText.secondary.copyWith(color: palette.error),
                      ),
                    ),
                  ),
                ),
              ),
            );
          },
        ),
      ),
    );
  }

  Widget _placeholder(AppPalette palette) {
    final String text;
    final IconData icon;
    if (_snapshot.isPending) {
      text = '等待电脑端桌面端开始采集：已发送开始请求，请确认电脑端 Khy OS 桌面端正在运行';
      icon = Icons.hourglass_top_outlined;
    } else if (_snapshot.isActive) {
      text = '电脑端已开始投屏但尚未收到首帧：正在等待桌面端首帧（已收到 0 帧），若持续无画面请检查电脑端屏幕录制权限';
      icon = Icons.image_outlined;
    } else if (_snapshot.isStopped) {
      text = '投屏已停止：画面缓冲已清空，点击「开始投屏」可重新开始';
      icon = Icons.stop_screen_share_outlined;
    } else if (_snapshot.isError) {
      text = _snapshot.noticeText;
      icon = Icons.error_outline;
    } else {
      text = '点击「开始投屏」并在确认弹窗中同意后，电脑画面才会传到本机';
      icon = Icons.desktop_windows_outlined;
    }
    return Padding(
      key: const Key('desktop-mirror-placeholder'),
      padding: const EdgeInsets.all(AppSpacing.section),
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 42, color: palette.textSecondary),
            const SizedBox(height: AppSpacing.dense),
            Text(
              text,
              textAlign: TextAlign.center,
              style: AppText.secondary.copyWith(color: palette.textSecondary),
            ),
          ],
        ),
      ),
    );
  }

  Widget _pill(AppPalette palette, String text) {
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: AppSpacing.inner,
        vertical: AppSpacing.micro,
      ),
      decoration: BoxDecoration(
        color: palette.primary.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(AppRadius.pill),
      ),
      child: Text(
        text,
        style: AppText.micro.copyWith(color: palette.primary),
      ),
    );
  }

  Widget _card(AppPalette palette, List<Widget> children) {
    return Material(
      color: palette.surface,
      elevation: 0,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AppRadius.medium),
        side: BorderSide(color: palette.stroke, width: AppStroke.thin),
      ),
      child: Padding(
        padding: const EdgeInsets.all(AppSpacing.dense),
        child: Column(children: children),
      ),
    );
  }
}
