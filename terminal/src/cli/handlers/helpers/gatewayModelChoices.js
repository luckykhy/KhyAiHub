'use strict';

/**
 * Gateway model-choice / probe / vendor-switch subsystem (extracted from cli/handlers/gateway.js).
 *
 * Owns: buildGatewayModelChoices (probe all enabled adapters + reliability filtering, shared by the
 * classic CLI selector and the Ink TUI ModelPicker), applyGatewayModelSelection, handleGatewaySelectModel,
 * buildVendorModelChoices and handleModelSwitchByVendor. Extracted verbatim (byte-identical bodies) as a
 * same-directory sibling leaf so in-body relative require() paths resolve identically; the host re-imports
 * every public handler by the same name to keep the model-selection command contracts unchanged.
 *
 * This leaf performs IO (multi-second adapter probes, interactive prompts, .env persistence, terminal
 * output) so it does NOT self-declare as a pure zero-IO leaf. Its many host callbacks (probe cache/timeout
 * helpers, reason classifiers, model-tag formatters, reliability filter, readline/prompt utilities, prefer
 * persistence) plus the shared STRICT_OPERATIONAL_ADAPTERS set are injected via setGatewayModelChoicesDeps
 * to avoid a require cycle back into the host. The debounce config + in-flight deep-probe map are used only
 * by this subsystem and moved here wholesale.
 */

const chalkModule = require('chalk');

const chalk = chalkModule.default || chalkModule;
const { printSuccess, printError, printInfo } = require('../../formatters');
// 分组语义 / 行内分层：与 TUI `ModelPicker` 共用的同一片枝叶（放 cli/ 下，
// 避免 handlers → tui 的反向依赖）。曾经路过这里只平铺 `c.name`，实现端 94% 的
// 行重复 `(执行:)`、宽度统一省 91 列、80 列终端下每行只显示 2 行（[DESIGN-ARCH-167] 搂11）。
const modelChoiceGrouping = require('../../modelChoiceGrouping');

// 模型采集 + 可用性判定 + 展示文案已下沉到 services/gateway/ 两片叶子，桌面端
// Electron host 与终端共用同一份。本文件只做**呈现**：原始条目 → 终端选择项。
const { collectModelEntries } = require('../../../../../core/runtime/node/backend/src/services/gateway/modelEntryCollection');
const { stripProviderPrefix } = require('../../../../../core/runtime/node/backend/src/services/gateway/modelOperationality');

// ── Host callbacks + shared STRICT_OPERATIONAL_ADAPTERS injected via DI (avoid require cycle) ──
// 只保留本文件呈现层仍需要的；探测时限/深测缓存/可靠性过滤/可用性判定/原因分类已随
// 采集下沉，改由采集叶自持（桌面与终端同一份，不再经这里转发）。
let promptWithReplGuard = null;
let _formatModelSourceTag = null;
let _formatConnectionTag = null;
let _formatUpstreamTag = null;
let _formatVisionTag = null;
let maybeAutoSyncSwitchCenterForGateway = null;
let getTokenInfoForSelection = null;
let askLine = null;
let recoverGatewayPromptInput = null;
let withTimeout = null;
let persistGatewayPreference = null;

function setGatewayModelChoicesDeps(deps = {}) {
  if (typeof deps.promptWithReplGuard === 'function') {
    promptWithReplGuard = deps.promptWithReplGuard;
  }
  if (typeof deps._formatModelSourceTag === 'function') {
    _formatModelSourceTag = deps._formatModelSourceTag;
  }
  if (typeof deps._formatConnectionTag === 'function') {
    _formatConnectionTag = deps._formatConnectionTag;
  }
  if (typeof deps._formatUpstreamTag === 'function') {
    _formatUpstreamTag = deps._formatUpstreamTag;
  }
  if (typeof deps._formatVisionTag === 'function') {
    _formatVisionTag = deps._formatVisionTag;
  }
  if (typeof deps.maybeAutoSyncSwitchCenterForGateway === 'function') {
    maybeAutoSyncSwitchCenterForGateway = deps.maybeAutoSyncSwitchCenterForGateway;
  }
  if (typeof deps.getTokenInfoForSelection === 'function') {
    getTokenInfoForSelection = deps.getTokenInfoForSelection;
  }
  if (typeof deps.askLine === 'function') {
    askLine = deps.askLine;
  }
  if (typeof deps.recoverGatewayPromptInput === 'function') {
    recoverGatewayPromptInput = deps.recoverGatewayPromptInput;
  }
  if (typeof deps.withTimeout === 'function') {
    withTimeout = deps.withTimeout;
  }
  if (typeof deps.persistGatewayPreference === 'function') {
    persistGatewayPreference = deps.persistGatewayPreference;
  }
}

/**
 * 最近一次 buildGatewayModelChoices 产出的**可选项快照**(`adapter/model` 小写 key)。
 *
 * 为什么存在:模型列表(候选池 → 真值表的收敛)只在「构建」那一刻完成。任何**绕过选择器**的
 * 应用路径 —— F2「最近模型」轮换、启动默认值、自然语言直选 —— 都不经过构建,于是可以把一个
 * 早已不存在的 (adapter, model)(历史残留 / 静态目录猜测 / 本机扫描垃圾)直接写进偏好并应用,
 * 用户看到的就是「TUI 莫名跳到不存在的模型,下一次生成才报错」。快照让这些入口能与**当前真值**
 * 对账:不在快照里 → 拒绝并给出可执行提示,绝不落盘。
 */
let _lastSelectableKeys = null;

/** 读最近一次 catalog 的可选 key 集(未构建过 → null,表示「无快照,不阻断」)。 */
function getLastSelectableKeys() {
  return _lastSelectableKeys;
}

/**
 * 选择入口对账闸:该选择在**最近一次构建**里是否仍然可选。
 * 无快照(null)/ model 为空(adapter 级默认模型入口)/ adapter === 'auto' → 放行(不阻断)。
 * 有快照且快照里没有这条 → false(调用方应拒绝应用并提示重新选择)。
 * 绝不抛。
 * @param {{adapter?:string, model?:string|null}} selected
 * @returns {boolean}
 */
function isSelectableNow(selected) {
  try {
    const keys = _lastSelectableKeys;
    if (!keys || !selected) {
      return true;
    }
    const adapter = String(selected.adapter || '')
      .trim()
      .toLowerCase();
    const model = String(selected.model || '')
      .trim()
      .toLowerCase();
    if (!adapter || adapter === 'auto' || !model) {
      return true;
    }
    return keys.has(`${adapter}/${model}`);
  } catch {
    return true;
  }
}

/**
 * 模型级健康标签（[DESIGN-ARCH-228]）——把「这个模型实测还在失败」摆到选择器行内。
 *
 * 为什么必须有：通道探测答的是「通道通不通」，选择器里用户选的是「模型」。
 * 2026-11-25 实测：`api` 通道实测绿 1704ms，它旗下 4 个 opencode-zen 协议池
 * 共 338 个模型于是全部打着绿色 `[可用]`，而账本里 `mimo-v2.6-flash-free`
 * 已 22/22 全失败。不标签化就是「一片绿里埋着一堵墙」。
 *
 * 输入 `{tier, resetAt}` 由 services/gateway/modelEntryCollection.js 的
 * `_healthOf()` 从 zenModelStability.classify() 取来（同一账本、同一把裸 id 作键，
 * 与 services/multiFreeService.js 的记账同源）。本函数**只做呈现**：
 *   · exhausted —— 免费配额墙。墙按出口 IP 共享，同池换模型无用，故只报墙与
 *     恢复时间，**绝不推荐替代**（推荐了就是骗人，见 upstreamTruthLabel 的 advice）。
 *   · flappy     —— 真抖动（同日 429/200 交替），可能自愈，只报「不稳」。
 * ETA 现算不预烤：账本可能是几小时前写的，烤死的「17 小时后」今天就成谎话；
 * 已过期就整个省掉 ETA 子句，绝不印负时长。
 * 绝不为未知判级造标签：tier 不在表内 / 无样本 → ''（与今日逐字节相同）。
 */
