import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';

/// Natural blink rhythm for the mobile pet card.
///
/// Parameters match desktop/src/renderer/pet/petBlink.ts and
/// web/ai-frontend/src/utils/petBlink.js: closed 90–180ms, ~16% double blinks,
/// regular gaps 2.6–7.6s with ~22% longer pauses of 9–16s. Phase is driven by
/// a monotonic [Stopwatch] so a throttled tick always recovers to open eyes.
const int kPetBlinkMinMs = 2600;
const int kPetBlinkMaxMs = 7600;
const int kPetBlinkPauseChancePercent = 22;
const int kPetBlinkPauseMinMs = 9000;
const int kPetBlinkPauseMaxMs = 16000;
const int kPetBlinkClosedMinMs = 90;
const int kPetBlinkClosedMaxMs = 180;
const int kPetDoubleBlinkChancePercent = 16;
const int kPetDoubleGapMinMs = 70;
const int kPetDoubleGapMaxMs = 150;
const Duration kPetBlinkTick = Duration(milliseconds: 40);

class KhyPetFaceAnchor {
  const KhyPetFaceAnchor({
    required this.eyeU,
    required this.eyeSep,
    required this.eyeV,
    required this.eyeW,
    required this.eyeH,
    required this.lidColor,
    required this.lashColor,
  });

  final double eyeU;
  final double eyeSep;
  final double eyeV;
  final double eyeW;
  final double eyeH;
  final Color lidColor;
  final Color lashColor;
}

/// Eye anchors measured on the 512px cutouts, identical to
/// desktop/src/renderer/pet/petEmote.ts.
const Map<String, KhyPetFaceAnchor> kPetFaceAnchors = <String, KhyPetFaceAnchor>{
  'female': KhyPetFaceAnchor(
    eyeU: 0.4945,
    eyeSep: 0.0495,
    eyeV: 0.3,
    eyeW: 0.075,
    eyeH: 0.056,
    lidColor: Color(0xFFEBCCC6),
    lashColor: Color(0xD94A3A38),
  ),
  'male': KhyPetFaceAnchor(
    eyeU: 0.491,
    eyeSep: 0.071,
    eyeV: 0.307,
    eyeW: 0.078,
    eyeH: 0.052,
    lidColor: Color(0xFFF7CBAC),
    lashColor: Color(0xD9342C28),
  ),
  'koi': KhyPetFaceAnchor(
    eyeU: 0.4885,
    eyeSep: 0.0955,
    eyeV: 0.373,
    eyeW: 0.092,
    eyeH: 0.068,
    lidColor: Color(0xFFFDC347),
    lashColor: Color(0xD91E1E1C),
  ),
};

class KhyPetBlinkPhase {
  const KhyPetBlinkPhase({
    this.closeAtMs = 0,
    this.openAtMs = 0,
    required this.nextAtMs,
    this.nextIsDouble = false,
  });

  final int closeAtMs;
  final int openAtMs;
  final int nextAtMs;
  final bool nextIsDouble;
}

int _nextDelay(math.Random rand) {
  if (rand.nextInt(100) < kPetBlinkPauseChancePercent) {
    return kPetBlinkPauseMinMs +
        rand.nextInt(kPetBlinkPauseMaxMs - kPetBlinkPauseMinMs + 1);
  }
  return kPetBlinkMinMs + rand.nextInt(kPetBlinkMaxMs - kPetBlinkMinMs + 1);
}

KhyPetBlinkPhase initialKhyPetBlinkPhase(
  int nowMs, {
  math.Random? rand,
}) {
  return KhyPetBlinkPhase(
    nextAtMs: nowMs + _nextDelay(rand ?? math.Random()),
  );
}

({KhyPetBlinkPhase phase, bool closed, int durationMs})
    advanceKhyPetBlinkPhase(
  KhyPetBlinkPhase phase,
  int nowMs, {
  math.Random? rand,
}) {
  final random = rand ?? math.Random();
  // A suspended/backgrounded app can skip whole minutes: restart instead of
  // replaying the missed cycles (which would leave the lid stuck closed).
  if (nowMs - phase.nextAtMs >
      kPetBlinkPauseMaxMs + kPetBlinkClosedMaxMs + kPetDoubleGapMaxMs) {
    return (
      phase: initialKhyPetBlinkPhase(nowMs, rand: random),
      closed: false,
      durationMs: 0,
    );
  }
  var cur = phase;
  while (nowMs >= cur.nextAtMs) {
    final duration = kPetBlinkClosedMinMs +
        random.nextInt(kPetBlinkClosedMaxMs - kPetBlinkClosedMinMs + 1);
    final closeAt = cur.nextAtMs;
    final openAt = closeAt + duration;
    final pair = !cur.nextIsDouble &&
        random.nextInt(100) < kPetDoubleBlinkChancePercent;
    final gap = pair
        ? kPetDoubleGapMinMs +
            random.nextInt(kPetDoubleGapMaxMs - kPetDoubleGapMinMs + 1)
        : _nextDelay(random);
    cur = KhyPetBlinkPhase(
      closeAtMs: closeAt,
      openAtMs: openAt,
      nextAtMs: openAt + gap,
      nextIsDouble: pair,
    );
  }
  return (
    phase: cur,
    closed: nowMs >= cur.closeAtMs && nowMs < cur.openAtMs,
    durationMs: cur.openAtMs - cur.closeAtMs,
  );
}

