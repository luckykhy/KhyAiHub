'use strict';
/**
 * 纯叶子 releaseGateStages —— 发布门禁的阶段清单与判定逻辑(单一真源)。
 *
 * 本文件只包含数据与纯函数:阶段定义、tier/kind 选择、结果汇总、Go/No-Go 判定、
 * JSON 序列化。它不做任何 IO(不 require fs/child_process,不写标准流,不 process.exit),
 * 因此可被 node --test 直接单测,也可被薄壳 release-gate.js 消费执行。真正跑命令、
 * 读环境、着色输出、决定进程退出码的副作用全部留在薄壳里。
 *
 * 设计动机:仓库已有大量各自独立、且已被验证的硬检查入口(check:* / test:maintainer:*),
 * 但没有一条「任一步失败即阻断发布」的聚合链。本叶子把这些既有命令编排成有序、分层、
 * 可判定的发布门禁,而不重新发明其中任何一个检查。
 *
 * 字段:
 *   id       —— 稳定标识(测试/JSON 用)。
 *   title    —— 人类可读阶段名。
 *   tier     —— 'must'(硬门槛,失败即 NO-GO)| 'recommended'(强烈建议,失败降级 WARN)。
 *   kind     —— 'deterministic'(本机可确定性执行,复用既有命令)
 *               | 'environment'(依赖干净容器/真实升级/前后端实连/回滚,本机无法确定性
 *                 执行;门禁标为 MANUAL 并给出确切命令,绝不静默 PASS)。
 *   command  —— deterministic:实际执行的 shell 命令;environment:给操作者的确切指引。
 */

// 有序阶段清单。顺序按依赖递进:先版本/清单一致性,再语法/红线,再体检,最后重命令。
// 执行器用这个退出码表示 SKIP(未验证):薄壳据此把状态记为 'skip',而不是 PASS/FAIL。
// 78 沿用 sysexits.h 的 EX_CONFIG,与 npm/node 的正常退出码不冲突。
const SKIP_EXIT_CODE = 78;

