'use strict';

/**
 * 同目录测试（entry-buffer 晋级判据：新代码须有同名同目录测试）。
 * 钉住 ink 渲染树的两处唯一改动：去圆角边框、头行 ◆/✓/• → ⏺。
 */

const React = require('react');

const { rewriteElement } = require('./toolLinesHybrid');

function headBlock(glyph) {
  return React.createElement(
    'box',
    { borderStyle: 'round', borderColor: 'green', paddingX: 1 },
    React.createElement('text', { color: 'green' }, glyph),
    React.createElement('text', { bold: true }, '读取')
  );
}

describe('toolLinesHybrid.rewriteElement', () => {
  test('去边框，◆ / ✓ / • → ⏺，✗ 保留', () => {
    const out = rewriteElement([headBlock('◆ '), headBlock('✓ '), headBlock('• '), headBlock('✗ ')]);
    expect(out[0].props.borderStyle).toBeUndefined();
    expect(out[0].props.children[0].props.children).toBe('⏺ ');
    expect(out[1].props.children[0].props.children).toBe('⏺ ');
    expect(out[2].props.children[0].props.children).toBe('⏺ ');
    expect(out[3].props.children[0].props.children).toBe('✗ ');
  });

  test('无变化的树保持原引用', () => {
    const node = React.createElement('text', null, 'hello');
    expect(rewriteElement(node)).toBe(node);
  });
});
