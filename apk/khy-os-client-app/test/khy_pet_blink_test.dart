import 'dart:math' as math;

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/ui/widgets/khy_pet_blink.dart';

void main() {
  test('face anchors match the 512px cutouts and carry skin-tone lids', () {
    for (final id in ['female', 'male', 'koi']) {
      final a = kPetFaceAnchors[id]!;
      expect(a.eyeU - a.eyeSep - a.eyeW / 2, greaterThan(0));
      expect(a.eyeU + a.eyeSep + a.eyeW / 2, lessThan(1));
      expect(a.eyeV, greaterThan(0.2));
      expect(a.eyeV, lessThan(0.5));
    }
  });

  test('natural rhythm: irregular gaps with long pauses, closed never sticks', () {
    final rand = math.Random(42);
    var phase = initialKhyPetBlinkPhase(0, rand: rand);
    final gaps = <int>[];
    var lastCloseAt = phase.nextAtMs;
    var maxClosedRun = 0;
    var closedRun = 0;
    var wasClosed = false;
    for (var now = 0; now <= 600000; now += 40) {
      final step = advanceKhyPetBlinkPhase(phase, now, rand: rand);
      phase = step.phase;
      if (phase.closeAtMs != lastCloseAt) {
        gaps.add(phase.closeAtMs - lastCloseAt);
        lastCloseAt = phase.closeAtMs;
      }
      if (step.closed) {
        closedRun += 40;
        if (!wasClosed) {
          expect(step.durationMs, greaterThanOrEqualTo(kPetBlinkClosedMinMs));
          expect(step.durationMs, lessThanOrEqualTo(kPetBlinkClosedMaxMs));
        }
      } else {
        maxClosedRun = math.max(maxClosedRun, closedRun);
        closedRun = 0;
      }
      wasClosed = step.closed;
    }
    expect(maxClosedRun, lessThanOrEqualTo(kPetBlinkClosedMaxMs + 40));
    expect(wasClosed, isFalse);
    expect(
      gaps.where((g) => g >= kPetBlinkPauseMinMs).length,
      greaterThanOrEqualTo(10),
    );
    expect(
      gaps
          .where(
            (g) =>
                g >= kPetBlinkMinMs &&
                g <= kPetBlinkMaxMs + kPetBlinkClosedMaxMs,
          )
          .length,
      greaterThan(gaps.length ~/ 2),
    );
  });

  test('suspended tick resumes open instead of sticking closed', () {
    final rand = math.Random(7);
    final phase = initialKhyPetBlinkPhase(0, rand: rand);
    final resumed = advanceKhyPetBlinkPhase(phase, 3600000, rand: rand);
    expect(resumed.closed, isFalse);
    expect(resumed.phase.nextAtMs, greaterThanOrEqualTo(3600000 + kPetBlinkMinMs));
  });
}