/// Eyelid closure progress 0→1→0 over one blink window: quick close, short
/// hold, slightly slower lift — less mechanical than an opacity on/off.
double _lidScale(int elapsedMs, int durationMs) {
  if (durationMs <= 0) return 0;
  final p = (elapsedMs / durationMs).clamp(0.0, 1.0);
  if (p < 0.38) return p / 0.38;
  if (p < 0.56) return 1;
  return 1 - (p - 0.56) / 0.44;
}

/// Overlays two eyelids on the static pet art, one per eye.
class KhyPetBlinkOverlay extends StatefulWidget {
  const KhyPetBlinkOverlay({
    super.key,
    required this.characterId,
    required this.size,
    required this.child,
    this.random,
    this.enabled = true,
  });

  final String characterId;
  final double size;
  final Widget child;
  final math.Random? random;
  final bool enabled;

  @override
  State<KhyPetBlinkOverlay> createState() => _KhyPetBlinkOverlayState();
}

class _KhyPetBlinkOverlayState extends State<KhyPetBlinkOverlay> {
  final Stopwatch _clock = Stopwatch()..start();
  late final math.Random _random;
  late KhyPetBlinkPhase _phase;
  Timer? _timer;
  double _scale = 0;

  @override
  void initState() {
    super.initState();
    _random = widget.random ?? math.Random();
    _phase = initialKhyPetBlinkPhase(_clock.elapsedMilliseconds, rand: _random);
    if (widget.enabled) _timer = Timer.periodic(kPetBlinkTick, (_) => _tick());
  }

  void _tick() {
    final now = _clock.elapsedMilliseconds;
    final next = advanceKhyPetBlinkPhase(_phase, now, rand: _random);
    _phase = next.phase;
    final scale = next.closed
        ? _lidScale(now - _phase.closeAtMs, _phase.openAtMs - _phase.closeAtMs)
        : 0.0;
    if (scale == 0 && _scale == 0) return;
    if ((scale - _scale).abs() < 0.02) return;
    if (mounted) setState(() => _scale = scale);
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final anchor = kPetFaceAnchors[widget.characterId] ??
        kPetFaceAnchors['female']!;
    final size = widget.size;
    return Stack(
      alignment: Alignment.center,
      children: <Widget>[
        widget.child,
        if (_scale > 0)
          for (final side in const <double>[-1, 1])
            Positioned(
              left: (anchor.eyeU + side * anchor.eyeSep) * size -
                  anchor.eyeW * size / 2,
              top: anchor.eyeV * size - anchor.eyeH * size / 2,
              width: anchor.eyeW * size,
              height: anchor.eyeH * size * _scale,
              child: CustomPaint(
                painter: _KhyPetLidPainter(
                  lidColor: anchor.lidColor,
                  lashColor: anchor.lashColor,
                ),
              ),
            ),
      ],
    );
  }
}

class _KhyPetLidPainter extends CustomPainter {
  const _KhyPetLidPainter({
    required this.lidColor,
    required this.lashColor,
  });

  final Color lidColor;
  final Color lashColor;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.drawOval(
      Offset.zero & size,
      Paint()..color = lidColor..isAntiAlias = true,
    );
    final lashRect = Rect.fromLTWH(
      size.width * 0.14,
      size.height * 0.55,
      size.width * 0.72,
      size.height * 0.4,
    );
    canvas.drawArc(
      lashRect,
      0,
      math.pi,
      false,
      Paint()
        ..color = lashColor
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.4
        ..isAntiAlias = true,
    );
  }

  @override
  bool shouldRepaint(covariant _KhyPetLidPainter oldDelegate) {
    return oldDelegate.lidColor != lidColor ||
        oldDelegate.lashColor != lashColor;
  }
}