function _formatHealthTag(health) {
  const tier = health && health.tier ? String(health.tier) : '';
  if (tier === 'exhausted') {
    const resetAt = Number(health.resetAt) || 0;
    const remainMs = resetAt - Date.now();
    if (resetAt > 0 && remainMs > 0) {
      const hours = Math.ceil(remainMs / 3600000);
      return chalk.yellow(`⚠ 额度墙·约 ${hours} 小时后恢复`);
    }
    return chalk.yellow('⚠ 额度墙');
  }
  if (tier === 'flappy') {
    return chalk.yellow('⚠ 不稳');
  }
  return '';
}

/**
 * Select AI model from available adapters (with connectivity indicators).
 *
 * buildGatewayModelChoices — probe all enabled adapters and assemble the
 * selectable model list, WITHOUT any prompting. Shared by the classic CLI
 * handler (handleGatewaySelectModel) and the Ink TUI ModelPicker so both reuse
 * the exact same probing, reliability filtering and adapter-hiding logic.
 *
 * Side-effecting progress/diagnostic output is delegated to the caller via
 * `onNotice` / `onError` / `onProgress` callbacks (the classic CLI passes
 * printInfo/printError; the TUI pushes transcript messages and renders a
 * progress bar). `onProgress` receives `{ phase, current, total, label }`
 * where current/total are 0-100 percentages. This keeps the function
 * presentation-free while preserving streaming feedback during the probe.
 *
 * Returns { modelChoices, preferredIssueAfterProbe, empty }. `empty` is true
 * when there is nothing selectable (no enabled adapters, or all filtered out);
 * the relevant explanatory notices have already been emitted in that case.
 */
async function buildGatewayModelChoices({ onNotice = () => {}, onError = () => {}, onProgress = () => {} } = {}) {
  let preferredIssueAfterProbe = null;
  try {
    // 采集 + 决策已下沉到 services/gateway/modelEntryCollection.js——桌面端 Electron host
    // 与终端共用同一份，两边「哪些模型可选、归哪组、叫什么」从此同源。
    const collected = await collectModelEntries({
      gateway: require('../../../../../core/runtime/node/backend/src/services/gateway/aiGateway'),
      onNotice,
      onError,
      onProgress,
      // switch-center 同步留在 CLI 薄壳：它 require('./proxy') 会拖进 cli 层，而采集叶
      // 本身不依赖它。桌面端注入同一个函数即可保持初始化序列一致。
      beforeCollect: maybeAutoSyncSwitchCenterForGateway,
    });
    preferredIssueAfterProbe = collected.preferredIssueAfterProbe;
    if (collected.empty) {
      return { modelChoices: [], preferredIssueAfterProbe, empty: true };
    }

    // ── 呈现：采集叶的原始条目 → 终端选择项（chalk 上色仍在本文件）────────────
    const modelChoices = [];
    for (const entry of collected.entries) {
      if (entry.kind === 'external-agent') {
        const connTag = entry.connPlain === '中继' ? chalk.yellow('中继') : chalk.cyan('直连');
        const keyTag =
          entry.keyPlain === '● ready' ? chalk.green('● ready') : chalk.dim('● 未含 key');
        modelChoices.push({
          name: `${chalk.green('[可用]')} ${entry.display.primary}${connTag ? ` ${connTag}` : ''} ${keyTag}`,
          primary: entry.display.primary,
          // 投影行没有 per-adapter 探测状态，组级三件套里只有 key 就绪度可挂。
          secondary: `${connTag} ${keyTag}`.trim(),
          group: entry.group,
          groupMeta: `${chalk.green('[可用]')} ${keyTag}`,
          value: entry.value,
          disabled: false,
          externalAgent: true,
        });
        continue;
      }

      const s = { type: entry.adapter.type, name: entry.adapter.name };
      const m = entry.model;
      const generationWarn = entry.generationWarn;
      const indicator = generationWarn
        ? chalk.yellow(`● ${entry.generationError || '实测告警'}`)
        : chalk.green(`● ${entry.latencyMs}ms`);
      const statusTag = generationWarn ? chalk.yellow('[可用-告警]') : chalk.green('[可用]');
      // 组级三件套：同一 adapter 下每一行都相同，留在行内就是「每行重复」（截图病根）。
      // 升格到分组标题只写一次；段太短没画标题时由渲染侧回落到行内（ModelPicker 的 orphan）。
      const adapterTag = chalk.dim(`(执行:${s.name}/${s.type})`);
      const groupMeta = `${statusTag} ${indicator} ${adapterTag}`;

      if (entry.kind === 'default-model') {
        // Adapter available but no model list (e.g. relay)，或 Kiro 列表超时保留默认入口。
        const note =
          entry.note === 'list-timeout'
            ? chalk.dim('(模型列表超时，使用默认模型)')
            : chalk.dim('(默认模型)');
        modelChoices.push({
          name: `${statusTag} ${s.name} ${note} ${indicator}`,
          primary: entry.display.primary,
          secondary: note,
          group: entry.group,
          groupMeta,
          value: entry.value,
          disabled: false,
        });
        continue;
      }

      const sourceTag = _formatModelSourceTag(m);
      const connTag = _formatConnectionTag(m);
      const upstreamTag = _formatUpstreamTag(m);
      const visionTag = _formatVisionTag(m);
      // 模型级健康标签（[DESIGN-ARCH-228]）：通道绿灯 ≠ 这个模型答得上来。
      // 放在 secondary **最前**：窄终端放不下时，ModelPicker 是把 primary+secondary
      // 拼起来整条截断的，末尾会被 `…` 吃掉 —— 健康标签是这里唯一会影响
      // 「选它会不会白等一轮」的一段，必须落在能被看见的那一端。
      const healthTag = _formatHealthTag(entry.health);
      const secondary = [
        healthTag,
        visionTag,
        sourceTag,
        upstreamTag,
        connTag,
        m.isDefault ? chalk.green('✓ 当前') : '',
      ]
        .filter(Boolean)
        .join(' ');
      modelChoices.push({
        // `name` 只增不减：advisor.js 拿它当 label，拆了会静默丢标签。
        name: `${statusTag} ${m.name || m.id}${visionTag ? ` ${visionTag}` : ''}${sourceTag ? ` ${sourceTag}` : ''}${upstreamTag ? ` ${upstreamTag}` : ''}${connTag ? ` ${connTag}` : ''} ${adapterTag} ${indicator}${m.isDefault ? chalk.green(' ✓ 当前') : ''}`,
        primary: stripProviderPrefix(m.name || m.id, entry.group),
        secondary,
        group: entry.group,
        groupMeta,
        value: entry.value,
        // modelListTruth 的结论透传成结构化字段（T-029）：分组叶子的
        // verified-first 次序与渲染侧置灰都认它，不从 [未证实·内置] 展示串反解析。
        unverified: m.unverified === true,
        // 模型级健康判级透传（[DESIGN-ARCH-228]）：分组叶子的 health-sink 次序与
        // 上面的健康标签同源，都是这一个字段，没有第二处判据。
        healthTier: entry.health ? entry.health.tier : undefined,
        healthResetAt: entry.health ? entry.health.resetAt : undefined,
        disabled: false,
      });
    }

    // ── 模型列表顶部增设可选「Auto」入口(/goal「khy 在模型列表下设置一个 auto 模型」)。──
    // 门控 KHY_AUTO_MODEL_SELECT 默认开;关 → 不 unshift(字节回退旧行为)。Auto 标签用纯排序
    // 原语按「当前会话默认任务」预览一个「最适合且可用」的模型 id(候选=已枚举的可用模型)。
    //
    // [DESIGN-ARCH-185] §4.4：模式轴开启时这里产出**四行**(Auto/极致/性能/经济)，
    // 仍是同一个产出点，不是第 6 个。模式轴关 → 逐字节回到单行 Auto。
    // 决策数据（预览、四档规格）由采集叶算好，这里只负责上色与 unshift。
    const auto = collected.auto;
    if (auto && modelChoices.some((c) => c && c.value && !c.disabled && c.value.model)) {
      const autoSelect = require('../../../../../core/runtime/node/backend/src/services/gateway/autoModelSelect');
      let rows = [];
      if (auto.kind === 'mode-axis') {
        rows = autoSelect.buildModeChoices({
          modes: auto.modes,
          chalk,
          inert: auto.inert,
          inertNote: auto.inertNote,
        });
        // rows 为空时**不**抛：抛会被外层 catch 吞成「一行都没有」，比退回单行 Auto 更糟。
        // 这里让控制流自然落到下面的单行兜底。
      }
      if (rows.length === 0) {
        modelChoices.unshift(autoSelect.buildAutoChoice({ previewModel: auto.previewModel, chalk }));
      } else {
        modelChoices.unshift(...rows);
      }
      // T-050 模块二:能力表没有任何**可选**通道声明 image_gen 时,在选择器上方明示一条
      // (与运行时「当前通道均无生图能力(/model 切换)」同一口径)。只在能力路由门控开时出;
      // 门控关 → 不打印,逐字节回退今日。声明式判据:只信能力表,表外不猜。
      try {
        const { isCapabilityRoutingEnabled } = require('../../../../../core/runtime/node/backend/src/services/gateway/aiGatewayModelMethods');
        if (isCapabilityRoutingEnabled()) {
          const registry = require('../../../../../core/runtime/node/backend/src/services/gateway/capabilityRegistry');
          const _hasImageGen = modelChoices.some((c) => {
            const key = String((c && c.value && c.value.adapter) || '')
              .trim()
              .toLowerCase();
            if (!key || key === 'auto') {
              return false;
            }
            const caps = registry.getCapabilityRegistry
              ? registry.getCapabilityRegistry().getCapabilities(key)
              : null;
            return !!(caps && Number(caps.image_gen) >= 3);
          });
          if (!_hasImageGen && typeof onNotice === 'function') {
            onNotice('提示：当前通道均未声明生图能力（auto 路由不会选到生图通道；/model 可改选）');
          }
        }
      } catch {
        /* 能力提示 best-effort */
      }
    }

    // 记录本次构建的可选快照:选择/回跳入口(F2 最近模型、启动默认、自然语言直选)据此对账,
    // 防止把一个已不在列表里的模型写进偏好并应用(见 isSelectableNow 的注释)。
    try {
      _lastSelectableKeys = new Set(
        modelChoices
          .filter((c) => c && c.value && !c.disabled && c.value.adapter && c.value.model)
          .map(
            (c) =>
              `${String(c.value.adapter).trim().toLowerCase()}/${String(c.value.model)
                .trim()
                .toLowerCase()}`
          )
      );
    } catch {
      _lastSelectableKeys = null;
    }
    return { modelChoices, preferredIssueAfterProbe, empty: false };
  } catch (err) {
    onError(`构建模型列表失败: ${(err && err.message) || 'unknown'}`);
    return { modelChoices: [], preferredIssueAfterProbe: null, empty: true };
  }
}