const STAGES = [
  {
    id: 'version-sync',
    title: '版本三源一致(pyproject / npm 清单 / backend)',
    tier: 'must',
    kind: 'deterministic',
    command: 'npm run check:version-sync',
  },
  {
    id: 'manifest-sync',
    title: '打包 manifest 同步',
    tier: 'must',
    kind: 'deterministic',
    command: 'npm run check:manifest-sync',
  },
  {
    id: 'khyos-pins',
    title: 'khyos 工具链无漂移 pin',
    tier: 'must',
    kind: 'deterministic',
    command: 'npm run check:khyos-pins',
  },
  {
    id: 'node-syntax',
    title: 'Node 语法',
    tier: 'must',
    kind: 'deterministic',
    command: 'npm run check:node-syntax',
  },
  {
    id: 'python-syntax',
    title: 'Python 语法',
    tier: 'must',
    kind: 'deterministic',
    command: 'npm run check:python-syntax',
  },
  {
    id: 'small-model-safety',
    title: '仓库红线(change-safety / agent-rules / leaf-contract / model-hardcoding)',
    tier: 'must',
    kind: 'deterministic',
    command: 'npm run check:small-model:safety',
  },
  {
    // 出厂件明文密钥(SECURITY-001 的形态判据),**全量**模式。
    // 与上一条 small-model-safety 是同一判据的两个模式:那条经 `check:change-safety`
    // 自带 `--changed`,只看本次暂存的改动;本条目**刻意不带 --changed** ⇒ 改动集为空、
    // 检查照跑,并连同打包产物(apk/khy-os-client-app/release/*.apk)一起逐 zip 条目扫。
    // APK 是构建产物,提交时刻根本不存在 —— 所以「装到机器上的包只有混淆密钥」这件事
    // 只有发版前才查得到,也只有这道门查。APK 缺失不算失败(与 android-signature 同样
    // 容忍缺产物),此时只覆盖源树。
    // --strict-warnings:全量模式下与改动集无关的 finding 只有「检查器自己跑不起来」
    // (缺 Python 等)一条,把这类 warning 也判失败 ⇒ 发布门宁可误报也不静默放行。
    id: 'builtin-key-plaintext',
    title: '出厂件明文密钥(全量,含 APK 打包产物)',
    tier: 'must',
    kind: 'deterministic',
    command: 'node core/scripts/ci/check-change-safety.js --strict-warnings',
  },
  {
    id: 'maintainer-safety',
    title: '维护映射表 + 安全门禁',
    tier: 'must',
    kind: 'deterministic',
    command: 'npm run check:maintainer:safety',
  },
  {
    id: 'ai-chat-ui-control',
    title: 'AI Chat UI 控制请求',
    tier: 'must',
    kind: 'deterministic',
    command: 'npm run check:ai-chat-ui-control-request',
  },
  {
    id: 'doctor-preflight',
    // 只读体检(等价 khy preflight):绝不用会写盘/自愈的 `khy doctor`(裸),那属于
    // 环境门的手动步骤。--check 让 doctor 只诊断不修复,退出码如实反映阻塞项。
    // 走仓库内 node 入口而非裸 `khy` 命令:发布门在干净 runner 上执行,那里 PATH 上
    // 并没有装 khy(CI 只装依赖,不装本仓的 bin),裸命令必然 ENOENT ⇒ must 阶段恒红。
    // node 直入与 khy.bat 的无 Python 兜底路径同源,本机与 CI 读数一致。
    title: 'khy doctor 只读体检(--check,不自愈)',
    tier: 'must',
    kind: 'deterministic',
    command: 'node terminal/bin/khy.js doctor --check',
  },
  {
    // 离机还原就绪自检:发布物在别的电脑/系统上「装完能完整、简单地还原」是本渠道
    // (pip / npm 唯二离机通道)的核心承诺。restore-check.js 只读探测,任一探针失败退化为
    // null(未知)绝不崩,仅在真有拦路项时退出码 1 -> must 阻断。把它接进门禁,单人维护者
    // 发包前 `npm run gate:release` 一条命令即得还原就绪的 Go/No-Go,不必记住手动跑。
    id: 'restore-readiness',
    title: '离机还原就绪自检(装完能否完整简单还原)',
    tier: 'must',
    kind: 'deterministic',
    command: 'npm run restore-check',
  },
  {
    // 已装副本完整性:探测 bundled 运行时关键文件是否齐全(缺一即 exit 1)。与 restore-readiness
    // 正交——前者问「能不能还原」,本项问「装出来的副本是不是完整的」。同为只读、不抛、退出码如实。
    id: 'install-integrity',
    title: '已装副本完整性自检(bundled 运行时关键文件齐全)',
    tier: 'must',
    kind: 'deterministic',
    command: 'npm run verify-install',
  },
  {
    id: 'maintainer-tests',
    title: '维护者测试集(CLI / 网关 / 运行时 / AI 管理 / 发布预检)',
    tier: 'recommended',
    kind: 'deterministic',
    command: 'npm run test:maintainer:all',
  },
  {
    id: 'pip-purity',
    title: 'pip 发布物纯度 / 完整性审计(隔离构建)',
    tier: 'recommended',
    kind: 'deterministic',
    command: 'npm run check:pip-packaging',
  },
  {
    // Android 发布包签名校验:跑 apksigner + keytool,核对 dist/android 的 release
    // 包签名与 release keystore 指纹一致。缺 Android 工具链 / 缺产物时薄壳自身
    // fail-soft 退出 0 并打印 SKIP(不阻断 pip/npm 双渠道);只有「签名无效」或
    // 「签错 key」才退出 1。tier=recommended:是 Android 渠道专属,不该让没装
    // Android SDK 的 CI 机器上 pip/npm 发布翻红。
    id: 'android-signature',
    title: 'Android 发布包签名校验(apksigner + release keystore 指纹)',
    tier: 'recommended',
    kind: 'deterministic',
    command: 'node core/scripts/release/verify-android-signature.js',
  },
  {
    // 协议合规:校验 .khy/ 下 JSON 文件是否符合 FILE-FORMAT-PROTOCOL.md 注册的 schema。
    // 真源:docs/10_规范/其它规范/FILE-FORMAT-PROTOCOL.md(2026-09-10 规范目录拆分后由 03_DESIGN_设计 迁入)。
    // 防止运行时状态 / 审计记录结构漂移导致解析器静默失败。
    id: 'json-schema-validation',
    title: 'JSON 协议合规(.khy/ JSON schema 校验)',
    tier: 'must',
    kind: 'deterministic',
    command: 'node core/scripts/ci/validate-json-schemas.js',
  },
  {
    // 通信协议契约:校验 HTTP/WebSocket/IPC 消息信封、工具调用块等协议契约 schema。
    // 对应 COMMUNICATION-PROTOCOL.md 定义，防止消息格式漂移导致跨组件通信断裂。
    id: 'protocol-contract-validation',
    title: '通信协议契约校验(HTTP/WS/IPC 消息格式)',
    tier: 'must',
    kind: 'deterministic',
    command: 'node core/scripts/ci/validate-protocol-contracts.js',
  },
  {
    // 可靠性契约:校验任务状态机完整性、Watchdog 覆盖率、Receipt 闭合性、AbortSignal
    // 传播链路、重试分类。对应 RELIABILITY-PROTOCOL.md 定义（真源:docs/10_规范/其它规范/RELIABILITY-PROTOCOL.md，
    // 2026-09-10 规范目录拆分后由 03_DESIGN_设计 迁入），防止长任务可靠性机制漂移。
    id: 'reliability-gate',
    title: '可靠性契约校验(状态机/Watchdog/Receipt/AbortSignal/重试)',
    tier: 'must',
    kind: 'deterministic',
    command: 'node core/scripts/ci/validate-reliability.js',
  },
  {
    // 可交付性基线(PROCESS-014 / [DESIGN-DELIV-001] D1–D10 + [DESIGN-DELIV-002] 任务面棘轮)。
    // 这是本仓**第一条指向外部可交付性**的门成员:前 20 条阶段判的都是"仓库内部是否自洽",
    // 本阶段判的是"陌生人能不能装上、能不能信任、能不能升级",以及"命令面在扩还是在收"。
    //
    // ⚠ tier 刻意是 'recommended' 而不是 'must':本机制按 PROCESS-006 PP-1 落地为
    // S1 观察者(执行器 STAGE='S1',只记录不阻断)。把一条 S1 阶段的新机制直接写成 must
    // 就是 PROCESS-008 PP-1 明令禁止的"直进 S3"——而且它是守门人给自己发的豁免,
    // 正是本仓踩过的坑。故此处只把检查**接进发布链让它真的跑**(失败降级 WARN),
    // 升阶动作(人的决定)见 [DESIGN-DELIV-002] §5.2:tier 改 'must' + 命令加 --strict
    // + 执行器 STAGE='S3' + 登记表 severity 同步,四处一起改,回退即反向改回。
    id: 'delivery-baseline',
    title: '可交付性基线(D1–D10 + 任务面棘轮)',
    tier: 'recommended',
    kind: 'deterministic',
    command: 'npm run check:delivery',
  },
  {
    // 端到端黄金路径([DESIGN-DELIV-001] D9)。把下面 `fresh-install` 那句 MANUAL 承诺
    // (pip install khy-os && khy doctor)变成可重复、有退出码的机器验证:在临时隔离
    // 环境里安装 dist/ 下刚构建的 wheel,再跑同一条 doctor 自检。验证哪条路径来自
    // [DESIGN-DELIV-002] §4 的 channels[].goldenPath,本阶段不硬编码命令。
    //
    // tier 刻意是 'recommended' 且执行器 fail-soft(缺前置 → SKIP + exit 0):它是
    // **报告型**检查,与 android-signature 同款,不是新的阻断型机制,故不受
    // PROCESS-008 PP-1「新机制不得直进 S3」约束。只有"装上了却跑不起来"或
    // "装出来的版本与 pyproject 真源不符"才 exit 1。
    //
    // ⚠ SKIP ≠ PASS:缺 dist/ 产物或缺 venv 时它打印 SKIP 并 exit 0,读数上必须读成
    // 「未验证」。这正是本阶段存在的意义——README 里的那句"能装能跑"从此有读数。
    id: 'golden-path',
    title: '端到端黄金路径(干净安装 → khy --version → khy doctor)',
    tier: 'recommended',
    kind: 'deterministic',
    command: 'node core/scripts/ci/check-golden-path.js',
  },
  {
    // 依赖漏洞读数(老化判据):发布链此前只有 SBOM→grype(在 CI 里),`npm audit`
    // 不在任何门里 —— 「从没检查过期」因此不会出现在任何通过率上。
    //
    // 执行器 core/scripts/release/audit-deps.js 内部跑的正是
    //   npm audit --omit=dev --audit-level=high --json
    // 并把 JSON 折成一行 critical/high/moderate 计数(见该文件头部)。
    //
    // tier 刻意是 'recommended':失败只进 warnings,绝不翻 automatedGo —— 漏洞
    // 数量受上游发布时间影响,不该让单人维护者的所有发布被一条上游 advisory 阻断。
    //
    // ⚠ SKIP ≠ PASS:离线 / registry 未实现 audit 端点 / 无 lockfile 时执行器以
    // skipExitCode(78)退出,薄壳把 status 记为 'skip'。既不是 PASS 也不是 FAIL,
    // 读数上就是「未验证」——不得把 78 改成 0,那等于把「没查」读成「干净」。
    id: 'dependency-audit',
    title: '依赖漏洞审计(npm audit --omit=dev --audit-level=high)',
    tier: 'recommended',
    kind: 'deterministic',
    command: 'node core/scripts/release/audit-deps.js',
    skipExitCode: SKIP_EXIT_CODE,
    showDetailOnPass: true,
  },
  {
    // 候选包整安装清单（[DESIGN-DELIV-001] D5 的下载侧独立校验）：逐文件 sha256 +
    // directoryDigest 落 core/entries/candidates/<version>/manifest.json。生成与校验是
    // 同一脚本的两种模式，门禁只跑 --verify，不往 core/entries/ 写任何东西。
    //
    // ⚠ CI 上本阶段恒 SKIP，这是已知且接受的事实：dual-channel-release.yml 里
    // release-gate（:90-93）早于 Publish dual-channel（:212-230），而 core/entries/pip 由
    // 后者内部的 publish-dual.sh 构建 —— 门禁运行时清单还不存在。与 golden-path
    // 同款报告型定位（同样读晚于门禁才存在的产物），不是新的阻断型机制。本地构建
    // 后跑本阶段才有真实读数；要它在 CI 生效，得把清单生成步挪到 release-gate 之前，
    // 那要改 core/entries/pip 的构建时机，属发布链重构，另行裁决。
    //
    // ⚠ tier 刻意是 'recommended'：5q Q2 原写「release-gate 的 must 档各读一次」，
    // 但恒 SKIP 的 must 阶段没有意义——把 78 当 pass 是造假，当 fail 是常红。
    // recommended + skipExitCode 让它如实记 SKIP（未验证），不翻转 automatedGo。
    id: 'candidate-manifest',
    title: '候选包整安装清单(逐文件 sha256 + directoryDigest)',
    tier: 'recommended',
    kind: 'deterministic',
    command: 'node core/scripts/release/build-candidate-manifest.js --verify',
    skipExitCode: SKIP_EXIT_CODE,
    showDetailOnPass: true,
  },

  // ── 环境门 ────────────────────────────────────────────────────────────────
  // 干净容器新装、真实旧版升级、前后端实连、回滚——本机无法确定性执行。门禁把它们
  // 标为 MANUAL 并打印确切命令/指引,计入最终人工 Go/No-Go,但绝不静默 PASS。
  {
    id: 'fresh-install',
    title: '干净环境新装冒烟',
    tier: 'must',
    kind: 'environment',
    command:
      'pip install khy-os && khy --version && khy doctor    ' +
      '# npm 通道: npm install -g @khy-os/khy-os && khy --version',
  },
  {
    id: 'upgrade',
    title: '旧版升级冒烟(保留旧配置 / 会话 / 数据)',
    tier: 'must',
    kind: 'environment',
    command:
      '在存有旧配置的机器上升级到本版:验证启动正常、旧会话/token/app 数据不被无声破坏、' +
      '迁移失败时能说清「已完成什么、剩什么」。至少覆盖「上一正式版 -> 本版」。',
  },
  {
    id: 'frontend-backend',
    title: '前端连通后端(端口漂移容错)',
    tier: 'must',
    kind: 'environment',
    command:
      '启动后端 + 前端,验证前端拿到真实端口并连上;端口被占用时自动探测下一个可用端口,' +
      '不出现 EADDRINUSE 直接启动失败。可参考: npm run test:maintainer:runtime。',
  },
  {
    id: 'rollback',
    title: '回滚路径',
    tier: 'must',
    kind: 'environment',
    command:
      '降级到上一版,验证:配置保留、数据目录兼容、回滚后仍可再次升级。',
  },
];

