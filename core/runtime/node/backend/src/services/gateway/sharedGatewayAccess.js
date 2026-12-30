'use strict';

/**
 * sharedGatewayAccess — 「进程外前端」与终端共用的那一个网关。
 *
 * 为什么需要它：终端（CLI）与桌面端（desktop host）都直接 require
 * services/gateway/aiGateway.js，读同一份 core/runtime/node/backend/.env 与同一份
 * <dataHome>/api_keys.json 池。khyosMarkdown 桥接器是零依赖独立进程，此前只认
 * ~/.khyquant/config.json 的 ai_api_key —— 于是终端通道配好了，Markdown 面板仍报
 * 「未配置 AI 服务」（2026-12-04 用户截图实测）。
 *
 * 本模块只做三件事：找到 khy-os 树、把网关 .env 装进进程环境、给出一个网关实例。
 * 渠道选择 / 级联 / 冷却 / 模型偏好一律仍由 aiGateway 决定 —— 这里不做任何路由判断，
 * 否则就会出现第四份「网关怎么选通道」的实现。
 *
 * 边界：只读环境与配置文件，不写任何状态；找不到树（工具被单独拷贝出去）时抛
 * 可读错误，调用方降级。
 */

const fs = require('fs');
const path = require('path');

const ENV_REL = path.join('core', 'runtime', 'node', 'backend', '.env');
const GATEWAY_REL = path.join('core', 'runtime', 'node', 'backend', 'src', 'services', 'gateway', 'aiGateway.js');
const MAX_WALK_UP = 8;

/** 目录里真的有网关入口才算「树找到了」——否则 `docs/` 之类的同名邻居会被误判。 */
function _hasGateway(root) {
  try {
    return !!root && fs.statSync(path.join(root, GATEWAY_REL)).isFile();
  } catch (_) {
    return false;
  }
}

/**
 * 解析 khy-os 安装根。
 *   ① KHY_OS_DIR / KHY_OS_ROOT 显式覆盖（桌面端同一套变量名）
 *   ② 从 startDir 逐级上溯，命中网关入口即返回（工具装在树内任意一层都能找到）
 * 返回 '' 表示未找到 —— 调用方应降级，不得抛。
 * @param {string} [startDir]
 * @returns {string}
 */
function resolveOsRoot(startDir) {
  for (const name of ['KHY_OS_DIR', 'KHY_OS_ROOT']) {
    const explicit = String(process.env[name] || '').trim();
    if (explicit) {
      const root = path.resolve(explicit);
      if (_hasGateway(root)) return root;
    }
  }
  let dir = path.resolve(startDir || __dirname);
  for (let i = 0; i <= MAX_WALK_UP; i++) {
    if (_hasGateway(dir)) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return '';
}

/**
 * 把网关 .env 注入进程环境（不覆盖已存在的变量，与桌面端 loadGatewayEnvFile 同语义）。
 * 必须在 require aiGateway 之前调用：首选通道 / 采样默认值在模块加载期读 env。
 * @param {string} root
 * @returns {{ path: string, loaded: number, missing: boolean }}
 */
function loadGatewayEnv(root) {
  const envPath = path.join(root, ENV_REL);
  let content = '';
  try {
    content = fs.readFileSync(envPath, 'utf8');
  } catch (_) {
    return { path: envPath, loaded: 0, missing: true };
  }
  let loaded = 0;
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    if (m[1] in process.env) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    loaded++;
  }
  return { path: envPath, loaded, missing: false };
}

let _cache = null;

/**
 * 取共享网关实例（按 root 缓存；同一进程内多次调用复用同一个实例，避免重复 init）。
 * @param {string} [startDir] 上溯起点（默认本模块所在目录）
 * @returns {object} AIGateway 实例
 */
function getSharedGateway(startDir) {
  const root = resolveOsRoot(startDir || __dirname);
  if (!root) {
    throw new Error('未找到 khy-os 安装树（缺少 ' + GATEWAY_REL.split(path.sep).join('/') + '）：本工具被单独拷贝时请用本地通道（Ollama / 配置文件）');
  }
  if (_cache && _cache.root === root) return _cache.gateway;
  loadGatewayEnv(root);
  // eslint-disable-next-line global-require
  const mod = require(path.join(root, GATEWAY_REL));
  const gateway = typeof mod.createGateway === 'function' ? mod.createGateway() : mod;
  _cache = { root, gateway };
  return gateway;
}

