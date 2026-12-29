'use strict';

/**
 * dualBrain.test.js — 双脑编排（4+1 向插话分流 / 任务胶囊 / 隐藏路由锚点 / worker 派发）。
 *
 * 纯单元 + 注入替身：不真实 spawn 后台进程、不读写真实任务库。
 */

const router = require('../../src/services/dualBrain/interjectionRouter.js');
const anchor = require('../../src/services/dualBrain/hiddenRoutingAnchor.js');
const taskCapsule = require('../../src/services/dualBrain/taskCapsule.js');
const workerDispatch = require('../../src/services/dualBrain/workerDispatch.js');
const timelineStore = require('../../src/services/timeline/timelineStore.js');

describe('interjectionRouter — 4+1 向分类', () => {
  test.each([
    ['暂停', 'pause'],
    ['停一下，先别做了', 'pause'],
    ['pause now', 'pause'],
    ['继续', 'continue'],
    ['接着做吧', 'continue'],
    ['continue with the plan', 'continue'],
    ['改用 TypeScript 实现', 'redirect'],
    ['不对，应该从右边开始', 'redirect'],
    ['换成表格输出', 'redirect'],
    ['是的', 'answer'],
    ['可以，就用第二个方案', 'answer'],
    ['ok go with option b', 'answer'],
    ['新任务：帮我整理桌面', 'new_task'],
    ['换个任务，先查一下天气', 'new_task'],
    ['new task please', 'new_task'],
  ])('%s → %s', (text, kind) => {
    expect(router.classifyInterjection(text).kind).toBe(kind);
  });

  test('每条分类都带 label 与非空 directive', () => {
    for (const text of ['暂停', '继续', '改用表格', '是的', '新任务：x']) {
      const r = router.classifyInterjection(text);
      expect(r.label).toBeTruthy();
      expect(r.directive).toBeTruthy();
      expect(r.confidence).toBeGreaterThan(0);
    }
  });

  test('空输入不抛错（保守 redirect）', () => {
    expect(router.classifyInterjection('').kind).toBe('redirect');
    expect(router.classifyInterjection(null).kind).toBe('redirect');
  });

  test('routeInterjections 过滤空项并保留原文', () => {
    const routed = router.routeInterjections(['暂停', ' ', '', '继续']);
    expect(routed.map((r) => [r.text, r.kind])).toEqual([['暂停', 'pause'], ['继续', 'continue']]);
  });
});

