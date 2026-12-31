/**
 * petAnimation —— 桌宠状态机与姿态采样的契约测试。
 *
 * 锁死五件事：
 *   ① 需求里点名的两条迁移规则：run 中不许挥手（run→wave 非法）、wave 可被跑步打断；
 *   ② 收尾迁移合法：fall→land→idle、drag→fall/idle 都在表内，不会卡死；
 *   ③ 主进程广播 → 目标状态的映射（未知字符串一律 null，不许瞎猜）；
 *   ④ 姿态幅度在需求给的量级上（颠簸 2–3px、扫动 ±10°、前倾 7°）；
 *   ⑤ 挥手时长 2–3s、主动挥手间隔 30–60s。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const {
  WAVE_DURATION_MS,
  WAVE_IDLE_MIN_MS,
  WAVE_IDLE_MAX_MS,
  RUN_BOB_PX,
  AMBIENT_ACTIONS,
  IDLE_ACTION_MIN_MS,
  IDLE_ACTION_MAX_MS,
  IDLE_SIT_AFTER_MS,
  IDLE_DOZE_MS,
  canEnter,
  durationOf,
  isSelfDriven,
  nextIdleActionDelay,
  pickAmbientAction,
  targetStateOfMotion,
  frameOf,
  samplePose,
  poseToTransform,
  nextWaveDelay,
} = await import('../src/renderer/pet/petAnimation.ts')

test('① 状态迁移：跑步中禁止挥手，挥手可被跑步打断', () => {
  assert.equal(canEnter('idle', 'wave'), true)
  assert.equal(canEnter('idle', 'run'), true)
  assert.equal(canEnter('run', 'wave'), false, 'run → wave 必须非法')
  assert.equal(canEnter('drag', 'wave'), false, '手里拎着时不许挥手')
  assert.equal(canEnter('wave', 'run'), true, '用户双击就该跑，不等她挥完')
  assert.equal(canEnter('wave', 'idle'), true)
})

test('② 收尾迁移：落地下落与拖拽都能回到 idle', () => {
  assert.equal(canEnter('fall', 'land'), true)
  assert.equal(canEnter('land', 'idle'), true)
  assert.equal(canEnter('drag', 'fall'), true)
  assert.equal(canEnter('drag', 'idle'), true, '按下没挪动＝点击，直接回 idle')
  assert.equal(canEnter('run', 'drag'), true, '跑动中可以把她拎起来')
  assert.equal(canEnter('idle', 'land'), false, '没下落就不会有落地压缩')
})

test('③ 主进程广播映射：四个运动态 + idle，其余为 null', () => {
  assert.equal(targetStateOfMotion('run'), 'run')
  assert.equal(targetStateOfMotion('drag'), 'drag')
  assert.equal(targetStateOfMotion('fall'), 'fall')
  assert.equal(targetStateOfMotion('land'), 'land')
  assert.equal(targetStateOfMotion('idle'), 'idle')
  assert.equal(targetStateOfMotion('teleport'), null)
  assert.equal(targetStateOfMotion(''), null)
})

test('④ 姿态幅度：颠簸 2–3px、前倾 7°、拖拽 ±10°', () => {
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let minRotate = Number.POSITIVE_INFINITY
  let maxRotate = Number.NEGATIVE_INFINITY
  for (let ms = 0; ms <= 900; ms += 10) {
    const pose = samplePose('run', ms, 1)
    minY = Math.min(minY, pose.translateY)
    maxY = Math.max(maxY, pose.translateY)
    minRotate = Math.min(minRotate, pose.rotate)
    maxRotate = Math.max(maxRotate, pose.rotate)
  }
  assert.ok(Math.abs(maxY) <= RUN_BOB_PX + 0.5 && Math.abs(minY) <= RUN_BOB_PX + 0.5)
  assert.ok(maxY > 1 && minY < -1, '颠簸必须真的上下动起来')
  assert.ok(minRotate > -12 && maxRotate < -4, `前倾应在 -7±2，实测 ${minRotate}..${maxRotate}`)

  let dragMax = 0
  for (let ms = 0; ms <= 700; ms += 10) dragMax = Math.max(dragMax, Math.abs(samplePose('drag', ms, 1).rotate))
  assert.ok(dragMax <= 10.01 && dragMax > 8, `拖拽扫动应顶到 ±10°，实测 ${dragMax}`)

  // 朝向只影响横向镜像，不该改变纵向读数
  assert.equal(samplePose('run', 120, 1).translateY, samplePose('run', 120, -1).translateY)
})

test('⑤ 落地压缩与下落拉伸', () => {
  assert.ok(samplePose('fall', 100, 1).scaleY < 1, '下落中被拉长')
  const squash = samplePose('land', 30, 1).scaleY
  const rebound = samplePose('land', 110, 1).scaleY
  assert.ok(squash < 1, '落地第一段是压')
  assert.ok(rebound > 1, '第二段必须弹过头')
  assert.equal(samplePose('land', 400, 1).scaleY, 1)
})

test('⑥ transform 字符串：镜像时 scaleX 为负，原点不动', () => {
  const idleRight = poseToTransform(samplePose('idle', 0, 1))
  const idleLeft = poseToTransform(samplePose('idle', 0, -1))
  assert.match(idleRight, /^translate3d\(-?\d+px, -?\d+px, 0\) rotate\(-?\d+(\.\d+)?deg\) scale\(1\.0000, \d\.\d{4}\)$/)
  assert.match(idleRight, /^translate3d\(0px,/, '待机没有横向步')
  // 待机不镜像：翻面只在跑动里发生（否则站着也会左右跳）
  assert.equal(idleLeft, idleRight)
  // 跑动朝向：scaleX 为负 = 镜像
  assert.match(poseToTransform(samplePose('run', 0, -1)), /scale\(-1\.0000, \d\.\d{4}\)$/)
  assert.match(poseToTransform(samplePose('run', 0, 1)), /scale\(1\.0000, \d\.\d{4}\)$/)
  assert.equal(frameOf('wave'), 'wave')
  assert.equal(frameOf('run'), 'idle', '跑步没有专门帧，沿用站立帧 + 程序化姿态')
})

test('⑦ 时间常量落在需求区间内', () => {
  assert.ok(WAVE_DURATION_MS >= 2000 && WAVE_DURATION_MS <= 3000)
  assert.equal(WAVE_IDLE_MIN_MS, 30_000)
  assert.equal(WAVE_IDLE_MAX_MS, 60_000)
  for (const r of [0, 0.25, 0.5, 0.99, 1]) {
    const delay = nextWaveDelay(() => r)
    assert.ok(delay >= WAVE_IDLE_MIN_MS && delay <= WAVE_IDLE_MAX_MS, `delay ${delay}`)
  }
})

// ── 动作扩展（2026-12-14）：8 个新状态 ─────────────────────────────────────

const ACTION_STATES = ['stretch', 'hop', 'spin', 'dance', 'shy']
const HELD_STATES = ['sit', 'sleep']
const ALL_STATES = ['idle', 'wave', 'run', 'drag', 'fall', 'land', ...ACTION_STATES, ...HELD_STATES, 'wake']

test('⑧ 新增动作：都能从待机进，都会自己收场，也被双击/拎起打断', () => {
  for (const state of ACTION_STATES) {
    assert.equal(canEnter('idle', state), true, `idle → ${state}`)
    assert.ok(durationOf(state) > 0, `${state} 必须有收尾时长，否则会永远卡在那个姿势`)
    assert.equal(canEnter(state, 'idle'), true, `${state} → idle 必须合法`)
    assert.equal(canEnter(state, 'run'), true, `${state} 中双击要能跑`)
    assert.equal(canEnter(state, 'drag'), true, `${state} 中要被能拎起来`)
    // 挥手仍然只能从 idle 起手：表演中途不许跳到挥手（否则手抬到一半换姿势）
    assert.equal(canEnter(state, 'wave'), false, `${state} → wave 必须非法`)
  }
  // 坐着/睡着是持续态：没有收尾时长，靠外部打断
  assert.equal(durationOf('sit'), 0)
  assert.equal(durationOf('sleep'), 0)
  assert.equal(canEnter('sit', 'sleep'), true, '坐着能睡着')
  assert.equal(canEnter('sleep', 'wake'), true, '睡着只能被叫醒（或拎走）')
  assert.equal(canEnter('sleep', 'dance'), false, '睡着不能直接开跳')
  assert.equal(canEnter('wake', 'dance'), true, '被叫醒后可以接着演')
  assert.equal(canEnter('sleep', 'run'), true, '睡着时双击，她照样得跑')
})

test('⑨ 主进程的 idle 只表示「位移停了」，不许掐掉表演', () => {
  for (const state of [...ACTION_STATES, ...HELD_STATES, 'wave', 'wake']) {
    assert.equal(isSelfDriven(state), true, `${state} 归渲染层管`)
  }
  for (const state of ['idle', 'run', 'drag', 'fall', 'land']) {
    assert.equal(isSelfDriven(state), false, `${state} 由主进程的位移事实驱动`)
  }
})

test('⑩ 姿态不出窗：所有状态都不许把脚顶出底边或把头顶撞出顶边', () => {
  for (const state of ALL_STATES) {
    let maxY = Number.NEGATIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let minScaleY = Number.POSITIVE_INFINITY
    let maxScaleY = Number.NEGATIVE_INFINITY
    for (let ms = 0; ms <= 3600; ms += 20) {
      const pose = samplePose(state, ms, 1)
      maxY = Math.max(maxY, pose.translateY)
      minY = Math.min(minY, pose.translateY)
      minScaleY = Math.min(minScaleY, pose.scaleY)
      maxScaleY = Math.max(maxScaleY, pose.scaleY)
    }
    // 角色底部只留 2px 余量：向下位移超过它，脚就被 overflow 裁掉。
    // 唯一豁免是既有的跑步 bob（±2.6px）—— 它裁掉的是底座柔光，看不出来；
    // 新动作一律不许超过 2px。
    assert.ok(maxY <= (state === 'run' ? RUN_BOB_PX : 2), `${state} 向下位移 ${maxY}px 会穿出窗底`)
    assert.ok(minY >= -8, `${state} 向上位移 ${-minY}px 会把头顶撞出窗顶`)
    assert.ok(minScaleY >= 0.75 && maxScaleY <= 1.12, `${state} scaleY ${minScaleY}..${maxScaleY} 超出可用范围`)
  }
})

test('⑪ 转圈：真转到背面，但不会缩成一条线', () => {
  let narrowest = Number.POSITIVE_INFINITY
  let flipped = false
  for (let ms = 0; ms <= 1200; ms += 10) {
    const pose = samplePose('spin', ms, 1)
    narrowest = Math.min(narrowest, Math.abs(pose.scaleX))
    if (pose.scaleX < 0) flipped = true
  }
  assert.ok(flipped, '必须真的转到背面（scaleX 变负 = 镜像）')
  assert.ok(narrowest >= 0.07, `最窄处 ${narrowest}：压到 0 会像画面闪了一下`)
  assert.ok(narrowest <= 0.1, '但必须真的窄到接近侧面，否则看不出在转')
})

test('⑫ 自发节律：间隔在区间内，动作只从候选里出', () => {
  for (const r of [0, 0.25, 0.5, 0.99, 1]) {
    const delay = nextIdleActionDelay(() => r)
    assert.ok(delay >= IDLE_ACTION_MIN_MS && delay <= IDLE_ACTION_MAX_MS, `delay ${delay}`)
    assert.ok(AMBIENT_ACTIONS.includes(pickAmbientAction(() => r)))
  }
  assert.equal(pickAmbientAction(() => 1), AMBIENT_ACTIONS[AMBIENT_ACTIONS.length - 1], 'rng 触顶时不能越界成 undefined')
  // 睡着了才叫「久」：坐下门槛必须远大于自发动作的间隔，否则她永远坐不下
  assert.ok(IDLE_SIT_AFTER_MS > IDLE_ACTION_MAX_MS)
  assert.ok(IDLE_DOZE_MS > 0)
})

// ── 自然度（2026-12-30）：起止包络、每轮微差、非等频节律 ─────────────────

const {
  ACTION_SPACING_MS,
  POSE_BLEND_MS,
  lerpPose,
  makePetVariation,
  nextDurationOf,
  samplePose: sampledPose,
} = await import('../src/renderer/pet/petAnimation.ts')

test('⑬ 表演态起止包络：0 与收尾帧都回到中性姿态，不硬切', () => {
  const acts = ['wave', 'stretch', 'hop', 'spin', 'dance', 'shy', 'wake']
  for (const state of acts) {
    const v = makePetVariation(state, () => 0.42)
    const dur = durationOf(state, v)
    for (const ms of [0, dur]) {
      const pose = sampledPose(state, ms, 1, v)
      assert.ok(Math.abs(pose.translateY) < 0.01, `${state}@${ms} translateY=${pose.translateY}`)
      assert.ok(Math.abs(pose.rotate) < 0.01, `${state}@${ms} rotate=${pose.rotate}`)
      assert.ok(Math.abs(pose.scaleY - 1) < 0.001, `${state}@${ms} scaleY=${pose.scaleY}`)
    }
  }
})

test('⑭ 每轮微差：同动作不同种子时长与姿态都不同，但都守住窗边界', () => {
  const a = makePetVariation('wave', () => 0.12)
  const b = makePetVariation('wave', () => 0.87)
  assert.notEqual(a.durationMs, b.durationMs)
  assert.ok(a.durationMs >= 2000 && a.durationMs <= 3000)
  assert.ok(b.durationMs >= 2000 && b.durationMs <= 3000)
  const pa = sampledPose('wave', 420, 1, a)
  const pb = sampledPose('wave', 420, 1, b)
  assert.notEqual(pa.rotate, pb.rotate, '两轮挥手的摆幅/节奏不该一模一样')

  for (const state of [...ACTION_STATES, 'wave']) {
    for (const seed of [0.05, 0.3, 0.6, 0.95]) {
      const v = makePetVariation(state, () => seed)
      const dur = durationOf(state, v)
      for (let ms = 0; ms <= dur; ms += 20) {
        const pose = sampledPose(state, ms, 1, v)
        assert.ok(pose.translateY <= 2 && pose.translateY >= -8, `${state}/${seed}@${ms} y=${pose.translateY}`)
        assert.ok(pose.scaleY >= 0.75 && pose.scaleY <= 1.12, `${state}/${seed}@${ms} sy=${pose.scaleY}`)
      }
    }
  }
})

test('⑮ 自发动作偏安静：伸懒腰最多、跳舞最少，随机时长不越界', () => {
  let stretch = 0
  let dance = 0
  let seed = 1
  const rng = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
  for (let i = 0; i < 2000; i++) {
    const action = pickAmbientAction(rng)
    if (action === 'stretch') stretch++
    if (action === 'dance') dance++
  }
  assert.ok(stretch > dance * 2, `伸懒腰 ${stretch} 应远高于跳舞 ${dance}`)
  for (let i = 0; i < 200; i++) {
    const d = nextIdleActionDelay(rng)
    assert.ok(d >= IDLE_ACTION_MIN_MS && d <= IDLE_ACTION_MAX_MS)
  }
  assert.ok(ACTION_SPACING_MS >= 8000 && POSE_BLEND_MS > 0 && POSE_BLEND_MS <= 200)
})

test('⑯ 姿态过渡插值端点收敛，且状态时长随种子浮动', () => {
  const from = { translateY: -5, rotate: 7, scaleX: 1, scaleY: 1.08 }
  const to = { translateY: 1, rotate: -3, scaleX: -1, scaleY: 0.94 }
  assert.deepEqual(lerpPose(from, to, 0), from)
  assert.deepEqual(lerpPose(from, to, 1), to)
  const mid = lerpPose(from, to, 0.5)
  assert.equal(mid.rotate, 2)
  const durations = new Set()
  for (let i = 0; i < 20; i++) durations.add(nextDurationOf('hop', () => i / 20))
  assert.ok(durations.size > 10, '同动作的时长应随轮次变化')
})
