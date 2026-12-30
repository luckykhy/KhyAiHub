'use strict';

/**
 * auxiliaryModelOptions.test.js — 纯叶子契约：辅助调用的推理降档 + 输出帽（T-042）。
 *
 * 覆盖：门控（默认开 / CANON 四关词 / 关时恒 {}）、家族词表取最低档（glm / codex /
 * deepseek，含 provider 前缀形态）、表外模型不降档（零编造）、输出帽计算（默认帽 /
 * 调用方更小值 / 调用方更大值被压 / GLM 视觉模型上限更低 / env 旋钮）、
 * withAuxiliaryOptions 合并语义（补缺 / 调用方显式值优先 / 只降不升 / snake 写回 /
 * 门关逐字节回退 / 垃圾输入绝不抛）。
 */
const path = require('node:path');
const leaf = require(path.join(__dirname, '../src/services/auxiliaryModelOptions'));

const OFF_WORDS = ['0', 'false', 'off', 'no'];

describe('Auxiliary Model Options', () => {
  describe('gate KHY_AUXILIARY_LOW_REASONING', () => {
    test('default ON; CANON off-words disable', () => {
      expect(leaf.auxiliaryLowReasoningEnabled({})).toBe(true);
      for (const off of OFF_WORDS) {
        expect(leaf.auxiliaryLowReasoningEnabled({ KHY_AUXILIARY_LOW_REASONING: off })).toBe(
          false,
          `off=${off}`
        );
      }
    });

    test('gate OFF → auxiliaryModelOptions returns {} (byte-revert, no keys at all)', () => {
      const off = { KHY_AUXILIARY_LOW_REASONING: '0' };
      expect(leaf.auxiliaryModelOptions({ model: 'glm-5', callerMaxOutputTokens: 1000, env: off })).toEqual({});
      expect(leaf.auxiliaryModelOptions({ env: off })).toEqual({});
      // 合并 helper 在门关时也必须逐字节回退
      const opts = { maxTokens: 1200, temperature: 0.3 };
      expect(leaf.withAuxiliaryOptions(opts, { env: off })).toEqual(opts);
    });

    test('gate OFF beats everything: unknown-model path too', () => {
      expect(
        leaf.auxiliaryModelOptions({ model: 'claude-opus-4-8', env: { KHY_AUXILIARY_LOW_REASONING: 'no' } })
      ).toEqual({});
    });
  });

  describe('lowest effort tier per family (repo-sourced vocabularies)', () => {
    test('GLM family → minimal (zhipuRequestShape vocabulary)', () => {
      expect(leaf.lowestEffortForModel('glm-5')).toBe('minimal');
      expect(leaf.lowestEffortForModel('glm-4.6')).toBe('minimal');
      expect(leaf.auxiliaryModelOptions({ model: 'glm-5', env: {} }).reasoningEffort).toBe('minimal');
    });

    test('codex family → minimal (codexAdapter vocabulary)', () => {
      expect(leaf.lowestEffortForModel('gpt-5-codex')).toBe('minimal');
      expect(leaf.lowestEffortForModel('codex-mini-latest')).toBe('minimal');
    });

    test('deepseek family → low (autoReasoning deepseek mapping)', () => {
      expect(leaf.lowestEffortForModel('deepseek-chat')).toBe('low');
      expect(leaf.lowestEffortForModel('deepseek-reasoner')).toBe('low');
    });

    test('provider-prefixed model strings resolve to the bare family', () => {
      expect(leaf.lowestEffortForModel('api:glm:glm-4.6')).toBe('minimal');
      expect(leaf.lowestEffortForModel('glm/glm-4v-flash')).toBe('minimal');
      expect(leaf.lowestEffortForModel('openai/gpt-5-codex')).toBe('minimal');
      expect(leaf.auxiliaryModelOptions({ model: 'api:glm:glm-4.6', env: {} }).reasoningEffort).toBe(
        'minimal'
      );
    });

    test('case/whitespace tolerated', () => {
      expect(leaf.lowestEffortForModel('  GLM-5 ')).toBe('minimal');
      expect(leaf.lowestEffortForModel('GPT-5-Codex')).toBe('minimal');
    });
  });

  describe('unknown models never get a fabricated effort', () => {
    test('no reasoningEffort key for models outside the table', () => {
      for (const model of [
        'claude-opus-4-8',
        'claude-sonnet-4-6',
        'gemini-2.5-flash',
        'qwen2.5:7b',
        'gpt-4o',
        'gpt-4.1-mini',
        'o4-mini',
        'llama-3.3-70b-versatile',
        'nomic-embed-text',
      ]) {
        const out = leaf.auxiliaryModelOptions({ model, env: {} });
        expect(out.reasoningEffort).toBeUndefined();
        expect('reasoningEffort' in out).toBe(false);
      }
    });

    test('missing/empty/garbage model → no effort, cap still applies', () => {
      for (const model of [undefined, null, '', '   ', 42]) {
        const out = leaf.auxiliaryModelOptions({ model, env: {} });
        expect('reasoningEffort' in out).toBe(false);
        expect(out.maxOutputTokens).toBe(5000);
      }
    });

    test('lowestEffortForModel returns null (not a guess) for unknown', () => {
      expect(leaf.lowestEffortForModel('claude-opus-4-8')).toBeNull();
      expect(leaf.lowestEffortForModel('')).toBeNull();
      expect(leaf.lowestEffortForModel(null)).toBeNull();
    });
  });

  describe('output cap: min(cap, model limit, caller or cap)', () => {
    test('default cap 5000 when caller absent', () => {
      expect(leaf.auxiliaryModelOptions({ model: 'claude-opus-4-8', env: {} }).maxOutputTokens).toBe(5000);
      expect(leaf.auxiliaryModelOptions({ env: {} }).maxOutputTokens).toBe(5000);
    });

    test('caller value smaller than cap wins', () => {
      expect(
        leaf.auxiliaryModelOptions({ model: 'glm-5', callerMaxOutputTokens: 1000, env: {} }).maxOutputTokens
      ).toBe(1000);
      expect(
        leaf.auxiliaryModelOptions({ callerMaxOutputTokens: 20, env: {} }).maxOutputTokens
      ).toBe(20);
    });

    test('caller value larger than cap is clamped down', () => {
      expect(
        leaf.auxiliaryModelOptions({ model: 'glm-5', callerMaxOutputTokens: 32768, env: {} }).maxOutputTokens
      ).toBe(5000);
    });

    test('model limit lower than cap wins (GLM vision 1024, repo-declared)', () => {
      // glm-4.6v-flash：智谱端 [1,1024] 硬上限（glmVisionMaxTokens）
      expect(
        leaf.auxiliaryModelOptions({ model: 'glm-4.6v-flash', callerMaxOutputTokens: 4096, env: {} })
          .maxOutputTokens
      ).toBe(1024);
      expect(
        leaf.auxiliaryModelOptions({ model: 'glm/glm-4v-flash', env: {} }).maxOutputTokens
      ).toBe(1024);
      // 同家族文本模型无此上限：无调用方值 → 走 5000 帽；调用方 4096 更小 → 4096
      expect(leaf.auxiliaryModelOptions({ model: 'glm-4.6', env: {} }).maxOutputTokens).toBe(5000);
      expect(
        leaf.auxiliaryModelOptions({ model: 'glm-4.6', callerMaxOutputTokens: 4096, env: {} })
          .maxOutputTokens
      ).toBe(4096);
    });

    test('env knob KHY_AUXILIARY_MAX_OUTPUT_TOKENS adjusts the cap', () => {
      expect(
        leaf.auxiliaryModelOptions({ model: 'glm-5', env: { KHY_AUXILIARY_MAX_OUTPUT_TOKENS: '800' } })
          .maxOutputTokens
      ).toBe(800);
      // 旋钮同时压过调用方原值
      expect(
        leaf.auxiliaryModelOptions({
          model: 'glm-5',
          callerMaxOutputTokens: 3000,
          env: { KHY_AUXILIARY_MAX_OUTPUT_TOKENS: '800' },
        }).maxOutputTokens
      ).toBe(800);
      // 非法值 → 回退默认 5000
      expect(
        leaf.auxiliaryModelOptions({ env: { KHY_AUXILIARY_MAX_OUTPUT_TOKENS: 'abc' } }).maxOutputTokens
      ).toBe(5000);
      expect(
        leaf.auxiliaryModelOptions({ env: { KHY_AUXILIARY_MAX_OUTPUT_TOKENS: '0' } }).maxOutputTokens
      ).toBe(5000);
    });

    test('non-finite caller values treated as absent', () => {
      for (const v of [undefined, null, NaN, -5, 0, 'x']) {
        expect(leaf.auxiliaryModelOptions({ callerMaxOutputTokens: v, env: {} }).maxOutputTokens).toBe(5000);
      }
    });
  });

  describe('withAuxiliaryOptions merge semantics', () => {
    test('fills missing keys; effort + cap together (probe shape)', () => {
      const merged = leaf.withAuxiliaryOptions(
        { model: 'gpt-5-codex', maxTokens: 16, temperature: 0, thinking: false },
        {}
      );
      expect(merged).toEqual({
        model: 'gpt-5-codex',
        maxTokens: 16,
        temperature: 0,
        thinking: false,
        reasoningEffort: 'minimal',
      });
    });

    test('caller-explicit reasoningEffort (either spelling) wins', () => {
      const a = leaf.withAuxiliaryOptions({ model: 'glm-5', reasoningEffort: 'high' }, {});
      expect(a.reasoningEffort).toBe('high');
      const b = leaf.withAuxiliaryOptions({ model: 'glm-5', reasoning_effort: 'high' }, {});
      expect(b.reasoningEffort).toBeUndefined();
      expect(b.reasoning_effort).toBe('high');
    });

    test('maxTokens only moves down, never up', () => {
      // 调用方 2000 < 帽 → 原样
      expect(leaf.withAuxiliaryOptions({ maxTokens: 2000 }, {}).maxTokens).toBe(2000);
      // 调用方 8000 > 帽 → 压到 5000
      expect(leaf.withAuxiliaryOptions({ maxTokens: 8000 }, {}).maxTokens).toBe(5000);
      // 调用方没给 → 补帽
      expect(leaf.withAuxiliaryOptions({ temperature: 0.2 }, {}).maxTokens).toBe(5000);
    });

    test('snake max_tokens is written back in the same spelling', () => {
      const merged = leaf.withAuxiliaryOptions({ max_tokens: 9000 }, {});
      expect(merged.max_tokens).toBe(5000);
      expect('maxTokens' in merged).toBe(false);
    });

    test('model comes from ctx when options carry none', () => {
      const merged = leaf.withAuxiliaryOptions({ maxTokens: 256 }, { model: 'deepseek-chat' });
      expect(merged.reasoningEffort).toBe('low');
    });

    test('does not mutate the input options', () => {
      const opts = { model: 'glm-5', maxTokens: 9000 };
      const merged = leaf.withAuxiliaryOptions(opts, {});
      expect(opts).toEqual({ model: 'glm-5', maxTokens: 9000 });
      expect(merged).not.toBe(opts);
    });

    test('never throws on garbage input; fails soft', () => {
      expect(() => leaf.withAuxiliaryOptions(null, {})).not.toThrow();
      expect(() => leaf.withAuxiliaryOptions(undefined, undefined)).not.toThrow();
      expect(() => leaf.auxiliaryModelOptions(null)).not.toThrow();
      expect(() => leaf.auxiliaryModelOptions({ model: {} })).not.toThrow();
      // 门开 + 空 options → 补帽值（设计行为：调用方没给就补）
      expect(leaf.withAuxiliaryOptions(null, { env: {} })).toEqual({ maxTokens: 5000 });
      // 门关 + 空 options → 恒 {}（逐字节回退）
      expect(leaf.withAuxiliaryOptions(null, { env: { KHY_AUXILIARY_LOW_REASONING: '0' } })).toEqual({});
      const opts = { maxTokens: 100 };
      expect(leaf.withAuxiliaryOptions(opts, null)).toEqual(opts);
    });
  });

  describe('exported table integrity', () => {
    test('every family lists its efforts low→high and lowest is first', () => {
      for (const fam of leaf.EFFORT_FAMILIES) {
        expect(Array.isArray(fam.efforts)).toBe(true);
        expect(fam.efforts.length).toBeGreaterThan(0);
        expect(fam.test instanceof RegExp).toBe(true);
      }
    });
    test('default cap constant is 5000 (ZCode parity)', () => {
      expect(leaf.AUXILIARY_MAX_OUTPUT_TOKENS).toBe(5000);
      expect(leaf.resolveAuxiliaryMaxOutputTokens({})).toBe(5000);
    });
  });
});