/**
 * [T-054 三值分裂·第二部分/块2] picker 覆写 .env 的显式告知（纯函数，可单测）。
 *
 * 病灶：T-054 诊断坐实的「放大器」——picker 一次确认经 persistGatewayPreference
 * **覆写了** .env 里的 GATEWAY_PREFERRED_ADAPTER/MODEL，用户原以为的钉选被自己
 * 改掉，「嘴上说的」与「实际跑的」分裂被放大，而界面零告知。本函数只负责把
 * 「覆写已发生 + 后果（auto 每轮自选被旁路）+ 补救（清空该行）」说成人话。
 *
 * 只说已发生的事实：adapter/model 来自当次选择（与写进 .env 的同一对值），
 * envPath 来自 gatewayEnvFile.resolveEnvPaths() 的 canonicalPath（写手用的
 * 同一个解析），绝不另起一套路径推断。
 *
 * @param {{adapter:string, model:string, envPath:string}|null} input
 * @returns {string} 告知文案；输入不足 → ''
 */
function buildEnvOverwriteNotice(input) {
  try {
    const { adapter, model, envPath } = input && typeof input === 'object' ? input : {};
    const a = String(adapter || '').trim();
    if (!a) {
      return '';
    }
    const m = String(model || '').trim();
    const where = String(envPath || '').trim();
    const whereText = where ? `（${where}）` : '';
    const pair = m ? `${a} · ${m}` : `${a} · 默认模型`;
    return (
      `已将默认通道/模型写入 .env${whereText}：${pair} —— ` +
      `之后每轮按此默认走，auto 每轮自选将被旁路；` +
      `如需真 auto，请清空 GATEWAY_PREFERRED_ADAPTER 行后重启生效。`
    );
  } catch {
    return '';
  }
}

/**
 * KHY_SELECTION_NOTICE_DUAL 门控（T-054 块1/块2 与批30 通知双标注共用同一枚 token，
 * 语义同族故不新建门控）。flagRegistry 优先（未登记名 → 显式值 CANON 解析，与
 * cliFailureEnvelope._enabled 同款模式），不可用 → 本地 CANON。绝不抛。
 * @param {object} [env]
 * @returns {boolean}
 */
