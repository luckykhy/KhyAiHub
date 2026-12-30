'use strict';

const commandOutputSink = require('../commandOutputSink');
const FooterBar = require('./FooterBar');


/**
 * 「挂起 live UI → app.clear()」的沉降等待(ms)。必须 > ink 的 34ms 节流窗口,否则 clear()
 * 与迟到的 trailing 渲染竞态,导致输入框 chrome 残影。fail-soft:叶子不可用 → 历史 16ms。
 */
function _suspendSettleMs() {
  try {
    return require('../perfTunables').suspendSettleMs(process.env);
  } catch {
    return 16;
  }
}

// Pre-resolved modules for handleSubmit (eliminates per-submit require() calls).
// Module scope: loaded once at process init, cached for the session.
const _submitModules = (() => {
  const m = {};
  try {
    m.aliases = require('../../aliases');
  } catch {}
  try {
    m.nlModelSwitchResolver = require('../../nlModelSwitchResolver');
  } catch {}
  try {
    m.btwNote = require('../../../../../core/runtime/node/backend/src/services/domain/session/conversation/btwNote');
  } catch {}
  try {
    m.btwNoteQueue = require('../../../../../core/runtime/node/backend/src/services/domain/session/conversation/btwNoteQueue');
  } catch {}
  try {
    m.atMentionInject = require('../../atMentionInject');
  } catch {}
  try {
    m.inlineImageSubmit = require('../inlineImageSubmit');
  } catch {}
  try {
    m.imageRecognitionIntent = require('../../repl/imageRecognitionIntent');
  } catch {}
  try {
    m.planModeDirective = require('../../../../../core/runtime/node/backend/src/services/planModeDirective');
  } catch {}
  return m;
})();

/**
 * 纯函数：计算 WelcomeBanner 的 props（含「更新」行），供启动横幅渲染。
 *
 * 从 App 体内抽出来是因为它只依赖 footer + package.json，不接触组件状态/终端，
 * 于是能在 node:test 里直接断言——App 的 banner 包在 <Static> 的 staticItems 里，
 * 需要一个完整的挂载环境才会渲染，测试没法走到那一步。
 *
 * 一切按 fail-soft 处理：模型名/窗口/更新行各自 try，后端不可用时字段为空字符串，
 * 横幅整行省略而不是显示占位值。绝不抛、绝不联网、绝不 spawn 包管理器。
 *
 * @param {object} [footer] 底部状态对象（{ model?, contextLimit?, adapter? }）
 * @param {object} [overrides] 测试注入用（{ pkg?, updateLine?, bridge? }）
 * @returns {object} bannerProps
 */
/**
 * 右栏 · 待办树形 (对齐预览图 .sb-tree)。数据源 _taskStore。fail-soft → []。
 */
function buildSidebarTodos() {
  try {
    const store = require('../../../../../core/runtime/node/backend/src/tools/_taskStore');
    const snap = typeof store.snapshot === 'function' ? store.snapshot() : '';
    if (!snap) return [];
    const lines = String(snap).split('\n').filter(Boolean).slice(0, 6);
    return lines.map((ln) => {
      const done = /✓/.test(ln);
      const running = /→|●/.test(ln);
      const text = ln.replace(/^[✓→●○\s]+/, '').replace(/\|/g, '').replace(/├│└─/g, '').trim();
      return { text, done, running };
    });
  } catch {
    return [];
  }
}

/**
 * 右栏 · MCP 服务器列表 (轻量,仅名称)。fail-soft → []。
 */
function buildSidebarMcp() {
  try {
    const reg = require('../../../../../core/runtime/node/backend/src/services/domain/messaging/mcp/mcpEcosystemRegistry');
    const list = (reg && reg.listServers && reg.listServers()) || reg || [];
    return Array.isArray(list) ? list.slice(0, 4) : [];
  } catch {
    return [];
  }
}

/**
 * 右栏 · LSP 服务器列表 (轻量)。fail-soft → []。
 */
function buildSidebarLsp() {
  // LSP 数据源当前无统一注册中心,返回空(避免画蛇添足)。
  return [];
}

/**
 * 右栏 · 工具列表 (对齐预览图 工具 1/N)。取 streaming.tools 摘要。
 */
