/**
 * controlEcho.ts — 桌面端「人在环」决定的人话回显（纯叶子）。
 *
 * ## 为什么需要这个文件
 *
 * 审批卡 / 提问卡（ElicitationPanel）是消息流上方的临时 overlay。用户在
 * `App.tsx` 的 `resolveControl` 里选完「允许本次 / 始终允许 / 拒绝」或提交问题
 * 答案后，卡片**立刻卸载**（controlQueue 出队 → `controlQueue.length > 0` 转假），
 * 而消息区一个字都不新增：`resolveControl` 原先只做出队 + fire-and-forget IPC，
 * `messageSlice` 全文件没有一个 control/permission/question action。
 *
 * 用户因此无法确认「我刚才那下点着了没」。更糟的是 AskUserQuestion 的工具卡
 * 结果被后端占位符永久钉在 `Question queued for user`——问题其实已经答了，
 * 卡片说还在排队。
 *
 * ## 形状照抄 TUI 既有基线（不要发明第二套）
 *
 * TUI 侧早有回显，且是持久化进 committed 历史的（不是浮层内的一次性状态）：
 *   - `useQueryBridge.js:4292-4316` resolveControl → buildDecisionRecord → setMessages
 *   - `queryBridgeTimeline.js:652-706` buildDecisionRecord 判词
 *   - `permissionNotice.js:436-452` decisionVerdict：
 *       allow → `✓ 已批准`；always → `✓ 已批准（始终允许）`；
 *       deny → `✗ 已拒绝`；discuss → `✻ 先一起讨论`；
 *       未知值 → `• 决定 <d>`（**如实回显，不假装批准**）
 *   - 提问：`queryBridgeTimeline.js:658-677` 把 answers 拍成
 *       `{role:'qa', qa:[{question, choice}]}`，渲染成 `? Q` / `→ A` 两行
 *
 * 本叶子产出同样的判词语义，供桌面端写进 store。判词口径与 TUI 对齐，
 * 免得同一件事在两个前端说出两种话。
 *
 * ## 契约
 *
 * 纯叶子：零 IO、零 require、确定性、绝不抛。不碰 Date.now()/Math.random()
 * （桌面端测试是 node:test，且 renderer 是浏览器上下文——**不要 require backend 的
 * flagRegistry**，那边够不到）。
 *
 * @module renderer/utils/controlEcho
 */

/** 后端 control request 的最小形状（只取本叶子用到的字段）。 */
export interface ControlRequestLike {
  version?: unknown;
  kind?: unknown;
  tool_name?: unknown;
  input?: unknown;
  subject?: { tool?: unknown; target?: unknown };
  binding?: { tool?: unknown; target?: unknown };
  questions?: unknown;
}

/** 用户在卡片上给出的应答的最小形状。 */
export interface ControlResponseLike {
  version?: unknown;
  requestId?: unknown;
  behavior?: unknown;
  decision?: unknown;
  scope?: unknown;
  typed?: unknown;
  updatedInput?: unknown;
  answers?: unknown;
  itemDecisions?: unknown;
  message?: unknown;
}

/** 回显产物：一行摘要（进系统消息）+ 多行明细（覆写工具卡结果）。 */
export interface ControlEcho {
  /** 被审批/被提问的工具名；取不到为 '未知工具'。 */
  toolName: string;
  /** 一行人话结论，用于新增一条系统消息。 */
  summary: string;
  /** 多行明细，用于覆写该工具执行记录的 result（覆写后用户在当轮和回滚里都看得见）。 */
  lines: string[];
}

/** 取字符串字段，非字符串 → ''。 */
function _str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function _resourceText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const resource = value as { kind?: unknown; path?: unknown; command?: unknown; url?: unknown };
  if (resource.kind === 'command') return _str(resource.command);
  if (resource.kind === 'url') return _str(resource.url);
  return _str(resource.path);
}

/**
 * 从 answers 里取「问题 → 答案」的有序列表。
 *
 * 兼容两种形态：对象 `{[question]: choice|choice[]}`（后端 _readControlAnswers
 * 的产出）与数组 `[{question, choice}]`（TUI buildDecisionRecord 的产出）。
 * 绝不抛、绝不多猜——拿不到就返空数组，由调用方走「已取消/已记录」分支。
 */
function _collectAnswers(response: ControlResponseLike | null | undefined): { question: string; choice: string }[] {
  const out: { question: string; choice: string }[] = [];
  try {
    const updatedInput = response && response.updatedInput;
    const answers = response && response.answers
      ? response.answers
      : updatedInput && typeof updatedInput === 'object'
        ? (updatedInput as { answers?: unknown }).answers
        : undefined;
    if (!answers) return out;

    const push = (q: unknown, c: unknown) => {
      const question = _str(q).trim() || '(未署名问题)';
      let choice: string;
      if (Array.isArray(c)) {
        choice = c.map((x) => _str(x)).filter(Boolean).join(', ');
      } else {
        choice = _str(c).trim();
      }
      if (!choice) choice = '(未回答)';
      out.push({ question, choice });
    };

    if (Array.isArray(answers)) {
      for (const a of answers) {
        if (a && typeof a === 'object') {
          push((a as { question?: unknown }).question, (a as { choice?: unknown }).choice);
        }
      }
    } else if (typeof answers === 'object') {
      for (const [q, c] of Object.entries(answers as Record<string, unknown>)) {
        push(q, c);
      }
    }
  } catch {
    /* 坏形状 → 空数组，调用方降级到「已记录」，不猜 */
  }
  return out;
}

