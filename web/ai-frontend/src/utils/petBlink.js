/**
 * petBlink —— Web 桌宠的自然眨眼节律与眼位锚点。
 *
 * 节律参数与 desktop/src/renderer/pet/petBlink.ts 对齐（三端同一套观感）：
 *   · 闭眼 90–180ms 随机、约 16% 概率连眨第二下（最多两下）；
 *   · 间隔多数 2.6–7.6s，另有约 22% 的长停顿 9–16s；
 *   · 按时间戳算相位，tick 迟到不会让眼皮粘在闭眼态。
 * 锚点量法与 desktop/src/renderer/pet/petEmote.ts 一致（512px 原图归一化）。
 */

export const BLINK_MIN_MS = 2600;
export const BLINK_MAX_MS = 7600;
export const BLINK_PAUSE_CHANCE = 0.22;
export const BLINK_PAUSE_MIN_MS = 9000;
export const BLINK_PAUSE_MAX_MS = 16000;
export const BLINK_CLOSED_MIN_MS = 90;
export const BLINK_CLOSED_MAX_MS = 180;
export const DOUBLE_BLINK_CHANCE = 0.16;
export const DOUBLE_GAP_MIN_MS = 70;
export const DOUBLE_GAP_MAX_MS = 150;
export const BLINK_TICK_MS = 40;

// Eye anchors: { eyeU, eyeSep, eyeV, eyeW, eyeH, lidColor, lashColor }
export const PET_FACE_ANCHORS = {
  female: {
    eyeU: 0.4945, eyeSep: 0.0495, eyeV: 0.3, eyeW: 0.075, eyeH: 0.056,
    lidColor: '#ebccc6', lashColor: 'rgba(74, 58, 56, 0.85)',
  },
  male: {
    eyeU: 0.491, eyeSep: 0.071, eyeV: 0.307, eyeW: 0.078, eyeH: 0.052,
    lidColor: '#f7cbac', lashColor: 'rgba(52, 44, 40, 0.85)',
  },
  koi: {
    eyeU: 0.4885, eyeSep: 0.0955, eyeV: 0.373, eyeW: 0.092, eyeH: 0.068,
    lidColor: '#fdc347', lashColor: 'rgba(30, 30, 28, 0.85)',
  },
};

export function faceAnchorOf(characterId) {
  return PET_FACE_ANCHORS[characterId] || PET_FACE_ANCHORS.female;
}

function nextDelay(rand) {
  if (rand() < BLINK_PAUSE_CHANCE) {
    return BLINK_PAUSE_MIN_MS + rand() * (BLINK_PAUSE_MAX_MS - BLINK_PAUSE_MIN_MS);
  }
  return BLINK_MIN_MS + rand() * (BLINK_MAX_MS - BLINK_MIN_MS);
}

export function initialBlinkPhase(now, rand = Math.random) {
  return { closeAt: 0, openAt: 0, nextAt: now + nextDelay(rand), nextIsDouble: false };
}

export function advanceBlinkPhase(phase, now, rand = Math.random) {
  // A suspended/background tab can skip whole minutes: restart instead of replaying history.
  if (now - phase.nextAt > BLINK_PAUSE_MAX_MS + BLINK_CLOSED_MAX_MS + DOUBLE_GAP_MAX_MS) {
    return { phase: initialBlinkPhase(now, rand), closed: false, durationMs: 0 };
  }
  let cur = phase;
  while (now >= cur.nextAt) {
    const duration = BLINK_CLOSED_MIN_MS + rand() * (BLINK_CLOSED_MAX_MS - BLINK_CLOSED_MIN_MS);
    const closeAt = cur.nextAt;
    const openAt = closeAt + duration;
    const pair = !cur.nextIsDouble && rand() < DOUBLE_BLINK_CHANCE;
    const gap = pair
      ? DOUBLE_GAP_MIN_MS + rand() * (DOUBLE_GAP_MAX_MS - DOUBLE_GAP_MIN_MS)
      : nextDelay(rand);
    cur = { closeAt, openAt, nextAt: openAt + gap, nextIsDouble: pair };
  }
  return {
    phase: cur,
    closed: now >= cur.closeAt && now < cur.openAt,
    durationMs: cur.openAt - cur.closeAt,
  };
}