const TIERS = ['must', 'recommended'];
const KINDS = ['deterministic', 'environment'];

/**
 * 按 tier 选取阶段。
 *   'must' —— 仅 must 阶段(最小硬门槛)。
 *   'all'  —— must + recommended(完整彩排)。
 * 无论哪种,environment 阶段始终保留(它们只被展示为 MANUAL,不参与自动执行)。
 * @returns {{ runnable: object[], manual: object[], selected: object[] }}
 */
function selectStages(tier) {
  const wantAll = tier === 'all' || tier === 'recommended';
  const selected = STAGES.filter((s) => {
    if (s.kind === 'environment') return true;
    if (wantAll) return true;
    return s.tier === 'must';
  });
  const runnable = selected.filter((s) => s.kind === 'deterministic');
  const manual = selected.filter((s) => s.kind === 'environment');
  return { runnable, manual, selected };
}

/** 归一化一个执行结果为标准形状(纯函数,不改入参)。 */
function makeResult(stage, { status, code = null, ms = 0, detail = '' } = {}) {
  return {
    id: stage.id,
    title: stage.title,
    tier: stage.tier,
    kind: stage.kind,
    command: stage.command,
    status, // 'pass' | 'fail' | 'skip' | 'manual'
    code,
    ms,
    detail: String(detail || ''),
  };
}

