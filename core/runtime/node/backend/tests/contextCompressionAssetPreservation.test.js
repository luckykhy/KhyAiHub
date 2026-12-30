'use strict';

/**
 * 压缩/大输出「不丢信息」端到端契约（对标 mcode 的 reports/tool-outputs/）。
 *
 * 用户可见目标：压缩发生后，模型仍能取回早先的图片与工具大输出 ——
 * 模型不描述自己看不到的像素，用户也不会发现「压缩前看到过的图，压缩后就没了」。
 *
 * 本文件对应任务书的 A~D 四条验收判据，每条都写成「实现退回到旧行为就会红」：
 *
 *   A. 含工具图片的压缩 → 图片项**带可读路径**，read 该路径能取回原字节。
 *   B. 压缩摘要末尾含 `snapshots/` 与 `reports/tool-outputs/` 两个目录说明。
 *   C. 工具大输出落盘路径位于**会话目录**而非 os.tmpdir()，且同会话可检索。
 *   D. 摘要请求体不含图片数据。
 *
 * 另附两条反向控制（证明判据不是恒真）：
 *   - 落盘被强制失败时退回旧占位符且不抛（fail-soft 契约）。
 *   - 增量摘要路径同样剥图片（那条路径过去直接把原消息拼进提示词）。
 *
 * 跑法：node --test tests/contextCompressionAssetPreservation.test.js
 * 隔离：KHY_DATA_HOME / KHY_PROJECT_DATA_HOME 指到进程临时目录（数据家解析结果会缓存，
 *       必须早于任何 require）；KHY_CONTEXT_MICROCOMPACT=0 关掉微压缩档，
 *       否则 force 触发的手动档会先返回，走不到图片搬运那段。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-compress-assets-'));
process.env.KHY_DATA_HOME = TMP_HOME;
process.env.KHY_PROJECT_DATA_HOME = TMP_HOME;
// 微压缩档默认开，且 force 时按 manual 触发；关掉它才能稳定走到全量摘要路径。
process.env.KHY_CONTEXT_MICROCOMPACT = '0';

const SESSION_ID = 'sess-e2e-assets';

/** 一枚足够长的「图片」载荷（BASE64_DATA_RE 要求 ≥100 base64 字符）。 */
const IMG_BYTES = Buffer.from(`khy-test-image-payload-${'x'.repeat(3000)}`, 'utf-8');
const IMG_B64 = IMG_BYTES.toString('base64');
const IMG_MIME = 'image/png';

const store = require('../src/services/tool/toolOutputStore');
const { compress } = require('../src/services/contextCompressor');
const { maybePersistLargeResult } = require('../src/tools/_toolResultNormalizer');

const estFn = (text) => Math.ceil((text || '').length / 4);

/** 造一条含 base64 图片的会话；图片放在早期（会被折叠进摘要的那一侧）。 */
function buildConversation() {
  return [
    { role: 'user', content: 'TASK: reproduce the layout bug from the screenshot' },
    { role: 'assistant', content: 'On it — reading the screenshot you attached.' },
    {
      role: 'user',
      content:
        '[Tool execution results]\nTool: screenshot\n' +
        `![shot](data:${IMG_MIME};base64,${IMG_B64})`,
    },
    { role: 'assistant', content: 'I can see the misaligned header in that shot.' },
    { role: 'user', content: 'yes, the header overlaps the sidebar' },
    { role: 'assistant', content: 'Noted.' },
    { role: 'user', content: 'also the footer is cut off' },
    { role: 'assistant', content: 'Noted that too.' },
  ];
}

/**
 * 跑一次压缩。`modelReply` 由调用方给出（默认回显提示词，方便断言路径是否活到摘要里）。
 * @returns {Promise<{result: object, prompts: string[]}>}
 */
async function runCompress(messages, { modelReply, sessionId = SESSION_ID } = {}) {
  const prompts = [];
  const result = await compress(messages, {
    estimateTokensFn: estFn,
    callModelFn: (prompt) => {
      prompts.push(String(prompt));
      return { reply: typeof modelReply === 'string' ? modelReply : `SUMMARY::${prompt.slice(0, 200)}` };
    },
    contextWindowTokens: 1_000_000,
    force: true,
    sessionId,
    logger: null,
  });
  return { result, prompts };
}