function _selectionNoticeDualEnabled(env = process.env) {
  try {
    const reg = require('../../../../../core/runtime/node/backend/src/utils/flagRegistry/index');
    if (
      reg &&
      typeof reg.isRegistryEnabled === 'function' &&
      reg.isRegistryEnabled(env) &&
      typeof reg.isFlagEnabled === 'function'
    ) {
      return reg.isFlagEnabled('KHY_SELECTION_NOTICE_DUAL', env);
    }
  } catch {
    /* 注册表不可用 → 本地 CANON */
  }
  const raw = env && env.KHY_SELECTION_NOTICE_DUAL;
  if (raw === undefined || raw === null) {
    return true;
  }
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

/**
 * [T-054 块2] 在实际发生 .env 覆写后播一条告知（best-effort，绝不抛、绝不影响持久化）。
 *
 * 通道选择：
 *   - options.onNotice 是函数 → 交给调用方路由（TUI 通知区的未来接线位；
 *     经典 CLI 不传，走下方 printInfo）；
 *   - Ink TUI 接管终端时（KHY_INK_TUI_ACTIVE=1，与 steps.js _isInkTuiActive 同一
 *     判据）直接打印会污染 ink 渲染 → 闭嘴，由 TUI 调用方经 onNotice 路由；
 *   - 其余（经典 CLI）→ printInfo。
 *
 * 跳过条件（不播）：门控关；选的是 auto 哨兵（写 ADAPTER=auto 不旁路 auto，
 * 告知里的「auto 将被旁路」不成立， classic CLI 原有「已选择」行已足够）；
 * 无 adapter；文案拼装失败。
 */
function _announceEnvOverwrite(selected, options = {}) {
  try {
    if (!_selectionNoticeDualEnabled(process.env)) {
      return;
    }
    let autoSelect = null;
    try {
      autoSelect = require('../../../../../core/runtime/node/backend/src/services/gateway/autoModelSelect');
    } catch {
      autoSelect = null;
    }
    if (
      autoSelect &&
      typeof autoSelect.isEnabled === 'function' &&
      autoSelect.isEnabled() &&
      typeof autoSelect.isAutoSelection === 'function' &&
      autoSelect.isAutoSelection(selected)
    ) {
      return; // auto 哨兵不旁路 auto —— 本条告知不成立
    }
    const adapter = String((selected && selected.adapter) || '').trim();
    if (!adapter) {
      return;
    }
    const model = String((selected && selected.model) || '').trim();
    let envPath = '';
    try {
      const envFile = require('../../../../../core/runtime/node/backend/src/services/gatewayEnvFile');
      const resolved = envFile.resolveEnvPaths();
      envPath = String((resolved && resolved.canonicalPath) || '');
    } catch {
      /* 路径解析不可用 → 文案省掉路径段，仍告知覆写与后果 */
    }
    const text = buildEnvOverwriteNotice({ adapter, model, envPath });
    if (!text) {
      return;
    }
    if (typeof options.onNotice === 'function') {
      options.onNotice(text);
      return;
    }
    if (process.env.KHY_INK_TUI_ACTIVE === '1') {
      return;
    }
    printInfo(text);
  } catch {
    /* 告知 best-effort：失败绝不影响选择应用 */
  }
}

// ── [T-057 治本] .env 覆写前校验（picker 每次确认都静默改写 .env 两行的止血链）──────
// 病灶（2026-11-23 用户持续受损）：applyGatewayModelSelection 每次确认选择都经
// persistGatewayPreference **无任何可解析性校验**覆写 .env 的 GATEWAY_PREFERRED_ADAPTER
// /MODEL——今日实测被覆写三次（stepfun→opencode-zen→trae+claude-3.5-sonnet），最后一次
// 钉了「没安装的通道 + 不存在的模型」，请求路解析即败，用户毫无感知（T-054 只加了覆写
// 告知，治标未治本）。本块在**覆写前**校验：不达标 → 拒绝写 .env、会话内选择仍生效
// （lastVerifiedModelStore 的记录在下方原样执行），并播一条明确原因。
// 门控 KHY_ENV_PIN_WRITE_GUARD 默认开；显式 0/false/off/no 关 → 逐字节回退今日
// 「无校验直接覆写」行为（回退金帧见测试）。
//
// 判据全部来自活查询 / 既有登记数据——零硬编码通道名单、零编造模型：
//   ① 通道：gateway 适配器表实查（已注册 + enabled + getStatus().available）；
//   ② 三段式 api:<pool>:<model>：apiKeyPool.hasAvailableKeys（池有可用 key）+
//      该 model 在池登记数据里（customProviderRegistry 自定义池 ∪ builtinProviderConfig
//      内置池的 models/defaultModel）；池有 key 但查无登记依据 → 保守放行并播「未校验」；
//   ③ 裸模型名：envPinValidator 默认解析器（路由表 + api 目录，T-044 同源）三态裁决——
//      ok 放行 / unroutable 拒绝 / unknown 保守放行并播「未校验」。
// 绝不抛：任何异常路径按「不可证伪不拦」处理（放行，必要时播未校验）。

/**
 * 门控 KHY_ENV_PIN_WRITE_GUARD 是否启用。flagRegistry 优先（未登记旗标缺省开、
 * 显式值 CANON 解析），注册表不可用 → 本地 CANON。绝不抛。
 * @param {object} [env]
 * @returns {boolean}
 */
function _envPinWriteGuardEnabled(env = process.env) {
  try {
    const reg = require('../../../../../core/runtime/node/backend/src/utils/flagRegistry/index');
    if (
      reg &&
      typeof reg.isRegistryEnabled === 'function' &&
      reg.isRegistryEnabled(env) &&
      typeof reg.isFlagEnabled === 'function'
    ) {
      return reg.isFlagEnabled('KHY_ENV_PIN_WRITE_GUARD', env);
    }
  } catch {
    /* 注册表不可用 → 本地 CANON */
  }
  const raw = env && env.KHY_ENV_PIN_WRITE_GUARD;
  if (raw === undefined || raw === null) {
    return true;
  }
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

/**
 * 实查一枚通道在网关注册表里的状态（零硬编码名单）。
 * 主源 gateway.getAdapters()（公开只读访问器，返回活适配器表）；availability 取
 * adapter.getStatus()（契约为同步内存读，health() 同款用法，绝不触网）。
 * getAdapters 缺失时退回 gateway.getStatus()（带 key 的条目才可匹配）。
 * @param {string} adapterKey
 * @param {object} gateway aiGateway 单例（或同形态装配）
 * @returns {{found:boolean, enabled:boolean, available:(boolean|undefined), tableQueried:boolean}}
 *   tableQueried=false 表示两条路都读不到 → 调用方按「无法实查」保守放行。
 */
function _queryAdapterPinState(adapterKey, gateway) {
  const key = String(adapterKey || '')
    .trim()
    .toLowerCase();
  const out = { found: false, enabled: false, available: undefined, tableQueried: false };
  if (!key || !gateway) {
    return out;
  }
  let entry = null;
  try {
    if (typeof gateway.getAdapters === 'function') {
      const adapters = gateway.getAdapters();
      // 只有**成功读到数组**才算「实查过」：读不到（抛/非数组）时 tableQueried
      // 保持 false，调用方按「无法实查」保守放行，绝不把读取失败当成「未注册」。
      if (Array.isArray(adapters)) {
        out.tableQueried = true;
        entry =
          adapters.find((e) => e && String(e.key || '').trim().toLowerCase() === key) || null;
      }
    }
  } catch {
    /* 适配器表不可用 → getStatus 兜底 */
  }
  if (!entry) {
    try {
      if (typeof gateway.getStatus === 'function') {
        const statuses = gateway.getStatus();
        if (Array.isArray(statuses)) {
          out.tableQueried = true;
          const hit =
            statuses.find(
              (s) =>
                s &&
                (s.key || s.adapterKey) &&
                String(s.key || s.adapterKey).trim().toLowerCase() === key
            ) || null;
          if (hit) {
            out.found = true;
            out.enabled = hit.enabled !== false;
            out.available = typeof hit.available === 'boolean' ? hit.available : undefined;
            return out;
          }
        }
      }
    } catch {
      /* 两条路都不可用 → tableQueried 保持 false */
    }
    return out;
  }
  out.found = true;
  out.enabled = entry.enabled !== false;
  try {
    const st =
      entry.adapter && typeof entry.adapter.getStatus === 'function'
        ? entry.adapter.getStatus()
        : null;
    if (st && typeof st.available === 'boolean') {
      out.available = st.available;
    }
  } catch {
    /* 可用性读不到 → undefined（不可证伪不拦） */
  }
  return out;
}

/**
 * 一枚密钥池的「登记数据」证据（customProviderRegistry 自定义池 ∪ builtinProviderConfig
 * 内置池）。池有 key 但两个注册表都查无 → known=false（调用方保守放行 + 播未校验，
 * 例如 cc-switch 卡片池 cc_switch_<id> 只活在 api_keys.json）。
 * @param {string} poolKey
 * @returns {{known:boolean, models:Set<string>, defaultModel:string}} models 全小写
 */
function _poolModelEvidence(poolKey) {
  const pool = String(poolKey || '')
    .trim()
    .toLowerCase();
  const out = { known: false, models: new Set(), defaultModel: '' };
  if (!pool) {
    return out;
  }
  const absorb = (list) => {
    for (const m of Array.isArray(list) ? list : []) {
      const id = String((m && typeof m === 'object' ? m.id : m) || '')
        .trim();
      if (id) {
        out.models.add(id.toLowerCase());
      }
    }
  };
  try {
    const registry = require('../../../../../core/runtime/node/backend/src/services/customProviderRegistry');
    const cp =
      registry && typeof registry.getProvider === 'function' ? registry.getProvider(pool) : null;
    if (cp) {
      out.known = true;
      absorb(cp.models);
      if (cp.defaultModel && !out.defaultModel) {
        out.defaultModel = String(cp.defaultModel).trim();
      }
    }
  } catch {
    /* 自定义注册表不可用 → 仍试内置目录 */
  }
  try {
    const builtin = require('../../../../../core/runtime/node/backend/src/services/gateway/builtinProviderConfig');
    if (builtin && typeof builtin.listBuiltinProviders === 'function') {
      for (const p of builtin.listBuiltinProviders() || []) {
        if (p && String(p.poolKey || '').trim().toLowerCase() === pool) {
          out.known = true;
          absorb(p.models);
          if (p.defaultModel && !out.defaultModel) {
            out.defaultModel = String(p.defaultModel).trim();
          }
          break;
        }
      }
    }
  } catch {
    /* 内置目录不可用 → known 维持自定义注册表的结论 */
  }
  return out;
}

/**
 * [T-057] 覆写前校验（主判定）。返回 { decision, reason, unverified, adapter, model }：
 *   decision='reject' → 调用方**不得**覆写 .env（会话内选择仍生效）；
 *   decision='allow'  → 照常覆写；unverified=true 时附加播一条「未校验」。
 * auto 哨兵 / 无 adapter → allow（无可校验对象；auto 本身合规，见 RUNTIME-006）。
 * 门控关 → 恒 allow（逐字节回退今日无校验覆写）。
 * 绝不抛：异常 → allow（不可证伪不拦）。
 * @param {{adapter?:string, model?:string|null}} selected
 * @param {{gateway?:object}} [options]
 */
function validateEnvPinWrite(selected, options = {}) {
  const allow = (extra) =>
    Object.assign({ decision: 'allow', reason: '', unverified: false }, extra || {});
  try {
    if (!_envPinWriteGuardEnabled(process.env)) {
      return allow();
    }
    const adapter = String((selected && selected.adapter) || '')
      .trim();
    const model = String((selected && selected.model) || '').trim();
    if (!adapter || adapter.toLowerCase() === 'auto') {
      return allow();
    }
    const base = { adapter, model };

    // ① 通道维度：网关注册表实查。
    const gateway = options.gateway || require('../../../../../core/runtime/node/backend/src/services/gateway/aiGateway');
    const state = _queryAdapterPinState(adapter, gateway);
    if (!state.tableQueried) {
      // 注册表两路都读不到 → 无法实查：保守放行并播未校验（不拿猜测拦用户）。
      return allow(Object.assign({ unverified: true }, base));
    }
    if (!state.found) {
      return Object.assign(
        { decision: 'reject', reason: `通道 ${adapter} 未在网关注册`, unverified: false },
        base
      );
    }
    if (!state.enabled) {
      return Object.assign(
        { decision: 'reject', reason: `通道 ${adapter} 未启用`, unverified: false },
        base
      );
    }
    if (state.available === false) {
      return Object.assign(
        { decision: 'reject', reason: `通道 ${adapter} 当前不可用（未安装或未登录）`, unverified: false },
        base
      );
    }
    if (!model || model.toLowerCase() === 'auto') {
      return allow(base); // 通道自有默认模型，无「未注册」可言
    }

    // ② 模型维度：三段式 api:<pool>:<model> 走池登记数据；其余走裸名解析器。
    let parsed = null;
    try {
      const apiAdapter = require('../../../../../core/runtime/node/backend/src/services/gateway/adapters/apiAdapter');
      if (apiAdapter && typeof apiAdapter.parseProviderModel === 'function') {
        parsed = apiAdapter.parseProviderModel(model);
      }
    } catch {
      parsed = null; // 解析器不可用 → 落到裸名路径 / unknown，绝不猜
    }
    if (parsed && parsed.poolProvider) {
      const pool = String(parsed.poolProvider).trim().toLowerCase();
      const bare = String(parsed.model || '').trim();
      let hasKeys = false;
      try {
        const poolMod = require('../../../../../core/runtime/node/backend/src/services/apiKeyPool');
        hasKeys =
          poolMod && typeof poolMod.hasAvailableKeys === 'function'
            ? !!poolMod.hasAvailableKeys(pool)
            : false;
      } catch {
        hasKeys = false;
      }
      if (!hasKeys) {
        return Object.assign(
          { decision: 'reject', reason: `密钥池 ${pool} 无可用 key`, unverified: false },
          base
        );
      }
      const evidence = _poolModelEvidence(pool);
      if (!evidence.known) {
        // 池有 key 但两个注册表都查无登记 → 取不到依据：保守放行 + 播未校验。
        return allow(Object.assign({ unverified: true }, base));
      }
      const inList =
        !!bare && evidence.models.has(bare.toLowerCase());
      const isDefault =
        !!bare &&
        !!evidence.defaultModel &&
        bare.toLowerCase() === evidence.defaultModel.toLowerCase();
      if (!inList && !isDefault) {
        return Object.assign(
          {
            decision: 'reject',
            reason: `模型 ${bare} 不在密钥池 ${pool} 的登记清单`,
            unverified: false,
          },
          base
        );
      }
      return allow(base);
    }

    // 裸模型名：envPinValidator 默认解析器（路由表 + api 目录，T-044 同源）。
    try {
      const { buildDefaultModelResolver } = require('../../../../../core/runtime/node/backend/src/services/gateway/envPinValidator');
      const verdict =
        typeof buildDefaultModelResolver === 'function'
          ? buildDefaultModelResolver()(adapter.toLowerCase(), model)
          : 'unknown';
      if (verdict === 'unroutable') {
        return Object.assign(
          {
            decision: 'reject',
            reason: `模型 ${model} 不在 ${adapter} 的已登记清单（路由表与池目录均查无此项）`,
            unverified: false,
          },
          base
        );
      }
      if (verdict === 'unknown') {
        return allow(Object.assign({ unverified: true }, base));
      }
      return allow(base);
    } catch {
      return allow(Object.assign({ unverified: true }, base));
    }
  } catch {
    return allow(); // 校验器自身异常 → 不拦（回今日行为）
  }
}

/**
 * [T-057] 拒绝覆写的告知文案（纯函数，可单测）。说清四件事：没写 .env、原因、
 * 会话内仍可用、真要 auto 的清空办法。
 * @param {{adapter:string, model:string, reason:string, envPath:string}|null} input
 * @returns {string} 输入不足 → ''
 */
function buildEnvPinRejectNotice(input) {
  try {
    const { adapter, model, reason, envPath } = input && typeof input === 'object' ? input : {};
    const a = String(adapter || '').trim();
    const r = String(reason || '').trim();
    if (!a || !r) {
      return '';
    }
    const m = String(model || '').trim();
    const where = String(envPath || '').trim();
    const whereText = where ? `（${where}）` : '';
    const pair = m ? `${a} · ${m}` : `${a} · 默认模型`;
    return (
      `未写入 .env${whereText}：${pair} —— ${r}；` +
      `本次会话仍可用（当前选择已生效）；` +
      `如需真 auto，请清空 GATEWAY_PREFERRED_ADAPTER / GATEWAY_PREFERRED_MODEL 两行后重启。`
    );
  } catch {
    return '';
  }
}

/**
 * [T-057] 「未校验」告知文案（纯函数）：取不到登记依据时照写 .env，但要让人知道
 * 这一钉没经过可解析性核对（与「校验通过」区分开）。
 * @param {{adapter:string, model:string, envPath:string}|null} input
 * @returns {string} 输入不足 → ''
 */
function buildEnvPinUnverifiedNotice(input) {
  try {
    const { adapter, model, envPath } = input && typeof input === 'object' ? input : {};
    const a = String(adapter || '').trim();
    if (!a) {
      return '';
    }
    const m = String(model || '').trim();
    const where = String(envPath || '').trim();
    const whereText = where ? `（${where}）` : '';
    const pair = m ? `${a} · ${m}` : `${a} · 默认模型`;
    return (
      `已写入 .env${whereText}：${pair} —— 未校验：` +
      `登记数据里查不到该通道/模型的依据，本次未做可解析性核对，重启后请以 gateway status 复核。`
    );
  } catch {
    return '';
  }
}

/**
 * [T-057] 覆写前校验结论的播报（best-effort，绝不抛、绝不影响选择应用）。
 * 路由与 _announceEnvOverwrite 同款：options.onNotice 优先；Ink TUI 接管终端时
 * （KHY_INK_TUI_ACTIVE=1）不传 onNotice 则闭嘴防污染；其余 → printInfo。
 * @param {{adapter:string, model:string}} selected
 * @param {{decision:string, reason:string, unverified:boolean}} verdict
 * @param {{onNotice?:function}} [options]
 */
function _announceEnvPinVerdict(selected, verdict, options = {}) {
  try {
    if (!verdict) {
      return;
    }
    let envPath = '';
    try {
      const envFile = require('../../../../../core/runtime/node/backend/src/services/gatewayEnvFile');
      const resolved = envFile.resolveEnvPaths();
      envPath = String((resolved && resolved.canonicalPath) || '');
    } catch {
      /* 路径解析不可用 → 文案省掉路径段 */
    }
    const adapter = String((selected && selected.adapter) || '').trim();
    const model = String((selected && selected.model) || '').trim();
    let text = '';
    if (verdict.decision === 'reject') {
      text = buildEnvPinRejectNotice({ adapter, model, reason: verdict.reason, envPath });
    } else if (verdict.unverified) {
      text = buildEnvPinUnverifiedNotice({ adapter, model, envPath });
    }
    if (!text) {
      return;
    }
    if (typeof options.onNotice === 'function') {
      options.onNotice(text);
      return;
    }
    if (process.env.KHY_INK_TUI_ACTIVE === '1') {
      return;
    }
    printInfo(text);
  } catch {
    /* 播报 best-effort：失败绝不影响选择应用 */
  }
}

/**
 * applyGatewayModelSelection — persist a chosen { adapter, model } as the
 * gateway preference, sync the live switch, and refresh adapters. Shared by the
 * classic CLI handler and the Ink TUI ModelPicker so selection has identical
 * side effects regardless of the front-end. Returns { tokenInfo } describing the
 * token source resolved for the selection.
 */
async function applyGatewayModelSelection(selected, options = {}) {
  const refreshTimeoutMs = Number.isFinite(options.refreshTimeoutMs)
    ? options.refreshTimeoutMs
    : 10000;
  const gateway = require('../../../../../core/runtime/node/backend/src/services/gateway/aiGateway');
  // [T-057] 覆写前校验：persistGatewayPreference 每一次调用就是一次真实的 .env
  // 覆写（写 GATEWAY_PREFERRED_ADAPTER/MODEL 两行）。此前零校验——用户每次在
  // picker 确认都可能把 .env 钉到「没注册/未启用/模型不在池」的组合上，请求路
  // 解析即败（今日实测被覆写三次的病灶）。现在覆写前先过 validateEnvPinWrite：
  // 不达标 → 不调 persistGatewayPreference（.env 两行保持原样），会话内选择仍
  // 生效（下方 lastVerifiedModelStore 记录原样执行），并播明确原因；达标 → 覆写
  // 语义与告知逐字节不动。门控 KHY_ENV_PIN_WRITE_GUARD 关 → 校验恒 allow，
  // 逐字节回退今日无校验覆写。
  let _envPinVerdict = null;
  try {
    _envPinVerdict = validateEnvPinWrite(selected, { gateway });
  } catch {
    _envPinVerdict = null; // 校验器自身异常 → 不拦（回今日行为）
  }
  if (_envPinVerdict && _envPinVerdict.decision === 'reject') {
    _announceEnvPinVerdict(selected, _envPinVerdict, options);
  } else {
    persistGatewayPreference(selected);
    // [T-054] .env 覆写的显式告知：persistGatewayPreference 每一次调用就是一次
    // 真实覆写（把 GATEWAY_PREFERRED_ADAPTER/MODEL 写进 .env），故紧接其后播报——
    // 「只在实际发生覆写时播」。写入逻辑本身一动不动（持久化语义不变），这里只加播报。
    _announceEnvOverwrite(selected, options);
    // [T-057] 取不到登记依据的「未校验」放行：照常覆写，但让人知道这一钉没核对过。
    if (_envPinVerdict && _envPinVerdict.unverified) {
      _announceEnvPinVerdict(selected, _envPinVerdict, options);
    }
  }
  // Mirror the user's explicit choice into lastVerifiedModelStore so that
  // getActiveAdapter() tier-2 resolver can restore it on the next startup,
  // even when GATEWAY_PREFERRED_ADAPTER env is set (tier 1 always wins over
  // tier 2, but the store is the authoritative "last used" record).
  try {
    const { recordLastVerifiedModel } = require('../../../../../core/runtime/node/backend/src/services/gateway/lastVerifiedModelStore');
    const adapterKey = String((selected && selected.adapter) || '').trim();
    if (adapterKey && adapterKey !== 'auto') {
      recordLastVerifiedModel({ adapter: adapterKey, model: (selected && selected.model) || null });
    }
  } catch {
    /* fail-soft: store write is best-effort */
  }
  try {
    gateway.syncModelSwitch(selected.model || null);
  } catch {
    /* best effort */
  }
  try {
    await withTimeout(gateway.refreshAdapters(), refreshTimeoutMs, 'post-select-refresh');
  } catch {
    /* best effort */
  }
  return { tokenInfo: getTokenInfoForSelection(selected) };
}

async function handleGatewaySelectModel(args = [], options = {}) {
  try {
    // Add overall timeout protection for the entire build process
    const buildTimeoutMs = Math.max(
      20000,
      parseInt(process.env.KHY_MODEL_BUILD_TIMEOUT_MS || '45000', 10) || 45000
    );

    let built;
    try {
      built = await Promise.race([
        buildGatewayModelChoices({ onNotice: printInfo, onError: printError }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('构建模型列表超时')), buildTimeoutMs)
        )
      ]);
    } catch (err) {
      if (err && err.message === '构建模型列表超时') {
        printError('模型列表构建超时，请检查网络连接和适配器配置');
        printInfo('提示: 可以尝试禁用不使用的适配器或使用 gateway status 命令');
        return;
      }
      throw err;
    }

    if (built.empty) {
      return;
    }
    const { modelChoices } = built;

    const isInteractive = !!(
      process.stdin &&
      process.stdin.isTTY &&
      process.stdout &&
      process.stdout.isTTY
    );
    const requestedAdapter = (args[0] || options.adapter || '').toLowerCase();
    const requestedModel = options.model || args[1] || '';

    // Non-interactive mode: auto-pick a model without prompting.
    if (!isInteractive) {
      let pick = null;
      if (requestedAdapter || requestedModel) {
        pick =
          modelChoices.find((c) => {
            if (!c || !c.value || c.disabled) {
              return false;
            }
            const adapterOk = !requestedAdapter || c.value.adapter === requestedAdapter;
            const modelOk = !requestedModel || c.value.model === requestedModel;
            return adapterOk && modelOk;
          }) || null;
      }
      if (!pick) {
        // Blind fallback must NOT pick the synthetic Auto sentinel entry (/goal「auto 模型」):
        // Auto is an explicit user choice, not a default. It is only selected above when
        // requestedAdapter/requestedModel === 'auto'. Gate-off → no Auto entry exists → no-op filter.
        let _isAutoValue;
        try {
          _isAutoValue = require('../../../../../core/runtime/node/backend/src/services/gateway/autoModelSelect').isAutoSelection;
        } catch {
          _isAutoValue = () => false;
        }
        pick =
          modelChoices.find((c) => c && c.value && !c.disabled && !_isAutoValue(c.value)) || null;
      }
      if (!pick) {
        printError('无可用模型可选择');
        return;
      }
      const selected = pick.value;
      const { tokenInfo } = await applyGatewayModelSelection(selected);
      printSuccess(`已选择: ${selected.model || '默认模型'} (${selected.adapter})`);
      printInfo(`可用性: ${pick.disabled ? '不可用' : '可用'}`);
      printInfo(`Token: ${tokenInfo.source} → ${tokenInfo.detail}`);
      return;
    }

    let selected = null;
    let picked = null;
    try {
      const inquirer = require('inquirer');
      const preferredAdapter = String(process.env.GATEWAY_PREFERRED_ADAPTER || '')
        .trim()
        .toLowerCase();
      const preferredModel = String(process.env.GATEWAY_PREFERRED_MODEL || '').trim();
      const defaultChoice = modelChoices.find((c) => {
        if (!c || !c.value || c.disabled) {
          return false;
        }
        if (!preferredAdapter) {
          return false;
        }
        if (c.value.adapter !== preferredAdapter) {
          return false;
        }
        return preferredModel ? String(c.value.model || '') === preferredModel : true;
      });

      const { selectedValue } = await promptWithReplGuard([
        {
          type: 'list',
          name: 'selectedValue',
          message: '选择模型（上下方向键选择，回车确认）:',
          choices: [
            // 组边界画 Separator（不可选中 ⇒ 不会打乱选择语义），模型行只放
            // primary + 次信息 —— 与 TUI 同一套分组/分层（共享叶子）。
            ...buildClassicInquirerChoices(modelChoices, inquirer, chalk),
            new inquirer.Separator(),
            { name: '返回', value: null },
          ],
          pageSize: Math.min(16, Math.max(8, modelChoices.length + 2)),
          default: defaultChoice ? defaultChoice.value : undefined,
          loop: false,
        },
      ]);
      if (!selectedValue) {
        printInfo('已取消模型选择');
        return;
      }
      selected = selectedValue;
      picked =
        modelChoices.find(
          (c) =>
            c &&
            c.value &&
            c.value.adapter === selected.adapter &&
            String(c.value.model || '') === String(selected.model || '')
        ) || null;
    } catch (err) {
      // User cancelled (Ctrl+C or Esc) or inquirer unavailable
      const isUserCancel =
        err &&
        (err.message === 'User force closed the prompt' ||
          err.name === 'ExitPromptError' ||
          String(err).includes('force closed'));
      if (isUserCancel) {
        console.log('');
        printInfo('已取消模型选择');
        return;
      }

      // Fallback: numeric selection for environments where inquirer is unavailable.
      // 与 inquirer 路径共用同一份显示条目 ⇒ 分组标题照画，**编号只给模型行**。
      const numeric = buildClassicNumericLines(modelChoices, chalk);
      console.log('');
      for (const line of numeric.lines) {
        console.log(line);
      }
      console.log(`  ${chalk.dim('0. 返回')}`);
      console.log('');

      const answer = await askLine(chalk.dim('  输入编号: '));
      // 编号 → choice 的映射由渲染侧给出（显示序），不再按原始下标取 ——
      // 否则归并（stableGroupOrder）后「输入 3」会落到另一个模型上。
      // 解析逻辑抽在纯函数 `resolveNumericPick` 里（可单测，见 gatewayModelChoicesLeaf.test.js）。
      const pick = resolveNumericPick(numeric, answer);
      if (!pick.ok) {
        if (pick.reason === 'cancel') {
          printInfo('已取消模型选择');
        } else if (pick.reason === 'out-of-range') {
          printError('编号超出范围');
        } else {
          printError('该模型当前不可选，请选择可用模型');
        }
        return;
      }
      picked = pick.choice;
      selected = picked.value;
    }

    // Save selection to .env and apply (sync + refresh) via the shared helper.
    const { tokenInfo } = await applyGatewayModelSelection(selected);

    printSuccess(`已选择: ${selected.model || '默认模型'} (${selected.adapter})`);
    const selectedChoice = modelChoices.find((c) => {
      if (!c || !c.value) {
        return false;
      }
      return (
        c.value.adapter === selected.adapter &&
        String(c.value.model || '') === String(selected.model || '')
      );
    });
    printInfo(`可用性: ${selectedChoice && selectedChoice.disabled ? '不可用' : '可用'}`);
    printInfo(`Token: ${tokenInfo.source} → ${tokenInfo.detail}`);
    console.log('');
  } finally {
    recoverGatewayPromptInput();
  }
}