/**
 * 计算自动化判定。
 * automatedGo=false 当且仅当存在 tier==='must' 且 kind==='deterministic' 且 status==='fail'。
 * recommended 的失败只计入 warnings,不翻转 automatedGo。
 * environment 阶段永远是 status==='manual',不参与 automatedGo,但计入 manualRequired。
 * @returns {{ automatedGo: boolean, blockers: object[], warnings: object[], manualRequired: object[] }}
 */
function computeVerdict(results) {
  const blockers = results.filter(
    (r) => r.tier === 'must' && r.kind === 'deterministic' && r.status === 'fail',
  );
  const warnings = results.filter(
    (r) => r.tier === 'recommended' && r.kind === 'deterministic' && r.status === 'fail',
  );
  const manualRequired = results.filter(
    (r) => r.kind === 'environment' && r.tier === 'must',
  );
  return {
    automatedGo: blockers.length === 0,
    blockers,
    warnings,
    manualRequired,
  };
}

const STATUS_MARK = {
  pass: 'PASS',
  fail: 'FAIL',
  skip: 'SKIP',
  manual: 'MANUAL',
};

/** 单结果格式化为一行(无颜色,纯字符串)。 */
function formatResultLine(r) {
  const mark = STATUS_MARK[r.status] || String(r.status).toUpperCase();
  const tierTag = r.tier === 'must' ? 'must' : 'reco';
  const time = r.kind === 'deterministic' && r.ms ? ` (${r.ms}ms)` : '';
  // 只对 PASS 追加读数(detail 的第一行):失败/SKIP 的定位信息由 formatReport 的
  // 独立段落展示,不挤在这一行。showDetailOnPass 的阶段(如依赖漏洞审计)借此把
  // 「critical=0 high=0 ...」这类一行摘要显示出来,否则干净跑完就只剩一个 PASS。
  const reading = r.status === 'pass' && r.detail ? ` — ${firstLines(r.detail, 1)}` : '';
  return `[${mark}] (${tierTag}) ${r.title}${time}${reading}`;
}

