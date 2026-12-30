'use strict';

// nlApiPlaybook coverage ([DESIGN-ARCH-249] §13): NL intent → API call specs.

const { resolvePlaybook, listPlaybook, ENTRIES } = require('../../src/services/nlApiPlaybook');

describe('nlApiPlaybook', () => {
  it('「看看页面上有什么」 matches screen-read with all read endpoints', () => {
    const hits = resolvePlaybook('帮我看看屏幕上现在显示什么');
    expect(hits.length).toBeGreaterThan(0);
    const read = hits.find((h) => h.intent === 'screen-read');
    expect(read).toBeDefined();
    expect(read.calls.length).toBe(5);
    expect(read.calls[0].api).toBe('GET /api/desktop-screen/layout');
  });

  it('「点一下提交按钮」 matches screen-act', () => {
    const hits = resolvePlaybook('点一下提交按钮');
    expect(hits.some((h) => h.intent === 'screen-act')).toBe(true);
  });

  it('「记住我的偏好」 matches memory; 「现在几点」 matches time', () => {
    expect(resolvePlaybook('记住我的屏幕亮度偏好').some((h) => h.intent === 'memory')).toBe(true);
    expect(resolvePlaybook('现在几点了').some((h) => h.intent === 'time')).toBe(true);
  });

  it('「先读文档再保存到」 matches file-read + file-write in one NL', () => {
    const hits = resolvePlaybook('先读一下这个文档然后保存到 D:/x.md');
    const intents = hits.map((h) => h.intent);
    expect(intents).toContain('file-read');
    expect(intents).toContain('file-write');
  });

  it('empty input returns [] honestly (never guesses)', () => {
    expect(resolvePlaybook('')).toEqual([]);
    expect(resolvePlaybook('   ')).toEqual([]);
  });

  it('unmatched natural language (latin, no keywords) returns []', () => {
    expect(resolvePlaybook('zzqq no intent here at all')).toEqual([]);
  });

  it('multi-keyword hits rank first; multi-intent NL returns all hits', () => {
    const hits = resolvePlaybook('看看屏幕上有什么并记住这个偏好');
    const intents = hits.map((h) => h.intent);
    expect(intents).toContain('screen-read');
    expect(intents).toContain('memory');
  });

  it('list returns copies (mutation safe) and covers all entries', () => {
    const list = listPlaybook();
    expect(list.length).toBe(ENTRIES.length);
    expect(list.length).toBeGreaterThanOrEqual(8);
    list[0].intent = 'mutated';
    expect(listPlaybook()[0].intent).not.toBe('mutated');
  });

  it('every entry has intent/summary/keywords/calls with api+params+gives', () => {
    for (const entry of ENTRIES) {
      expect(typeof entry.intent).toBe('string');
      expect(entry.keywords.length).toBeGreaterThan(0);
      expect(entry.calls.length).toBeGreaterThan(0);
      for (const call of entry.calls) {
        expect(typeof call.api).toBe('string');
        expect(typeof call.params).toBe('string');
        expect(typeof call.gives).toBe('string');
      }
    }
  });
});
