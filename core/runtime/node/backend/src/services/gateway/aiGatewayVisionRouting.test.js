'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { applyVisionRouting } = require('./aiGatewayVisionRouting');

test('native vision adapters keep image input and skip OCR routing', async () => {
  const previousProbe = process.env.KHY_VISION_CAP_PROBE;
  const previousNative = process.env.KHY_NATIVE_VISION_ADAPTERS;
  process.env.KHY_VISION_CAP_PROBE = '0';
  process.env.KHY_NATIVE_VISION_ADAPTERS = 'codex';
  try {
    const messages = [];
    const options = { model: 'native-vision-model' };
    const ctx = {
      preferredAdapter: 'codex',
      orderedAdapters: [{ key: 'codex' }],
      options,
      hasImageInput: true,
      prompt: 'describe this image',
      _isVerbose: false,
      emitStatus: (message) => messages.push(message),
      self: {
        verifyVisionCapability() {
          throw new Error('native vision must not probe');
        },
      },
    };
    await applyVisionRouting(ctx);
    assert.equal(ctx.hasImageInput, true);
    assert.equal(ctx.options, options);
    assert.equal(ctx.prompt, 'describe this image');
    assert.ok(messages.some((message) => message.includes('原生视觉')));
  } finally {
    if (previousProbe === undefined) delete process.env.KHY_VISION_CAP_PROBE;
    else process.env.KHY_VISION_CAP_PROBE = previousProbe;
    if (previousNative === undefined) delete process.env.KHY_NATIVE_VISION_ADAPTERS;
    else process.env.KHY_NATIVE_VISION_ADAPTERS = previousNative;
  }
});
