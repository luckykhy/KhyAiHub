'use strict';

/**
 * commandCodeAdapter.js — dedicated gateway adapter that lets khyos *command*
 * the Command Code CLI as a first-class, individually-targetable executor
 * (peer of claudeAdapter / opencodeAdapter).
 *
 * 目标「让 khyos chat 也能用 minimax m3 free」:khyos already commands Claude
 * Code / Codex / Aider / OpenCode; Command Code was the missing CLI.
 * Registering a dedicated adapter key `commandcode` makes it reachable via
 * `gateway.generateWithAdapter('commandcode', ...)` and AgentTool
 * `subagent_type:'commandcode'` / `adapter:'commandcode'` (see aiGateway
 * `_adapters` and AgentTool roleMap).
 *
 * Design — thin shell over cliToolAdapter (no spawn/stream/idle-timeout
 * duplication): detection + invocation reuse cliToolAdapter's battle-tested
 * child-process machinery, targeted at commandcode via `cliTool:'commandcode'`.
 * Argument shaping lives in the pure leaf commandCodeInvocation.js.
 *
 * Gate KHY_COMMANDCODE 或「本机已安装并配置」二者其一即启用（见 _optedIn）：
 * 显式开门控、或用户已经装好 cmdc 并配过模型。两条都不满足时 detect() 报不可用，
 * 网关整体跳过该适配器，字节级回退到「commandcode 未接入」的历史行为。
 */

const { buildFailure } = require('./_responseBuilder');
const cliToolAdapter = require('./cliToolAdapter');
const invocation = require('./commandCodeInvocation');
const { fetchWithTimeout } = require('../../fetchTimeout');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// 模型目录请求时限。默认 6000ms：本机实测 136 条 client 视图 981ms，留 6 倍
// 余量；再长就要和采集叶的通道级超时（getAdapterModelListTimeoutMs）对齐，
// 那边对 commandcode 放宽到 8s（见 modelEntryCollection.js 的注释）。
const MODELS_TIMEOUT_MS = Math.max(
  1500,
  parseInt(process.env.KHY_COMMANDCODE_MODELS_TIMEOUT_MS || '6000', 10) || 6000
);

function _cmdcHome(env = process.env) {
  return env.COMMAND_CODE_HOME
    ? require('../../domain/network/externalApps/_shared').expandHome(env.COMMAND_CODE_HOME, env)
    : path.join(os.homedir(), '.commandcode');
}

/**
 * 是否 opt-in。两条路都算表态:
 *   1. KHY_COMMANDCODE 显式开(1/true/on/yes)——终端用户的老口径;
 *   2. 本机确实装了 Command Code 且配过模型(`~/.commandcode/config.json` 的
 *      installed=true)—— 用户把它装好、登录、选过模型,这本身就是明确的启用意图。
 *
 * 为什么补第 2 条:provider.js / doctorCmdc 的文案都写「khy.bat 启动即注入
 * KHY_COMMANDCODE=1」,但 khy.bat / khy.sh 里没有这行,Electron 宿主也不注入。
 * 于是这门控在真实环境里恒为关,适配器只在单测可达;用户装了 cmdc 也永远
 * 看不见 —— 这才是「模型列表里没有 Command Code」的直接原因。
 *
 * 这里是「什么算已启用」的唯一判据:cliToolAdapter 的 cmdc 表项也委派到它
 * (见那边 _commandCodeGateOpen),两处口径不许分叉。
 */
function _optedIn(env) {
  const e = env || process.env;
  if (invocation.isEnabled(e)) {
    return true;
  }
  try {
    const dir = _cmdcHome(e);
    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    return Boolean(doc && doc.installed);
  } catch {
    return false;
  }
}

function _available(force) {
  if (!_optedIn(process.env)) {
    return false;
  }
  return require('./_commandAvailability').isAvailable('cmdc', { force });
}

/**
 * cmdc auto-prefer 自检:把「能不能让 khy chat 默认走 cmdc」拆成 4 个独立
 * 条件,任一不满足都返回 ready:false (含原因),让调用方决定是否提权。
 *
 * 设计要点:
 *   1. 与 `generate()`/`listModels()` 完全字节级一致的判定路径(binary 走
 *      `_commandAvailability` 缓存层,auth 走与 provider.js _readAuth 同形读取),
 *      因此「doctor cmdc 说 ok」「khy chat 走 cmdc」「直接 cmdcode --print 能跑」
 *      三件事在 1 个进程内永远同进退。
 *   2. 读 auth.json / config.json 失败时**不抛**(try/catch 全包),仅 ready:false。
 *      aiGateway 提权逻辑也是 try/catch 全包,两层 fail-soft 叠加 → 字节级回退。
 *   3. 故意不复用 `_readConfigJson` / `_readAuth` —— 那些函数都直接读 process.env,
 *      而 auto-prefer 路径需要支持注入任意 env(便于单测),保持函数自包含。
 *   4. 返回 defaultModel 仅当 config.json 里有非空 model 字段,空时让 cmdc
 *      自身 default 接管,khy-os 不强行覆盖用户选择。
 *
 * 调用方(aiGatewayGenerateMethod.js)用法:
 *   const r = _isReadyForAutoPrefer({ env: process.env });
 *   if (r.ready) preferredAdapter = 'commandcode';
 *
 * @param {object} [opts]
 * @param {object} [opts.env] - 注入 env(默认 process.env,便于单测覆盖)
 * @returns {{ ready: boolean, reason: string, defaultModel: string, authFile: string }}
 */