/**
 * Build the model choices for a SINGLE vendor, reusing the exact same catalog
 * `/model` uses (buildGatewayModelChoices) and filtering it via the pure leaf
 * nlModelSwitchResolver. Powers the natural-language "切换模型到 <vendor>" flow
 * in both front-ends (TUI openModelPickerForVendor / classic handleModelSwitchByVendor).
 *
 * @param {object} opts
 * @param {string} opts.vendor       poolKey (e.g. 'deepseek')
 * @param {string} [opts.modelHint]  concrete model id if the user named one
 * @param {function} [opts.onNotice]
 * @param {function} [opts.onError]
 * @returns {Promise<{modelChoices:Array, directPick:(object|null), empty:boolean, vendor:string}>}
 */
async function buildVendorModelChoices({
  vendor,
  modelHint = '',
  onNotice = () => {},
  onError = () => {},
  onProgress = () => {},
} = {}) {
  const built = await buildGatewayModelChoices({ onNotice, onError, onProgress });
  if (!built || built.empty) {
    return { modelChoices: [], directPick: null, empty: true, vendor };
  }
  const leaf = require('../../nlModelSwitchResolver');
  const filtered = leaf.filterModelChoices(built.modelChoices, vendor, modelHint);
  if (!filtered || filtered.length === 0) {
    onNotice(`未找到厂商 ${vendor} 的可用模型（可先运行 khy gateway status 查看通道状态）`);
    return { modelChoices: [], directPick: null, empty: true, vendor };
  }
  const directPick = leaf.resolveDirectPick(filtered, modelHint);
  return { modelChoices: filtered, directPick, empty: false, vendor };
}