function buildSidebarTools(streaming) {
  try {
    const tools = (streaming && Array.isArray(streaming.tools)) ? streaming.tools : [];
    return tools.slice(0, 3).map((t) => {
      const done = !!t.result;
      const isErr = done && (t.result.isError || t.result.is_error || t.result.error || t.result.success === false);
      const name = t.name || t.toolName || t.tool || 'tool';
      let summary = '';
      if (isErr) {
        summary = 'error';
      } else if (done) {
        summary = 'done';
      } else {
        summary = 'running';
      }
      return { name, error: isErr, running: !done, summary };
    });
  } catch {
    return [];
  }
}

function _resolveBannerProps(footer = {}, overrides = {}) {
  const props = {};
  // 协作链接透传：原样交给 WelcomeBanner，未运行就 falsy，行内自行省略。
  // 由 bannerProps 的 useMemo 依赖把 bridgeStatus 的变化喂进来。
  if (overrides.bridge) {
    props.bridge = overrides.bridge;
  }
  try {
    // CC 后端口径对齐(与页脚统一):横幅同样走友好模型名 + ccFormatTokens 的窗口大小。
    // model 经 FooterBar.formatModelLabel(裸 slug → "Opus 4.8",未知 → 原样);
    // contextWindow 经 ccFormatTokens(1M 窗口 → "1m 令牌" 而非旧的 "1000k 令牌";
    // 200k → "200k 令牌" 逐字节不变)——消除 [[project_cc_token_count_semantics]] 记的最后一处
    // 散落本地 token 格式器(Math.round(limit/1000)+"k")。两者各自包 try,异常静默回退旧形。
    const pkg = overrides.pkg || require('../../../../../core/runtime/node/backend/package.json');
    let bannerModel = footer.model;
    try {
      // 与页脚同一口径：Auto 是模式名，不是模型 id，不该被当成未知 slug 原样上屏。
      const raw = String(footer.model == null ? '' : footer.model).trim();
      bannerModel =
        raw.toLowerCase() === 'auto'
          ? '★ Auto'
          : FooterBar && FooterBar.formatModelLabel
            ? FooterBar.formatModelLabel(footer.model)
            : footer.model;
    } catch {
      bannerModel = footer.model;
    }
    let bannerWindow = '';
    if (footer.contextLimit) {
      try {
        const fmt = require('../../ccFormat').ccFormatTokens;
        bannerWindow = typeof fmt === 'function' ? `${fmt(footer.contextLimit)} 令牌` : '';
      } catch {
        /* keep the legacy window string */
      }
    }
    bannerWindow = bannerWindow || (footer.contextLimit ? `${Math.round(footer.contextLimit / 1000)}k 令牌` : '');
    // 更新时间与来源：只读本地 git/BUILD-INFO，不联网、不 spawn 包管理器。
    // 注意这是纯函数——渲染路径绝不再同步 spawn git（那会把 Ink 事件循环堵死，
    // 表现为启动首屏/敲键时画面在、快捷键失效）。updateLine 由 App 侧异步取好传入；
    // 这里拿不到就留空，横幅整行省略，也绝不代跑 git。
    props.version = pkg.version;
    props.model = bannerModel;
    props.adapter = footer.adapter || process.env.GATEWAY_PREFERRED_ADAPTER || 'auto';
    // 认证方式：原为字面量 'API 密钥'。ollama / localLLM / relay / relay_api /
    // clipboard / oauth 用户会看到自相矛盾的启动横幅（状态栏与经典 REPL 早就按适配器
    // 分档，见 bannerDataService.js:157-163 与 repl/startupHeader.js:239-253）。
    // 判据顺序与那两处逐字节一致，否则同一台机器上两处说出两种话。纯字符串函数，
    // 渲染路径零 IO；门关 → 回落原字面量。
    props.authMethod = require('../utils/authMethodLabel').resolveAuthMethodLabel(
      props.adapter
    );
    props.contextWindow = bannerWindow;
    // 可用适配器数：原为字面量 9（全仓无调用方覆写 overrides）。实测真值 18 注册 /
    // 6 可用——无论用户装了什么横幅恒说 9。数 available 而非 registered：registered
    // 含一堆"装了才相关"的 IDE 通道，算进"就绪"正是原字面量误导人的方式。
    // 纯内存读；取数走 refreshFooter 里的 warmBannerAdapterCount（异路、且那里
    // 本来就在 require aiGateway）。门关 / 从未 warm → 回落 9，逐字节回到今天。
    props.gatewayAdapters = require('../utils/bannerAdapterCount').readyAdapterCount();
    props.updateLine = overrides.updateLine || '';
  } catch {
    /* bannerProps 组装失败不影响 App 主体 */
  }
  return props;
}