function _isReadyForAutoPrefer({ env = process.env } = {}) {
  // 1) 门控(注意:这条只认 env —— auto-prefer 是「改默认路由」,比「让通道可见」重一档,
  //    所以装了 cmdc 也不自动抢默认,仍需 KHY_COMMANDCODE 显式表态)
  if (!invocation.isEnabled(env)) {
    return { ready: false, reason: 'gate_off', defaultModel: '', authFile: '' };
  }
  // 2) binary 命中(走 _commandAvailability 缓存层,避免重复 spawnSync)
  let available = false;
  try {
    available = require('./_commandAvailability').isAvailable('cmdc');
  } catch {
    return { ready: false, reason: 'binary_probe_failed', defaultModel: '', authFile: '' };
  }
  if (!available) {
    return { ready: false, reason: 'binary_missing', defaultModel: '', authFile: '' };
  }
  // 3) auth.json 存在且至少一个识别字段非空
  const home = env.COMMAND_CODE_HOME
    ? path.resolve(env.COMMAND_CODE_HOME)
    : path.join(os.homedir(), '.commandcode');
  const authFile = path.join(home, 'auth.json');
  let auth = null;
  try {
    if (fs.existsSync(authFile)) {
      const raw = fs.readFileSync(authFile, 'utf8');
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        auth = obj;
      }
    }
  } catch {
    /* 解析失败 / 权限失败 → 视为未登录,降级到 ok 路径由 cmdc 自己处理 */
  }
  const hasCred = !!(
    auth &&
    ((typeof auth.apiKey === 'string' && auth.apiKey.trim()) ||
      (auth.userId && String(auth.userId).trim()) ||
      (auth.userName && String(auth.userName).trim()))
  );
  if (!hasCred) {
    return { ready: false, reason: 'auth_missing', defaultModel: '', authFile };
  }
  // 4) 读默认 model(用于 preferredModel 自动填,空时让 cmdc 用自己的默认)
  let defaultModel = '';
  try {
    const cfgFile = path.join(home, 'config.json');
    if (fs.existsSync(cfgFile)) {
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      if (cfg && typeof cfg.model === 'string') {
        defaultModel = cfg.model.trim();
      }
    }
  } catch {
    /* config.json 损坏 → defaultModel 留空,cmdc 内部默认接管 */
  }
  return { ready: true, reason: 'ok', defaultModel, authFile };
}

/**
 * 读 `~/.commandcode/config.json`（用户上次选中的模型 / provider）。
 *
 * 这一层只回答「本地钉了哪个模型」，**不是**模型清单的真源 —— 清单在
 * `_listModels()` 里由本地钉选 + 上游 /models + BYOK 三路合并而成。
 *
 * Fail-soft：IO/JSON 出错 → 空值（适配器仍可用，用户钉的模型在
 * `_isReadyForAutoPrefer` 的 defaultModel 分支里另有读取）。
 */
function _readConfigJson(env = process.env) {
  const dir = _cmdcHome(env);
  const file = path.join(dir, 'config.json');
  if (!fs.existsSync(file)) return { defaultModel: '', dir };
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      defaultModel: typeof doc.model === 'string' ? doc.model.trim() : '',
      provider: typeof doc.provider === 'string' ? doc.provider.trim() : '',
      dir,
    };
  } catch {
    return { defaultModel: '', dir };
  }
}

function _readProvidersJson(env = process.env) {
  const dir = _cmdcHome(env);
  const file = path.join(dir, 'providers.json');
  if (!fs.existsSync(file)) return [];
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const providerMap = (doc && typeof doc.provider === 'object' && doc.provider) || {};
    const rows = [];
    for (const [pid, p] of Object.entries(providerMap)) {
      if (!p || typeof p !== 'object') continue;
      const models = (p.models && typeof p.models === 'object') ? p.models : {};
      for (const mid of Object.keys(models)) {
        if (typeof mid !== 'string' || !mid.trim()) continue;
        rows.push({ id: `${pid}/${mid}`, name: `${p.name || pid} / ${mid}` });
      }
    }
    return rows;
  } catch {
    return [];
  }
}

