'use strict';

/**
 * Process-work protocol shared by the tool loop, the desktop host and the TUI.
 *
 * Pure leaf: no IO, deterministic, never throws. The same functions decide
 * whether a query is factual/time-sensitive, build the system-prompt directive,
 * parse <think-proc>/<answer> tags and classify evaluation narration, so the
 * backend and both front-ends never drift into separate rules.
 */

const PROCESS_UNVERIFIED_MARK = '◐ 未检索直接作答';
const PROCESS_UNVERIFIED_MUTATION_MARK = '◐ 未执行文件操作直接作答';

// File-mutation query intent: write/create/edit/delete/rename/move.
const FILE_OPERATION_QUERY_RE = new RegExp(
  [
    '写入|写文件|写代码|创建文件|新建文件|生成文件|保存文件|创建.{0,12}(文件|目录|脚本|组件|模块)',
    '编辑|修改(?!一下|文案|措辞|语气|风格)|更新文件|替换|重命名|改名|移动文件|删除|删掉|移除|清理',
    '重构|打补丁|应用补丁|改代码|改文件|写一个.{0,12}(脚本|组件|模块|页面|文件)',
    'write\\s+(a\\s+)?(file|script|component|module)|create\\s+(a\\s+)?(file|directory|folder|script|component)',
    'edit\\s+(the\\s+)?(file|code|script)|modify\\s+(the\\s+)?(file|code)|update\\s+(the\\s+)?file',
    'delete\\s+(the\\s+)?(file|directory|folder)|remove\\s+(the\\s+)?(file|directory|folder)|rename|refactor|apply\\s+patch',
  ].join('|'),
  'i'
);

// Strong code/file edit intent only negates factual classification; the new
// file-op query classifier is independent.

// Factual / time-sensitive intent: exams, prices, news, versions, reviews.
// Kept deliberately broad — missing a factual query is worse than searching
// once too many. Coding/files requests are excluded below.
const FACTUAL_TIMELINESS_RE = new RegExp(
  [
    '今年|明年|去年|今天|明天|昨天|本周|上周|最新|近期|当前|实时',
    '新闻|热点|消息|价格|售价|报价|股价|汇率|天气|气温',
    '考试|考研|高考|中考|雅思|托福|四六级|真题|大纲|分数线|招生|录取',
    '评价|评测|测评|点评|怎么样|值不值|排名|对比一下|选择建议',
    '版本|更新|发布|新特性|新功能|更新日志|路线图|官网|文档',
    'latest|recent|current|today|tomorrow|yesterday|weather|forecast',
    'price|quote|news|headline|exam|score|enrollment|syllabus',
    'review|evaluation|benchmark|comparison|ranking',
    'version|release|update|changelog|roadmap|new\\s+features?',
  ].join('|'),
  'i'
);

// Strong code/file edit intent means the user asked for a repo task, not an
// external fact lookup. "评价 this PR" style tasks should still be allowed to
// search when the message contains factual words; only obvious local edits are
// excluded.
const CODE_EDIT_RE =
  /(修复|重构|改代码|实现功能|创建文件|编辑文件|写入文件|运行测试|跑测试|fix\s+this|refactor|implement\s+(a|the)\s+(function|component|feature)|write\s+(a\s+)?(file|script)|edit\s+(the\s+)?file)/i;

function isFactualTimelinessQuery(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (!FACTUAL_TIMELINESS_RE.test(s)) return false;
  if (CODE_EDIT_RE.test(s)) return false;
  return true;
}

const SEARCH_TOOL_RE =
  /^(web[_-]?search|websearch|search[_-]?web|searchweb|web[_-]?fetch|webfetch|web[_-]?browser|webbrowser|browser|browse|fetch[_-]?url|google|bing|baidu|duckduckgo)$/i;

const WRITE_TOOL_RE =
  /^(write|writefile|write_file|create_file|createfile|create_document|save_as_file|save_as_docx|scaffoldfiles|scaffold|filewritetool)$/i;
const EDIT_TOOL_RE =
  /^(edit|editfile|edit_file|multiedit|multi_edit|apply_patch|applypatch|patch|replace_at_location|replace|findandreplace|propose_code_change|fileedittool)$/i;