/** 摘要正文里出现的所有 `data:<mime>;base64,<≥100 字符>`。 */
function findInlineImages(text) {
  return [...String(text).matchAll(/data:[^;]+;base64,[A-Za-z0-9+/=]{100,}/g)].map((m) => m[0]);
}

/** 从「full image saved to <path>」一行里取出路径。 */
function savedImagePaths(text) {
  return [...String(text).matchAll(/full image saved to (\S+?);/g)].map((m) => m[1]);
}

describe('A · 压缩后图片带可读路径，且能 read 回原字节', () => {
  test('图片落盘 + 正文换成带路径的一行说明 + 字节逐字节保真', async () => {
    const { result, prompts } = await runCompress(buildConversation());

    assert.equal(result.summaryGenerated, true, '压缩应当真的生成摘要');
    assert.ok(result.strippedImages >= 1, `应至少搬走一张图，实测 ${result.strippedImages}`);

    // ① 送给摘要模型的提示词里：图片已变成带路径的一行，且不含 base64
    assert.ok(prompts.length >= 1, '摘要模型应被调用过');
    const summaryInput = prompts[0];
    assert.equal(findInlineImages(summaryInput).length, 0, '摘要请求体不得携带图片数据');
    const paths = savedImagePaths(summaryInput);
    assert.equal(paths.length, 1, `提示词里应恰有一条「saved to」路径，实测 ${paths.length}`);

    // ② 该路径真实存在，且读回来是原字节
    const p = paths[0];
    assert.ok(fs.existsSync(p), `路径不存在：${p}`);
    assert.ok(fs.readFileSync(p).equals(IMG_BYTES), '读回的字节必须与原图逐字节相等');

    // ③ 落点在会话产物目录内，不在系统 tmpdir 的旧目的地
    const sessionDir = store.getToolOutputDir(SESSION_ID);
    assert.ok(p.startsWith(sessionDir), `落点不在会话产物目录：${p}`);
    assert.ok(!p.includes('khy-tool-results'), '不得沿用搬迁前的 tmpdir 目的地');

    // ④ 路径也活在最终压缩产物里（模型压缩后仍看得到它）
    const finalText = result.compressed.map((m) => m.content).join('\n');
    assert.ok(finalText.includes(p), '压缩产物的摘要里应出现该图片路径');
  });

  test('反向控制：落盘被强制失败 → 退回旧占位符且不抛', async () => {
    const orig = store.persistToolOutput;
    store.persistToolOutput = () => null;
    try {
      // 回显足够长的提示词，保证图片那一行真的进了摘要（默认 200 字符会在它之前被截断）
      const { result, prompts } = await runCompress(buildConversation(), {
        modelReply: 'SUM::',
      });
      void prompts;
      assert.equal(result.summaryGenerated, true, '落盘失败不该让压缩整个失败');
      const text = result.compressed.map((m) => m.content).join('\n');
      // 失败时退回搬迁前的形态：无路径占位符，语义不变、不引入新故障
      assert.ok(text.includes(`[image: ${IMG_MIME}]`), '失败时应退回 [image: mime] 占位符');
      assert.equal(savedImagePaths(text).length, 0, '失败时不应出现假路径');
    } finally {
      store.persistToolOutput = orig;
    }
  });
});

