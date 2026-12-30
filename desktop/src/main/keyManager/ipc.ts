// khy-canary: Khy-20261102-264-YT8Z1FMK
// ipc — Key/Endpoint Manager IPC handlers (DESIGN-ARCH-091 §6).
//
// Registered once from main/index.ts. All payloads honor the masking
// invariant: plaintext keys only ever leave via keys:reveal (rate-limited +
// audited). Agent activation (Mode B) writes the local relay token — never a
// real provider key (contract test ⑲).

import type { IpcMain } from 'electron'
import {
  listPool,
  addKey,
  updateKey,
  removeKey,
  toggleKey,
  revealKey,
  importMarkdown,
  resolveRepoRoot,
  loadCcDoc,
  addCard,
  updateCard,
  removeCard,
  listCustomProviders,
  removeCustomProvider,
  fetchModels,
  validateEndpoint,
  loadPresets,
  keyIdFor,
  listPoolEntriesPlain
} from './keyStore.ts'
import { listAudit, exportAudit, appendAudit } from './audit.ts'
import { applyProxyMode, applyDirectMode, agentMatrix, revertAgent, _auditBackendResolution } from './agentWriters.ts'
import { discoverAgents } from './agentDiscovery.ts'
import { ensureProxyRunning, proxyStatus, stopProxy } from './proxyStatus.ts'
import { upstreamStatus, startUpstream, stopUpstream, diagnoseUpstream, type UpstreamTarget } from './upstreamStatus.ts'
import { probeAll, type ProbeTarget } from './health.ts'
import { PROBE_TIMEOUT_MS } from './types.ts'
import {
  listManagedModels,
  addManagedModel,
  updateManagedModel,
  removeManagedModel,
  applyModelToApp,
  probeManagedModel,
  catalogForCard,
  type ModelsAddInput,
  type ModelsUpdateInput,
  type ModelsRemoveInput,
  type ModelsApplyInput,
  type ModelsProbeInput,
  type ModelsCatalogInput
} from './models.ts'
import { resolvePoolKeyForCard, routableModelName } from './keyStore.ts'
import { listClaudeCodeModels, applyClaudeCodeModel, applyClaudeCodeSlot, applyClaudeCodeDirect, addClaudeCodeEndpoint, detectEndpointProtocol, listEndpointModels, rememberEndpointModels, verifyClaudeCodeSlot, backupClaudeCodeSettings, restoreClaudeCodeSettings, setProviderKey, type CcTarget, type CcSlotApplyInput, type CcEndpointInput } from './claudeCodeModels.ts'

function ok<T>(data: T): { ok: true; data: T } {
  return { ok: true, data }
}

function err(error: string, extra?: Record<string, unknown>): { ok: false; error: string } & Record<string, unknown> {
  return { ok: false, error, ...extra }
}

