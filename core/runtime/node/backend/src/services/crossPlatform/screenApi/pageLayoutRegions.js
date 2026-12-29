'use strict';

/**
 * pageLayoutRegions — derive a structured "page distribution" (页面分布) from
 * the screen API snapshot without OCR or screenshot bytes.
 *
 * Source order:
 *   1) phone-provided `regions` (ScreenPerceptionService.computeRegions);
 *   2) backend fallback from `treeNodes` (same label/role/bounds/nodeRefs shape);
 *   3) coarse screen grid when neither exists.
 *
 * Pure function: no IO, no network, no model. Safe to unit test.
 */

function _label(node) {
  const candidates = [node && node.text, node && node.contentDescription, node && node.className];
  for (const value of candidates) {
    const text = String(value == null ? '' : value).trim();
    if (text) return text.slice(0, 48);
  }
  return '区域';
}

function _role(node) {
  const cls = String((node && node.className) || '');
  return cls.split('.').pop() || cls || '区域';
}

function _bounds(node, scaleX, scaleY) {
  const source = (node && node.boundsInScreen) || {};
  const x = Math.round((source.x != null ? Number(source.x) : Number(source.left || 0)) * (scaleX || 1));
  const y = Math.round((source.y != null ? Number(source.y) : Number(source.top || 0)) * (scaleY || 1));
  const w = Math.max(0, Math.round((source.w != null ? Number(source.w) : Math.max(0, Number(source.right || 0) - Number(source.left || 0))) * (scaleX || 1)));
  const h = Math.max(0, Math.round((source.h != null ? Number(source.h) : Math.max(0, Number(source.bottom || 0) - Number(source.top || 0))) * (scaleY || 1)));
  return { x, y, w, h };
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

function _gridRegions(snapshot, maxRegions = 9) {
  const screenW = Math.max(1, Number(snapshot && snapshot.screenWidth) || 0 || 1080);
  const screenH = Math.max(1, Number(snapshot && snapshot.screenHeight) || 0 || 2340);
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
        nodeRefs: [],
        clickableRefs: [],
        packageName: (snapshot && snapshot.foregroundPackage) || '',
      });
    }
  }
  return regions;
}

/**
 * Build the page-distribution payload for a screen API snapshot.
 * @param {object} snapshot observe result (treeNodes / regions / screen sizes)
 * @param {object} [opts] { maxRegions }
 * @returns {{regions:object[], regionsAvailable:boolean, source:string, summary:string}}
 */
function derivePageRegions(snapshot, opts = {}) {
  const maxRegions = Math.max(1, Math.min(24, Number(opts.maxRegions) || 12));
  const sourceSnapshot = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const phoneRegions = Array.isArray(sourceSnapshot.regions) ? sourceSnapshot.regions : [];
  if (phoneRegions.length > 0) {
    return {
      regions: phoneRegions.slice(0, maxRegions),
      regionsAvailable: true,
      source: 'phone_regions',
      summary: `页面分布来自手机无障碍树分组（${phoneRegions.length} 区）`,
    };
  }

  const nodes = Array.isArray(sourceSnapshot.treeNodes) ? sourceSnapshot.treeNodes : [];
  const scaleX = Number(sourceSnapshot.scale) || 1;
  const scaleY = Number(sourceSnapshot.scaleY) || scaleX;
  const candidates = [];
  for (const node of nodes) {
    if (!node || node.password === true || node.visibleToUser === false) continue;
    const bounds = _bounds(node, scaleX, scaleY);
    if (bounds.w <= 0 || bounds.h <= 0) continue;
    candidates.push({
      node,
      label: _label(node),
      role: _role(node),
      clickable: node.clickable === true,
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
      nodeRefs: [candidate.node.ref],
      clickableRefs: candidate.clickable ? [candidate.node.ref] : [],
      packageName: candidate.node.packageName || sourceSnapshot.foregroundPackage || '',
    }));
    return {
      regions,
      regionsAvailable: true,
      source: 'tree_nodes',
      summary: `页面分布由 ${nodes.length} 个可见节点合并为 ${regions.length} 个区域（不依赖 OCR）`,
    };
  }

  const regions = _gridRegions(sourceSnapshot, maxRegions);
  return {
    regions,
    regionsAvailable: regions.length > 0,
    source: 'screen_grid',
    summary: '无障碍树与节点均不可用，页面分布退化为屏幕九宫格',
  };
}

module.exports = {
  derivePageRegions,
  _internals: { _label, _role, _bounds, _overlapRatio, _gridRegions },
};