/** auth.json 里的 apiKey（模型目录要用它换 /models）。读不出 → ''。 */
function _readAuthKey(env = process.env) {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(_cmdcHome(env), 'auth.json'), 'utf8'));
    return doc && typeof doc.apiKey === 'string' ? doc.apiKey.trim() : '';
  } catch {
    return '';
  }
}

/** 远端一条 → `{id, group, plan, contextWindow}`（字段缺失一律留空，不臆造）。 */
function _normalizeRemoteModel(raw) {
  if (typeof raw === 'string') {
    const id = raw.trim();
    return id ? { id, group: '', plan: '', contextWindow: 0 } : null;
  }
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const id = String(raw.id || '').trim();
  if (!id) {
    return null;
  }
  return {
    id,
    group: String((raw.display && raw.display.group) || '').trim(),
    plan: String(raw.minimumPlan || '').trim(),
    contextWindow: Number(raw.context_length || raw.context_window || 0) || 0,
  };
}

/**
 * 拉 Command Code 官方模型目录。
 *
 * 为什么必须联网：`~/.commandcode/{config,providers}.json` 只存「用户上次选中的
 * 那一个模型」+ BYOK 供应商表，本机 providers.json 为空时清单**恒为 1 条**
 * （stealth/tinsel-alpha:free）—— 这就是「CommandCode 只有 1 个模型」的本体。
 * 真正的目录在上游：同一个 key 实测 136 条（`?view=client`）。
 *
 * 失败语义：`ok:false` + 原因（不返回空表冒充「上游只有这些」），调用方据此
 * 留一行标灰说明；同时 console.warn 落 URL / 状态码，便于下次直接看日志。
 */
async function _fetchRemoteModels(env = process.env) {
  const url = invocation.modelsUrl(env);
  const apiKey = _readAuthKey(env);
  // TUI 独占终端时原始 HTTP 日志会直接刷进对话区（用户截图：顶部一行
  // `[commandcode] GET … -> 200`）；只在显式调试开关下才落 stdout/stderr。
  const _dbgRaw = String((env && (env.KHY_DEBUG || env.KHY_VERBOSE)) || '').trim().toLowerCase();
  const _dbg = !!_dbgRaw && !/^(0|false|off|no)$/.test(_dbgRaw);
  if (!apiKey) {
    // 没有凭据 = 没去拉，不算「拉取失败」：不占一行标灰（那会变成每次打开
    // 选择器都多一条红字），只落一条日志。真登录了却没目录时走下面的失败分支。
    if (_dbg) console.log('[commandcode] 模型目录未拉取：auth.json 没有 apiKey（未登录 Command Code）');
    return { ok: false, skipped: true, url, status: 0, models: [], error: '' };
  }
  const startedAt = Date.now();
  try {
    const resp = await fetchWithTimeout(
      (signal) =>
        fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
          signal,
        }),
      { timeoutMs: MODELS_TIMEOUT_MS, operation: 'commandcode-models' }
    );
    const ms = Date.now() - startedAt;
    if (!resp || !resp.ok) {
      const status = resp ? resp.status : 0;
      if (_dbg) console.warn(`[commandcode] GET ${url} -> ${status || 'no-response'} (${ms}ms)：模型目录拉取失败`);
      return { ok: false, url, status, models: [], error: status ? `HTTP ${status}` : '端点无响应' };
    }
    const body = await resp.json();
    const raw = Array.isArray(body)
      ? body
      : Array.isArray(body && body.data)
        ? body.data
        : Array.isArray(body && body.models)
          ? body.models
          : [];
    const models = raw.map(_normalizeRemoteModel).filter(Boolean);
    if (_dbg) console.log(`[commandcode] GET ${url} -> ${resp.status} (${ms}ms) | ${models.length} 个模型`);
    return { ok: true, url, status: resp.status, models, error: '' };
  } catch (err) {
    const timeout = err && err.name === 'AbortError';
    const reason = timeout ? `请求超时 ${MODELS_TIMEOUT_MS}ms` : String((err && err.message) || err);
    if (_dbg) console.warn(`[commandcode] GET ${url} 失败 (${Date.now() - startedAt}ms)：${reason}`);
    return { ok: false, url, status: 0, models: [], error: reason };
  }
}

/**
 * 本适配器能服务的全部模型 id。
 *
 * 三个来源按优先级合并（同 id 去重，先到先得）：
 *   1. `config.json.model` —— 用户上次选中的那个（isDefault）；
 *   2. 上游官方目录 —— 这条是本次修复的主体，此前完全缺失；
 *   3. `providers.json` 的 BYOK provider/model 对。
 *
 * 远端拉不到时**不静默**：留一行 disabled 占位（id 不含可路由的三段式，UI 由
 * disabled 拦住）把失败原因写进 description —— 否则「拉取失败」与「上游只有
 * 一个模型」在界面上长得一模一样，这正是这次排查最费时间的点。
 */
