'use strict';

/**
 * unroutableAppModels — 「看得见但调不通」/「连看都看不见」的外部应用模型事实汇总。
 *
 * 为什么单开一层：模型选择器的职责是「让用户看到自己机器上到底有什么」。有两类应用
 * 无法走 agentModelProjection 那条「投影成可调用模型」的路，但也不该整块消失：
 *
 *   · WorkBuddy —— 模型清单是它自己远端下发的（缓存里有 58 条），调用走它自家账号
 *     协议，khy 直连不了。列出来可以（用户能看见「khy 知道我装了它、它有这些模型」），
 *     但必须标成不可选，绝不能伪装成能用的入口。
 *   · Qoder —— 模型目录 catalog-v6 是**加密二进制**，连模型名都读不出来。只能如实说
 *     「已检测到、读不出模型」。
 *
 * 契约：零子进程、零网络、fail-soft（任何 IO/JSON 异常 → 对应家返回空事实，绝不抛）。
 * 本层只给事实（有什么 / 为什么不能用），呈现由采集叶决定。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function _home(env) {
  return String((env && (env.USERPROFILE || env.HOME)) || os.homedir()).trim() || os.homedir();
}

function _safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** 取最新的一份产品配置缓存（acc-product-config-v3-<pid>-<uuid>.json）。 */
function _newestWorkbuddyConfig(home) {
  const dir = path.join(home, '.workbuddy', 'cache');
  let best = null;
  for (const name of _safeReaddir(dir)) {
    if (!name.startsWith('acc-product-config') || !name.endsWith('.json')) {
      continue;
    }
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (!best || st.mtimeMs > best.at) {
        best = { file, at: st.mtimeMs };
      }
    } catch {
      /* 单个文件读不到不影响其它候选 */
    }
  }
  return best ? best.file : '';
}

/**
 * WorkBuddy 的模型清单。id 是它的商品模型 id（如 deepseek-v4-pro），不是 khy 的
 * `api:<pool>:<model>`，所以只能展示、不能路由。
 */
function workbuddy(env) {
  const home = _home(env);
  const file = _newestWorkbuddyConfig(home);
  if (!file) {
    return { detected: false, models: [], reason: 'no-config' };
  }
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(doc && doc.models) ? doc.models : [];
    const models = [];
    for (const m of list) {
      const id = String((m && m.id) || '').trim();
      if (!id) {
        continue;
      }
      models.push({ id, name: String((m && m.name) || id).trim() });
    }
    return {
      detected: true,
      models,
      reason: models.length ? '' : 'no-models',
    };
  } catch {
    return { detected: true, models: [], reason: 'unreadable-config' };
  }
}

/**
 * Qoder 的模型目录是加密的（config/.models/<uid>/catalog-v6 为二进制密文），
 * 这里只能确认「装了」，拿不到任何模型名。
 */
function qoder(env) {
  const home = _home(env);
  const dirs = [path.join(home, '.qoder')];
  const detected = dirs.some((d) => {
    try {
      return fs.existsSync(d);
    } catch {
      return false;
    }
  });
  return {
    detected,
    models: [],
    reason: detected ? 'encrypted-catalog' : 'not-installed',
  };
}

/** 一次性拿到两家的现状。绝不抛。 */
function discover(env = process.env) {
  let wb;
  let qd;
  try {
    wb = workbuddy(env);
  } catch {
    wb = { detected: false, models: [], reason: 'error' };
  }
  try {
    qd = qoder(env);
  } catch {
    qd = { detected: false, models: [], reason: 'error' };
  }
  return { workbuddy: wb, qoder: qd };
}

module.exports = { discover, workbuddy, qoder };
