'use strict';

const { deriveDesktopRegions, _internals } = require('../../src/services/domain/desktop/desktopControl/desktopLayoutRegions');

describe('desktopLayoutRegions', () => {
  it('projects inspect elements into regions (no OCR, no screenshot)', () => {
    const result = deriveDesktopRegions({
      elements: [
        { id: 'e1', role: 'button', name: '提交', bounds: { x: 10, y: 20, w: 100, h: 40 }, clickable: true },
        { id: 'e2', role: 'textfield', name: '用户名', bounds: { x: 10, y: 80, w: 200, h: 36 } },
      ],
    });
    expect(result.source).toBe('accessibility');
    expect(result.regionsAvailable).toBe(true);
    expect(result.regions).toHaveLength(2);
    // area-descending: 200x36 container first
    expect(result.regions[0].label).toBe('用户名');
    const submit = result.regions.find((r) => r.label === '提交');
    expect(submit.clickable).toBe(true);
    expect(submit.clickableIds).toEqual(['e1']);
  });

  it('drops password fields and elements without valid bounds', () => {
    const result = deriveDesktopRegions({
      elements: [
        { id: 'e1', role: 'textfield', name: '密码', nativeRole: 'Password', bounds: { x: 0, y: 0, w: 200, h: 40 } },
        { id: 'e2', role: 'text', name: '无边框', bounds: null },
        { id: 'e3', role: 'button', name: '登录', bounds: { x: 0, y: 60, w: 80, h: 36 }, clickable: true },
      ],
    });
    expect(result.regions).toHaveLength(1);
    expect(result.regions[0].label).toBe('登录');
  });

  it('merges overlapping elements into non-overlapping regions', () => {
    const result = deriveDesktopRegions({
      elements: [
        { id: 'e1', role: 'generic', name: '大容器', bounds: { x: 0, y: 0, w: 500, h: 800 } },
        { id: 'e2', role: 'button', name: '按钮', bounds: { x: 20, y: 30, w: 120, h: 50 }, clickable: true },
        { id: 'e3', role: 'text', name: '远处文本', bounds: { x: 600, y: 700, w: 100, h: 30 } },
      ],
    });
    expect(result.source).toBe('accessibility');
    expect(result.regions).toHaveLength(2);
  });

  it('falls back to screen grid only with a real screen size', () => {
    const withSize = deriveDesktopRegions({ elements: [] }, { screenSize: { w: 1920, h: 1080 } });
    expect(withSize.source).toBe('screen_grid');
    expect(withSize.regions).toHaveLength(9);
    expect(withSize.regions[0].role).toBe('page_grid');

    const withoutSize = deriveDesktopRegions({ elements: [] });
    expect(withoutSize.source).toBe('none');
    expect(withoutSize.regionsAvailable).toBe(false);
    expect(withoutSize.regions).toHaveLength(0);
  });

  it('clamps maxRegions and tolerates null input', () => {
    expect(deriveDesktopRegions(null).regionsAvailable).toBe(false);
    expect(deriveDesktopRegions({ elements: [] }, { maxRegions: 999 }).regions.length).toBeLessThanOrEqual(24);
    expect(deriveDesktopRegions({ elements: [] }, { maxRegions: 2, screenSize: { w: 100, h: 100 } }).regions).toHaveLength(2);
  });

  it('label falls back to role when name is empty; zero-width bounds dropped', () => {
    const result = deriveDesktopRegions({
      elements: [
        { id: 'e1', role: 'button', name: '   ', bounds: { x: 0, y: 0, w: 60, h: 30 } },
        { id: 'e2', role: 'text', name: '零宽', bounds: { x: 0, y: 50, w: 0, h: 30 } },
      ],
    });
    expect(result.regions).toHaveLength(1);
    expect(result.regions[0].label).toBe('button');
  });

  it('drops secure-text native roles and trims long labels', () => {
    const result = deriveDesktopRegions({
      elements: [
        { id: 'e1', role: 'textfield', name: '卡密', nativeRole: 'SecureTextBox', bounds: { x: 0, y: 0, w: 100, h: 30 } },
        { id: 'e2', role: 'text', name: 'A'.repeat(120), bounds: { x: 0, y: 50, w: 100, h: 30 } },
      ],
    });
    expect(result.regions).toHaveLength(1);
    expect(result.regions[0].label.length).toBeLessThanOrEqual(48);
  });

  it('grid clamps to a single row when maxRegions is 1', () => {
    const result = deriveDesktopRegions({ elements: [] }, { maxRegions: 1, screenSize: { w: 300, h: 100 } });
    expect(result.regions).toHaveLength(1);
    expect(result.regions[0].bounds).toEqual({ x: 0, y: 0, w: 100, h: 100 });
  });

  it('label falls back to 区域 when name and role are both missing', () => {
    const result = deriveDesktopRegions({
      elements: [{ id: 'e1', role: null, name: '', bounds: { x: 0, y: 0, w: 80, h: 30 } }],
    });
    expect(result.regions[0].label).toBe('区域');
  });

  it('role falls back to 区域 when element has no role', () => {
    const result = deriveDesktopRegions({
      elements: [{ id: 'e1', name: '无名', bounds: { x: 0, y: 0, w: 80, h: 30 } }],
    });
    expect(result.regions[0].role).toBe('区域');
  });

  it('truncates candidates at maxRegions (break branch)', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      id: `e${i + 1}`, role: 'text', name: `块${i}`,
      bounds: { x: i * 200, y: 0, w: 100, h: 30 },
    }));
    const result = deriveDesktopRegions({ elements: many }, { maxRegions: 2 });
    expect(result.regions).toHaveLength(2);
  });

  it('_internals: _gridRegions default maxRegions arg', () => {
    const regions = _internals._gridRegions({ w: 300, h: 100 });
    expect(regions).toHaveLength(9);
    expect(_internals._gridRegions({ w: 300, h: 100 }, 4)).toHaveLength(4);
  });
});