/**
 * Classic-REPL entry for natural-language model switching: list a vendor's models
 * (via buildVendorModelChoices) and let the user pick, OR — when the user named a
 * concrete model that uniquely matches — apply it directly. Mirrors
 * handleGatewaySelectModel's inquirer + numeric-fallback + apply flow.
 *
 * @param {object} opts
 * @param {string} opts.vendor
 * @param {string} [opts.modelHint]
 */
async function handleModelSwitchByVendor({ vendor, modelHint = '' } = {}) {
  const hadGuard = global.__KHY_INQUIRER_ACTIVE__ === true;
  global.__KHY_INQUIRER_ACTIVE__ = true;
  try {
    const built = await buildVendorModelChoices({
      vendor,
      modelHint,
      onNotice: printInfo,
      onError: printError,
    });
    if (built.empty) {
      return;
    }
    const { modelChoices, directPick } = built;

    // Uniquely-named model → apply directly, no picker.
    if (directPick) {
      const { tokenInfo } = await applyGatewayModelSelection(directPick);
      printSuccess(`已切换: ${directPick.model || '默认模型'} (${directPick.adapter})`);
      printInfo(`Token: ${tokenInfo.source} → ${tokenInfo.detail}`);
      console.log('');
      return;
    }

    let selected = null;
    let picked = null;
    try {
      const inquirer = require('inquirer');
      const { selectedValue } = await promptWithReplGuard([
        {
          type: 'list',
          name: 'selectedValue',
          message: `选择 ${vendor} 模型（上下方向键选择，回车确认）:`,
          choices: [
            ...buildClassicInquirerChoices(modelChoices, inquirer, chalk),
            new inquirer.Separator(),
            { name: '返回', value: null },
          ],
          pageSize: Math.min(16, Math.max(8, modelChoices.length + 2)),
          loop: false,
        },
      ]);
      if (!selectedValue) {
        printInfo('已取消模型选择');
        return;
      }
      selected = selectedValue;
    } catch (err) {
      const isUserCancel =
        err &&
        (err.message === 'User force closed the prompt' ||
          err.name === 'ExitPromptError' ||
          String(err).includes('force closed'));
      if (isUserCancel) {
        console.log('');
        printInfo('已取消模型选择');
        return;
      }
      // Numeric fallback for environments where inquirer is unavailable.
      const numeric = buildClassicNumericLines(modelChoices, chalk);
      console.log('');
      for (const line of numeric.lines) {
        console.log(line);
      }
      console.log(`  ${chalk.dim('0. 返回')}`);
      console.log('');
      const answer = await askLine(chalk.dim('  输入编号: '));
      const pick = resolveNumericPick(numeric, answer);
      if (!pick.ok) {
        if (pick.reason === 'cancel') {
          printInfo('已取消模型选择');
        } else if (pick.reason === 'out-of-range') {
          printError('编号超出范围');
        } else {
          printError('该模型当前不可选，请选择可用模型');
        }
        return;
      }
      picked = pick.choice;
      selected = picked.value;
    }

    const { tokenInfo } = await applyGatewayModelSelection(selected);
    printSuccess(`已切换: ${selected.model || '默认模型'} (${selected.adapter})`);
    printInfo(`Token: ${tokenInfo.source} → ${tokenInfo.detail}`);
    console.log('');
  } finally {
    if (!hadGuard) {
      global.__KHY_INQUIRER_ACTIVE__ = false;
    }
    recoverGatewayPromptInput();
  }
}