/**
 * 走共享网关生成文本。options 原样交给 aiGateway.generate（它自己处理渠道级联）。
 * @param {string} prompt
 * @param {object} [options]
 * @returns {Promise<{ text: string, model: string, tokenUsage: unknown }>}
 */
async function generate(prompt, options = {}) {
  const gateway = getSharedGateway();
  if (!gateway || typeof gateway.generate !== 'function') {
    throw new Error('网关实例不可用：aiGateway 未导出 generate()');
  }
  const out = await gateway.generate(prompt, options);
  // aiGateway 的信封是 { success, content, provider, adapter, attempts }——正文在 content，
  // 不在 text（khyosMarkdown 之前的「网关→空文本」就是这么来的）。
  const text = typeof out === 'string' ? out : (out && (out.content || out.text || out.response)) || '';
  if (out && out.success === false) {
    // 网关会把「为什么失败 + 可换成什么」写成确定性诊断（如上游 404 / 余额耗尽），
    // 它比 attempts 里的最后一条原始错误更可操作；面板只需要前几行。
    const diagnosis = String(out.content || '').trim();
    const head = diagnosis.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 3).join('；');
    if (head) throw new Error('网关通道全部失败：' + head);
    const attempts = Array.isArray(out.attempts) ? out.attempts : [];
    const last = attempts[attempts.length - 1] || {};
    const reason = String(last.error || last.errorType || out.error || '').trim() || '所有通道均不可用';
    throw new Error('网关通道全部失败：' + reason + '（运行 khy gateway status 查看通道健康）');
  }
  if (!String(text || '').trim()) {
    throw new Error('网关返回空文本：请运行 khy gateway status 查看通道健康');
  }
  return {
    text: String(text),
    model: (out && (out.model || out.provider || out.adapter)) || '',
    tokenUsage: out && out.tokenUsage,
  };
}

module.exports = {
  resolveOsRoot,
  loadGatewayEnv,
  getSharedGateway,
  generate,
};

// ── 子进程 worker 入口（`node sharedGatewayAccess.js --serve`）────────────────────
// 为什么不在调用方进程里直接 await generate()：网关 init 要并行探测全部本机适配器
// （IDE 扫描 / CLI 探测 / relay / ollama …），耗时随机器差异很大（本机修掉网络盘扫描后
// 约 6 秒，之前可以卡到分钟级），且个别探测会同步阻塞事件循环。khyosMarkdown 的桥接器
// 是单线程 HTTP 服务，被冻住后页面心跳断流，autoShutdown 会把编辑器一起关掉。进程隔离后
// 编辑器始终可响应，网关只在自己的进程里慢一次，之后同一个子进程复用已初始化的实例。
//
// 协议：stdin 逐行 JSON { id, prompt, options }；stdout 逐行 `\x1e<json>` 回执。
// 前缀是为了让网关自身往 stdout 打的日志（console.log 已改道 stderr）不会污染协议。
const WORKER_PREFIX = '\x1e';
const WORKER_FLAG = '--serve';

function _runWorker() {
  const readline = require('readline');
  // 网关/适配器里有大量 console.log：改道 stderr，stdout 只留给协议回执。
  const toStderr = (...args) => process.stderr.write(args.map(String).join(' ') + '\n');
  console.log = toStderr;
  console.info = toStderr;
  console.warn = toStderr;
  const reply = (obj) => process.stdout.write(WORKER_PREFIX + JSON.stringify(obj) + '\n');

  const rl = readline.createInterface({ input: process.stdin });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    const text = String(line || '').trim();
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch (_) { return; }
    chain = chain.then(async () => {
      try {
        const out = await generate(msg.prompt, msg.options || {});
        reply({ id: msg.id, ok: true, text: out.text, model: out.model });
      } catch (e) {
        reply({ id: msg.id, ok: false, error: e && e.message ? e.message : String(e) });
      }
    });
  });
  rl.on('close', () => process.exit(0));
}

if (require.main === module && process.argv.includes(WORKER_FLAG)) {
  _runWorker();
}

module.exports.WORKER_FLAG = WORKER_FLAG;
module.exports.WORKER_PREFIX = WORKER_PREFIX;
