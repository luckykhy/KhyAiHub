'use strict';

/**
 * toolOutputStore 的契约测试。
 *
 * 这个文件要钉住的东西（每条都写成「实现退回到旧行为就会红」）：
 *
 * 1. **落点只在数据家内**：工具产物目录必须经 dataHome 解析器取址。写死在
 *    `os.tmpdir()`（搬迁前的形态）或 `process.cwd()` 都会让这里红 —— 前者会话结束
 *    即可能被清掉、模型拿到的是一条会过期的路径；后者违反 CLAUDE.md B8。
 * 2. **内容逐字节保真**：图片走 Buffer 通路，不能过一次 utf-8 编解码。
 * 3. **同会话可检索**：落盘后 listToolOutputs 找得回来（索引 + 目录枚举两条路都测）。
 * 4. **快照目录不分叉**：本模块的快照目录必须与 fileHistoryService 自己的解析一致，
 *    否则「摘要告诉模型去哪找」会指向一个空目录。
 * 5. **资产说明块两个目录都在**：`snapshots/` 与 `reports/tool-outputs/` 缺一行就红
 *    （对标 mcode 的压缩摘要末尾目录说明）。
 * 6. **失败不抛**：空内容 / 坏 sessionId 一律返回 null 或安全值，绝不把异常抛给
 *    压缩与工具结果这两条热路径。
 *
 * 跑法：node --test src/services/tool/toolOutputStore.test.js
 * 隔离：进程内先把 KHY_DATA_HOME / KHY_PROJECT_DATA_HOME 指到临时目录
 *       （数据家解析结果会缓存，必须早于任何 require），绝不碰用户的活体数据家。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ── 隔离数据家（必须在 require 数据家解析器之前）────────────────────────
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-tool-output-store-'));
process.env.KHY_DATA_HOME = TMP_HOME;
process.env.KHY_PROJECT_DATA_HOME = TMP_HOME;

const store = require('./toolOutputStore');

/** 一枚可解码回原字节的小 PNG（1x1 透明）。 */
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_B64, 'base64');

describe('normalizeSessionId', () => {
  test('空/非字符串 → _unsessioned 桶', () => {
    assert.equal(store.normalizeSessionId(undefined), store.UNSESSIONED_BUCKET);
    assert.equal(store.normalizeSessionId(''), store.UNSESSIONED_BUCKET);
    assert.equal(store.normalizeSessionId('   '), store.UNSESSIONED_BUCKET);
    assert.equal(store.normalizeSessionId(42), store.UNSESSIONED_BUCKET);
  });

  test('合法 id 原样保留；路径分隔符被压掉', () => {
    assert.equal(store.normalizeSessionId('sess-123'), 'sess-123');
    // 目录穿越必须无效化：`..` 与分隔符都不能作为段活下来
    const nasty = store.normalizeSessionId('../../etc/passwd');
    assert.ok(!nasty.includes('/'), nasty);
    assert.ok(!nasty.includes('\\'), nasty);
    assert.ok(!nasty.startsWith('..'), nasty);
  });

  test('超长 id 被截断（防 Windows MAX_PATH）', () => {
    const long = 'a'.repeat(500);
    assert.ok(store.normalizeSessionId(long).length <= 120);
  });
});

describe('getToolOutputDir — 落点真源', () => {
  test('解析在数据家内，且不再是搬迁前的 khy-tool-results 名', () => {
    const dir = store.getToolOutputDir('sess-abc');
    assert.ok(dir.startsWith(TMP_HOME), `期望在数据家内，实测 ${dir}`);
    assert.ok(!dir.includes('khy-tool-results'), `不得沿用系统 tmpdir 的旧目的地：${dir}`);
    // 逻辑名 reports 的档位路径 + 约定的 reports/tool-outputs/<sid> 形状
    assert.ok(
      dir.includes(path.join('reports', 'tool-outputs', 'sess-abc')),
      `目录形状不对：${dir}`
    );
    // getDataDir 自带 ensure：目录必须已经存在
    assert.ok(fs.existsSync(dir) && fs.statSync(dir).isDirectory());
  });

  test('落点跟随数据家解析器（换一个数据家，产物目录整个搬过去）', () => {
    // 这条是「不经 dataHome 拼路径就会红」的那一条：硬编码 os.tmpdir() 或
    // process.cwd() 的实现在这里必然分叉。
    const dataHome = require('../../utils/dataHome');
    const alt = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-alt-home-'));
    const prev = process.env.KHY_DATA_HOME;
    process.env.KHY_DATA_HOME = alt;
    dataHome._resetStorageCaches();
    try {
      const dir = store.getToolOutputDir('sess-alt');
      assert.ok(dir.startsWith(alt), `换数据家后落点没跟着走：${dir}`);
      assert.ok(dir.includes(path.join('reports', 'tool-outputs', 'sess-alt')), dir);
    } finally {
      process.env.KHY_DATA_HOME = prev;
      dataHome._resetStorageCaches();
    }
  });

  test('不传 sessionId → _unsessioned 桶（不变量不依赖调用方串 id）', () => {
    const dir = store.getToolOutputDir();
    assert.ok(dir.endsWith(store.UNSESSIONED_BUCKET), dir);
  });
});

