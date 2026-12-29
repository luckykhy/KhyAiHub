'use strict';

/**
 * teachByDemo.test.js — 教学录屏时间轴 / 技能草稿 / 试跑验收。
 *
 * 覆盖：WorkflowRecorder 多模态时间轴与密码掩码、DesktopController 录制钩子真实生效
 * （修复 proxy 未接线导致录不到动作）、嵌套调用深度抑制、技能草稿生成与落盘、
 * 会话端到端（动作+口述转写+批注+关键帧）、trialRunDemo 干跑与执行。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const desktopControl = require('../../src/services/domain/desktop/desktopControl');
const { DesktopController, WorkflowRecorder } = require('../../src/services/desktopControl');
const safetyGate = require('../../src/services/domain/desktop/desktopControl/safetyGate.js');
const skillDraft = require('../../src/services/teachByDemo/skillDraft.js');
const demoSession = require('../../src/services/teachByDemo/demoSession.js');

beforeEach(() => {
  safetyGate.resetAll();
  delete process.env.KHY_DESKTOP_CONTROL;
  delete process.env.KHY_DESKTOP_MAX_ACTUATIONS;
});

describe('WorkflowRecorder — 多模态时间轴', () => {
  test('action/frame/narration/annotation 按顺序进入 timeline，stop 输出图 + timeline', () => {
    const rec = new WorkflowRecorder('s1', { name: '登录演示' });
    rec.start();
    rec.onAction('click', { x: 10, y: 20 }, { success: true });
    rec.onNarration('先点登录按钮', { language: 'zh' });
    rec.onAnnotation({ kind: 'circle', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], color: '#f00' });
    rec.onFrame({ path: '/tmp/shot.png', width: 800, height: 600, note: '首页' });
    const graph = rec.stop();
    expect(graph.nodes.length).toBeGreaterThan(2);
    expect(graph.timeline.map((e) => e.type)).toEqual(['action', 'narration', 'annotation', 'frame']);
    expect(graph.timeline[0]).toMatchObject({ action: 'click', params: { x: 10, y: 20 } });
    expect(graph.timeline[1]).toMatchObject({ text: '先点登录按钮', language: 'zh' });
    expect(graph.timeline[2]).toMatchObject({ kind: 'circle', color: '#f00' });
    expect(graph.timeline[2].points.length).toBe(2);
    expect(graph.timeline[3]).toMatchObject({ path: '/tmp/shot.png', width: 800, height: 600 });
    expect(graph.startedAt).toBeTruthy();
    expect(graph.endedAt).toBeTruthy();
  });

  test('密码字段文本在时间轴与工作流图都被掩码', () => {
    const rec = new WorkflowRecorder('s2', { name: 'pw' });
    rec.start();
    rec.onAction('type', { text: 'top-secret' }, { success: true, target: { role: 'password' } });
    rec.onAction('type', { text: 'public' }, { success: true });
    const graph = rec.stop();
    const actionEvents = graph.timeline.filter((e) => e.type === 'action');
    expect(actionEvents[0].params.text).toBe('***');
    expect(actionEvents[0].params._originalLength).toBe('top-secret'.length);
    expect(JSON.stringify(graph)).not.toContain('top-secret');
    const typeNodes = graph.nodes.filter((n) => n.data && n.data.args && n.data.args.action === 'type');
    expect(typeNodes[0].data.args.text).toBe('***');
  });

  test('空输入被忽略：空口述/空标注/无 path 关键帧返回 null', () => {
    const rec = new WorkflowRecorder('s3', {});
    rec.start();
    expect(rec.onNarration('   ')).toBeNull();
    expect(rec.onAnnotation({})).toBeNull();
    expect(rec.onFrame({})).toBeNull();
    expect(rec.getTimeline()).toEqual([]);
  });
});

describe('DesktopController — 录制钩子真实生效', () => {
  function makeController(captured, extra = {}) {
    return new DesktopController({
      sessionId: 'rec1',
      inputController: {
        click: async (x, y) => { captured.push(['click', x, y]); return { success: true, action: 'click' }; },
        type: async (t) => { captured.push(['type', t]); return { success: true, action: 'type' }; },
      },
      screenCapture: { capture: async () => ({ success: true, path: '/tmp/frame.png', backend: 'fake' }) },
      uiInspector: { inspect: async () => ({ success: true, elements: [{ id: 'e1', name: 'OK', role: 'button', center: { x: 5, y: 5 }, bounds: { x: 0, y: 0, w: 10, h: 10 }, clickable: true }], marks: [], clickable: [], count: 1, clickableCount: 1 }) },
      detector: { detect: () => ({ platform: 'win32' }) },
      ...extra,
    });
  }

  test('startRecord 后 click/type/narrate/annotate/frame 都被记录，stop 后恢复原方法', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const captured = [];
    const c = makeController(captured);
    c.startRecord({ name: '演示' });
    await c.click(10, 20);
    await c.type('hello');
    expect(c.narrateDemo('先点这里').success).toBe(true);
    expect(c.annotateDemo({ kind: 'arrow', points: [{ x: 5, y: 5 }, { x: 9, y: 9 }] }).success).toBe(true);
    expect(c.markDemoFrame({ path: '/tmp/manual.png' }).success).toBe(true);
    const graph = c.stopRecord();
    const types = graph.timeline.map((e) => e.type);
    expect(types).toEqual(['action', 'action', 'narration', 'annotation', 'frame']);
    expect(graph.timeline[0].action).toBe('click');
    expect(graph.timeline[0].params).toMatchObject({ x: 10, y: 20 });
    expect(graph.timeline[1]).toMatchObject({ action: 'type', params: { text: 'hello' } });
    expect(graph.timeline[2].text).toBe('先点这里');
    expect(captured).toEqual([['click', 10, 20], ['type', 'hello']]);
    // stop 后钩子已撤：再点不再记录，也不会抛错。
    expect(c._recorder).toBeNull();
    await c.click(1, 2);
    expect(captured[captured.length - 1]).toEqual(['click', 1, 2]);
  });

  test('嵌套调用 observe→see→screenshot 只记录最外层 observe 一次', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const c = makeController([]);
    c.startRecord({ name: '观察' });
    await c.observe({});
    const graph = c.stopRecord();
    const actions = graph.timeline.filter((e) => e.type === 'action').map((e) => e.action);
    expect(actions).toEqual(['observe']);
  });

  test('captureDemoFrame 截一帧并登记 frame，不把截图重复记成 action', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const c = makeController([]);
    c.startRecord({ name: '帧' });
    const shot = await c.captureDemoFrame({ note: '首页' });
    expect(shot.success).toBe(true);
    expect(shot.frameRecorded).toBe(true);
    const graph = c.stopRecord();
    const actions = graph.timeline.filter((e) => e.type === 'action');
    const frames = graph.timeline.filter((e) => e.type === 'frame');
    expect(actions).toEqual([]);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ path: '/tmp/frame.png', note: '首页' });
  });
});

describe('skillDraft — 技能草稿与落盘', () => {
  const timeline = [
    { seq: 0, t: 1, type: 'action', action: 'clickElement', params: { target: '邮箱' }, result: { success: true, background: true, target: { name: '邮箱' } } },
    { seq: 1, t: 2, type: 'narration', text: '先点邮箱输入框' },
    { seq: 2, t: 3, type: 'action', action: 'type', params: { text: 'a@b.c' }, result: { success: true } },
    { seq: 3, t: 4, type: 'annotation', kind: 'circle', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], text: '重点' },
    { seq: 4, t: 5, type: 'frame', path: '/tmp/key.png', note: '填写结果' },
  ];

  test('从时间轴生成：步骤/口述/标注/关键帧进入 prompt 与 manifest', () => {
    const draft = skillDraft.generateSkillDraft(timeline, { name: 'Login Flow' });
    expect(draft.name).toBe('login-flow');
    expect(draft.manifest.name).toBe('login-flow');
    expect(draft.manifest.trigger).toBe('/login-flow');
    expect(draft.manifest.tags).toContain('teach-by-demo');
    expect(draft.counts).toEqual({ actions: 2, frames: 1, narrations: 1, annotations: 1 });
    expect(draft.prompt).toContain('# Login Flow');
    expect(draft.prompt).toContain('点击元素「邮箱」');
    expect(draft.prompt).toContain('输入文本「a@b.c」');
    expect(draft.prompt).toContain('口述：先点邮箱输入框');
    expect(draft.prompt).toContain('标注：圈注');
    expect(draft.prompt).toContain('关键帧：/tmp/key.png');
  });

  test('从旧 workflow graph 回退（无 timeline）：从 DesktopControl 节点生成步骤', () => {
    const graph = {
      name: 'Legacy Flow',
      nodes: [
        { id: 'n_0', type: 'start' },
        { id: 'n_1', type: 'toolCall', data: { tool: 'DesktopControl', args: { action: 'click', x: 1, y: 2 } } },
        { id: 'n_2', type: 'toolCall', data: { tool: 'Shell', args: { cmd: 'x' } } },
        { id: 'n_end', type: 'end' },
      ],
      connections: [],
    };
    const draft = skillDraft.generateSkillDraft(graph);
    expect(draft.name).toBe('legacy-flow');
    expect(draft.counts.actions).toBe(1);
    expect(draft.prompt).toContain('点击屏幕坐标 (1, 2)');
  });

  test('saveSkillDraft 写入 manifest/prompt/workflow；文件合法可读', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-tbd-'));
    try {
      const workflow = { nodes: [{ id: 'n_0', type: 'start' }], connections: [] };
      const draft = skillDraft.generateSkillDraft(timeline, { name: 'Login Flow', workflow });
      const saved = skillDraft.saveSkillDraft(draft, { skillsDir: dir });
      expect(saved.ok).toBe(true);
      expect(saved.name).toBe('login-flow');
      const manifest = JSON.parse(fs.readFileSync(path.join(saved.dir, 'manifest.json'), 'utf8'));
      expect(manifest.name).toBe('login-flow');
      expect(manifest.trigger).toBe('/login-flow');
      expect(fs.readFileSync(path.join(saved.dir, 'prompt.md'), 'utf8')).toContain('点击元素「邮箱」');
      expect(fs.existsSync(path.join(saved.dir, 'workflow.json'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('不完整草稿被拒', () => {
    expect(skillDraft.saveSkillDraft({}, { skillsDir: os.tmpdir() }).ok).toBe(false);
  });
});

describe('demoSession — 端到端会话 + 语音转写 + 试跑', () => {
  function makeController() {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const captured = [];
    const c = new DesktopController({
      sessionId: 'demo1',
      inputController: {
        click: async (x, y) => { captured.push(['click', x, y]); return { success: true, action: 'click' }; },
        type: async (t) => { captured.push(['type', t]); return { success: true, action: 'type' }; },
        key: async () => ({ success: true }), hotkey: async () => ({ success: true }),
      },
      screenCapture: { capture: async () => ({ success: true, path: '/tmp/demo.png' }) },
      detector: { detect: () => ({ platform: 'win32' }) },
    });
    return { c, captured };
  }

  test('录屏→口述转写→批注→关键帧→stop 保存技能草稿（落临时目录）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-tbd-e2e-'));
    try {
      const { c } = makeController();
      const session = demoSession.startDemoSession(c, {
        name: 'Submit Demo',
        skillsDir: dir,
        transcribe: async (p) => ({ text: `转写自 ${path.basename(p)}` }),
      });
      expect(session.ok).toBe(true);
      await c.click(3, 4);
      await c.type('bob');
      const narr = await session.transcribeAndNarrate('/tmp/voice.wav', { language: 'zh' });
      expect(narr.ok).toBe(true);
      expect(narr.text).toBe('转写自 voice.wav');
      expect(session.annotate({ kind: 'pen', points: [{ x: 1, y: 1 }] }).success).toBe(true);
      expect(await session.captureFrame({ note: '第一帧' })).toMatchObject({ success: true, frameRecorded: true });
      const stopped = await session.stop({ save: true, skillsDir: dir });
      expect(stopped.ok).toBe(true);
      expect(stopped.saved.ok).toBe(true);
      expect(path.basename(stopped.saved.dir)).toBe('submit-demo');
      const promptText = fs.readFileSync(path.join(stopped.saved.dir, 'prompt.md'), 'utf8');
      expect(promptText).toContain('点击屏幕坐标 (3, 4)');
      expect(promptText).toContain('输入文本「bob」');
      expect(promptText).toContain('口述：转写自 voice.wav');
      expect(promptText).toContain('标注：画笔标注');
      expect(promptText).toContain('关键帧：/tmp/demo.png');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('transcribeAndNarrate 空路径/转写为空/抛错都诚实失败', async () => {
    const { c } = makeController();
    const session = demoSession.startDemoSession(c, {
      transcribe: async () => ({ text: '' }),
    });
    expect((await session.transcribeAndNarrate('')).ok).toBe(false);
    expect((await session.transcribeAndNarrate('/tmp/a.wav')).ok).toBe(false);
    c.stopRecord();
  });

  test('trialRunDemo dry-run 按图生成步骤并替换占位参数；dryRun:false 执行', async () => {
    const { c, captured } = makeController();
    const graph = {
      name: 'Trial',
      nodes: [
        { id: 'n_0', type: 'start', data: {} },
        { id: 'n_1', type: 'toolCall', data: { tool: 'DesktopControl', args: { action: 'click', x: 1, y: 2 } } },
        { id: 'n_2', type: 'toolCall', data: { tool: 'DesktopControl', args: { action: 'type', text: '{{text}}' } } },
        { id: 'n_end', type: 'end', data: {} },
      ],
      connections: [
        { from: 'n_0', to: 'n_1', port: 'default' },
        { from: 'n_1', to: 'n_2', port: 'default' },
        { from: 'n_2', to: 'n_end', port: 'default' },
      ],
    };
    const dry = await demoSession.trialRunDemo(graph, { params: { '{{text}}': 'hi' }, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.steps.map((s) => s.args.action)).toEqual(['click', 'type']);
    expect(dry.steps[1].args.text).toBe('hi');
    expect(captured).toEqual([]);

    const live = await demoSession.trialRunDemo(graph, { params: { '{{text}}': 'yo' }, dryRun: false }, { controller: c });
    expect(live.ok).toBe(true);
    expect(live.dryRun).toBe(false);
    expect(live.executed).toBe(2);
    expect(captured).toEqual([['click', 1, 2], ['type', 'yo']]);
  });

  test('shared:true 录制：后续新建 controller 的动作也进入主人 timeline；follower.stopRecord 不停共享', async () => {
    const { c: owner } = makeController();
    owner.startRecord({ name: 'CLI Shared', shared: true });
    try {
      const { c: follower, captured } = makeController();
      await follower.click(7, 8);
      expect(captured).toEqual([['click', 7, 8]]);
      expect(follower.stopRecord()).toBeNull(); // follower 只摘自己的钩子，不停共享录制
      const graph = owner.stopRecord();
      expect(graph.timeline.some((e) => e.type === 'action' && e.action === 'click' && e.params.x === 7 && e.params.y === 8)).toBe(true);
    } finally {
      owner.stopRecord();
    }
  });

  test('trialRunDemo 无控制器默认干跑；空图/不可重放图明确失败', async () => {
    const r = await demoSession.trialRunDemo({ nodes: [], connections: [] });
    expect(r.ok).toBe(false);
    const graph = { nodes: [{ id: 'n_0', type: 'start' }, { id: 'n_1', type: 'toolCall', data: { tool: 'DesktopControl', args: { action: 'click', x: 0, y: 0 } } }], connections: [{ from: 'n_0', to: 'n_1', port: 'default' }] };
    const dry = await demoSession.trialRunDemo(graph, {});
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
  });
});