/**
 * ModelPicker 的起始光标。Auto 偏好只写 ADAPTER=auto（MODEL 被清空），而 Auto 行
 * 的 value 是 {adapter:'auto', model:'auto'} —— 直接传 env 里的 model=undefined，
 * sameValue 恒假，选择器打开时光标落不到用户上次选的 Auto 上。
 */
function _resolvePickerDefault(env = process.env) {
  const adapter = env.GATEWAY_PREFERRED_ADAPTER || undefined;
  const model = env.GATEWAY_PREFERRED_MODEL || undefined;
  try {
    const autoSelect = require('../../../../../core/runtime/node/backend/src/services/gateway/autoModelSelect');
    if (autoSelect.isEnabled() && autoSelect.isAutoSelection({ adapter, model })) {
      return { adapter: 'auto', model: 'auto' };
    }
  } catch {
    /* fail-soft: 叶子不可用 → 按 env 原样回退 */
  }
  return { adapter, model };
}

/**
 * P4/173 右栏「当前」锚：第一条「进行中」任务行；无则第一条「错误」行；都没有 → 空串。
 * 抽成模块级叶子只为把 for + 两个 if 移出组件体内的调用点缩进（COMP-001 嵌套棘轮），
 * 优先级（进行中 > 错误 > 空）与原内联实现逐行一致。
 *
 * @param {string[]} lines 任务行原文
 * @param {(s: string) => string} taskLineStatus 行状态解析（来自 ./taskPanelLines）
 * @returns {string}
 */
function _pickCurrentTaskLine(lines, taskLineStatus) {
  let firstErr = '';
  for (const l of lines) {
    const s = taskLineStatus(String(l == null ? '' : l).trimStart());
    if (s === 'in_progress') return String(l);
    if (s === 'error' && !firstErr) firstErr = String(l);
  }
  return firstErr;
}

/**
 * 收集式执行一次 route()：命令期间的 console/直接 stdout 写全部进 buffer，跑完作为
 * 一条 `role:'notice'` 落进 transcript（门控关 → 原样直接 route，逐字节回退）。
 *
 * 为什么必须收（2026-10-10 用户报「/ 命令除了 /model 都是一闪即过」）：让出终端
 * 直接打有两条取死路 —— ① ink 的 patchConsole 每拦一次 console.log 就重画整帧
 * （writeToStdout → log.clear + 写行 + restoreLastOutput），一行输出花掉约 5 个
 * 屏幕行，/help 百行输出 ≈300 行瞬间滚光；② 命令收尾那一帧以换行收尾，屏幕整体
 * 上滚把输出顶出视口，而 TUI 在备用缓冲区（KHY_ALT_SCREEN 显式开启时）里滚出去即
 * 永久消失。/model 不受影响是它走原生 ModelPicker 覆盖层，从不往终端打。
 * 修法与仓内既有范式同源：tuiCommandReports.dispatchNativeCommand（/cost、
 * /usage、/stats、/scan…）就是收行 → notice → transcript。
 *
 * @param {Function} route router.route
 * @param {object} parsed parseInput 的产物
 * @param {{setMessages: Function}} query useQueryBridge 的 query
 * @returns {Promise<*>} route 的返回值（调用方照旧判 aiForward / 'exit'）
 */
async function _runRoutedCaptured(route, parsed, query) {
  const sink = commandOutputSink.captureEnabled(process.env)
    ? commandOutputSink.createSink()
    : null;
  let result;
  try {
    result = await route(parsed);
  } finally {
    if (sink) sink.restore();
  }
  if (sink) {
    const content = sink.text();
    if (content) {
      query.setMessages((m) => [...m, { role: 'notice', content, timestamp: Date.now() }]);
    }
  }
  return result;
}


module.exports = {
  _suspendSettleMs,
  _submitModules,
  buildSidebarTodos,
  buildSidebarMcp,
  buildSidebarLsp,
  buildSidebarTools,
  _resolveBannerProps,
  _resolvePickerDefault,
  _pickCurrentTaskLine,
  _runRoutedCaptured,
};