const DELETE_TOOL_RE =
  /^(delete|deletefile|delete_file|deletefiletool|remove|removefile|remove_file|rm|unlink|rmdir)$/i;
const SHELL_TOOL_RE = /^(bash|shell|shellcommand|shell_command|powershell|pwsh|cmd|terminal|execute_shell|executeShell)$/i;

function isSearchToolName(name) {
  const n = String(name || '').trim();
  if (!n) return false;
  return SEARCH_TOOL_RE.test(n);
}

function isWriteToolName(name) {
  const n = String(name || '').trim();
  return !!n && WRITE_TOOL_RE.test(n);
}

function isEditToolName(name) {
  const n = String(name || '').trim();
  return !!n && EDIT_TOOL_RE.test(n);
}

function isDeleteToolName(name) {
  const n = String(name || '').trim();
  return !!n && DELETE_TOOL_RE.test(n);
}

function isMutationToolName(name) {
  return isWriteToolName(name) || isEditToolName(name) || isDeleteToolName(name);
}

/**
 * Classify a tool call (name + params) into search | write | edit | delete | read | other.
 * Shell commands are classified by their command text so `Write`/`Edit`/`Bash rm`
 * all count as file mutations in the process-workflow gate and timeline.
 */
function classifyToolCall(name, params) {
  const raw = String(name || '').trim();
  if (!raw) return 'other';
  if (isSearchToolName(raw)) return 'search';
  if (isWriteToolName(raw)) return 'write';
  if (isEditToolName(raw)) return 'edit';
  if (isDeleteToolName(raw)) return 'delete';
  if (SHELL_TOOL_RE.test(raw)) {
    const rec = params && typeof params === 'object' ? params : {};
    const command = String(rec.command || rec.cmd || rec.script || '');
    if (!command.trim()) return 'other';
    if (
      /(^|[;&|]\s*)(rm|del|erase|rmdir|rd|unlink|remove-item|\bri\b)\s/i.test(command) ||
      /\bgit\s+rm\b/i.test(command)
    ) {
      return 'delete';
    }
    if (
      /\b(sed\s+-i|perl\s+-pi|tee|touch|mkdir|mv|move|rename|ren|copy|cp)\b/i.test(command) ||
      /(?:>>?|Set-Content|Out-File|Add-Content|New-Item)/i.test(command)
    ) {
      return /(^|[;&|]\s*)(mv|move|rename|ren|copy|cp)\s/i.test(command) ? 'edit' : 'write';
    }
    return 'other';
  }
  if (/^(read|readfile|read_file|glob|grep|ls|listdir|list_dir)$/i.test(raw)) return 'read';
  return 'other';
}

function isMutationToolCall(name, params) {
  return ['write', 'edit', 'delete'].includes(classifyToolCall(name, params));
}

