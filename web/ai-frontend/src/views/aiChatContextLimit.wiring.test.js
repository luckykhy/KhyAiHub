/**
 * Context-limit slider wiring contract in AIChat.vue.
 *
 * Source-level assertions (same approach as chatInputPaste.wiring.test.js —
 * the view imports Vue and `@/` aliases so mounting is not available). This
 * pins the parts a refactor could silently break:
 *
 *   1. the slider block renders only once maxKnownContextWindow has arrived
 *      (min > max on a live el-slider is the exact bug class being avoided);
 *   2. the max-known ceiling is read from the response ENVELOPE top level,
 *      not from data.data — stats may be null while the ceiling is known;
 *   3. the persisted limit rides along on ALL THREE send paths (SSE / WS /
 *      non-streaming fallback), so transport fallbacks never silently drop it;
 *   4. the context-stats request passes the limit as the display denominator;
 *   5. mount-time restore validates only the lower bound (the upper bound is
 *      rechecked later against maxKnownContextWindow).
 *
 * Run: npx vitest run src/views/aiChatContextLimit.wiring.test.js
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, '..');

const chatSrc = readFileSync(join(srcRoot, 'views/AIChat.vue'), 'utf8');
const limitSrc = readFileSync(join(srcRoot, 'views/aiChatContextLimit.js'), 'utf8');

function sliceFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const brace = src.indexOf('{', start);
  let depth = 0;
  for (let k = brace; k < src.length; k += 1) {
    if (src[k] === '{') depth += 1;
    else if (src[k] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, k + 1);
    }
  }
  return '';
}

function sliceAfter(src, anchor) {
  const start = src.indexOf(anchor);
  if (start < 0) return '';
  const brace = src.indexOf('{', start);
  let depth = 0;
  for (let k = brace; k < src.length; k += 1) {
    if (src[k] === '{') depth += 1;
    else if (src[k] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, k + 1);
    }
  }
  return '';
}

describe('slider block: hidden until the max-known ceiling has arrived', () => {
  it('el-slider is gated by maxKnownCtxWindow, not rendered unconditionally', () => {
    const gateIdx = chatSrc.indexOf('v-if="maxKnownCtxWindow >= CTX_LIMIT_SLIDER_MIN"');
    const sliderIdx = chatSrc.indexOf('<el-slider');
    expect(gateIdx, 'slider block must carry the readiness v-if').toBeGreaterThan(0);
    expect(sliderIdx, 'el-slider must exist').toBeGreaterThan(0);
    // The gate must precede the slider: the v-if is what keeps a live
    // el-slider from ever seeing :min=32768 against a not-yet-bound :max.
    expect(gateIdx).toBeLessThan(sliderIdx);
  });

  it('slider binds the computed model with dynamic min/max from the module', () => {
    expect(chatSrc).toMatch(/v-model="ctxLimitSliderModel"/);
    expect(chatSrc).toMatch(/:min="CTX_LIMIT_SLIDER_MIN"/);
    // The ceiling is NEVER a literal: it must be the backend-fed ref, so a
    // longer model landing in the catalog tomorrow raises the ceiling alone.
    expect(chatSrc).toMatch(/:max="maxKnownCtxWindow"/);
    expect(chatSrc).toMatch(/@change="onContextLimitCommitted"/);
    expect(chatSrc).toMatch(/@click="resetContextLimit"/);
    expect(chatSrc).toMatch(/生效上限：\{\{ ctxFormatTokens\(contextStats\.contextWindow\) \}\}/);
  });

  it('the effective-denominator line is a separate element from the thumb value', () => {
    // Thumb = the user's drag target; 生效上限 = this turn's actual denominator.
    // They diverge on purpose (drag 1M ceiling while a 200k model is active).
    const sliderBlock = chatSrc.slice(
      chatSrc.indexOf('v-if="maxKnownCtxWindow >= CTX_LIMIT_SLIDER_MIN"'),
      chatSrc.indexOf('<!-- 缓存命中率（ZCode 对齐） -->')
    );
    expect(sliderBlock).toContain('ctx-usage-limit-effective');
    expect(sliderBlock).toContain('<el-slider');
  });
});

describe('envelope contract: maxKnownContextWindow is read from the top level', () => {
  it('refreshContextStatsOnce parses the envelope field, not data.data', () => {
    const fn = sliceFn(chatSrc, 'refreshContextStatsOnce');
    expect(fn).toMatch(/maxKnownCtxWindow\.value = Number\(data\?\.maxKnownContextWindow\) \|\| 0;/);
  });

  it('arrival triggers the upper-bound recheck with a persisted write-back', () => {
    const fn = sliceFn(chatSrc, 'refreshContextStatsOnce');
    expect(fn).toMatch(/reconcileContextLimitWithMaxKnown\(/);
    expect(fn).toMatch(/persistContextLimit\(reconciled\)/);
  });

  it('the context-stats request forwards the limit as the display denominator', () => {
    const fn = sliceFn(chatSrc, 'refreshContextStatsOnce');
    expect(fn).toMatch(/contextWindow: autoCtxLimit\.value \|\| undefined/);
  });
});

describe('three send paths carry contextWindowLimit so fallbacks never drop it', () => {
  const passthrough = 'if (autoCtxLimit.value) payload.contextWindowLimit = autoCtxLimit.value;';

  it('SSE stream path (sendMessageByStream)', () => {
    const fn = sliceFn(chatSrc, 'sendMessageByStream');
    expect(fn).toContain(passthrough);
  });

  it('WebSocket path (sendMessageByWebSocket)', () => {
    const fn = sliceFn(chatSrc, 'sendMessageByWebSocket');
    expect(fn).toContain(passthrough);
  });

  it('non-streaming fallback path (sendMessageByFallback) closes with the POST body', () => {
    const fn = sliceFn(chatSrc, 'sendMessageByFallback');
    expect(fn).toContain('if (autoCtxLimit.value) body.contextWindowLimit = autoCtxLimit.value;');
    expect(fn).toMatch(/request\.post\('\/api\/ai\/chat', body\)/);
  });

  it('exactly one passthrough per path — no stray duplicates', () => {
    expect(chatSrc.match(/payload\.contextWindowLimit = autoCtxLimit\.value;/g) || []).toHaveLength(2);
    expect(chatSrc.match(/body\.contextWindowLimit = autoCtxLimit\.value;/g) || []).toHaveLength(1);
  });
});

describe('mount restore: only the lower bound is validated up front', () => {
  it('onMounted reads localStorage through parseStoredContextLimit', () => {
    const mounted = sliceAfter(chatSrc, 'onMounted(async () => {');
    expect(mounted).toContain(
      'parseStoredContextLimit(localStorage.getItem(CTX_LIMIT_STORAGE_KEY))'
    );
  });

  it('commit persists via the module key and refreshes the denominator', () => {
    const fn = sliceFn(chatSrc, 'onContextLimitCommitted');
    expect(fn).toContain('persistContextLimit(autoCtxLimit.value)');
    expect(fn).toContain('refreshContextStats()');
  });

  it('reset drops back to follow-model and clears the stored key', () => {
    const fn = sliceFn(chatSrc, 'resetContextLimit');
    expect(fn).toContain('autoCtxLimit.value = null');
    expect(fn).toContain('persistContextLimit(null)');
    expect(fn).toContain('refreshContextStats()');
  });
});

describe('module wiring: AIChat imports the extracted pure module', () => {
  it('AIChat.vue imports every helper it uses', () => {
    expect(chatSrc).toMatch(/from '\.\/aiChatContextLimit'/);
    expect(chatSrc).toContain('parseStoredContextLimit');
    expect(chatSrc).toContain('reconcileContextLimitWithMaxKnown');
    expect(chatSrc).toContain('sliderDisplayLimit');
  });

  it('the module keeps the ceiling decision out of the frontend (no literal 1M max)', () => {
    // The frontend clamps against what the backend reports; a hardcoded
    // 1000000/1048576 ceiling here would stop new longer models from raising it.
    expect(limitSrc).not.toMatch(/max\s*[=:]\s*(1000000|1048576)/);
    expect(limitSrc).toMatch(/maxKnownContextWindow/);
  });
});