/**
 * 判定这条 control request 是「提问」还是「审批」。
 * 与 `App.tsx` 的 `buildControlCard` 同口径：AskUserQuestion 且 input.questions
 * 是数组 → question，其余 → approval。两处判据必须一致，否则回显会张冠李戴。
 */
function _isQuestion(request: ControlRequestLike | null | undefined): boolean {
  if (!request) return false;
  if (request.version === 1 || request.version === 2) return request.kind === 'clarification';
  if (_str(request.tool_name) !== 'AskUserQuestion') return false;
  const input = request.input;
  return !!input && typeof input === 'object' && Array.isArray((input as { questions?: unknown }).questions);
}

/**
 * 派生「目标」摘要——与 `buildControlCard` 的 detail 规则同口径
 * （`typeof input.command === 'string' ? command : JSON.stringify(input).slice(0,200)`）。
 * 两处各写一份是因为本叶子要能在没有 App.tsx 的上下文里被单测；规则若变，
 * `tests/controlEcho.test.cjs` 会红。
 */
function _targetOf(input: unknown, request?: ControlRequestLike | null): string {
  try {
    const canonicalTarget = _str(request && request.subject && request.subject.target).trim()
      || _resourceText(request && request.binding && request.binding.target).trim();
    if (canonicalTarget) return canonicalTarget;
    if (!input || typeof input !== 'object') return '';
    const command = (input as { command?: unknown }).command;
    if (typeof command === 'string' && command.trim()) return command.trim();
    return JSON.stringify(input).slice(0, 200);
  } catch {
    return '';
  }
}

/**
 * 构建回显。
 *
 * @param request 后端 control request（决定这是审批还是提问、目标是什么）
 * @param response 用户的应答（决定判词）
 * @returns {ControlEcho} 绝不抛；任何坏输入都降级成一句如实的「已记录」
 */
export function buildControlEcho(
  request: ControlRequestLike | null | undefined,
  response: ControlResponseLike | null | undefined
): ControlEcho {
  const canonical = !!request && (request.version === 1 || request.version === 2);
  const subject = canonical && request && (request.subject || request.binding);
  const toolName = _str(subject && subject.tool).trim() || _str(request && request.tool_name).trim() || '未知工具';
  const input = request && request.input;
  const behavior = _str(response && (response.decision || response.behavior)).trim();
  const scope = _str(response && response.scope).trim();

  if (_isQuestion(request)) {
    const answers = _collectAnswers(response);
    if (behavior === 'deny') {
      return {
        toolName,
        summary: `已取消回答「${toolName}」的提问`,
        lines: [`已取消回答「${toolName}」的提问`],
      };
    }
    if (answers.length === 0) {
      // 没拿到 answers 也不假装答了——如实说已记录，与 TUI 的未知值分支同精神。
      return {
        toolName,
        summary: `已记录对「${toolName}」的回答（未取到答案明细）`,
        lines: [`已记录对「${toolName}」的回答（未取到答案明细）`],
      };
    }
    const lines = [`你的回答（${answers.length} 问）：`];
    for (const a of answers) {
      lines.push(`  ${a.question} → ${a.choice}`);
    }
    return {
      toolName,
      summary: `已回答「${toolName}」的 ${answers.length} 个问题`,
      lines,
    };
  }

  // 审批分支：判词口径对齐 TUI permissionNotice.decisionVerdict。
  const target = _targetOf(input, request);
  const withTarget = (verb: string) =>
    target ? `${verb} ${toolName}（目标：${target}）` : `${verb} ${toolName}`;

  if (behavior === 'allow' && scope === 'always') {
    return {
      toolName,
      summary: `已始终允许 ${toolName}（本会话内免审）`,
      lines: [`已始终允许 ${toolName}（本会话内免审）`],
    };
  }
  if (behavior === 'allow') {
    if (scope === 'task') {
      return {
        toolName,
        summary: `已允许本任务继续执行 ${toolName}`,
        lines: [`已允许本任务继续执行 ${toolName}`],
      };
    }
    return {
      toolName,
      summary: withTarget('已允许本次执行'),
      lines: [withTarget('已允许本次执行')],
    };
  }
  if (behavior === 'allow-always' || behavior === 'always' || scope === 'always') {
    return {
      toolName,
      summary: `已始终允许 ${toolName}（本会话内免审）`,
      lines: [`已始终允许 ${toolName}（本会话内免审）`],
    };
  }
  if (behavior === 'deny') {
    return {
      toolName,
      summary: `已拒绝 ${toolName}`,
      lines: [`已拒绝 ${toolName}`],
    };
  }
  // 未知 behavior：如实回显，不假装批准（TUI decisionVerdict 的同一条纪律）。
  return {
    toolName,
    summary: `已记录对 ${toolName} 的决定：${behavior || '(空)'}`,
    lines: [`已记录对 ${toolName} 的决定：${behavior || '(空)'}`],
  };
}

export default buildControlEcho;