describe('B · 压缩摘要末尾含两个资产目录说明', () => {
  test('snapshots/ 与 reports/tool-outputs/ 都在，且指向真实目录', async () => {
    const { result } = await runCompress(buildConversation());
    const summaryMsg = result.compressed[0];
    assert.ok(summaryMsg && typeof summaryMsg.content === 'string');
    const text = summaryMsg.content;

    assert.ok(text.includes('snapshots/'), '摘要末尾缺 snapshots/ 目录说明');
    assert.ok(text.includes('reports/tool-outputs/'), '摘要末尾缺 reports/tool-outputs/ 目录说明');

    const outDir = store.getToolOutputDir(SESSION_ID);
    const snapDir = store.getSessionSnapshotDir(SESSION_ID);
    assert.ok(text.includes(outDir), '缺产物目录绝对路径');
    assert.ok(snapDir && text.includes(snapDir), '缺快照目录绝对路径');
    assert.ok(fs.existsSync(outDir), '说明里点名的产物目录必须真实存在');

    // 说明块要在摘要**末尾**：模型读到它时已经在读摘要的结尾
    const head = text.indexOf('[Session artifact directories');
    assert.ok(head > 0, '找不到资产说明块');
    assert.ok(head > text.indexOf('</compressed_context>'), '资产说明应附在摘要之后');
  });

  test('幂等：摘要把上一轮的资产说明照抄回来时，仍然只有一份', async () => {
    // 造一个「已有摘要」的会话（标记必须是 [Compressed context summary]，增量路径靠它认）
    const priorSummary =
      '[Compressed context summary]\nPRIOR: header overlaps sidebar.\n' +
      store.describeSessionAssets({ sessionId: SESSION_ID });
    const second = await compress(
      [
        { role: 'user', content: priorSummary },
        { role: 'assistant', content: 'continuing' },
        { role: 'user', content: 'now the footer' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'and the nav' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'and the modal' },
        { role: 'assistant', content: 'ok' },
      ],
      {
        estimateTokensFn: estFn,
        // 模型把上一轮摘要（含资产说明）原样抄回来 —— 真实模型最常见的复读形态
        callModelFn: () => ({ reply: priorSummary }),
        contextWindowTokens: 1_000_000,
        force: true,
        sessionId: SESSION_ID,
        logger: null,
      }
    );
    assert.equal(second.summaryGenerated, true, '增量路径应真的跑了');
    const text = second.compressed.map((m) => m.content).join('\n');
    const occurrences = (text.match(/\[Session artifact directories/g) || []).length;
    assert.equal(occurrences, 1, `资产说明块应只有一份，实测 ${occurrences}`);
    // 目录说明仍在（不能因为幂等替换被摘掉就消失）
    assert.ok(text.includes('reports/tool-outputs/'), '幂等替换后目录说明不得消失');
  });
});

describe('C · 工具大输出落在会话目录、可按会话检索', () => {
  test('maybePersistLargeResult 的目的地是会话产物目录', () => {
    const big = 'Y'.repeat(60_000);
    const out = maybePersistLargeResult(
      { success: true, content: big },
      'Read',
      { maxChars: 50_000, sessionId: 'sess-big-output' }
    );
    assert.ok(out._persistedPath, '应留下 _persistedPath');
    const sessionDir = store.getToolOutputDir('sess-big-output');
    assert.ok(out._persistedPath.startsWith(sessionDir), `落点不对：${out._persistedPath}`);
    assert.ok(!out._persistedPath.includes('khy-tool-results'), '不得落在系统 tmpdir 旧目的地');
    // 文案一字未改（只换目的地）
    assert.ok(out.content.includes(`Full output saved to: ${out._persistedPath}`));
    assert.ok(out.content.includes('Use Read tool with offset/limit'));
    // 原文完整可读回
    assert.equal(fs.readFileSync(out._persistedPath, 'utf-8'), big);
    // 同会话可检索
    const listed = store.listToolOutputs('sess-big-output');
    assert.ok(listed.some((e) => e.path === out._persistedPath), 'listToolOutputs 应找得到它');
  });

  test('不传 sessionId → _unsessioned 桶，仍然带可读路径', () => {
    const out = maybePersistLargeResult(
      { success: true, content: 'Z'.repeat(60_000) },
      'Grep',
      { maxChars: 50_000 }
    );
    assert.ok(out._persistedPath.startsWith(store.getToolOutputDir()), '应落 _unsessioned 桶');
    assert.ok(fs.existsSync(out._persistedPath));
  });

  test('低于阈值不落盘（行为不变）', () => {
    const small = { success: true, content: 'tiny' };
    const out = maybePersistLargeResult(small, 'Read', { maxChars: 50_000, sessionId: 's' });
    assert.equal(out._persistedPath, undefined);
    assert.equal(out.content, 'tiny');
  });
});

describe('D · 增量摘要路径也不携带图片', () => {
  test('增量提示词里的 base64 同样被搬成路径', async () => {
    // 先跑一次全量压缩，造出「已有摘要」的会话
    const first = await runCompress(buildConversation());
    const summaryText = first.result.compressed[0].content;

    const prompts = [];
    const second = await compress(
      [
        { role: 'user', content: summaryText },
        {
          role: 'user',
          content: `[Tool execution results]\nTool: screenshot\n![shot2](data:${IMG_MIME};base64,${IMG_B64})`,
        },
        { role: 'assistant', content: 'second shot seen' },
        { role: 'user', content: 'now the sidebar' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'and the footer again' },
        { role: 'assistant', content: 'ok' },
      ],
      {
        estimateTokensFn: estFn,
        callModelFn: (prompt) => {
          prompts.push(String(prompt));
          return { reply: 'SUMMARY2 updated' };
        },
        contextWindowTokens: 1_000_000,
        force: true,
        sessionId: SESSION_ID,
        logger: null,
      }
    );
    assert.equal(second.summaryGenerated, true);
    assert.ok(prompts.length >= 1, '增量摘要应调用过模型');
    assert.equal(findInlineImages(prompts[0]).length, 0, '增量提示词不得携带图片数据');
    const paths = savedImagePaths(prompts[0]);
    assert.equal(paths.length, 1, `增量提示词应恰有一条图片路径，实测 ${paths.length}`);
    assert.ok(fs.readFileSync(paths[0]).equals(IMG_BYTES));
  });
});

describe('E-live · executeTool 真通路把 sessionId 串到了落盘点', () => {
  /**
   * 这条是冲着一次真实事故写的：第一次实现时在 toolCalling.js 里写了
   * `sessionId: traceSessionId`，而那个符号在该文件里**不存在** —— 引用抛
   * ReferenceError，被外层 `catch { /* persistence is best-effort *​/ }` 吞掉，
   * 表现是「持久化静默不生效、_persistedPath 是 undefined」，没有任何报错。
   * 单元测试只测 maybePersistLargeResult 自己，抓不到这种接缝断裂。
   * 所以这里驱动**真的 executeTool**，断言产物落在传进去的那个会话目录里。
   */
  test('traceContext.sessionId → reports/tool-outputs/<sid>/', async () => {
    const LIVE_SESSION = 'sess-live-executetool';
    const registry = require('../src/tools');
    registry.register({
      name: 'mock_asset_probe_tool',
      description: 'mock tool with a per-tool result size cap',
      risk: 'low',
      inputSchema: {},
      isReadOnly: () => true,
      maxResultSizeChars: 1000,
      execute: async () => ({ success: true, content: 'Z'.repeat(1500) }),
    });

    const prevDangerous = process.env.KHYQUANT_DANGEROUS;
    const prevGateway = process.env.KHY_SYSCALL_GATEWAY;
    process.env.KHYQUANT_DANGEROUS = 'true';
    process.env.KHY_SYSCALL_GATEWAY = 'off';
    try {
      const toolCalling = require('../src/services/toolCalling');
      toolCalling.setPermissionMode('bypass');
      toolCalling.setPreflightContext(new Set(['mock_asset_probe_tool']));
      const result = await toolCalling.executeTool(
        'mock_asset_probe_tool',
        {},
        { sessionId: LIVE_SESSION }
      );
      assert.equal(result.success, true);
      assert.ok(result._persistedPath, '_persistedPath 必须存在（否则 sessionId 没串上）');
      const sessionDir = store.getToolOutputDir(LIVE_SESSION);
      assert.ok(
        result._persistedPath.startsWith(sessionDir),
        `落点不在传进去的会话目录：${result._persistedPath}（期望前缀 ${sessionDir}）`
      );
      assert.equal(fs.readFileSync(result._persistedPath, 'utf-8'), 'Z'.repeat(1500));
      // 同会话可检索
      assert.ok(store.listToolOutputs(LIVE_SESSION).some((e) => e.path === result._persistedPath));
      toolCalling.clearPreflightContext();
    } finally {
      if (prevDangerous === undefined) delete process.env.KHYQUANT_DANGEROUS;
      else process.env.KHYQUANT_DANGEROUS = prevDangerous;
      if (prevGateway === undefined) delete process.env.KHY_SYSCALL_GATEWAY;
      else process.env.KHY_SYSCALL_GATEWAY = prevGateway;
    }
  });
});

describe('隔离有效性', () => {
  test('所有产物都落在进程临时数据家里，不碰仓库也不碰用户活体数据', () => {
    // 刻意**不**在收尾时删 TMP_HOME：toolCalling 的 logger 会在测试结束后异步刷
    // 日志文件，删目录会制造 "asynchronous activity after the test ended" 假红。
    // TMP_HOME 本来就在 OS 临时目录里（与 tests/nodeTestEnvPin.cjs 同一路子），
    // 由系统清理，不需要测试自己动手。
    assert.ok(store.getToolOutputDir(SESSION_ID).startsWith(TMP_HOME));
    assert.ok(store.getToolOutputDir('sess-live-executetool').startsWith(TMP_HOME));
    assert.ok(!store.getToolOutputDir(SESSION_ID).includes('1-code\\Khyaihub'));
  });
});