/**
 * 渲染完整报告(无颜色,纯字符串)。薄壳可在此基础上着色。
 * 包含:逐阶段行、失败定位(命令 + detail 摘要)、环境门手动清单、最终判定。
 */
function formatReport(results, verdict) {
  const v = verdict || computeVerdict(results);
  const lines = [];
  lines.push('发布门禁 —— 阶段结果');
  lines.push('='.repeat(60));

  for (const r of results.filter((x) => x.kind === 'deterministic')) {
    lines.push(formatResultLine(r));
  }

  const manual = results.filter((x) => x.kind === 'environment');
  if (manual.length) {
    lines.push('');
    lines.push('环境门(MANUAL —— 本机无法确定性执行,须人工彩排,不视为已通过):');
    for (const r of manual) {
      lines.push(`  [MANUAL] (${r.tier === 'must' ? 'must' : 'reco'}) ${r.title}`);
      lines.push(`           ${r.command}`);
    }
  }

  if (v.blockers.length) {
    lines.push('');
    lines.push('阻断项(must 失败 —— 发布 NO-GO):');
    for (const b of v.blockers) {
      lines.push(`  - ${b.title}`);
      lines.push(`      命令: ${b.command}`);
      if (b.detail) lines.push(`      定位: ${firstLines(b.detail, 3)}`);
    }
  }
  if (v.warnings.length) {
    lines.push('');
    lines.push('警告项(recommended 失败 —— 不阻断,但发布前应处理):');
    for (const w of v.warnings) {
      lines.push(`  - ${w.title} (${w.command})`);
    }
  }

  lines.push('');
  lines.push('='.repeat(60));
  if (v.automatedGo) {
    lines.push(
      `自动化门禁: GO —— 确定性检查全部通过。` +
        `仍须完成 ${v.manualRequired.length} 项环境门手动彩排后才可最终 Go。`,
    );
  } else {
    lines.push(
      `自动化门禁: NO-GO —— ${v.blockers.length} 个 must 阶段失败,发布被阻断。`,
    );
  }
  return lines.join('\n');
}