/**
 * 经典 REPL `/model` 的**显示条目**：分组语义与行内分层都取自共享叶子
 * `cli/modelChoiceGrouping`（与 TUI `ModelPicker` 同一套 —— 同一份 modelChoices 的
 * 两个消费表面不得各写一份，否则就是第二真源）。
 *
 * 为什么这里没有 TUI 那套「模型下标 ↔ 条目下标」的桥：inquirer 的 `Separator`
 * **不可选中**（方向键会跳过它），所以「屏幕上第 n 行」与「按 n 命中」不会脱节 ——
 * 那是 ink 自己排版才有的风险（[DESIGN-ARCH-167] §2.3）。
 */
function classicDisplayEntries(modelChoices) {
  const list = Array.isArray(modelChoices) ? modelChoices : [];
  return modelChoiceGrouping.buildEntries(modelChoiceGrouping.stableGroupOrder(list), '');
}

/** 标题行的展示文本（两个经典渲染共用一处，避免 inquirer 与数字兜底各写一份）。 */
function classicSectionText(entry) {
  return `── ${entry.name} · ${entry.count} 个 ──${entry.meta ? ` ${entry.meta}` : ''}`;
}

/**
 * 经典 inquirer 列表的 choices（分组标题 → Separator；模型行 → primary + 次信息）。
 * `inquirer`/`chalk` 由调用方注入 ⇒ 本函数可单测（不必真起 inquirer）。
 */