describe('persistToolOutput / listToolOutputs', () => {
  test('文本产物落盘 + 进索引，list 读得回来', () => {
    const content = 'X'.repeat(60000);
    const persisted = store.persistToolOutput({
      sessionId: 'sess-list',
      toolName: 'Read',
      content,
      kind: 'output',
    });
    assert.ok(persisted, '落盘不应返回 null');
    assert.ok(fs.existsSync(persisted.filePath));
    assert.equal(fs.readFileSync(persisted.filePath, 'utf-8'), content);
    assert.equal(persisted.bytes, 60000);

    const listed = store.listToolOutputs('sess-list');
    assert.ok(listed.length >= 1, '索引里应至少有一条');
    const hit = listed.find((e) => e.path === persisted.filePath);
    assert.ok(hit, `list 里找不到刚落盘的文件：${listed.map((e) => e.path).join(', ')}`);
    assert.equal(hit.kind, 'output');
  });

  test('图片走 Buffer 通路，字节逐字节保真', () => {
    const persisted = store.persistToolOutput({
      sessionId: 'sess-img',
      toolName: 'image',
      content: PNG_BYTES,
      kind: 'image',
    });
    assert.ok(persisted);
    const back = fs.readFileSync(persisted.filePath);
    assert.ok(back.equals(PNG_BYTES), '图片字节必须逐字节相等（不得过一次 utf-8 编解码）');
    assert.ok(persisted.fileName.startsWith('image-'));
    assert.ok(persisted.filePath.endsWith('.bin'));
  });

  test('索引缺失时回退到目录枚举（不抛、不为空）', () => {
    const dir = store.getToolOutputDir('sess-noidx');
    fs.writeFileSync(path.join(dir, 'output-Read-1-abcdef.txt'), 'hello', 'utf-8');
    // 故意不写 index.jsonl
    const listed = store.listToolOutputs('sess-noidx');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].kind, 'output');
  });

  test('索引里混入半行（并发追加被截断）不影响列表', () => {
    const dir = store.getToolOutputDir('sess-half');
    fs.writeFileSync(path.join(dir, 'output-Read-2-abcdef.txt'), 'hello', 'utf-8');
    fs.appendFileSync(path.join(dir, store.INDEX_FILE), '{"file":"output-Read-2-abcdef.txt","kind":"output"}\n{"file":"trun', 'utf-8');
    const listed = store.listToolOutputs('sess-half');
    assert.equal(listed.length, 1, '半行必须被跳过，不能把整份索引判死');
  });

  test('空内容 → null（不造空文件）', () => {
    assert.equal(store.persistToolOutput({ sessionId: 's', content: '' }), null);
    assert.equal(store.persistToolOutput({ sessionId: 's', content: Buffer.alloc(0) }), null);
    assert.equal(store.persistToolOutput({ sessionId: 's' }), null);
  });

  test('坏 sessionId 不抛', () => {
    assert.doesNotThrow(() => store.getToolOutputDir(null));
    assert.doesNotThrow(() => store.getToolOutputDir({ a: 1 }));
    assert.doesNotThrow(() => store.listToolOutputs(null));
  });
});

describe('getSessionSnapshotDir — 与 fileHistoryService 不分叉', () => {
  test('显式 sessionId 时两条解析路必须给出同一个目录', () => {
    const fh = require('../fileHistoryService');
    for (const sid of ['sess-snap', 'sess-snap-2']) {
      const viaStore = store.getSessionSnapshotDir(sid);
      const viaFh = fh.getSessionDir(sid);
      assert.equal(viaStore, viaFh, `sessionId=${sid} 时两条路分叉：${viaStore} vs ${viaFh}`);
    }
  });

  test('不传 sessionId 时跟随 fileHistoryService 的当前会话（且不改变它）', () => {
    const fh = require('../fileHistoryService');
    const before = fh.getSessionId();
    const dir = store.getSessionSnapshotDir();
    assert.equal(dir, fh.getSessionDir(before));
    assert.equal(fh.getSessionId(), before, '读快照目录不得改写当前会话 id');
  });
});

describe('describeSessionAssets — 摘要末尾的资产说明', () => {
  test('两个目录说明都在，且带绝对路径', () => {
    const text = store.describeSessionAssets({ sessionId: 'sess-footer' });
    assert.ok(text.includes('snapshots/'), '缺 snapshots/ 目录说明');
    assert.ok(text.includes('reports/tool-outputs/'), '缺 reports/tool-outputs/ 目录说明');
    assert.ok(text.includes(store.getToolOutputDir('sess-footer')), '缺产物目录绝对路径');
    const snap = store.getSessionSnapshotDir('sess-footer');
    assert.ok(snap && text.includes(snap), '缺快照目录绝对路径');
  });

  test('本轮搬走的图片逐条列出行内路径', () => {
    const text = store.describeSessionAssets({
      sessionId: 'sess-footer-img',
      images: [
        { mime: 'image/png', path: 'C:/nope/a.png' },
        { mime: 'image/jpeg', path: 'C:/nope/b.jpg' },
      ],
    });
    assert.ok(text.includes('image/png → C:/nope/a.png'), text);
    assert.ok(text.includes('image/jpeg → C:/nope/b.jpg'), text);
  });

  test('没有图片时不出现图片小节', () => {
    const text = store.describeSessionAssets({ sessionId: 'sess-footer-none' });
    assert.ok(!text.includes('do not describe pixels'));
  });

  test('images 传垃圾值不抛', () => {
    assert.doesNotThrow(() =>
      store.describeSessionAssets({ sessionId: 's', images: [null, {}, { path: '' }] })
    );
  });
});
