import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';

import '../../core/services/desktop_mirror.dart';
import '../../core/services/device_link_protocol.dart';
import '../theme/app_colors.dart';
import '../theme/design_tokens.dart';

enum DesktopMirrorInputMode { touchpad, direct }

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
  StreamSubscription<DesktopMirrorSnapshot>? _stateSub;
  late final DesktopInputCoalescer _coalescer;
  String _localError = '';
  Size _surfaceSize = Size.zero;
  DesktopMirrorInputMode _inputMode = DesktopMirrorInputMode.touchpad;
  bool _panActive = false;
  Offset? _panPoint;
  Offset? _longPressPoint;
  Offset? _touchpadLastPoint;
  int _lastMoveSentMs = 0;
  int _lastScaleSentMs = 0;
  final TextEditingController _textController = TextEditingController();
  final FocusNode _textFocus = FocusNode();
  final Set<String> _modifiers = <String>{};
  bool _showKeyboard = false;

  int _nowMs() => DateTime.now().millisecondsSinceEpoch;

  @override
  void initState() {
    super.initState();
    _controller = widget.controller ?? DesktopMirrorLinkClient.instance;
    _snapshot = _controller.state;
    _coalescer = DesktopInputCoalescer(send: _sendFrame);
    _stateSub = _controller.stateStream.listen((snapshot) {
      if (!mounted) return;
      setState(() {
        _snapshot = snapshot;
        if (_inputMode == DesktopMirrorInputMode.touchpad &&
            snapshot.isActive &&
            _controller.controlConfirmed &&
            !snapshot.relativeInputSupported) {
          _inputMode = DesktopMirrorInputMode.direct;
          _localError = '电脑端未 advertised 相对触控板能力，已回退为直接点按；更新电脑端后可恢复触控板。';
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
    _stateSub?.cancel();
    _coalescer.dispose();
    _textController.dispose();
    _textFocus.dispose();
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
      quality: 60,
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

  void _sendFrame(Map<String, dynamic> frame) {
    if (!_controller.controlConfirmed) {
      if (mounted) {
        setState(() {
          _localError = '本次投屏未确认允许反向操控电脑（CONTROL_FORBIDDEN）：请停止后重新开始投屏并在确认弹窗中勾选「允许反向操控电脑」';
        });
      }
      return;
    }
    final result = _controller.sendInput(
      kind: frame['kind'] as String,
      mode: frame['mode'] as String?,
      source: frame['source'] as String?,
      dx: (frame['dx'] as num?)?.toDouble(),
      dy: (frame['dy'] as num?)?.toDouble(),
      x: (frame['x'] as num?)?.toDouble(),
      y: (frame['y'] as num?)?.toDouble(),
      x2: (frame['x2'] as num?)?.toDouble(),
      y2: (frame['y2'] as num?)?.toDouble(),
      deltaX: (frame['delta_x'] as num?)?.toInt(),
      deltaY: (frame['delta_y'] as num?)?.toInt(),
      button: frame['button'] as String?,
      text: frame['text'] as String?,
      key: frame['key'] as String?,
    );
    if (!mounted) return;
    if (!result.ok) {
      setState(() => _localError = result.failureText);
    } else if (_localError.isNotEmpty) {
      setState(() => _localError = '');
    }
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
    _sendFrame(<String, dynamic>{
      'kind': kind,
      'source': 'direct',
      'x': x,
      'y': y,
      if (x2 != null) 'x2': x2,
      if (y2 != null) 'y2': y2,
      if (deltaX != null) 'delta_x': deltaX,
      if (deltaY != null) 'delta_y': deltaY,
      if (button != null) 'button': button,
    });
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

  void _handleTouchpadTapUp(TapUpDetails details) {
    _coalescer.event(<String, dynamic>{
      'kind': 'tap',
      'mode': 'relative',
      'source': 'touchpad',
    });
  }

  void _handleTouchpadDoubleTapDown(TapDownDetails details) {
    _coalescer.event(<String, dynamic>{
      'kind': 'click',
      'mode': 'relative',
      'source': 'touchpad',
      'button': 'left',
    });
  }

  void _handleTouchpadScaleStart(ScaleStartDetails details) {
    _touchpadLastPoint = details.localFocalPoint;
  }

  void _handleTouchpadScaleUpdate(ScaleUpdateDetails details) {
    if (details.pointerCount >= 2) {
      final now = _nowMs();
      if (now - _lastScaleSentMs < 50) return;
      final dy = (details.focalPointDelta.dy / 40).round().clamp(-10, 10).toInt();
      final dx = (details.focalPointDelta.dx / 40).round().clamp(-10, 10).toInt();
      if (dy == 0 && dx == 0) return;
      _lastScaleSentMs = now;
      _coalescer.event(<String, dynamic>{
        'kind': 'scroll',
        'mode': 'relative',
        'source': 'touchpad',
        'delta_x': dx,
        'delta_y': dy,
      });
      return;
    }
    final last = _touchpadLastPoint;
    if (last == null) return;
    final delta = details.localFocalPoint - last;
    _touchpadLastPoint = details.localFocalPoint;
    if (delta.distance < 0.2) return;
    _coalescer.move(delta.dx * 1.25, delta.dy * 1.25);
  }

  void _handleTouchpadScaleEnd(ScaleEndDetails details) {
    _touchpadLastPoint = null;
    _coalescer.flush();
  }

  void _sendText() {
    final text = _textController.text;
    if (text.trim().isEmpty) return;
    _coalescer.event(<String, dynamic>{
      'kind': 'text',
      'source': 'keyboard',
      'text': text,
    });
    _textController.clear();
  }

  void _sendKey(String key) {
    final parts = <String>[
      ..._modifiers,
      if (!_modifiers.contains(key)) key,
    ];
    _coalescer.event(<String, dynamic>{
      'kind': 'key',
      'source': 'keyboard',
      'key': parts.join('+'),
    });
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
            Row(
              children: [
                Expanded(
                  child: SegmentedButton<DesktopMirrorInputMode>(
                    segments: const [
                      ButtonSegment(
                        value: DesktopMirrorInputMode.touchpad,
                        icon: Icon(Icons.touch_app, size: 18),
                        label: Text('触控板'),
                      ),
                      ButtonSegment(
                        value: DesktopMirrorInputMode.direct,
                        icon: Icon(Icons.my_location, size: 18),
                        label: Text('点按'),
                      ),
                    ],
                    selected: <DesktopMirrorInputMode>{_inputMode},
                    onSelectionChanged: (selection) {
                      _coalescer.flush();
                      setState(() => _inputMode = selection.first);
                    },
                  ),
                ),
                const SizedBox(width: AppSpacing.dense),
                IconButton.filledTonal(
                  key: const Key('desktop-mirror-keyboard-toggle'),
                  tooltip: _showKeyboard ? '收起键盘' : '打开键盘',
                  onPressed: busy
                      ? () {
                          _coalescer.flush();
                          setState(() => _showKeyboard = !_showKeyboard);
                        }
                      : null,
                  icon: Icon(_showKeyboard ? Icons.keyboard_hide : Icons.keyboard),
                ),
              ],
            ),
            if (_showKeyboard && busy) ...[
              const SizedBox(height: AppSpacing.dense),
              _keyboardToolbar(palette),
            ],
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

  Widget _keyboardToolbar(AppPalette palette) {
    final keys = <String>[
      'Esc', 'Tab', 'Enter', 'Backspace', 'Delete',
      'Left', 'Up', 'Down', 'Right', 'Home', 'End', 'PageUp', 'PageDown',
    ];
    return Container(
      key: const Key('desktop-mirror-keyboard-toolbar'),
      padding: const EdgeInsets.all(AppSpacing.cardPad),
      decoration: BoxDecoration(
        color: palette.surface,
        borderRadius: BorderRadius.circular(AppRadius.medium),
        border: Border.all(color: palette.stroke, width: AppStroke.thin),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: TextField(
                  key: const Key('desktop-mirror-text-input'),
                  controller: _textController,
                  focusNode: _textFocus,
                  minLines: 1,
                  maxLines: 3,
                  textInputAction: TextInputAction.send,
                  onSubmitted: (_) => _sendText(),
                  decoration: const InputDecoration(
                    hintText: '输入文字发送到电脑',
                    border: OutlineInputBorder(),
                    isDense: true,
                  ),
                ),
              ),
              const SizedBox(width: AppSpacing.dense),
              IconButton.filled(
                key: const Key('desktop-mirror-text-send'),
                tooltip: '发送文字',
                onPressed: _sendText,
                icon: const Icon(Icons.send),
              ),
            ],
          ),
          const SizedBox(height: AppSpacing.dense),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              for (final modifier in const ['Ctrl', 'Alt', 'Shift', 'Win'])
                FilterChip(
                  label: Text(modifier),
                  selected: _modifiers.contains(modifier.toLowerCase()),
                  onSelected: (selected) {
                    setState(() {
                      if (selected) {
                        _modifiers.add(modifier.toLowerCase());
                      } else {
                        _modifiers.remove(modifier.toLowerCase());
                      }
                    });
                  },
                ),
              for (final key in keys)
                ActionChip(
                  label: Text(key),
                  onPressed: () => _sendKey(key),
                ),
              ActionChip(
                label: const Text('Back'),
                onPressed: () => _coalescer.event(<String, dynamic>{
                  'kind': 'back',
                  'source': 'keyboard',
                }),
              ),
              ActionChip(
                label: const Text('Win Home'),
                onPressed: () => _coalescer.event(<String, dynamic>{
                  'kind': 'home',
                  'source': 'keyboard',
                }),
              ),
            ],
          ),
        ],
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
              'fps目标=${_snapshot.fps} · 实测=${_snapshot.renderedFps} · '
              '输入RTT=${_snapshot.inputRttMs}ms · 丢帧=${_snapshot.droppedFrames} · '
              '传输=${_snapshot.transport.isEmpty ? '未知' : _snapshot.transport} · '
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
    final showImage = _snapshot.isActive && _snapshot.frameBytes > 0;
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
    final touchpad = _inputMode == DesktopMirrorInputMode.touchpad;
    return Container(
      key: const Key('desktop-mirror-surface'),
      decoration: decoration,
      clipBehavior: Clip.antiAlias,
      child: AspectRatio(
        aspectRatio: aspect,
        child: LayoutBuilder(
          builder: (context, constraints) {
            _surfaceSize = Size(constraints.maxWidth, constraints.maxHeight);
            final cursorVisible = _controller.controlConfirmed &&
                (_snapshot.cursorX > 0 || _snapshot.cursorY > 0);
            return Listener(
              onPointerSignal: touchpad ? null : _handlePointerSignal,
              child: GestureDetector(
                key: const Key('desktop-mirror-gesture-layer'),
                behavior: HitTestBehavior.opaque,
                onTapUp: touchpad ? _handleTouchpadTapUp : _handleTapUp,
                onDoubleTapDown: touchpad ? _handleTouchpadDoubleTapDown : _handleDoubleTapDown,
                onDoubleTap: () {},
                onLongPressStart: touchpad ? null : _handleLongPressStart,
                onLongPressEnd: touchpad ? null : _handleLongPressEnd,
                onScaleStart: touchpad ? _handleTouchpadScaleStart : _handleScaleStart,
                onScaleUpdate: touchpad ? _handleTouchpadScaleUpdate : _handleScaleUpdate,
                onScaleEnd: touchpad ? _handleTouchpadScaleEnd : _handleScaleEnd,
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    _DesktopMirrorFrameView(
                      key: const Key('desktop-mirror-frame-view'),
                      controller: _controller,
                    ),
                    if (cursorVisible)
                      Positioned(
                        left: (_snapshot.cursorX * constraints.maxWidth - 10).clamp(0, constraints.maxWidth - 20),
                        top: (_snapshot.cursorY * constraints.maxHeight - 10).clamp(0, constraints.maxHeight - 20),
                        child: IgnorePointer(
                          child: Container(
                            key: const Key('desktop-mirror-local-cursor'),
                            width: 20,
                            height: 20,
                            decoration: BoxDecoration(
                              color: palette.primary.withValues(alpha: 0.28),
                              shape: BoxShape.circle,
                              border: Border.all(color: palette.primary, width: 2),
                            ),
                          ),
                        ),
                      ),
                  ],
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

class _DesktopMirrorFrameView extends StatefulWidget {
  const _DesktopMirrorFrameView({super.key, required this.controller});

  final DesktopMirrorController controller;

  @override
  State<_DesktopMirrorFrameView> createState() => _DesktopMirrorFrameViewState();
}

class _DesktopMirrorFrameViewState extends State<_DesktopMirrorFrameView> {
  StreamSubscription<DesktopMirrorFrame>? _sub;
  DesktopMirrorFrame? _latest;
  DesktopMirrorFrame? _displayed;
  bool _decodeInFlight = false;
  bool _pumpScheduled = false;
  String _error = '';

  @override
  void initState() {
    super.initState();
    _latest = widget.controller.latestFrame;
    _displayed = _latest;
    _decodeInFlight = _latest != null;
    _sub = widget.controller.frames.listen(_onFrame);
  }

  void _onFrame(DesktopMirrorFrame frame) {
    _latest = frame;
    _pumpLatest();
  }

  void _pumpLatest() {
    if (!mounted || _decodeInFlight || _latest == null || identical(_latest, _displayed)) return;
    final frame = _latest!;
    setState(() {
      _displayed = frame;
      _decodeInFlight = true;
      _error = '';
    });
  }

  void _onDecoded() {
    _decodeInFlight = false;
    if (!identical(_latest, _displayed) && !_pumpScheduled) {
      _pumpScheduled = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _pumpScheduled = false;
        _pumpLatest();
      });
    }
  }

  @override
  void dispose() {
    _sub?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (_error.isNotEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(AppSpacing.dense),
          child: Text(
            _error,
            key: const Key('desktop-mirror-image-error'),
            style: AppText.secondary.copyWith(color: AppPalette.of(context).error),
          ),
        ),
      );
    }
    final frame = _displayed;
    if (frame == null) {
      return const Center(
        child: CircularProgressIndicator(key: Key('desktop-mirror-image-loading')),
      );
    }
    return Image.memory(
      frame.bytes,
      key: const Key('desktop-mirror-image'),
      fit: BoxFit.contain,
      gaplessPlayback: true,
      frameBuilder: (context, child, decoded, synchronous) {
        if (decoded != null) _onDecoded();
        return child;
      },
      errorBuilder: (context, error, stackTrace) {
        _decodeInFlight = false;
        _error = '桌面帧解码失败：收到的 JPEG 无法解码，请等待下一帧或检查电脑端采集质量';
        return Center(
          child: Padding(
            padding: const EdgeInsets.all(AppSpacing.dense),
            child: Text(
              _error,
              key: const Key('desktop-mirror-image-error'),
              style: AppText.secondary.copyWith(color: AppPalette.of(context).error),
            ),
          ),
        );
      },
    );
  }
}