export function registerKeyManagerIpc(ipc: IpcMain, repoRootOverride?: string): void {
  // audit the backend-resolution outcome once (fail-soft, never blocks startup)
  _auditBackendResolution().catch(() => {})
  const repoRoot = () => repoRootOverride || resolveRepoRoot()

  // ── keys (T1 池 CRUD + 导入 + reveal) ─────────────────────────────
  ipc.handle('keys:list', async () => ok(await listPool()))

  ipc.handle('keys:add', async (_e, input: { provider: string; label?: string; endpoint?: string; key?: string; priority?: number }) => {
    const r = await addKey(input || {})
    return r.ok ? ok({ keyId: r.keyId, provider: r.provider }) : err(r.error || 'add failed')
  })

  ipc.handle('keys:update', async (_e, provider: string, keyId: string, patch: Record<string, unknown>) => {
    const r = await updateKey(provider, keyId, (patch || {}) as never)
    return r.ok ? ok({ newKeyId: r.newKeyId, reattachedCards: r.reattachedCards || 0 }) : err(r.error || 'update failed')
  })

  ipc.handle('keys:remove', async (_e, provider: string, keyId: string) => {
    const r = await removeKey(provider, keyId)
    return r.ok ? ok({}) : err(r.error || 'remove failed', { blockedCards: r.blockedCards })
  })

  ipc.handle('keys:toggle', async (_e, provider: string, keyId: string, enabled: boolean) => {
    const r = await toggleKey(provider, keyId, enabled)
    return r.ok ? ok({}) : err(r.error || 'toggle failed')
  })

  ipc.handle('keys:reveal', async (_e, provider: string, keyId: string) => {
    const r = await revealKey(provider, keyId)
    return r.ok ? ok({ key: r.key }) : err(r.error || 'reveal failed')
  })

  // one-click import of docs/opencode-provider-keys.md (spec §9)
  ipc.handle('keys:import', async () => {
    const root = repoRoot()
    if (!root) return err('仓库根未解析：设置 env KHYOS_DESKTOP_REPO_ROOT 后重试')
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    let md = ''
    try {
      md = readFileSync(join(root, 'docs', 'opencode-provider-keys.md'), 'utf-8')
    } catch {
      return err('导入源不存在：docs/opencode-provider-keys.md（动作: 检查文档 目标: docs/）')
    }
    const r = await importMarkdown(md)
    return ok({ added: r.added, skipped: r.skipped })
  })

  // ── custom providers (元数据) ──────────────────────────────────────
  ipc.handle('providers:list', async () => ok(await listCustomProviders()))
  ipc.handle('providers:add', async (_e, p: Record<string, unknown>) => {
    // 走 registrar 而非 keyStore 直写：直写只落 custom_providers.json，
    // 跳过密钥入池与 env 路由合并——网关随后认不出这个池（apiAdapter 的
    // GATEWAY_API_POOL_SERVICE_MAP 里没有它）。registrar 是 CLI 与 HTTP admin
    // 共用的单一入口，行为一致。
    const registrar = require('../../../core/runtime/node/backend/src/services/customProviderRegistrar')
    const entry = await registrar.registerCustomProvider({
      displayName: String(p.displayName ?? p.name ?? ''),
      poolKey: String(p.poolKey ?? ''),
      endpoint: String(p.endpoint ?? ''),
      keyInput: String(p.keyInput ?? p.key ?? ''),
      defaultModel: String(p.defaultModel ?? ''),
      extraModels: Array.isArray(p.extraModels)
      ? p.extraModels
      : typeof p.extraModels === 'string'
        ? p.extraModels.split(',').map((s) => String(s).trim()).filter(Boolean)
        : undefined,
    })
    return ok({ provider: entry })
  })
  ipc.handle('providers:remove', async (_e, id: string) => ok(await removeCustomProvider(id)))

  // ── endpoints / models (T2 预设 + 任意模型探测) ──────────────────
  ipc.handle('endpoints:presets', async () => ok(await loadPresets()))
  ipc.handle('endpoints:validate', async (_e, input: { endpoint: string; protocol?: string; keyId?: string }) => {
    let key = ''
    if (input?.keyId) {
      const plain = await listPoolEntriesPlain()
      const entry = plain.find(
        (item) => !item.disabled && keyIdFor(item.provider, item.key) === input.keyId
      )
      if (!entry) return err('密钥不存在或已停用：请重新选择 Provider 密钥')
      key = entry.key
    }
    return ok(await validateEndpoint(input?.endpoint || '', input?.protocol || 'openai', key))
  })
  ipc.handle('models:fetch', async (_e, input: { endpoint: string; protocol?: string; key?: string }) => {
    const r = await fetchModels(input?.endpoint || '', input?.protocol || 'openai', input?.key || '')
    // 端点与密钥页拉到的模型写进缓存：Claude Code 模型选择器也能直接看到（同 endpoint）
    if (r.verified && r.models.length) await rememberEndpointModels(input?.endpoint || '', r.models)
    return ok(r)
  })

  // ── cards (无凭据设计) ────────────────────────────────────────────
  ipc.handle('cards:list', async () => {
    const doc = await loadCcDoc()
    return ok({ cards: doc.cards, active: doc.active, agentMode: doc.agentMode || {} })
  })

  ipc.handle('cards:add', async (_e, input: Record<string, unknown>) => {
    const r = await addCard(input as never)
    return r.ok ? ok({ cardId: r.cardId }) : err(r.error || 'card add failed')
  })

  ipc.handle('cards:update', async (_e, cardId: string, patch: Record<string, unknown>) => {
    const r = await updateCard(cardId, patch as never)
    return r.ok ? ok({}) : err(r.error || 'card update failed')
  })

  ipc.handle('cards:remove', async (_e, cardId: string) => {
    const r = await removeCard(cardId)
    return r.ok ? ok({}) : err(r.error || 'card remove failed')
  })

  // ── agents (T3 一键激活) ─────────────────────────────────────────
  ipc.handle('agents:matrix', async () => ok(await agentMatrix()))

  // 本机 Agent 安装检测（只读）：装了哪些、配置在哪、当前模型；支持写入的只有
  // agentWriters 里的三个，其余如实标 detected-only。
  ipc.handle('agents:discover', async () => {
    try {
      return ok(await discoverAgents())
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  ipc.handle('agents:apply', async (_e, input: { app: string; cardId: string; mode: 'proxy' | 'direct' }) => {
    const app = input?.app || ''
    const cardId = input?.cardId || ''
    const mode: 'proxy' | 'direct' = input?.mode === 'direct' ? 'direct' : 'proxy'
    const doc = await loadCcDoc()
    const card = doc.cards.find((c) => c.id === cardId)
    if (!card) return err('卡片不存在：cardId 已失效（动作: 刷新卡片列表 目标: 端点预设）')
    // proxy 模式给 Claude Code 写「可路由三名」api:<pool>:<model>（与
    // models:apply 同口径）：裸 id 进网关走 builtin-family，可能被 IDE 适配器
    // 级联截走。opencode / qodercli 不读 opts（opts 只被 claude-code 消费），
    // 老路径行为零变化。
    const routableModel =
      mode === 'proxy' && app === 'claude-code'
        ? routableModelName(await resolvePoolKeyForCard(card), card.defaultModel || card.models[0] || '')
        : ''
    const r =
      mode === 'proxy'
        ? await applyProxyMode(app, card, { routableModel })
        : await applyDirectMode(app, card)
    if (!r.ok) return err(r.error || 'apply failed')
    // mode bookkeeping (cc_switch.json agentMode) happens inside the writers
    await appendAudit({ op: 'apply', target: app, detail: `${mode} card=${card.id}` })
    return ok({ detail: r.detail, targetPath: r.targetPath, mode, cardId: card.id })
  })

  ipc.handle('agents:revert', async (_e, app: string) => {
    const r = await revertAgent(app)
    return r.ok ? ok({ detail: r.detail, targetPath: r.targetPath }) : err(r.error || 'revert failed')
  })

  // ── proxy (Mode B 基建状态) ──────────────────────────────────────
  ipc.handle('proxy:status', async () => ok(await proxyStatus()))
  ipc.handle('proxy:start', async () => {
    // 走 detached 优先的 ensureProxyRunning 而非进程内 startProxy：网关要服务
    // 桌面窗口之外的终端 Claude Code 会话，随 app 退出而死会让按钮「启动成功」
    // 变成假象（2026-12-08 网关收敛后按钮接入时改道）。
    const r = await ensureProxyRunning()
    return r.ok ? ok({ detail: r.detail }) : err(r.error || 'proxy start failed')
  })
  ipc.handle('proxy:stop', async () => {
    const r = await stopProxy()
    return r.ok ? ok({ detail: r.detail }) : err(r.error || 'proxy stop failed')
  })

  ipc.handle('upstream:status', async () => {
    try { return ok(await upstreamStatus()) } catch (e) { return err(e instanceof Error ? e.message : String(e)) }
  })
  ipc.handle('upstream:start', async (_e, input?: { target?: UpstreamTarget }) => {
    try { return ok(await startUpstream(input?.target || 'all')) } catch (e) { return err(e instanceof Error ? e.message : String(e)) }
  })
  ipc.handle('upstream:stop', async (_e, input?: { target?: UpstreamTarget }) => {
    try { return ok(await stopUpstream(input?.target || 'all')) } catch (e) { return err(e instanceof Error ? e.message : String(e)) }
  })
  ipc.handle('upstream:diagnose', async () => {
    try { return ok(await diagnoseUpstream()) } catch (e) { return err(e instanceof Error ? e.message : String(e)) }
  })

  // ── models（受管模型列表：Card.models[]/defaultModel 的派生视图）──
  // 通道名一律 models:<action> 全小写（desktopUiContract D6 正则）。
  // 严禁命名为 models:list —— 该名字已被 main/index.ts 的 host 转发（模型
  // 选择器数据）占用，重复注册在 Electron 44.2.0 会抛
  // 'Attempted to register a second handler'。
  ipc.handle('models:managed', async () => ok(await listManagedModels()))

  ipc.handle('models:add', async (_e, input: ModelsAddInput) => {
    const r = await addManagedModel(input || { cardId: '', model: '' })
    return r.ok ? ok({ model: r.model }) : err(r.error || 'model add failed')
  })

  ipc.handle('models:update', async (_e, input: ModelsUpdateInput) => {
    const r = await updateManagedModel(input || { cardId: '', from: '' })
    return r.ok ? ok({ model: r.model, ccWarning: r.ccWarning }) : err(r.error || 'model update failed')
  })

  ipc.handle('models:remove', async (_e, input: ModelsRemoveInput) => {
    const r = await removeManagedModel(input || { cardId: '', model: '' })
    return r.ok
      ? ok({ defaultModelCleared: r.defaultModelCleared, ccWarning: r.ccWarning })
      : err(r.error || 'model remove failed')
  })

  // 返回体只含 detail/targetPath/model/mode —— 不含任何明文 key（脱敏不变式）
  ipc.handle('models:apply', async (_e, input: ModelsApplyInput) => {
    const r = await applyModelToApp(input || { app: 'claude-code', cardId: '', model: '', mode: 'proxy' })
    return r.ok
      ? ok({ detail: r.detail, targetPath: r.targetPath, model: r.model, mode: r.mode })
      : err(r.error || 'model apply failed')
  })

  ipc.handle('models:probe', async (_e, input: ModelsProbeInput) => {
    const r = await probeManagedModel(input || { cardId: '', model: '' })
    return r.ok ? ok(r.data) : err(r.error || 'model probe failed')
  })

  ipc.handle('models:catalog', async (_e, input: ModelsCatalogInput) => {
    const r = await catalogForCard(input || { cardId: '' })
    return r.ok
      ? ok({ verified: r.verified, models: r.models, error: r.error })
      : err(r.error || 'model catalog failed')
  })

  // ── ccmodels（Claude Code 外部清单：Command Code 直接切换）────────
  // 与 models:* 的区别：清单来自外部 registry.json；默认端点直连 provider.json，
  // 多端点槽位经 khy 网关（卡片 = endpoint+key+protocol，OpenAI 线自动翻译）。
  ipc.handle('ccmodels:list', async () => {
    try {
      return ok(await listClaudeCodeModels())
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  ipc.handle('ccmodels:apply', async (_e, input: { model?: string; target?: CcTarget }) => {
    try {
      const r = await applyClaudeCodeModel(String(input?.model || ''), input?.target || 'all')
      await appendAudit({ op: 'ccmodel-apply', target: 'claude-code', detail: `${r.target}:${r.model}` })
      return ok({ detail: r.detail, targetPath: r.targetPath, model: r.model, target: r.target })
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  // 单槽位绑定「端点卡片 + 模型」：写可路由三名 + 网关 base URL（多端点模式）
  ipc.handle('ccmodels:applyslot', async (_e, input: CcSlotApplyInput) => {
    try {
      const r = await applyClaudeCodeSlot(input || { slot: 'main' })
      await appendAudit({ op: 'ccmodel-apply', target: 'claude-code', detail: `slot:${r.target}:${r.model}` })
      return ok({ detail: r.detail, targetPath: r.targetPath, model: r.model, target: r.target, routed: r.routed })
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  // 切回单端点直连（provider.json），槽位恢复裸模型名
  ipc.handle('ccmodels:direct', async () => {
    try {
      const r = await applyClaudeCodeDirect()
      await appendAudit({ op: 'ccmodel-apply', target: 'claude-code', detail: 'direct' })
      return ok({ detail: r.detail, targetPath: r.targetPath, model: r.model, target: r.target, routed: r.routed })
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  // 在模型设置页内联新建端点（endpoint + key + wire → 卡片 + 密钥池）
  ipc.handle('ccmodels:addendpoint', async (_e, input: CcEndpointInput) => {
    try {
      const r = await addClaudeCodeEndpoint(input || {})
      await appendAudit({ op: 'add', target: `card:${r.cardId}` })
      return ok(r)
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  // 识别端点支持哪条出口线（Anthropic / OpenAI Chat / OpenAI Responses）。
  // key 可由渲染层临时传入，或按 keyId 从池解析（明文只在主进程用）。
  ipc.handle('ccmodels:detectprotocol', async (_e, input: { baseUrl?: string; key?: string; keyId?: string; model?: string }) => {
    try {
      let key = String(input?.key || '').trim()
      if (!key && input?.keyId) {
        const plain = await listPoolEntriesPlain()
        const entry = plain.find((item) => !item.disabled && keyIdFor(item.provider, item.key) === input.keyId)
        if (entry) key = entry.key
      }
      const r = await detectEndpointProtocol(String(input?.baseUrl || ''), key, String(input?.model || ''))
      await appendAudit({ op: 'probe', target: String(input?.baseUrl || ''), detail: r.protocol || 'unknown' })
      return ok(r)
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  // 拉取某个端点（卡片 / provider.json 默认端点）同 key 下的模型列表（GET /models）
  ipc.handle('ccmodels:listmodels', async (_e, input: { cardId?: string; provider?: string }) => {
    try {
      const r = await listEndpointModels(input || {})
      await appendAudit({
        op: 'probe',
        target: r.cardId ? `card:${r.cardId}` : 'default-endpoint',
        detail: `${r.source}:${r.models.length}`
      })
      return ok(r)
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  // 保存后确认槽位可用：用已写入的模型名发 16-token 最小请求（路由槽位经网关）
  ipc.handle('ccmodels:verify', async (_e, input: { slot?: string }) => {
    try {
      const r = await verifyClaudeCodeSlot(String(input?.slot || ''))
      await appendAudit({
        op: 'probe',
        target: `slot:${input?.slot || ''}`,
        detail: r.ok ? 'ok' : String(r.status)
      })
      return ok(r)
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  // 备份当前 Claude Code 配置 / 从备份恢复（恢复前会先备份现状，可回滚）。
  // 返回的备份条目只含文件名/时间/模型/端点，永不含 key。
  ipc.handle('ccmodels:backup', async () => {
    try {
      const entry = await backupClaudeCodeSettings()
      await appendAudit({ op: 'ccmodel-backup', target: 'claude-code', detail: entry.file })
      return ok(entry)
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  ipc.handle('ccmodels:restore', async (_e, input: { file?: string }) => {
    try {
      const r = await restoreClaudeCodeSettings(String(input?.file || ''))
      await appendAudit({ op: 'ccmodel-restore', target: 'claude-code', detail: String(input?.file || '') })
      return ok(r)
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  // 换 key：写入外部 provider.json（不进仓库），返回掩码；审计只记动作不记值
  ipc.handle('ccmodels:setkey', async (_e, input: { key?: string }) => {
    try {
      const r = await setProviderKey(String(input?.key || ''))
      await appendAudit({ op: 'ccmodel-setkey', target: 'provider', detail: r.masked })
      return ok(r)
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })

  // ── health / audit (T4) ─────────────────────────────────────────
  ipc.handle('health:probe', async (_e, input?: { keyId?: string }) => {
    const plain = await listPoolEntriesPlain()
    let targets: ProbeTarget[] = plain.map((e) => ({
      keyId: keyIdFor(e.provider, e.key),
      provider: e.provider,
      endpoint: e.endpoint,
      key: e.key,
      protocol: 'openai'
    }))
    if (input?.keyId) targets = targets.filter((t) => t.keyId === input.keyId)
    const results = await probeAll(targets)
    // strip plaintext keys out of the IPC payload (masking invariant)
    const { maskKey, keyFingerprint } = await import('./keyStore.ts')
    return ok({
      results: results.map((r) => ({ ...r, detail: `${r.detail} [${r.keyId}]` })),
      fingerprints: Object.fromEntries(targets.map((t) => [t.keyId, keyFingerprint(t.key)])),
      masks: Object.fromEntries(targets.map((t) => [t.keyId, maskKey(t.key)])),
      timeoutMs: PROBE_TIMEOUT_MS
    })
  })

  ipc.handle('health:audit-list', async (_e, limit?: number) => ok(await listAudit(limit || 200)))
  ipc.handle('health:audit-export', async (_e, dest: string) => ok(await exportAudit(dest)))
}

