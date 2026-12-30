/**
 * petEmote —— 表情层的契约测试。
 *
 * 锁三件事：
 *   ① 每个状态都有表情规格（状态表加了新状态却忘了配表情，会在这里红）；
 *   ② 腮红强度在 0–1，符号与状态的对应关系是刻意选的；
 *   ③ 三张立绘的腮红/符号锚点都在画面内且互相不打架 —— 这套坐标是从
 *      512px 原图叠归一化网格量出来的，量错了就是腮红画到额头上。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { emoteOf, faceAnchorOf } = await import('../src/renderer/pet/petEmote.ts')

const STATES = [
  'idle',
  'wave',
  'run',
  'drag',
  'fall',
  'land',
  'stretch',
  'hop',
  'spin',
  'dance',
  'shy',
  'sit',
  'sleep',
  'wake',
]

test('① 每个状态都有表情规格，腮红强度在 0–1', () => {
  for (const state of STATES) {
    const spec = emoteOf(state)
    assert.ok(spec, `${state} 缺表情规格`)
    assert.ok(spec.blush >= 0 && spec.blush <= 1, `${state} 腮红 ${spec.blush} 越界`)
    assert.equal(typeof spec.emote, 'string')
  }
  // 未登记的值不炸，退回「什么都不显示」
  assert.deepEqual(emoteOf('teleport'), { emote: 'none', blush: 0 })
})

test('② 符号与状态的对应是刻意选的', () => {
  assert.equal(emoteOf('sleep').emote, 'zzz', '只有睡着才该冒 Zzz')
  assert.equal(emoteOf('shy').emote, 'heart', '被摸头是害羞，不是感叹号')
  assert.equal(emoteOf('dance').emote, 'note')
  assert.equal(emoteOf('spin').emote, 'sparkle')
  for (const state of ['drag', 'hop', 'wake']) assert.equal(emoteOf(state).emote, 'exclaim', state)
  assert.equal(emoteOf('fall').emote, 'sweat')
  // 待机不挂符号：桌面上常驻一只角色，头顶一直飘东西会烦
  assert.equal(emoteOf('idle').emote, 'none')
  assert.equal(emoteOf('idle').blush, 0)
  // 害羞是腮红最重的那个
  for (const state of STATES) {
    if (state === 'shy') continue
    assert.ok(emoteOf(state).blush <= emoteOf('shy').blush, `${state} 的腮红不该比害羞还重`)
  }
})

test('③ 三个角色的锚点都在画面内，且符号在脸颊上方', () => {
  for (const character of ['female', 'male', 'koi']) {
    const anchor = faceAnchorOf(character)
    for (const key of ['cheekU', 'cheekV', 'cheekSep', 'emoteU', 'emoteV']) {
      assert.ok(anchor[key] > 0 && anchor[key] < 1, `${character}.${key} = ${anchor[key]} 越界`)
    }
    // 两颊对称且都落在画面里
    assert.ok(anchor.cheekU - anchor.cheekSep > 0.2, `${character} 左颊跑出角色范围`)
    assert.ok(anchor.cheekU + anchor.cheekSep < 0.8, `${character} 右颊跑出角色范围`)
    // 符号在头顶：必须比脸颊高，且不能顶到画框外边
    assert.ok(anchor.emoteV < anchor.cheekV - 0.1, `${character} 的符号要浮在头上`)
    assert.ok(anchor.emoteV > 0.04, `${character} 的符号贴到画框上沿会被裁`)
  }
  // 锦鲤是圆脸，腮红明显比两个人物低
  assert.ok(faceAnchorOf('koi').cheekV > faceAnchorOf('female').cheekV)
  // 非法角色退回女角色（settings.json 可能被手改成任何值）
  assert.deepEqual(faceAnchorOf('dragon'), faceAnchorOf('female'))
})

test('④ 眨眼眼皮锚点完整且落在脸颊上方内侧', () => {
  for (const character of ['female', 'male', 'koi']) {
    const anchor = faceAnchorOf(character)
    for (const key of ['eyeU', 'eyeSep', 'eyeV', 'eyeW', 'eyeH']) {
      assert.ok(anchor[key] > 0 && anchor[key] < 1, `${character}.${key} = ${anchor[key]} 越界`)
    }
    // 眼睛在脸颊上方、比脸颊靠内（眼距 < 颊距）
    assert.ok(anchor.eyeV < anchor.cheekV, `${character} 眼睛应比腮红高`)
    assert.ok(anchor.eyeSep < anchor.cheekSep, `${character} 眼距不该比颊距宽`)
    // 眼皮要盖得住眼睛：宽过两眼中点间距的一半以上，否则虹膜会露边
    assert.ok(anchor.eyeW > anchor.eyeSep * 0.8, `${character} 眼皮宽度不足以盖住眼睛`)
    // 眼皮/睫毛颜色必须配了（肤色偏了会像贴补丁）
    assert.ok(/^#[0-9a-f]{6}$/i.test(anchor.lidColor), `${character}.lidColor 格式不对`)
    assert.ok(anchor.lashColor.length > 0, `${character}.lashColor 缺失`)
  }
})