function buildClassicInquirerChoices(modelChoices, inquirer, chalkRef) {
  const out = [];
  for (const e of classicDisplayEntries(modelChoices)) {
    if (e.kind === 'section') {
      out.push(new inquirer.Separator(chalkRef.dim(classicSectionText(e))));
      continue;
    }
    const { primary, secondary } = modelChoiceGrouping.layeredTextOf(e);
    out.push({
      name: secondary ? `${primary}  ${chalkRef.dim(secondary)}` : primary,
      value: e.choice.value,
      disabled: e.choice.disabled ? '不可选' : false,
    });
  }
  return out;
}

/**
 * 数字兜底渲染（inquirer 不可用时的环境）：标题行照画，**编号只给模型行**
 * （与 TUI「标题行不占号」同一约定），返回的 `models` 就是编号 → choice 的映射，
 * 调用方按 `models[idx-1]` 取，不再按原始下标取。
 */
function buildClassicNumericLines(modelChoices, chalkRef) {
  const lines = [];
  const models = [];
  for (const e of classicDisplayEntries(modelChoices)) {
    if (e.kind === 'section') {
      lines.push(chalkRef.dim(`  ${classicSectionText(e)}`));
      continue;
    }
    const { primary, secondary } = modelChoiceGrouping.layeredTextOf(e);
    models.push(e.choice);
    const tail = secondary ? `  ${chalkRef.dim(secondary)}` : '';
    const unavailable = e.choice.disabled ? chalkRef.dim(' (不可选)') : '';
    lines.push(`  ${chalkRef.white(`${models.length}.`)} ${primary}${tail}${unavailable}`);
  }
  return { lines, models };
}

/**
 * 把「用户在数字兜底里输入的编号」解析成一条 choice —— **纯函数**（不打印、不退出、不 IO）。
 *
 * 为什么单独抽出来：这是经典路径上**唯一**把「屏幕上的编号」接回「模型」的那一步，
 * 判据必须挂在它身上。原先它是两处内联的 3 行（`picked = numeric.models[idx - 1]`），
 * 没有任何测试覆盖 —— 改回 `modelChoices[idx - 1]` 不会让任何断言变红，而症状恰好是
 * 本方案的主题：「屏幕上写 3.」与「按 3 选中」脱节（[DESIGN-ARCH-167] §9-16）。
 *
 * 判据：编号活在**显示序**上 —— `models` 由 `buildClassicNumericLines` 给出（归并后的序），
 * **不是**原始 `modelChoices` 的下标。
 *
 * @param {{models:Array}} numeric `buildClassicNumericLines` 的返回值
 * @param {*} rawAnswer 用户输入（字符串/数字/null）
 * @returns {{ok:true, choice:object} | {ok:false, reason:'cancel'|'out-of-range'|'disabled'}}
 */
function resolveNumericPick(numeric, rawAnswer) {
  const models = numeric && Array.isArray(numeric.models) ? numeric.models : [];
  const idx = Number.parseInt(String(rawAnswer == null ? '' : rawAnswer).trim(), 10);
  if (!Number.isFinite(idx) || idx === 0) {
    return { ok: false, reason: 'cancel' };
  }
  if (idx < 1 || idx > models.length) {
    return { ok: false, reason: 'out-of-range' };
  }
  const choice = models[idx - 1];
  if (!choice || choice.disabled) {
    return { ok: false, reason: 'disabled' };
  }
  return { ok: true, choice };
}

module.exports = {
  buildGatewayModelChoices,
  applyGatewayModelSelection,
  handleGatewaySelectModel,
  buildVendorModelChoices,
  handleModelSwitchByVendor,
  getLastSelectableKeys,
  isSelectableNow,
  setGatewayModelChoicesDeps,
  // 纯函数，导出给单测（真起 inquirer 才能验的东西不该只能靠手测）
  buildClassicInquirerChoices,
  buildClassicNumericLines,
  resolveNumericPick,
  // [T-054] .env 覆写告知文案（纯函数；播报时机判据在 applyGatewayModelSelection 内）
  buildEnvOverwriteNotice,
  // [DESIGN-ARCH-228] 模型级健康标签（纯函数；判级真源在 modelEntryCollection._healthOf，
  // 这里只做呈现。导出给单测——「ETA 过期不印负时长」「未知判级不造标签」这类不变式
  // 从渲染帧里看不出来）
  _formatHealthTag,
  // [T-057] 覆写前校验 + 拒绝/未校验告知文案（纯函数；拦截与播报接线在
  // applyGatewayModelSelection，门控 KHY_ENV_PIN_WRITE_GUARD）
  validateEnvPinWrite,
  buildEnvPinRejectNotice,
  buildEnvPinUnverifiedNotice,
};