/** 取字符串前 n 行拼成单行摘要(用于失败定位)。 */
function firstLines(text, n) {
  return String(text)
    .split('\n')
    .map((s) => s.trimEnd())
    .filter((s) => s.length)
    .slice(0, n)
    .join(' | ');
}

/** 序列化为机器可消费 JSON 对象(--json)。纯数据,无 IO。 */
function toJson(results, verdict) {
  const v = verdict || computeVerdict(results);
  return {
    schema: 'khy.release-gate/v1',
    automatedGo: v.automatedGo,
    verdict: v.automatedGo ? 'GO' : 'NO-GO',
    counts: {
      total: results.length,
      pass: results.filter((r) => r.status === 'pass').length,
      fail: results.filter((r) => r.status === 'fail').length,
      manual: results.filter((r) => r.status === 'manual').length,
      blockers: v.blockers.length,
      warnings: v.warnings.length,
      manualRequired: v.manualRequired.length,
    },
    stages: results.map((r) => ({
      id: r.id,
      title: r.title,
      tier: r.tier,
      kind: r.kind,
      status: r.status,
      code: r.code,
      ms: r.ms,
    })),
  };
}

module.exports = {
  STAGES,
  TIERS,
  KINDS,
  SKIP_EXIT_CODE,
  selectStages,
  makeResult,
  computeVerdict,
  formatResultLine,
  formatReport,
  firstLines,
  toJson,
};