function isProcessWorkflowEnabled(env = process.env) {
  const raw = String((env && env.KHY_PROCESS_WORKFLOW) || '')
    .trim()
    .toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

function isFileOperationQuery(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (CODE_EDIT_RE.test(s)) return true;
  return FILE_OPERATION_QUERY_RE.test(s);
}

function requiresSearchWorkflow(userMessage, opts = {}) {
  if (!isProcessWorkflowEnabled(opts.env || process.env)) return false;
  if (opts.disallowAllTools || opts.disallowSearch) return false;
  return isFactualTimelinessQuery(userMessage);
}

function requiresMutationWorkflow(userMessage, opts = {}) {
  if (!isProcessWorkflowEnabled(opts.env || process.env)) return false;
  if (opts.disallowAllTools) return false;
  return isFileOperationQuery(userMessage);
}

function shouldEnforceProcessWorkflow(userMessage, opts = {}) {
  return requiresSearchWorkflow(userMessage, opts) || requiresMutationWorkflow(userMessage, opts);
}

// 时效/事实问题 0 次搜索直接产出长文 → 判「违规格式」，要求重做（最多 1 次）。
const UNVERIFIED_REDO_MIN_CHARS = 80;
function _substantive(reply, minChars) {
  return String(reply || '').replace(/\s/g, '').length >= (Number(minChars) || UNVERIFIED_REDO_MIN_CHARS);
}

function shouldRedoUnverifiedAnswer(opts = {}) {
  const redoUsed = Number(opts.redoUsed) || 0;
  if (redoUsed >= 1) return false;
  if (!requiresSearchWorkflow(opts.userMessage, opts)) return false;
  if (Number(opts.searchCount) > 0) return false;
  return _substantive(opts.reply, opts.minChars);
}

function isUnverifiedNoSearch(opts = {}) {
  if (!requiresSearchWorkflow(opts.userMessage, opts)) return false;
  return !(Number(opts.searchCount) > 0);
}

// 文件操作任务 0 次写入/编辑/删除工具只产出长文 → 要求重做（最多 1 次）。
function shouldRedoUnverifiedMutation(opts = {}) {
  const redoUsed = Number(opts.redoUsed) || 0;
  if (redoUsed >= 1) return false;
  if (!requiresMutationWorkflow(opts.userMessage, opts)) return false;
  if (Number(opts.mutationCount) > 0) return false;
  return _substantive(opts.reply, opts.minChars);
}

function isUnverifiedNoMutation(opts = {}) {
  if (!requiresMutationWorkflow(opts.userMessage, opts)) return false;
  return !(Number(opts.mutationCount) > 0);
}

function buildProcessWorkflowDirective(opts = {}) {
  const nativeReasoning = opts.nativeReasoning !== false;
  const lines = [
    '# 过程式工作规范 (Process workflow — all model tiers)',
    '1) 事实性/时效性问题（考试、价格、新闻、版本号、评价类）必须先调用搜索/浏览工具（web_search / WebSearch / WebFetch），不得凭记忆作答；回答中引用来源 URL。',
    '2) 每次工具调用之前，用 1~3 句话说明「要查什么、为什么」（旁白），然后再调用工具；旁白是正文的一部分，不是工具参数。该规则同样适用于读取、写入、编辑、删除、重命名等文件类工具：旁白必须点名目标文件/路径与目的。',
    '3) 拿到工具结果后必须先评估：在 reasoning 或旁白中写「结果是否足够、缺口是什么」；不足则换关键词/换来源再查一次，最多 3 轮，然后在回答中说明已尝试的路径。写入/编辑/删除类工具结果返回后，同样要先核对实际结果（路径、是否成功、内容是否符合预期），删除或覆盖前先确认范围。',
    '4) 文件操作任务（写入/创建/编辑/删除/重命名）必须实际调用对应的文件工具（Write / Edit / MultiEdit / 删除命令等），不得只在正文里描述计划；工具完成后如实总结改了什么、删了什么。',
    '5) 回答不要一次写完：按「结论摘要 → 分点展开 → 来源/局限」分 2~4 段输出；段与段之间允许有思考/工具插入，段间用空行分隔。',
  ];
  if (!nativeReasoning) {
    lines.push(
      '6) 你的模型没有原生 reasoning 通道，必须使用以下输出协议：',
      '   - 过程式思考放在 <think-proc>...</think-proc> 中，每段不超过 3 行；',
      '   - 旁白直接作为正文输出（工具调用前 1~3 句），不要包在标签里；',
      '   - 最终回答用 <answer>...</answer> 包裹，回答内部按段落用空行分段；',
      '   - 不要用一句摘要代替思考过程，也不要把整篇回答塞进 think-proc；',
      '   - 若其它指令提到 <think> 标签，以本规范为准：使用 <think-proc>，不要使用 <think>。'
    );
  } else {
    lines.push(
      '6) 有原生 reasoning 通道时，过程思考写在 reasoning 里；旁白直接输出为正文；最终回答直接输出并按段落用空行分段。'
    );
  }
  return lines.join('\n');
}

function buildNoSearchReminder(userMessage) {
  return [
    '[SYSTEM: 过程式工作规范违规 — 未检索直接作答]',
    `用户请求是事实性/时效性问题（「${String(userMessage || '').slice(0, 120)}」），但本轮没有调用任何搜索/浏览工具。`,
    '现在必须重做，且严格遵守：',
    '1) 先输出 1~3 句旁白说明要查什么、为什么；',
    '2) 立即调用 web_search（时效问题带 freshness）或 WebFetch；',
    '3) 拿到结果后先评估是否足够（不够就换关键词/来源再查，最多 3 轮）；',
    '4) 最终回答分 2~4 段（结论摘要 → 分点展开 → 来源/局限），引用来源 URL。',
    '不要直接复述上一版长文。',
  ].join('\n');
}

function buildNoMutationReminder(userMessage) {
  return [
    '[SYSTEM: 过程式工作规范违规 — 未执行文件操作直接作答]',
    `用户请求包含文件操作（「${String(userMessage || '').slice(0, 120)}」），但本轮没有调用任何写入/编辑/删除工具。`,
    '现在必须重做，且严格遵守：',
    '1) 先输出 1~3 句旁白说明要操作哪个文件/路径、为什么；',
    '2) 实际调用对应的文件工具（Write / Edit / MultiEdit / 删除命令等）创建、编辑或删除目标文件；',
    '3) 调用后先评估并确认实际结果（路径、内容、是否成功），必要时读回或测试验证；',
    '4) 最终回答明确列出已写入/编辑/删除的文件与结果。',
    '不要只在正文里描述计划或复述上一版长文。',
  ].join('\n');
}

function buildEvaluationCheckPrompt(kind = 'search') {
  if (kind === 'mutation') {
    return [
      '[SYSTEM: 评估步骤]',
      '用一句话评估刚完成的文件操作结果：目标路径对不对、操作是否成功、内容/删除结果是否符合预期，写进 reasoning 或旁白。',
      '不符或失败则修正后重做或换方法（最多 3 轮）；符合再进入下一步回答。',
    ].join('\n');
  }
  return [
    '[SYSTEM: 评估步骤]',
    '用一句话评估刚拿到的搜索结果是否足够（足够 / 不够及缺口），写进 reasoning 或旁白。',
    '不够则换关键词或换来源再搜一次（最多 3 轮）；足够再进入回答。',
  ].join('\n');
}

const EVALUATION_NARRATION_RE =
  /不够|不足|缺少|缺口|太少了|信息量不够|再查一次|再查|补查|再搜|补搜|多查|不对题|没拿到|没有可用|混进|旧日期|补.{0,4}(一次|搜|查)|换.{0,6}(关键词|来源|角度|搜|查)|换一个|重新检索|没有.{0,24}(具体|准确|足够|完整|明确|数据|信息)|缺.{0,12}(数据|内容|信息)|噪音|杂乱|不全面|单一来源|需.{0,8}(确认|核实|验证|更多)|抓.{0,6}(确认|核实)|交叉(验证|确认)|核实一下|验证一下|insufficient|not enough|missing|need more|another search|search again|refine|switch (query|source|keyword)/i;

function isEvaluationNarration(text) {
  return EVALUATION_NARRATION_RE.test(String(text || ''));
}

/** Streaming parser for <think-proc>/<think>/<answer>. */
function createProcessProtocolParser(opts = {}) {
  let mode = 'outside';
  let buf = '';
  let dropClose = '';
  // 规划层抑制：传入 PlanState 时，思考片段先经 shouldSuppressThinking 判定，
  // 与已确认事实/上一条思考高度相似或重复确认的片段不输出（不进入步骤/渲染）；
  // 一段思考结束时把被接受的文本记入 seen_thinking，供下一段查重。
  const planMod = opts.planState ? require('./agentPlanState') : null;
  let planState = opts.planState || null;
  let thinkBuf = '';
  let thinkEmitted = false;
  const resetThinking = () => {
    if (planMod && planState && thinkBuf.trim()) {
      const res = planMod.acceptThinking(planState, thinkBuf.trim());
      planState = res.state;
      if (typeof opts.onPlanState === 'function') opts.onPlanState(planState);
    }
    thinkBuf = '';
    thinkEmitted = false;
  };
  const gateThinking = (text) => {
    if (!planMod || !planState) return text;
    thinkBuf += text;
    const verdict = planMod.shouldSuppressThinking(planState, thinkBuf);
    if (verdict.suppress) return '';
    if (!thinkEmitted) {
      thinkEmitted = true;
      return thinkBuf;
    }
    return text;
  };
  const OPEN_THINK_PROC = '<think-proc>';
  const CLOSE_THINK_PROC = '</think-proc>';
  const OPEN_THINK = '<think>';
  const CLOSE_THINK = '</think>';
  const OPEN_ANSWER = '<answer>';
  const CLOSE_ANSWER = '</answer>';
  const OPEN_PLAN = '<execution_plan>';
  const CLOSE_PLAN = '</execution_plan>';
  const OPEN_TOOL_CALL = '<tool_call>';
  const CLOSE_TOOL_CALL = '</tool_call>';

  function tailHold(text, candidates) {
    // Hold the longest suffix that could still become a tag in the next chunk.
    let hold = 0;
    for (const tag of candidates) {
      for (let len = Math.min(tag.length - 1, text.length); len > 0; len -= 1) {
        if (tag.startsWith(text.slice(text.length - len)) && len > hold) hold = len;
      }
    }
    return hold;
  }

  function feed(chunk) {
    buf += String(chunk == null ? '' : chunk);
    const out = [];
    let guard = 0;
    while (buf && guard < 200) {
      guard += 1;
      if (mode === 'outside') {
        const idxProc = buf.indexOf(OPEN_THINK_PROC);
        const idxThink = buf.indexOf(OPEN_THINK);
        const idxAnswer = buf.indexOf(OPEN_ANSWER);
        const idxPlan = buf.indexOf(OPEN_PLAN);
        const idxTool = buf.search(/<tool_call(?:\s|>)/);
        const toolTagEnd = idxTool >= 0 ? buf.indexOf('>', idxTool) : -1;
        const hits = [
          idxProc >= 0 ? { idx: idxProc, tag: OPEN_THINK_PROC, next: 'think' } : null,
          idxThink >= 0 ? { idx: idxThink, tag: OPEN_THINK, next: 'think' } : null,
          idxAnswer >= 0 ? { idx: idxAnswer, tag: OPEN_ANSWER, next: 'answer' } : null,
          idxPlan >= 0 ? { idx: idxPlan, tag: OPEN_PLAN, next: 'drop', close: CLOSE_PLAN } : null,
          idxTool >= 0 && toolTagEnd >= 0
            ? { idx: idxTool, tag: buf.slice(idxTool, toolTagEnd + 1), next: 'drop', close: CLOSE_TOOL_CALL }
            : null,
        ].filter(Boolean).sort((a, b) => a.idx - b.idx);
        if (hits.length === 0) {
          const hold = tailHold(buf, [OPEN_THINK_PROC, OPEN_THINK, OPEN_ANSWER, OPEN_PLAN, OPEN_TOOL_CALL, '<tool_call ']);
          const emit = hold > 0 ? buf.slice(0, -hold) : buf;
          buf = hold > 0 ? buf.slice(-hold) : '';
          if (emit) out.push({ kind: 'text', text: emit });
          break;
        }
        const hit = hits[0];
        if (hit.idx > 0) out.push({ kind: 'text', text: buf.slice(0, hit.idx) });
        buf = buf.slice(hit.idx + hit.tag.length);
        mode = hit.next;
        dropClose = hit.close || '';
        continue;
      }
      if (mode === 'drop') {
        const idxClose = buf.indexOf(dropClose || '');
        if (!dropClose || idxClose < 0) {
          const hold = dropClose ? tailHold(buf, [dropClose]) : 0;
          buf = hold > 0 ? buf.slice(-hold) : '';
          break;
        }
        buf = buf.slice(idxClose + dropClose.length);
        dropClose = '';
        mode = 'outside';
        continue;
      }
      if (mode === 'think') {
        const idxP = buf.indexOf(CLOSE_THINK_PROC);
        const idxT = buf.indexOf(CLOSE_THINK);
        const closing = [idxP >= 0 ? { idx: idxP, tag: CLOSE_THINK_PROC } : null, idxT >= 0 ? { idx: idxT, tag: CLOSE_THINK } : null]
          .filter(Boolean)
          .sort((a, b) => a.idx - b.idx);
        if (closing.length === 0) {
          const hold = tailHold(buf, [CLOSE_THINK_PROC, CLOSE_THINK]);
          const emit = hold > 0 ? buf.slice(0, -hold) : buf;
          buf = hold > 0 ? buf.slice(-hold) : '';
          if (emit) {
            const gated = gateThinking(emit);
            if (gated) out.push({ kind: 'thinking', text: gated });
          }
          break;
        }
        const hit = closing[0];
        if (hit.idx > 0) {
          const gated = gateThinking(buf.slice(0, hit.idx));
          if (gated) out.push({ kind: 'thinking', text: gated });
        }
        resetThinking();
        buf = buf.slice(hit.idx + hit.tag.length);
        mode = 'outside';
        continue;
      }
      const idxClose = buf.indexOf(CLOSE_ANSWER);
      if (idxClose < 0) {
        const hold = tailHold(buf, [CLOSE_ANSWER]);
        const emit = hold > 0 ? buf.slice(0, -hold) : buf;
        buf = hold > 0 ? buf.slice(-hold) : '';
        if (emit) out.push({ kind: 'answer', text: emit });
        break;
      }
      if (idxClose > 0) out.push({ kind: 'answer', text: buf.slice(0, idxClose) });
      buf = buf.slice(idxClose + CLOSE_ANSWER.length);
      mode = 'outside';
    }
    return out;
  }

  function flush() {
    const out = [];
    if (buf && mode !== 'drop') {
      if (mode === 'think') {
        const gated = gateThinking(buf);
        if (gated) out.push({ kind: 'thinking', text: gated });
      } else {
        out.push({ kind: mode === 'answer' ? 'answer' : 'text', text: buf });
      }
      buf = '';
    }
    if (mode === 'think') resetThinking();
    if (mode !== 'outside') mode = 'outside';
    if (dropClose) dropClose = '';
    return out;
  }

  return {
    feed,
    flush,
    getMode: () => mode,
    getPlanState: () => planState,
  };
}

function stripProtocolTags(text) {
  return String(text == null ? '' : text)
    .replace(/<think-proc>[\s\S]*?<\/think-proc>/gi, '')
    .replace(/<\/?answer>/gi, '')
    .replace(/<\/?think-proc>/gi, '');
}

function extractUrls(text) {
  const s = String(text || '');
  const out = [];
  const seen = new Set();
  const re = /https?:\/\/[^\s)\]"'<>]+/gi;
  let m;
  while ((m = re.exec(s))) {
    const url = m[0].replace(/[.,;:!?，。；：！？、]+$/, '');
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
    if (out.length >= 20) break;
  }
  return out;
}

function collectToolUrls(items) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.kind !== 'tool') continue;
    const text = `${item.result || ''}\n${item.error || ''}`;
    for (const url of extractUrls(text)) {
      if (seen.has(url)) continue;
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

module.exports = {
  PROCESS_UNVERIFIED_MARK,
  PROCESS_UNVERIFIED_MUTATION_MARK,
  isFactualTimelinessQuery,
  isFileOperationQuery,
  isSearchToolName,
  isWriteToolName,
  isEditToolName,
  isDeleteToolName,
  isMutationToolName,
  isMutationToolCall,
  classifyToolCall,
  isProcessWorkflowEnabled,
  requiresSearchWorkflow,
  requiresMutationWorkflow,
  shouldEnforceProcessWorkflow,
  shouldRedoUnverifiedAnswer,
  shouldRedoUnverifiedMutation,
  isUnverifiedNoSearch,
  isUnverifiedNoMutation,
  UNVERIFIED_REDO_MIN_CHARS,
  buildProcessWorkflowDirective,
  buildNoSearchReminder,
  buildNoMutationReminder,
  buildEvaluationCheckPrompt,
  isEvaluationNarration,
  createProcessProtocolParser,
  stripProtocolTags,
  extractUrls,
  collectToolUrls,
};
