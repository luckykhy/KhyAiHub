'use strict';

/**
 * desktopControl/desktopLayoutRegions.js — 电脑屏幕的【页面分布聚合】（[DESIGN-ARCH-249]）。
 *
 * 「万物皆 API」的聚合层：把 uiInspector 的规范元素清单投影成与手机端
 * derivePageRegions 同构的 regions（label/role/bounds/clickable/refs）——
 * 消费者（脚本/CI/外部程序）无需识图、无需 OCR、无需截图字节即可拿到屏幕分布。
 *
 * 纯函数：零 IO、零网络、零模型。可穷尽单测。
 *
 * 铁律（与手机端同口径）：
 *   1) 绝不伪造：没有有效包围盒的元素不入 regions；无任何元素时退化为屏幕九宫格
 *      （仅当调用方提供真实屏幕尺寸），否则诚实返回空。
 *   2) 密码字段剔除：nativeRole 含 password/secure 的元素不出现在 regions 里。
 *   3) 重叠合并：面积降序、>50% 重叠并入既有区域（与手机端 _overlapRatio 同语义）。
 */

function _label(el) {
  const text = String((el && (el.name || el.label || el.title)) || '').trim();
  return text ? text.slice(0, 48) : (el && el.role) || '区域';
}

function _bounds(el) {
  const b = el && el.bounds;
  if (!b) return null;
  const x = Math.round(Number(b.x));
  const y = Math.round(Number(b.y));
  const w = Math.round(Number(b.w));
  const h = Math.round(Number(b.h));
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

function _isPassword(el) {
  const native = String((el && el.nativeRole) || '').toLowerCase();
  return native.includes('password') || native.includes('secure');
}

function _overlapRatio(a, b) {
  const ix = Math.max(a.x, b.x);
  const iy = Math.max(a.y, b.y);
  const ix2 = Math.min(a.x + a.w, b.x + b.w);
  const iy2 = Math.min(a.y + a.h, b.y + b.h);
  const iw = Math.max(0, ix2 - ix);
  const ih = Math.max(0, iy2 - iy);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const area = Math.max(1, a.w * a.h);
  return inter / area;
}

function _gridRegions(screenSize, maxRegions = 9) {
  const w = Number(screenSize && screenSize.w);
  const h = Number(screenSize && screenSize.h);
  // 缺失/非法尺寸必须归零而不是被 Math.max(1, …) 抬成 1×1——那等于伪造一块假屏幕。
  const screenW = Number.isFinite(w) && w > 0 ? Math.round(w) : 0;
  const screenH = Number.isFinite(h) && h > 0 ? Math.round(h) : 0;
  if (screenW <= 0 || screenH <= 0) return [];
  const cols = 3;
  const rows = Math.min(3, Math.max(1, Math.ceil(maxRegions / cols)));
  const labels = ['左上', '中上', '右上', '左中', '正中', '右中', '左下', '中下', '右下'];
  const regions = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      if (regions.length >= maxRegions) break;
      regions.push({
        id: `grid:${(row * cols + col) + 1}`,
        label: labels[row * cols + col] || `区域${(row * cols + col) + 1}`,
        role: 'page_grid',
        clickable: false,
        bounds: {
          x: Math.round((col * screenW) / cols),
          y: Math.round((row * screenH) / rows),
          w: Math.round(screenW / cols),
          h: Math.round(screenH / rows),
        },
        elementIds: [],
        clickableIds: [],
      });
    }
  }
  return regions;
}

/**
 * 把 inspect 结果投影成页面分布 regions。
 * @param {object} inspectResult uiInspector.inspect() 的返回（或 {elements:[…]}）
 * @param {object} [opts] { maxRegions, screenSize:{w,h} }
 * @returns {{regions:object[], regionsAvailable:boolean, source:string, summary:string}}
 */
function deriveDesktopRegions(inspectResult, opts = {}) {
  const maxRegions = Math.max(1, Math.min(24, Number(opts.maxRegions) || 12));
  const sourceResult = inspectResult && typeof inspectResult === 'object' ? inspectResult : {};
  const elements = Array.isArray(sourceResult.elements) ? sourceResult.elements : [];

  const candidates = [];
  for (const el of elements) {
    if (!el || _isPassword(el)) continue;
    const bounds = _bounds(el);
    if (!bounds) continue;
    candidates.push({
      el,
      label: _label(el),
      role: (el.role || '区域'),
      clickable: el.clickable === true,
      bounds,
    });
  }
  candidates.sort((a, b) => b.bounds.w * b.bounds.h - a.bounds.w * a.bounds.h);

  const picked = [];
  for (const candidate of candidates) {
    if (picked.length >= maxRegions) break;
    const overlaps = picked.some((existing) => _overlapRatio(candidate.bounds, existing.bounds) > 0.5);
    if (overlaps) continue;
    picked.push(candidate);
  }

  if (picked.length > 0) {
    const regions = picked.map((candidate, index) => ({
      id: `region:${index + 1}`,
      label: candidate.label,
      role: candidate.role,
      clickable: candidate.clickable,
      bounds: candidate.bounds,
      elementIds: [candidate.el.id],
      clickableIds: candidate.clickable ? [candidate.el.id] : [],
    }));
    return {
      regions,
      regionsAvailable: true,
      source: 'accessibility',
      summary: `页面分布由 ${elements.length} 个可见元素合并为 ${regions.length} 个区域（不依赖识图/OCR）`,
    };
  }

  // 兜底：调用方给了真实屏幕尺寸才退化为九宫格——没有尺寸就诚实返回空，不伪造。
  const regions = _gridRegions(opts.screenSize, maxRegions);
  if (regions.length > 0) {
    return {
      regions,
      regionsAvailable: true,
      source: 'screen_grid',
      summary: '无障碍树不可用且提供了屏幕尺寸，页面分布退化为九宫格',
    };
  }
  return {
    regions: [],
    regionsAvailable: false,
    source: 'none',
    summary: '无障碍树不可用且未提供屏幕尺寸，无法生成页面分布（不伪造）',
  };
}

module.exports = {
  deriveDesktopRegions,
  _internals: { _label, _bounds, _isPassword, _overlapRatio, _gridRegions },
};