async function _listModels(env = process.env) {
  const cfg = _readConfigJson(env);
  const rows = [];
  const seen = new Set();
  const add = (row) => {
    if (!row || !row.id || seen.has(row.id)) return;
    seen.add(row.id);
    rows.push(row);
  };
  const baseRow = (id, { isDefault = false } = {}) => ({
    id,
    name: id,
    isDefault,
    // 本行来源是本地 cmdc 的配置/目录，不是 HTTP 订阅池：桌面端据此把它与同名
    // API 模型分栏（本地 CLI 智能体 vs 订阅/API）。
    provider: 'commandcode',
    connectionMode: 'local-cli',
    externalAgent: true,
    channelKind: 'external-agent',
    discoverySource: 'commandcode-config',
  });

  if (cfg.defaultModel) {
    add({
      ...baseRow(cfg.defaultModel, { isDefault: true }),
      description: `Command Code CLI（本地智能体，发送需委派审批）: ${cfg.defaultModel}`,
    });
  }

  const remote = await _fetchRemoteModels(env);
  for (const m of remote.models) {
    add({
      ...baseRow(m.id, { isDefault: m.id === cfg.defaultModel }),
      // 上游证据：可靠性过滤据此不把这些行当成「无凭据的猜测模型」。
      discoverySource: 'remote',
      ...(m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
      description: [
        `Command Code 官方目录: ${m.id}`,
        m.group ? `${m.group} 系` : '',
        m.plan ? `需 ${m.plan} 套餐` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }
  if (!remote.ok && !remote.skipped) {
    add({
      ...baseRow('commandcode:__models_unavailable__'),
      name: 'CommandCode（模型目录拉取失败）',
      disabled: true,
      description: `${remote.url} → ${remote.error}；本地配置的模型仍可选用，点「重新采集」重试`,
    });
  }

  for (const row of _readProvidersJson(env)) {
    add({
      ...baseRow(row.id),
      name: row.name,
      description: `Command Code BYOK（本地智能体，发送需委派审批）: ${row.id}`,
    });
  }

  return rows;
}

/** Sync detection (mirrors sibling adapters' detect signature). */
function detect(forceRefresh = false) {
  return _available(forceRefresh);
}

/** Async detection — probes without freezing the event loop. */
async function detectAsync(forceRefresh = false) {
  if (!_optedIn(process.env)) {
    return false;
  }
  try {
    return await require('./_commandAvailability').isAvailableAsync('cmdc', { force: forceRefresh });
  } catch {
    return false;
  }
}

/**
 * Generate by commanding `cmdcode --print` (delegated to cliToolAdapter,
 * targeted). Re-tags the response adapter to 'commandcode' for coherent
 * telemetry.
 */
async function generate(prompt, options = {}) {
  if (!_optedIn(options.env || process.env)) {
    return buildFailure('commandcode adapter disabled (KHY_COMMANDCODE=off)', {
      adapter: 'commandcode',
      errorType: 'unavailable',
    });
  }
  const res = await cliToolAdapter.generate(prompt, { ...options, cliTool: 'commandcode' });
  if (res && typeof res === 'object') {
    return { ...res, adapter: 'commandcode' };
  }
  return res;
}

function getStatus() {
  const ok = detect();
  return {
    name: 'CommandCode',
    type: 'commandcode',
    available: ok,
    detail: ok ? 'cmdcode --print (指挥外部 CLI)' : '未检测到 (commandcode)',
  };
}

function destroy() {
  /* no persistent state; detection cache lives in cliToolAdapter */
}

/**
 * Enumerate the model ids this adapter can serve: the pinned pick from
 * `~/.commandcode/config.json` + the upstream `/models` catalog + BYOK entries
 * from `~/.commandcode/providers.json`. See _listModels() above for the
 * priority / failure contract. One GET per call (no in-adapter cache: 「重新采集」
 * 必须是真请求); aiGateway's listModels caller awaits this directly.
 */
async function listModels() {
  if (!_optedIn(process.env)) return [];
  return _listModels();
}

module.exports = {
  detect,
  detectAsync,
  generate,
  getStatus,
  listModels,
  destroy,
  _isReadyForAutoPrefer,
  // 「KHY_COMMANDCODE || 本机 installed」双条件的判据本体，供 cliToolAdapter 的
  // cmdc 表项门控委派（见那边的 _commandCodeGateOpen）。
  isOptedIn: _optedIn,
  // 委派自述：本地 cmdc CLI（免费 HTTP 走 api 池 commandcode-free，不过闸）。
  declaresDelegation: () => true,
};
