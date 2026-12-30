// loginItem.test.mjs — the Windows login-item reconciliation must never leave
// the OS state and the persisted setting disagreeing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyLoginAtLoginSetting, isLoginItemSupported } from '../src/main/loginItem.ts'

function recorder() {
  const calls = []
  return {
    calls,
    state: { setOpenAtLogin: (value) => calls.push(value) },
  }
}

test('成功：先设系统登录项，再持久化', async () => {
  const { calls, state } = recorder()
  const persisted = []
  await applyLoginAtLoginSetting(
    state,
    true,
    async () => false,
    async (value) => { persisted.push(value) }
  )
  assert.deepEqual(calls, [true])
  assert.deepEqual(persisted, [true])
})

test('持久化失败：系统登录项回滚到旧值并抛出可读错误', async () => {
  const { calls, state } = recorder()
  await assert.rejects(
    applyLoginAtLoginSetting(
      state,
      true,
      async () => false,
      async () => { throw new Error('disk full') }
    ),
    /保存失败：disk full/
  )
  assert.deepEqual(calls, [true, false])
})

test('回滚也失败：错误同时带上两个原因', async () => {
  let first = true
  const state = {
    setOpenAtLogin: () => {
      if (first) { first = false; return }
      throw new Error('registry locked')
    },
  }
  await assert.rejects(
    applyLoginAtLoginSetting(
      state,
      true,
      async () => false,
      async () => { throw new Error('disk full') }
    ),
    /回滚失败：disk full；registry locked/
  )
})

test('读取旧值失败：不触碰系统登录项', async () => {
  const { calls, state } = recorder()
  await assert.rejects(
    applyLoginAtLoginSetting(
      state,
      true,
      async () => { throw new Error('unreadable settings') },
      async () => {}
    ),
    /unreadable settings/
  )
  assert.deepEqual(calls, [])
})

test('平台判定：只有 win32 支持登录启动', () => {
  assert.equal(isLoginItemSupported('win32'), true)
  assert.equal(isLoginItemSupported('darwin'), false)
  assert.equal(isLoginItemSupported('linux'), false)
})
