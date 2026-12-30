'use strict';

const { resolveNativeApi, listNativeApis, DOMAINS } = require('../../src/services/nativeApiRegistry');

describe('nativeApiRegistry', () => {
  it('web-page resolves to CDP/Playwright with no screen fallback', () => {
    const hit = resolveNativeApi('web-page');
    expect(hit).not.toBeNull();
    expect(hit.nativeApi.name).toBe('Chrome DevTools Protocol / Playwright');
    expect(hit.screenFallback).toBeNull();
  });

  it('code-intelligence resolves to LSP', () => {
    const hit = resolveNativeApi('code-intelligence');
    expect(hit.nativeApi.name).toContain('Language Server Protocol');
  });

  it('os-desktop-ui prefers accessibility, documents screen fallback', () => {
    const hit = resolveNativeApi('OS-DESKTOP-UI');
    expect(hit).not.toBeNull();
    expect(hit.nativeApi.name).toContain('UIA');
    expect(hit.screenFallback).not.toBeNull();
    expect(hit.screenFallback.when).toContain('无障碍树不可用');
  });

  it('phone-ui prefers accessibility bridge with documented fallback', () => {
    const hit = resolveNativeApi('phone-ui');
    expect(hit.nativeApi.name).toContain('无障碍');
    expect(hit.screenFallback).not.toBeNull();
  });

  it('substring match hits filesystem via summary text', () => {
    const hit = resolveNativeApi('files');
    expect(hit).not.toBeNull();
    expect(hit.domain).toBe('filesystem');
  });

  it('unknown or empty domain is honestly null, never guessed', () => {
    expect(resolveNativeApi('')).toBeNull();
    expect(resolveNativeApi('no-such-domain')).toBeNull();
  });

  it('list is priority-sorted and returns copies', () => {
    const list = listNativeApis();
    expect(list.length).toBe(DOMAINS.length);
    for (let i = 1; i < list.length; i += 1) {
      expect(list[i - 1].priority).toBeLessThanOrEqual(list[i].priority);
    }
    list[0].domain = 'mutated';
    expect(listNativeApis()[0].domain).not.toBe('mutated');
  });
});
