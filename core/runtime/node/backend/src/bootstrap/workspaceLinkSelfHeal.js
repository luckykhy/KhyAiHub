'use strict';

/**
 * workspaceLinkSelfHeal.js — startup self-heal for broken workspace links.
 *
 * A repository directory move leaves absolute junction targets pointing at the
 * old path. Node reports MODULE_NOT_FOUND for @khy/* aliases even though the
 * package itself is present under the new root. This module repairs only
 * already-broken symlink/junction entries; missing optional entries are left
 * untouched so intentional workspace states are not created behind the user.
 * Fail-soft, idempotent per-process.
 */

const fs = require('fs');
const path = require('path');

const _FALSY = new Set(['0', 'false', 'off', 'no']);
let _ran = false;

function isEnabled(env = process.env) {
  const v = env.KHY_WORKSPACE_LINK_SELF_HEAL;
  return !(v !== undefined && v !== null && _FALSY.has(String(v).trim().toLowerCase()));
}

function knownWorkspaceLinks(root) {
  const r = (p) => path.join(root, ...p.split('/'));
  return [
    {
      label: 'core/runtime/node/backend/node_modules/@khy/core',
      linkPath: r('core/runtime/node/backend/node_modules/@khy/core'),
      target: r('core/runtime/substrate/platform/packages/core'),
    },
    {
      label: 'core/runtime/node/backend/node_modules/@khy/shared',
      linkPath: r('core/runtime/node/backend/node_modules/@khy/shared'),
      target: r('core/runtime/node/backend/vendor/shared'),
    },
    {
      label: 'core/runtime/node/backend/node_modules/khy-ai-backend',
      linkPath: r('core/runtime/node/backend/node_modules/khy-ai-backend'),
      target: r('core/runtime/node/ai-backend'),
    },
    {
      label: 'core/runtime/node/ai-backend/node_modules/@khy/shared',
      linkPath: r('core/runtime/node/ai-backend/node_modules/@khy/shared'),
      target: r('core/runtime/substrate/platform/packages/shared'),
    },
    {
      label: 'web/ai-frontend/node_modules/@khy/ui-shared',
      linkPath: r('web/ai-frontend/node_modules/@khy/ui-shared'),
      target: r('core/runtime/substrate/platform/packages/ui-shared'),
    },
    {
      label: 'core/delivery/channel/khyquant/frontend/node_modules/@khy/ui-shared',
      linkPath: r('core/delivery/channel/khyquant/frontend/node_modules/@khy/ui-shared'),
      target: r('core/runtime/substrate/platform/packages/ui-shared'),
    },
    {
      label: 'node_modules/.pnpm/node_modules/@khy/core',
      linkPath: r('node_modules/.pnpm/node_modules/@khy/core'),
      target: r('core/runtime/substrate/platform/packages/core'),
    },
    {
      label: 'node_modules/.pnpm/node_modules/@khy/plugin-sdk',
      linkPath: r('node_modules/.pnpm/node_modules/@khy/plugin-sdk'),
      target: r('core/runtime/substrate/platform/packages/plugin-sdk'),
    },
    {
      label: 'node_modules/.pnpm/node_modules/@khy/shared',
      linkPath: r('node_modules/.pnpm/node_modules/@khy/shared'),
      target: r('core/runtime/substrate/platform/packages/shared'),
    },
    {
      label: 'node_modules/.pnpm/node_modules/@khy/ui-shared',
      linkPath: r('node_modules/.pnpm/node_modules/@khy/ui-shared'),
      target: r('core/runtime/substrate/platform/packages/ui-shared'),
    },
    {
      label: 'node_modules/.pnpm/node_modules/khy-ai-backend',
      linkPath: r('node_modules/.pnpm/node_modules/khy-ai-backend'),
      target: r('core/runtime/node/ai-backend'),
    },
    {
      label: 'node_modules/.pnpm/node_modules/khy-ai-frontend',
      linkPath: r('node_modules/.pnpm/node_modules/khy-ai-frontend'),
      target: r('web/ai-frontend'),
    },
    {
      label: 'node_modules/.pnpm/node_modules/khy-os-backend',
      linkPath: r('node_modules/.pnpm/node_modules/khy-os-backend'),
      target: r('core/runtime/node/backend'),
    },
    {
      label: 'node_modules/.pnpm/node_modules/khy-provider-hub',
      linkPath: r('node_modules/.pnpm/node_modules/khy-provider-hub'),
      target: r('web/provider-hub'),
    },
    {
      label: 'node_modules/.pnpm/node_modules/khyos-markdown',
      linkPath: r('node_modules/.pnpm/node_modules/khyos-markdown'),
      target: r('core/delivery/extension/tools/khy-markdown'),
    },
    {
      label: 'node_modules/.pnpm/node_modules/quant-trading-frontend',
      linkPath: r('node_modules/.pnpm/node_modules/quant-trading-frontend'),
      target: r('core/delivery/channel/khyquant/frontend'),
    },
  ];
}

function isBrokenLink(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return false; // absent: not our business at startup
  }
  if (!st.isSymbolicLink()) return false;
  try {
    fs.realpathSync(p);
    return false;
  } catch {
    return true;
  }
}

function relink(linkPath, target) {
  try {
    fs.unlinkSync(linkPath);
  } catch {
    try {
      fs.rmdirSync(linkPath);
    } catch {
      /* already gone */
    }
  }
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const rel = path.relative(path.dirname(linkPath), target);
  try {
    fs.symlinkSync(rel, linkPath, 'dir');
  } catch {
    // Windows requires junctions (absolute) for directory links in some modes.
    fs.symlinkSync(target, linkPath, 'junction');
  }
}

/**
 * Repair broken known workspace links under root. Returns {fixed, failed}.
 * Never throws. Only runs once per process unless force is passed.
 */
function repairKnownWorkspaceLinks(root, opts = {}) {
  const out = { fixed: [], failed: [] };
  try {
    if (!root) return out;
    if (_ran && !opts.force) return out;
    _ran = true;
    if (!isEnabled(opts.env || process.env)) return out;
    const absRoot = path.resolve(String(root));
    for (const link of knownWorkspaceLinks(absRoot)) {
      if (!isBrokenLink(link.linkPath)) continue;
      if (!fs.existsSync(link.target)) {
        out.failed.push(`${link.label}: target missing (${link.target})`);
        continue;
      }
      try {
        relink(link.linkPath, link.target);
        out.fixed.push(`${link.label} -> ${link.target}`);
        if ((opts.env || process.env).KHY_SELF_HEAL_DEBUG === '1') {
          try {
            process.stderr.write(`[workspace-link-self-heal] relinked ${link.label} -> ${link.target}\n`);
          } catch {
            /* stderr unavailable */
          }
        }
      } catch (err) {
        out.failed.push(`${link.label}: ${err && err.message ? err.message : err}`);
      }
    }
  } catch {
    /* fail-soft: self-heal must never block startup */
  }
  return out;
}

module.exports = {
  isEnabled,
  knownWorkspaceLinks,
  isBrokenLink,
  repairKnownWorkspaceLinks,
};