describe('interjectionRouter — buildSteerBlock', () => {
  test('默认开路由：保留旧块头 + 类型 + 用户原文 + 处理指示 + 结束标记', () => {
    const block = router.buildSteerBlock(['暂停']);
    expect(block).toMatch(/^\[用户方向修正/);
    expect(block).toMatch(/\[方向修正结束\]$/);
    expect(block).toContain('[插话类型: pause · 暂停]');
    expect(block).toContain('用户：暂停');
    expect(block).toContain('处理指示：');
    expect(block).toContain('立即停止发起新的工具调用');
  });

  test('多条插话各自分类', () => {
    const block = router.buildSteerBlock(['改用表格', '继续']);
    expect(block).toContain('[插话类型: redirect · 调整方向]');
    expect(block).toContain('[插话类型: continue · 继续]');
  });

  test('门控关闭（KHY_DUAL_BRAIN_ROUTER=off）回退旧格式纯拼接', () => {
    const block = router.buildSteerBlock(['改用表格'], { env: { KHY_DUAL_BRAIN_ROUTER: 'off' } });
    expect(block).toBe('[用户方向修正 — 请仔细阅读并调整后续方案]\n改用表格\n[方向修正结束]');
    expect(router.isRouterEnabled({ KHY_DUAL_BRAIN_ROUTER: 'off' })).toBe(false);
    expect(router.isRouterEnabled({})).toBe(true);
  });

  test('空队列返回空串', () => {
    expect(router.buildSteerBlock([])).toBe('');
    expect(router.buildSteerBlock([' ', ''])).toBe('');
  });
});

describe('hiddenRoutingAnchor — 稳定隐藏锚点', () => {
  test('锚点是常量（不含动态内容），多次构造相同', () => {
    expect(anchor.buildWorkerRoutingAnchor()).toBe(anchor.buildWorkerRoutingAnchor());
    expect(anchor.buildWorkerRoutingAnchor()).toContain('role="worker"');
  });

  test('只注入一次（幂等），且只进入 worker prompt', () => {
    const once = anchor.injectWorkerRoutingAnchor('帮我跑测试');
    expect(once.startsWith(anchor.ANCHOR)).toBe(true);
    expect(anchor.injectWorkerRoutingAnchor(once)).toBe(once);
    expect(anchor.stripWorkerRoutingAnchor(once)).toBe('帮我跑测试');
    expect(anchor.hasWorkerRoutingAnchor('普通主对话消息')).toBe(false);
  });

  test('空 prompt 返回空串', () => {
    expect(anchor.injectWorkerRoutingAnchor('   ')).toBe('');
  });
});

describe('taskCapsule — 统一任务投影', () => {
  const running = {
    id: 't-run',
    type: 'local_agent',
    status: 'running',
    progress_pct: 40,
    payload_json: { source: 'bg_task', kind: 'agent', prompt: `${anchor.ANCHOR}\n帮我分析日志` },
    updated_at: '2026-12-29T00:00:00.000Z',
  };

  test('运行中：语义进度带百分比，标题剥离隐藏锚点，动作含 pause/cancel/logs', () => {
    const c = taskCapsule.buildTaskCapsule(running);
    expect(c.taskId).toBe('t-run');
    expect(c.title).toBe('帮我分析日志');
    expect(c.statusLabel).toBe('执行中');
    expect(c.progressPct).toBe(40);
    expect(c.semanticProgress).toContain('执行中（40%）');
    expect(c.actions).toEqual(['pause', 'cancel', 'logs']);
  });

  test.each([
    [{ status: 'queued' }, '排队中', 0],
    [{ status: 'paused' }, '已暂停', 0],
    [{ status: 'succeeded' }, '已完成', 100],
    [{ status: 'cancelled' }, '已取消', 0],
    [{ status: 'failed', last_error: { message: 'boom' } }, '失败', 0],
  ])('状态 %j → label=%s pct=%d', (patch, label, pct) => {
    const c = taskCapsule.buildTaskCapsule({ id: 'x', payload_json: { kind: 'shell', command: 'echo hi' }, ...patch });
    expect(c.statusLabel).toBe(label);
    expect(c.progressPct).toBe(pct);
  });

  test('失败状态自然语言带错误摘要；dead_letter 区分停止重试', () => {
    const failed = taskCapsule.buildTaskCapsule({ id: 'f', status: 'failed', payload_json: { prompt: 'x' }, last_error: { message: 'boom detail' } });
    expect(failed.semanticProgress).toContain('失败');
    expect(failed.semanticProgress).toContain('boom detail');
    const dead = taskCapsule.buildTaskCapsule({ id: 'd', status: 'dead_letter', payload_json: { prompt: 'x' } });
    expect(dead.semanticProgress).toContain('已停止重试');
  });

  test('统一协议多表面投影：widget / notification / line', () => {
    const widget = taskCapsule.buildTaskCapsule(running, { surface: 'widget' });
    expect(widget.surface).toBe('widget');
    expect(widget.badge).toBe('执行中');
    expect(widget.subtitle).toBe(widget.semanticProgress);
    expect(widget.deepLink).toBe('khy://tasks/t-run');
    const notif = taskCapsule.buildTaskCapsule(running, { surface: 'notification' });
    expect(notif.body).toBe(widget.semanticProgress);
    expect(notif.actionButtons).toEqual(['pause', 'cancel', 'logs']);
    const line = taskCapsule.buildTaskCapsule(running, { surface: 'line' });
    expect(line.line).toBe('[执行中] 执行中（40%）：帮我分析日志');
  });

  test('无效输入返回 null；批量过滤空项', () => {
    expect(taskCapsule.buildTaskCapsule(null)).toBeNull();
    expect(taskCapsule.buildTaskCapsules([running, null, { id: 'q', status: 'queued' }]).length).toBe(2);
  });
});

describe('workerDispatch — 双脑派发 / 独立上下文 / 列表', () => {
  function fakeLauncher(overrides = {}) {
    const calls = [];
    return {
      calls,
      isEnabled: () => true,
      launch: (input) => {
        calls.push(input);
        return {
          ok: true,
          task: {
            id: 'bg-worker-1',
            type: 'local_agent',
            status: 'queued',
            payload_json: { source: 'bg_task', kind: 'agent', prompt: input.prompt },
          },
        };
      },
      stop: (id) => ({ ok: true, task: { id, status: 'cancelled' }, killed: false }),
      ...overrides,
    };
  }

  test('派发成功：后台 agent prompt 带隐藏锚点、胶囊立即可读、前台不等待', () => {
    const launcher = fakeLauncher();
    const r = workerDispatch.dispatchWorker('帮我分析日志', { cwd: '/tmp/x' }, { launcher, env: {} });
    expect(r.ok).toBe(true);
    expect(r.taskId).toBe('bg-worker-1');
    expect(launcher.calls[0]).toMatchObject({ kind: 'agent', cwd: '/tmp/x' });
    expect(launcher.calls[0].prompt.startsWith(anchor.ANCHOR)).toBe(true);
    expect(r.capsule.status).toBe('queued');
    expect(r.frontdesk).toMatchObject({ mode: 'non_blocking', waitForWorker: false });
  });

  test('拒绝：空目标 / 总闸关闭 / 派发失败；门控 off 不关既有派发（退旧行为，无锚点）', () => {
    const launcher = fakeLauncher();
    expect(workerDispatch.dispatchWorker('  ', {}, { launcher }).ok).toBe(false);
    const legacy = workerDispatch.dispatchWorker('x', {}, { launcher, env: { KHY_DUAL_BRAIN_DISPATCH: 'off' } });
    expect(legacy.ok).toBe(true);
    expect(legacy.taskId).toBe('bg-worker-1');
    expect(legacy.frontdesk.mode).toBe('legacy_dispatch');
    expect(launcher.calls[launcher.calls.length - 1].prompt).toBe('x');
    const off = fakeLauncher({ isEnabled: () => false });
    expect(workerDispatch.dispatchWorker('x', {}, { launcher: off, env: {} }).ok).toBe(false);
    const fail = fakeLauncher({ launch: () => ({ ok: false, error: 'spawn boom' }) });
    const r = workerDispatch.dispatchWorker('x', {}, { launcher: fail, env: {} });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('spawn boom');
  });

  test('listWorkers 只列 agent workers 并按 updated_at 倒序', () => {
    const store = {
      listTasks: () => [
        { id: 'a', status: 'running', updated_at: '2026-01-01', payload_json: { source: 'bg_task', kind: 'agent', prompt: 'old' } },
        { id: 'shell', status: 'running', updated_at: '2026-01-03', payload_json: { source: 'bg_task', kind: 'shell', command: 'ls' } },
        { id: 'b', status: 'queued', updated_at: '2026-01-02', payload_json: { source: 'bg_task', kind: 'agent', prompt: 'new' } },
      ],
    };
    const r = workerDispatch.listWorkers({}, { store });
    expect(r.ok).toBe(true);
    expect(r.count).toBe(2);
    expect(r.workers.map((w) => w.taskId)).toEqual(['b', 'a']);
  });

  test('inspectWorker 返回独立进程上下文说明并剥离锚点预览', () => {
    const store = {
      getTask: (id) => ({
        id,
        status: 'running',
        payload_json: { source: 'bg_task', kind: 'agent', prompt: `${anchor.ANCHOR}\n秘密任务` },
      }),
    };
    const r = workerDispatch.inspectWorker('w1', { store });
    expect(r.ok).toBe(true);
    expect(r.worker).toBe(true);
    expect(r.context).toMatchObject({ isolated: true, mode: 'detached-process', threadId: 'worker:w1' });
    expect(r.context.promptPreview).toBe('秘密任务');
    expect(r.taskId).toBe('w1');
    expect(workerDispatch.inspectWorker('', { store }).ok).toBe(false);
    expect(workerDispatch.inspectWorker('none', { store: { getTask: () => null } }).ok).toBe(false);
  });

  test('非 worker 任务 worker=false；stopWorker 委派 stop', () => {
    const store = { getTask: () => ({ id: 's', status: 'running', payload_json: { source: 'bg_task', kind: 'shell', command: 'ls' } }) };
    expect(workerDispatch.inspectWorker('s', { store }).worker).toBe(false);
    let stopped = null;
    const launcher = fakeLauncher({ stop: (id) => { stopped = id; return { ok: true }; } });
    expect(workerDispatch.stopWorker('s', { launcher }).ok).toBe(true);
    expect(stopped).toBe('s');
  });
});

describe('timelineStore — interjection 携带路由类型', () => {
  test('插话项保留原文并附 routingKind/routingLabel（reset 仍不删）', () => {
    const store = timelineStore.createTimelineStore({ turnId: 't' });
    timelineStore.pushTimelineEvent(store, { type: 'interjection', text: '暂停一下' });
    timelineStore.pushTimelineEvent(store, { type: 'reset', reason: 'interjection-preempt' });
    const item = store.items.find((it) => it.kind === 'interjection');
    expect(item).toBeTruthy();
    expect(item.text).toBe('暂停一下');
    expect(item.routingKind).toBe('pause');
    expect(item.routingLabel).toBe('暂停');
  });
});
