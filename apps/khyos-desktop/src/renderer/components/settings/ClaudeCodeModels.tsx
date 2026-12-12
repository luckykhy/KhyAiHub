// khy-canary: Khy-20261207-CC6-5T9KL3WA
// ClaudeCodeModels — 设置 → 「Claude Code 模型」。
//
// 与「模型设置 → 端点与密钥」（卡片/密钥池）分工：本页负责 Claude Code 的
// 槽位与模型清单；默认端点直连 provider.json，多端点槽位经 khy 网关按模型名
// 分流到各自的 endpoint+key（OpenAI 线自动翻译成 Anthropic 线）。
// 数据源是仓内 resources/model-catalog 的清单（可用 KHY_CC_MODELS_DIR 覆盖），
// 主进程按它写 Claude Code 的 settings.json。
//
// 页内三个分段：模型槽位（六个槽位共用一个编辑器，切换不丢草稿）、模型清单
// （每个模型行点「应用 ▾」选择槽位）、备份与恢复（每次应用自动备份，恢复前再
// 备份现状，可回滚）。状态摘要常驻页顶，细节默认折叠。
// 渲染层不接触任何明文 key：返回值已脱敏，apply 只传模型 id 与槽位。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { khyosApi, type CcBackupEntry, type CcModelEntry, type CcModelsListResult } from '../../keyManager/api'
import { SkeletonList } from '../ui/Skeleton'

/** 「应用 ▾」的槽位选项（value 与主进程 CcTarget 对齐） */
const APPLY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '全部槽位（主 + 四档）' },
  { value: 'main', label: '仅主模型' },
  { value: 'opus', label: '仅 Opus 档' },
  { value: 'sonnet', label: '仅 Sonnet 档' },
  { value: 'haiku', label: '仅 Haiku 档' },
  { value: 'fable', label: '仅 Fable 档' },
  { value: 'subagent', label: '仅子智能体' }
]

const SLOTS: Array<{ key: keyof CcModelsListResult['slots']; label: string; hint: string }> = [
  { key: 'main', label: '主模型', hint: 'ANTHROPIC_MODEL' },
  { key: 'opus', label: 'Opus 档', hint: 'ANTHROPIC_DEFAULT_OPUS_MODEL' },
  { key: 'sonnet', label: 'Sonnet 档', hint: 'ANTHROPIC_DEFAULT_SONNET_MODEL' },
  { key: 'haiku', label: 'Haiku 档', hint: 'ANTHROPIC_DEFAULT_HAIKU_MODEL' },
  { key: 'fable', label: 'Fable 档', hint: 'ANTHROPIC_DEFAULT_FABLE_MODEL' },
  { key: 'subagent', label: '子智能体', hint: 'CLAUDE_CODE_SUBAGENT_MODEL' }
]

type CcSection = 'slots' | 'catalog' | 'backup'

// 页内分段：槽位编辑 / 模型清单 / 备份，避免三类任务挤在同一条长页面里。
const SECTIONS: Array<{ id: CcSection; label: string }> = [
  { id: 'slots', label: '模型槽位' },
  { id: 'catalog', label: '模型清单' },
  { id: 'backup', label: '备份与恢复' }
]

// 三协议显示名（Claude Code 入站固定 Anthropic，目标协议决定网关出口线）
const WIRE_LABEL: Record<string, string> = {
  anthropic: 'Anthropic Messages',
  openai: 'OpenAI Chat',
  responses: 'OpenAI Responses',
  openai_responses: 'OpenAI Responses',
  gemini: 'Gemini'
}

function normalizeWireClient(raw: string): string {
  const p = String(raw || '').trim().toLowerCase()
  if (p === 'openai_responses' || p === 'openai-responses') return 'responses'
  if (p === 'openai_chat' || p === 'chat') return 'openai'
  return p
}

function wireLabel(raw: string): string {
  return WIRE_LABEL[normalizeWireClient(raw)] || '未识别'
}

function Badge({ children, tone = 'muted' }: { children: React.ReactNode; tone?: 'muted' | 'ok' | 'warn' }) {
  const cls =
    tone === 'ok'
      ? 'border-success/30 text-success-text bg-success/10'
      : tone === 'warn'
        ? 'border-warning/30 text-warning-text bg-warning/10'
        : 'border-card-border text-foreground-muted bg-input'
  return <span className={`text-[11px] px-1.5 py-0.5 rounded border ${cls}`}>{children}</span>
}

function Notice({ kind, children }: { kind: 'ok' | 'err' | 'info'; children: React.ReactNode }) {
  const cls =
    kind === 'ok'
      ? 'border-success/40 text-success-text bg-success/10'
      : kind === 'err'
        ? 'border-destructive/40 text-destructive bg-destructive/10'
        : 'border-card-border text-foreground/70 bg-input'
  return <div className={`text-xs rounded-lg border px-3 py-2 my-2 ${cls}`}>{children}</div>
}

function fmtTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function ClaudeCodeModels() {
  const api = khyosApi()
  const [data, setData] = useState<CcModelsListResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [noticeKind, setNoticeKind] = useState<'ok' | 'err' | 'info'>('info')
  const [query, setQuery] = useState('')
  const [onlyAvailable, setOnlyAvailable] = useState(true)
  const [applying, setApplying] = useState('')
  const [busy, setBusy] = useState('')
  const [editingKey, setEditingKey] = useState(false)
  const [keyDraft, setKeyDraft] = useState('')
  const [savingKey, setSavingKey] = useState(false)
  // 每个槽位的端点/模型/目标协议草稿（cardId '' = provider.json 默认端点；
  // protocol 'auto' = 跟随端点卡片）
  const [slotEndpoint, setSlotEndpoint] = useState<Record<string, string>>({})
  const [slotModel, setSlotModel] = useState<Record<string, string>>({})
  const [slotProtocol, setSlotProtocol] = useState<Record<string, string>>({})
  // 模型下拉：自定义输入开关 / 端点拉取到的模型（key = cardId，'' = 默认端点）/ 拉取中的槽位
  const [slotCustom, setSlotCustom] = useState<Record<string, boolean>>({})
  const [endpointModels, setEndpointModels] = useState<Record<string, string[]>>({})
  const [fetchingModels, setFetchingModels] = useState('')
  // 保存后的可用性确认（绿=可用 / 红=失败 + 原因）
  const [verifyState, setVerifyState] = useState<Record<string, { ok: boolean; detail: string }>>({})
  const [epOpen, setEpOpen] = useState(false)
  const [epName, setEpName] = useState('')
  const [epBaseUrl, setEpBaseUrl] = useState('')
  const [epProtocol, setEpProtocol] = useState('auto')
  const [epKey, setEpKey] = useState('')
  const [epModels, setEpModels] = useState('')
  const [detecting, setDetecting] = useState(false)
  // 页内分段与当前编辑的槽位；切换分段/槽位都不丢草稿（草稿按槽位 key 存）。
  const [section, setSection] = useState<CcSection>('slots')
  const [activeSlot, setActiveSlot] = useState<keyof CcModelsListResult['slots']>('main')

  const load = useCallback(() => {
    if (!api?.ccModelsList) {
      setLoading(false)
      setError('接口不可用：preload 未注入 ccModelsList，请重启应用（或更新 preload）')
      return
    }
    setLoading(true)
    api.ccModelsList()
      .then((r) => {
        if (!r?.ok || !r.data) {
          setError(r?.error || '读取模型清单失败')
          setData(null)
        } else {
          setData(r.data)
          setError('')
        }
      })
      .catch((e: unknown) => setError(`读取失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => setLoading(false))
  }, [api])

  useEffect(() => { load() }, [load])

  // 每次重读把槽位草稿对齐到实际路由；用户改的是「端点 + 模型」两栏，
  // 点该行「应用」才写盘。
  useEffect(() => {
    if (!data) return
    const ep: Record<string, string> = {}
    const mm: Record<string, string> = {}
    const pp: Record<string, string> = {}
    for (const s of SLOTS) {
      const r = data.routing.slots[s.key]
      ep[s.key] = r?.cardId || ''
      mm[s.key] = r?.model || ''
      pp[s.key] = r?.protocolExplicit ? r.protocol || 'auto' : 'auto'
    }
    setSlotEndpoint(ep)
    setSlotModel(mm)
    setSlotProtocol(pp)
    setSlotCustom({})
  }, [data])

  // 聚合列表里出现空分组时，自动向该订阅的端点拉一次 /models（结果进缓存，之后不重复）
  const autoFetched = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!data || !api?.ccModelsListEndpointModels) return
    for (const sub of data.subscriptions || []) {
      if (sub.models.length) continue
      if (autoFetched.current.has(sub.key)) continue
      autoFetched.current.add(sub.key)
      api
        .ccModelsListEndpointModels({
          cardId: sub.cardId || undefined,
          provider: sub.provider || undefined
        })
        .then((r) => {
          if (r?.ok && r.data?.models.length) {
            setEndpointModels((prev) => ({ ...prev, [sub.key]: r.data!.models }))
          }
        })
        .catch(() => {
          /* 端点没有 /models 时保持空分组，用户可手填 */
        })
    }
  }, [data, api])

  const clearVerify = useCallback((slotKey: string) => {
    setVerifyState((prev) => {
      if (!(slotKey in prev)) return prev
      const next = { ...prev }
      delete next[slotKey]
      return next
    })
  }, [])

  const applySlot = useCallback((slotKey: string) => {
    if (!api?.ccModelsApplySlot) return
    const model = (slotModel[slotKey] || '').trim()
    if (!model) {
      setNoticeKind('err')
      setNotice(`请先为「${SLOTS.find((s) => s.key === slotKey)?.label || slotKey}」选择模型`)
      return
    }
    const protocolDraft = slotProtocol[slotKey] || 'auto'
    const endpoint = slotEndpoint[slotKey] || ''
    const providerId = endpoint.startsWith('provider:') ? endpoint.slice('provider:'.length) : ''
    setBusy(`slot:${slotKey}`)
    setNotice('')
    api.ccModelsApplySlot({
      slot: slotKey,
      cardId: providerId ? '' : endpoint,
      provider: providerId || undefined,
      model,
      // 'auto' → 空串 = 清除显式目标协议，跟随端点
      protocol: protocolDraft === 'auto' ? '' : protocolDraft
    })
      .then((r) => {
        if (r?.ok) {
          setNoticeKind('ok')
          setNotice(r.data?.detail || `已保存 ${model}`)
          load()
          // 保存后确认「真的能用」：路由槽位经网关、直连槽位直接打端点
          if (!api.ccModelsVerifySlot) return
          return api
            .ccModelsVerifySlot({ slot: slotKey })
            .then((v) => {
              if (v?.ok && v.data) {
                setVerifyState((prev) => ({ ...prev, [slotKey]: { ok: v.data!.ok, detail: v.data!.detail } }))
                if (v.data.ok) {
                  setNoticeKind('ok')
                  setNotice(`${r.data?.detail || '已保存'}；确认可用：${v.data.detail}`)
                } else {
                  setNoticeKind('err')
                  setNotice(`已保存，但验证未通过：${v.data.detail}`)
                }
              }
            })
            .catch((e: unknown) => {
              setVerifyState((prev) => ({
                ...prev,
                [slotKey]: { ok: false, detail: e instanceof Error ? e.message : String(e) }
              }))
            })
        }
        setNoticeKind('err')
        setNotice(r?.error || '保存失败')
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`保存失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setBusy(''))
  }, [api, load, slotEndpoint, slotModel, slotProtocol])

  // 从该槽位绑定的端点拉取模型列表（GET /models，用同一 endpoint + key）
  const fetchEndpointModels = useCallback((slotKey: string) => {
    if (!api?.ccModelsListEndpointModels) return
    const endpoint = slotEndpoint[slotKey] || ''
    const providerId = endpoint.startsWith('provider:') ? endpoint.slice('provider:'.length) : ''
    setFetchingModels(slotKey)
    setNotice('')
    api
      .ccModelsListEndpointModels({ cardId: providerId ? undefined : endpoint || undefined, provider: providerId || undefined })
      .then((r) => {
        if (r?.ok && r.data) {
          setEndpointModels((prev) => ({ ...prev, [endpoint]: r.data!.models }))
          setSlotCustom((prev) => ({ ...prev, [slotKey]: false }))
          setNoticeKind(r.data.models.length ? 'ok' : 'err')
          setNotice(
            r.data.detail ||
              (r.data.models.length ? `已列出 ${r.data.models.length} 个模型` : '端点没有返回模型列表')
          )
        } else {
          setNoticeKind('err')
          setNotice(r?.error || '拉取模型列表失败')
        }
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`拉取模型列表失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setFetchingModels(''))
  }, [api, slotEndpoint])

  const startGateway = useCallback(() => {
    if (!api?.proxyStart) return
    setBusy('gateway')
    setNotice('')
    api.proxyStart()
      .then((r) => {
        if (r?.ok) {
          setNoticeKind('ok')
          setNotice(r.data?.detail || '本地网关已就绪')
          load()
        } else {
          setNoticeKind('err')
          setNotice(r?.error || '网关启动失败')
        }
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`网关启动失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setBusy(''))
  }, [api, load])

  const stopGateway = useCallback(() => {
    if (!api?.proxyStop) return
    setBusy('gateway-stop')
    setNotice('')
    api.proxyStop()
      .then((r) => {
        if (r?.ok) {
          setNoticeKind('ok')
          setNotice(r.data?.detail || '本地网关已停止')
          load()
        } else {
          setNoticeKind('err')
          setNotice(r?.error || '网关停止失败')
        }
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`网关停止失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setBusy(''))
  }, [api, load])

  const applyDirect = useCallback(() => {
    if (!api?.ccModelsDirect) return
    setBusy('direct')
    setNotice('')
    api.ccModelsDirect()
      .then((r) => {
        if (r?.ok) {
          setNoticeKind('ok')
          setNotice(r.data?.detail || '已切回直连')
          load()
        } else {
          setNoticeKind('err')
          setNotice(r?.error || '切回直连失败')
        }
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`切回直连失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setBusy(''))
  }, [api, load])

  const saveEndpoint = useCallback(() => {
    if (!api?.ccModelsAddEndpoint) return
    const name = epName.trim()
    const baseUrl = epBaseUrl.trim()
    if (!name || !baseUrl) {
      setNoticeKind('err')
      setNotice('端点名称与 Base URL 必填')
      return
    }
    setBusy('endpoint')
    setNotice('')
    api.ccModelsAddEndpoint({
      name,
      baseUrl,
      protocol: epProtocol,
      key: epKey.trim() || undefined,
      models: epModels
    })
      .then((r) => {
        if (r?.ok) {
          const wire = r.data?.protocol ? normalizeWireClient(r.data.protocol) : ''
          const wireNote = wire
            ? `；${r.data?.detected ? '自动识别' : '声明'}协议 ${wireLabel(wire)}（${
                wire === 'anthropic' ? '无需转换，可直接用' : '需要转换'
              }）`
            : ''
          setNoticeKind('ok')
          setNotice(`已新增端点 ${name}（key 已写入本机密钥池${wireNote}）`)
          setEpOpen(false)
          setEpName('')
          setEpBaseUrl('')
          setEpKey('')
          setEpModels('')
          load()
        } else {
          setNoticeKind('err')
          setNotice(r?.error || '新增端点失败')
        }
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`新增端点失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setBusy(''))
  }, [api, epBaseUrl, epKey, epModels, epName, epProtocol, load])

  // 识别端点支持哪条出口线（Anthropic / OpenAI Chat / OpenAI Responses）
  const detectProtocol = useCallback(() => {
    if (!api?.ccModelsDetectProtocol) return
    const baseUrl = epBaseUrl.trim()
    if (!baseUrl) {
      setNoticeKind('err')
      setNotice('请先填写 Base URL 再识别协议')
      return
    }
    setDetecting(true)
    setNotice('')
    // 带上该端点的第一个模型名探测：部分网关对未知模型回 404，会被误判成「路径不存在」
    const probeModel = epModels
      .split(/[\s,;，；]+/)
      .map((s) => s.trim())
      .filter(Boolean)[0]
    api
      .ccModelsDetectProtocol({
        baseUrl,
        key: epKey.trim() || undefined,
        model: probeModel || undefined
      })
      .then((r) => {
        if (r?.ok && r.data) {
          if (r.data.protocol) {
            setEpProtocol(r.data.protocol === 'responses' ? 'openai_responses' : r.data.protocol)
            setNoticeKind('ok')
            setNotice(r.data.detail || `已识别：${r.data.protocol}`)
          } else {
            setNoticeKind('err')
            setNotice(r.data.detail || '无法判定协议，请手动选择')
          }
        } else {
          setNoticeKind('err')
          setNotice(r?.error || '识别失败')
        }
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`识别失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setDetecting(false))
  }, [api, epBaseUrl, epKey, epModels])


  const apply = useCallback((modelId: string, target: string) => {
    if (!api?.ccModelsApply) return
    setApplying(modelId)
    setNotice('')
    api.ccModelsApply({ model: modelId, target })
      .then((r) => {
        if (r?.ok) {
          setNoticeKind('ok')
          setNotice(r.data?.detail || `已应用 ${modelId}`)
          load()
        } else {
          setNoticeKind('err')
          setNotice(r?.error || '应用失败')
        }
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`应用失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setApplying(''))
  }, [api, load])

  const backupNow = useCallback(() => {
    if (!api?.ccModelsBackup) return
    setBusy('backup')
    setNotice('')
    api.ccModelsBackup()
      .then((r) => {
        if (r?.ok) {
          setNoticeKind('ok')
          setNotice(`已备份当前配置：${r.data?.file || ''}`)
          load()
        } else {
          setNoticeKind('err')
          setNotice(r?.error || '备份失败')
        }
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`备份失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setBusy(''))
  }, [api, load])

  const restore = useCallback((b: CcBackupEntry) => {
    if (!api?.ccModelsRestore) return
    setBusy(b.file)
    setNotice('')
    api.ccModelsRestore({ file: b.file })
      .then((r) => {
        if (r?.ok) {
          setNoticeKind('ok')
          setNotice(r.data?.detail || `已恢复 ${b.file}`)
          load()
        } else {
          setNoticeKind('err')
          setNotice(r?.error || '恢复失败')
        }
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`恢复失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setBusy(''))
  }, [api, load])

  const saveKey = useCallback(() => {
    if (!api?.ccModelsSetKey) return
    const key = keyDraft.trim()
    if (key.length < 8) {
      setNoticeKind('err')
      setNotice('Key 太短：至少 8 个字符')
      return
    }
    setSavingKey(true)
    setNotice('')
    api.ccModelsSetKey({ key })
      .then((r) => {
        if (r?.ok) {
          setNoticeKind('ok')
          setNotice(`已更新 key：${r.data?.masked || ''}（已写入外部 provider.json）`)
          setEditingKey(false)
          setKeyDraft('')
          load()
        } else {
          setNoticeKind('err')
          setNotice(r?.error || '更新 key 失败')
        }
      })
      .catch((e: unknown) => {
        setNoticeKind('err')
        setNotice(`更新 key 失败：${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => setSavingKey(false))
  }, [api, keyDraft, load])

  const groups = useMemo(() => {
    if (!data) return [] as Array<{ name: string; models: CcModelEntry[] }>
    const q = query.trim().toLowerCase()
    const rows = data.models.filter((m) => {
      if (onlyAvailable && !m.available) return false
      if (!q) return true
      return m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q) || (m.description || '').toLowerCase().includes(q)
    })
    const map = new Map<string, CcModelEntry[]>()
    for (const m of rows) {
      const list = map.get(m.group) || []
      list.push(m)
      map.set(m.group, list)
    }
    return Array.from(map, ([name, models]) => ({ name, models }))
  }, [data, query, onlyAvailable])

  if (loading && !data) {
    return (
      <div role="status" aria-live="polite" aria-busy="true" className="py-2">
        <span className="sr-only">正在读取 Claude Code 模型清单</span>
        <SkeletonList rows={5} />
      </div>
    )
  }

  if (error) {
    return (
      <div className="space-y-3">
        <Notice kind="err">{error}</Notice>
        <button type="button" onClick={load} className="text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input">
          重试
        </button>
      </div>
    )
  }

  if (!data) return null

  const usable = data.models.filter((m) => m.available).length

  // 只渲染当前选中的槽位；六个槽位的端点/模型/协议草稿仍按 key 各自保留。
  const active = SLOTS.find((s) => s.key === activeSlot) || SLOTS[0]
  const route = data.routing.slots[active.key]
  const endpointDraft = slotEndpoint[active.key] || ''
  const providerId = endpointDraft.startsWith('provider:')
    ? endpointDraft.slice('provider:'.length)
    : ''
  const cardId = providerId ? '' : endpointDraft
  const card = cardId ? data.cards.find((c) => c.id === cardId) : undefined
  // 「聚合列表」：默认端点 + 卡片 + 密钥池 provider（如 OpenCode Zen 免费档）的模型
  // 全部放进同一个选择器；选中模型即自动绑定来源端点。
  const subs = (data.subscriptions || []).map((sub) => ({
    ...sub,
    models: Array.from(new Set([...sub.models, ...(endpointModels[sub.key] || [])]))
  }))
  const defaultSub = subs.find((sub) => sub.key === '')
  const draftModel = slotModel[active.key] || ''
  const customModel = slotCustom[active.key] === true
  const protoDraft = slotProtocol[active.key] || 'auto'
  const matchedSub = subs.find(
    (sub) => sub.key === endpointDraft && sub.models.includes(draftModel)
  )
  const enc = (subKey: string, m: string): string => `${subKey}\u0001${m}`
  // 有草稿就必须选中它（不在任何分组里时用下面「当前」选项兜底），否则会显示空占位
  const selectValue = customModel ? '__custom__' : draftModel ? enc(endpointDraft, draftModel) : ''
  const providerSelected = Boolean(providerId)
  // 草稿选的端点决定徽标：默认端点 = Anthropic 直连；卡片跟随自动识别到的出口线；
  // 池 provider 还没有卡片，应用时再自动识别。
  const effectiveProto =
    protoDraft === 'auto'
      ? normalizeWireClient(
          providerSelected
            ? ''
            : cardId
              ? card?.detectedProtocol || card?.protocol || route?.protocol || ''
              : 'anthropic'
        )
      : protoDraft
  const contextLabel =
    data.models.find((m) => m.id === (slotModel[active.key] || route?.model || ''))?.contextLabel || ''

  return (
    <div className="space-y-5">
      {/* 状态摘要：一行徽标 + 可展开的端点/密钥/写入目标。细节收起，不再挤占槽位区。 */}
      <div className="border border-card-border rounded-xl px-4 py-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-sm font-medium text-foreground">{data.providerName}</span>
          {data.accountPlan && <Badge tone="muted">套餐 {data.accountPlan}</Badge>}
          <Badge tone={data.shim.running ? 'ok' : 'warn'}>
            {data.shim.running ? '本地垫片运行中' : '本地垫片未运行'}
          </Badge>
          <Badge tone={data.routing.active ? 'ok' : 'muted'}>
            {data.routing.active ? '多端点（经 khy 网关）' : '单端点（直连）'}
          </Badge>
          <Badge tone={data.routing.gateway.running ? 'ok' : 'warn'}>
            {data.routing.gateway.running ? '网关运行中' : '网关未运行'}
          </Badge>
          <Badge tone="muted">
            清单{data.catalogSource === 'repo' ? '仓内' : data.catalogSource === 'external' ? '外部覆盖' : '旧布局'}
          </Badge>
          <Badge tone="muted">可用 {usable} / {data.models.length}</Badge>
          <span className="ml-auto flex items-center gap-2">
            <button type="button" onClick={load} className="text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input">
              刷新
            </button>
            {data.routing.active && (
              <button
                type="button"
                disabled={busy !== ''}
                onClick={applyDirect}
                className="text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input disabled:opacity-40"
              >
                {busy === 'direct' ? '切换中…' : '切回直连默认端点'}
              </button>
            )}
          </span>
        </div>
        <details className="mt-2 text-xs text-foreground-muted">
          <summary className="cursor-pointer select-none text-foreground/70">端点、密钥与写入目标</summary>
          <div className="mt-2 space-y-1.5">
            <div className="break-all">
              端点：{data.baseUrl || '（未配置：缺 provider.json）'}
              {data.upstream ? ` → 上游 ${data.upstream}` : ''}
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <span>密钥：</span>
              <span className="font-mono text-foreground">{data.keyMasked || '（未配置）'}</span>
              {!editingKey && (
                <button
                  type="button"
                  onClick={() => { setEditingKey(true); setKeyDraft('') }}
                  className="text-xs px-2 py-0.5 rounded border border-card-border hover:bg-input"
                >
                  更换
                </button>
              )}
            </div>
            {editingKey && (
              <div className="flex items-center gap-2 flex-wrap">
                <input
                  type="password"
                  value={keyDraft}
                  onChange={(e) => setKeyDraft(e.target.value)}
                  placeholder="粘贴新的 API Key（只写入外部 provider.json）"
                  className="flex-1 min-w-[240px] text-xs px-2 py-1.5 rounded-lg bg-input border border-card-border text-foreground placeholder:text-foreground-muted"
                />
                <button
                  type="button"
                  disabled={savingKey}
                  onClick={saveKey}
                  className="text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input disabled:opacity-40"
                >
                  {savingKey ? '保存中…' : '保存'}
                </button>
                <button
                  type="button"
                  disabled={savingKey}
                  onClick={() => { setEditingKey(false); setKeyDraft('') }}
                  className="text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input"
                >
                  取消
                </button>
              </div>
            )}
            <div className="break-all">写入目标：{data.settingsPath}</div>
            {data.zcode && (
              <div className="break-all">
                ZCode 订阅：
                {data.zcode.ok ? (
                  <>
                    {data.zcode.providers.filter((p) => p.hasKey && p.models.length).length} 家可选用（
                    {data.zcode.providers.length} 家已配置
                    {data.zcode.skipped.length > 0 ? `，${data.zcode.skipped.length} 家跳过` : ''}）
                    <span className="block text-foreground/60">
                      槽位里选中即建一张端点卡片，密钥取 ZCode 自己的；跳过：
                      {data.zcode.skipped.map((s) => `${s.id}（${s.reason}）`).join('、') || '无'}
                    </span>
                  </>
                ) : (
                  data.zcode.error || 'ZCode 配置读取失败'
                )}
              </div>
            )}
            <div className="break-all">
              槽位分流：
              {data.routing.active
                ? `经 khy 网关 ${data.routing.gateway.endpoint || '(端点未就绪)'} 按模型名分发；OpenAI 线自动翻译成 Anthropic 线`
                : '所有槽位直连 provider.json 的端点与密钥'}
              {data.routing.active && !data.routing.gateway.running ? '（网关未运行：点任一槽位「保存」会自动拉起）' : ''}
            </div>
            {!data.shim.running && (
              <div>
                垫片由 claude 启动器自动拉起：下次运行 <code className="text-foreground">claude</code> 时开始监听。
              </div>
            )}
          </div>
        </details>
      </div>

      {notice && <Notice kind={noticeKind}>{notice}</Notice>}

      {/* 分段：模型槽位 / 模型清单 / 备份与恢复。同页切换，不再纵向堆叠三块内容。 */}
      <div role="tablist" className="flex flex-wrap items-center gap-x-6 gap-y-1 border-b border-border">
        {SECTIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={section === item.id}
            onClick={() => setSection(item.id)}
            className={`px-1 pb-2.5 text-sm transition-colors border-b-2 -mb-px ${
              section === item.id
                ? 'text-foreground font-medium border-brand'
                : 'text-foreground-muted hover:text-foreground border-transparent'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {section === 'slots' && (
      <div className="border border-card-border rounded-xl p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="text-sm font-medium text-foreground">模型槽位</div>
          <div className="text-[11px] text-foreground-muted">
            一次编辑一个槽位，六个槽位的草稿各自保留；绿=无需转换可直接用，黄=需要转换
          </div>
        </div>
        {/* 网关端点常显行：状态摘要会随分段切换留在页顶，但用户看槽位时仍可能滚过，
            曾因看不到端点/端口而把请求打到错误端口（2026-12-08 401 事故）。端点
            一律取运行时真源，不在代码里写字面量端口。 */}
        <div className="flex items-center gap-2 flex-wrap text-xs">
          <span className="text-foreground-muted shrink-0">khy 网关端点：</span>
          {data.routing.gateway.endpoint ? (
            <>
              <span className="font-mono text-foreground break-all">{data.routing.gateway.endpoint}</span>
              <Badge tone={data.routing.gateway.running ? 'ok' : 'warn'}>
                {data.routing.gateway.running ? '运行中' : '未运行'}
              </Badge>
              {Boolean(data.routing.gateway.selfHeal?.count) && (
                <span title={data.routing.gateway.selfHeal?.last || undefined}>
                  <Badge tone="muted">自愈 {data.routing.gateway.selfHeal?.count}</Badge>
                </span>
              )}
              <span className="text-foreground-muted break-all">
                {data.routing.active
                  ? 'Claude Code 的 ANTHROPIC_BASE_URL 即此地址；各槽位模型名经它分发到端点卡片'
                  : 'Claude Code 的 ANTHROPIC_BASE_URL 即此地址（当前槽位直连，未走网关分流）'}
              </span>
            </>
          ) : (
            <span className="text-foreground-muted">未就绪 — 点任一槽位「保存」会自动拉起网关并写清端点</span>
          )}
          {!data.routing.gateway.running && (
            <button
              type="button"
              disabled={busy !== ''}
              onClick={startGateway}
              title="脱离式拉起 khy 网关：桌面窗口关闭后仍服务终端里的 Claude Code"
              className="text-xs px-2 py-0.5 rounded border border-card-border hover:bg-input disabled:opacity-40"
            >
              {busy === 'gateway' ? '启动中…' : '启动网关'}
            </button>
          )}
          {data.routing.gateway.running && (
            <button
              type="button"
              disabled={busy !== ''}
              onClick={stopGateway}
              title="停止脱离式网关（按运行时记录杀进程）；托盘菜单同样可开/关"
              className="text-xs px-2 py-0.5 rounded border border-card-border hover:bg-input disabled:opacity-40"
            >
              {busy === 'gateway-stop' ? '停止中…' : '停止网关'}
            </button>
          )}
        </div>
        {data.contextCap ? (
          <div className="text-xs text-foreground-muted break-all">
            上下文上限：<span className="font-mono text-foreground">{data.contextCap}</span> tokens —
            按已绑槽位模型自适应（应用槽位时自动更新；/model 临时切换不改变该值）
          </div>
        ) : null}

        {/* 槽位切换器：每个槽位露出当前模型，点选即编辑；不再六行表单一起铺开 */}
        <div className="flex gap-1 flex-wrap rounded-lg bg-input p-1">
          {SLOTS.map((s) => {
            const r = data.routing.slots[s.key]
            const isActive = activeSlot === s.key
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => setActiveSlot(s.key)}
                title={`${s.label} · ${s.hint}`}
                className={`min-w-0 rounded-md px-2.5 py-1.5 text-left transition-colors ${
                  isActive ? 'bg-card border border-card-border text-foreground' : 'text-foreground/70 hover:text-foreground'
                }`}
              >
                <div className="text-xs font-medium">{s.label}</div>
                <div className="text-[10px] font-mono truncate max-w-[9rem]">{r?.model || '未设置'}</div>
              </button>
            )
          })}
        </div>

        {/* 当前槽位编辑器 */}
        <div className="rounded-lg border border-card-border p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-xs font-medium text-foreground">
              {active.label}
              <span className="ml-2 font-mono text-[10px] text-foreground-muted">{active.hint}</span>
            </div>
            <div className="flex items-center gap-1.5">
              {verifyState[active.key] && (
                <span title={verifyState[active.key].detail}>
                  <Badge tone={verifyState[active.key].ok ? 'ok' : 'warn'}>
                    {verifyState[active.key].ok ? '✓ 可用' : '✗ 不可用'}
                  </Badge>
                </span>
              )}
              <button
                type="button"
                disabled={busy !== ''}
                onClick={() => applySlot(active.key)}
                title="保存该槽位的端点 + 模型 + 目标协议，并用最小请求确认可用"
                className="text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input disabled:opacity-40"
              >
                {busy === `slot:${active.key}` ? '保存中…' : '保存此槽位'}
              </button>
            </div>
          </div>
          <div className="grid items-center gap-2 sm:grid-cols-[72px_minmax(0,1fr)]">
            <span className="text-xs text-foreground-muted">端点</span>
            <select
              value={endpointDraft}
              disabled={busy !== ''}
              onChange={(e) => {
                clearVerify(active.key)
                setSlotEndpoint((prev) => ({ ...prev, [active.key]: e.target.value }))
              }}
              title="该槽位使用的端点（空 = provider.json 默认端点；provider = 密钥池订阅，应用时自动建卡）"
              className="w-full min-w-0 text-xs px-2 py-1.5 rounded-lg bg-input border border-card-border text-foreground truncate disabled:opacity-40"
            >
              <option value="">
                默认端点（provider.json{defaultSub?.free ? ' · 免费' : ''}）
              </option>
              {data.cards.map((c) => {
                const wire = normalizeWireClient(c.detectedProtocol || c.protocol)
                const sub = subs.find((x) => x.cardId === c.id)
                return (
                  <option key={c.id} value={c.id}>
                    {c.name} [{wire}]{c.detectedProtocol ? ' · 自动识别' : ''}
                    {sub?.free ? ' · 免费' : ''}
                    {wire === 'anthropic' ? ' · 可直接用' : ' · 需转换'}
                  </option>
                )
              })}
              {subs
                .filter((sub) => sub.provider)
                .map((sub) => (
                  <option key={sub.key} value={sub.key}>
                    {sub.label} · 自动识别{sub.free ? ' · 免费' : ''}
                  </option>
                ))}
            </select>
            <span className="text-xs text-foreground-muted">出口协议</span>
            <select
              value={protoDraft}
              disabled={busy !== ''}
              onChange={(e) => {
                clearVerify(active.key)
                setSlotProtocol((prev) => ({ ...prev, [active.key]: e.target.value }))
              }}
              title="目标协议：Claude Code 入站固定 Anthropic，由网关转换成这个出口线"
              className="w-full min-w-0 text-xs px-2 py-1.5 rounded-lg bg-input border border-card-border text-foreground disabled:opacity-40"
            >
              <option value="auto">目标协议：自动</option>
              <option value="anthropic">Anthropic 直通</option>
              <option value="openai">OpenAI Chat（需转换）</option>
              <option value="responses">OpenAI Responses（需转换）</option>
            </select>
            <span className="text-xs text-foreground-muted">模型</span>
            <div className="flex items-center gap-2 min-w-0">
              <select
                value={selectValue}
                disabled={busy !== ''}
                onChange={(e) => {
                  const value = e.target.value
                  clearVerify(active.key)
                  if (value === '__custom__') {
                    setSlotCustom((prev) => ({ ...prev, [active.key]: true }))
                    return
                  }
                  setSlotCustom((prev) => ({ ...prev, [active.key]: false }))
                  const sep = value.indexOf('\u0001')
                  if (sep < 0) {
                    setSlotModel((prev) => ({ ...prev, [active.key]: '' }))
                    return
                  }
                  const subKey = value.slice(0, sep)
                  const model = value.slice(sep + 1)
                  setSlotEndpoint((prev) => ({ ...prev, [active.key]: subKey }))
                  setSlotModel((prev) => ({ ...prev, [active.key]: model }))
                }}
                title="所有订阅（默认端点 / 卡片 / 密钥池 provider）的模型聚合在一个列表里；选中即自动绑定来源端点"
                className="flex-1 min-w-0 text-xs px-2 py-1.5 rounded-lg bg-input border border-card-border text-foreground font-mono truncate disabled:opacity-40"
              >
                <option value="">选择模型（聚合所有订阅）</option>
                {draftModel && !matchedSub && (
                  <option value={enc(endpointDraft, draftModel)}>{draftModel}（当前）</option>
                )}
                {subs.map((sub) => {
                  const wire = normalizeWireClient(sub.protocol)
                  const wireText = wire
                    ? wire === 'anthropic'
                      ? 'Anthropic 直通'
                      : `上游 ${wireLabel(wire)}（需转换）`
                    : '自动识别'
                  return (
                    <optgroup
                      key={sub.key || 'default'}
                      label={`${sub.label}${sub.free ? ' · 免费' : ''} · ${wireText}（${sub.models.length}）`}
                    >
                      {sub.models.map((m) => (
                        <option key={enc(sub.key, m)} value={enc(sub.key, m)}>
                          {m}
                          {sub.free ? '（免费）' : ''}
                        </option>
                      ))}
                    </optgroup>
                  )
                })}
                <option value="__custom__">自定义模型 id…</option>
              </select>
              {customModel && (
                <input
                  value={slotModel[active.key] || ''}
                  disabled={busy !== ''}
                  onChange={(e) => {
                    clearVerify(active.key)
                    setSlotModel((prev) => ({ ...prev, [active.key]: e.target.value }))
                  }}
                  placeholder="模型 id"
                  className="w-40 shrink-0 text-xs px-2 py-1.5 rounded-lg bg-input border border-card-border text-foreground font-mono truncate disabled:opacity-40"
                />
              )}
              <button
                type="button"
                disabled={busy !== '' || fetchingModels !== ''}
                onClick={() => fetchEndpointModels(active.key)}
                title="从该端点拉取模型列表（GET /models，用同一 endpoint + key）"
                className="shrink-0 text-xs px-2 py-1.5 rounded-lg border border-card-border hover:bg-input disabled:opacity-40"
              >
                {fetchingModels === active.key ? '拉取中…' : '拉取'}
              </button>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap text-[11px] text-foreground-muted">
            {contextLabel && (
              <span
                title={`${slotModel[active.key] || route?.model || ''} 的上下文窗口（来自模型清单）；应用槽位时按已绑槽位最小值自动更新上下文上限`}
              >
                上下文 {contextLabel}
              </span>
            )}
            {route?.routed ? (
              <span className="flex items-center gap-1">
                {providerSelected ? (
                  <Badge tone="muted">应用时自动识别协议</Badge>
                ) : effectiveProto === 'anthropic' ? (
                  <Badge tone="ok">可直接用</Badge>
                ) : (
                  <span title="Claude Code 入站固定 Anthropic；该端点上游是 OpenAI 线，网关自动做 Anthropic → OpenAI 转换">
                    <Badge tone="warn">Anthropic → {wireLabel(effectiveProto)}</Badge>
                  </span>
                )}
                {!providerSelected &&
                route.protocol &&
                card?.detectedProtocol &&
                normalizeWireClient(route.protocol) === normalizeWireClient(card.detectedProtocol) ? (
                  <Badge tone="muted">自动识别</Badge>
                ) : route.protocolExplicit ? (
                  <Badge tone="muted">已指定</Badge>
                ) : null}
              </span>
            ) : null}
          </div>
          {verifyState[active.key] && !verifyState[active.key].ok && (
            <div className="text-[10px] text-destructive break-all">
              验证失败：{verifyState[active.key].detail}
            </div>
          )}
        </div>
        <details className="text-[11px] text-foreground-muted">
          <summary className="cursor-pointer select-none">槽位与协议说明</summary>
          <div className="mt-1.5 leading-5">
          Claude Code 入站固定 Anthropic，使用者需要的协议永远不变；目标协议默认<b>自动</b>：应用槽位时探测该端点
          实际说的是哪条出口线（Anthropic / OpenAI Chat / OpenAI Responses，结果缓存 12 小时），随后自动映射——
          识别为 Anthropic 时<b>无需协议转换，可直接使用</b>；识别为 OpenAI Chat / Responses 时自动做
          Anthropic → 目标 → Anthropic 的双向转换（含流式与工具调用）。<b>目标协议是「端点」的属性，不是模型名里的厂商</b>：
          例如 <code className="text-foreground">minimax/…</code> 挂在 Command Code 聚合端点上时仍走该端点的
          Anthropic 线（直通）；只有把槽位绑到 MiniMax 自己的 OpenAI 线端点卡片，才会显示「需转换 → OpenAI Chat」并由
          网关转换。模型列是一个<b>聚合列表</b>：默认端点、
          各端点卡片、以及密钥池里的订阅（如 OpenCode Zen 免费档）的模型都在里面，按来源分组、免费档标「免费」；
          选中模型即自动绑定来源端点（池 provider 首次应用会自动建卡）。每行「拉取模型」用同一 endpoint + key 请求
          <code className="text-foreground">GET /models</code> 刷新该来源的列表；没有返回时仍可「自定义模型 id…」手填。
          如果所有槽位都用同一个 Anthropic 端点，也可以「切回直连默认端点」完全绕过网关。已打开的会话需新开会话生效。
          </div>
        </details>
        <div className="mt-3 border-t border-card-border pt-3">
          {!epOpen ? (
            <button
              type="button"
              onClick={() => setEpOpen(true)}
              className="text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input"
            >
              新增端点（endpoint + key + 协议）
            </button>
          ) : (
            <div className="space-y-2">
              <div className="flex gap-2 flex-wrap items-center">
                <input
                  value={epName}
                  onChange={(e) => setEpName(e.target.value)}
                  placeholder="名称（如 Tierflow）"
                  className="w-40 text-xs px-2 py-1.5 rounded-lg bg-input border border-card-border text-foreground placeholder:text-foreground-muted"
                />
                <input
                  value={epBaseUrl}
                  onChange={(e) => setEpBaseUrl(e.target.value)}
                  placeholder="Base URL（如 https://tierflow.cn）"
                  className="flex-1 min-w-[220px] text-xs px-2 py-1.5 rounded-lg bg-input border border-card-border text-foreground placeholder:text-foreground-muted"
                />
                <select
                  value={epProtocol}
                  onChange={(e) => setEpProtocol(e.target.value)}
                  className="text-xs px-2 py-1.5 rounded-lg bg-input border border-card-border text-foreground"
                >
                  <option value="auto">自动识别出口线（推荐）</option>
                  <option value="anthropic">anthropic 线（无需转换）</option>
                  <option value="openai">openai 线（需要转换）</option>
                  <option value="openai_responses">responses 线（需要转换）</option>
                  <option value="gemini">gemini 线（需要转换）</option>
                </select>
                <button
                  type="button"
                  disabled={detecting || !epBaseUrl.trim()}
                  onClick={detectProtocol}
                  title="探测该端点支持 Anthropic / OpenAI Chat / OpenAI Responses 哪条出口线"
                  className="shrink-0 text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input disabled:opacity-40"
                >
                  {detecting ? '识别中…' : '识别协议'}
                </button>
                <input
                  type="password"
                  value={epKey}
                  onChange={(e) => setEpKey(e.target.value)}
                  placeholder="API Key（只写入本机密钥池）"
                  className="flex-1 min-w-[200px] text-xs px-2 py-1.5 rounded-lg bg-input border border-card-border text-foreground placeholder:text-foreground-muted"
                />
              </div>
              <div className="flex gap-2 flex-wrap items-center">
                <input
                  value={epModels}
                  onChange={(e) => setEpModels(e.target.value)}
                  placeholder="模型 id，逗号分隔（可留空后手工填写）"
                  className="flex-1 min-w-[220px] text-xs px-2 py-1.5 rounded-lg bg-input border border-card-border text-foreground placeholder:text-foreground-muted"
                />
                <button
                  type="button"
                  disabled={busy === 'endpoint'}
                  onClick={saveEndpoint}
                  className="text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input disabled:opacity-40"
                >
                  {busy === 'endpoint' ? '保存中…' : '保存端点'}
                </button>
                <button
                  type="button"
                  onClick={() => setEpOpen(false)}
                  className="text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input"
                >
                  取消
                </button>
              </div>
              <div className="text-[11px] text-foreground-muted">
                协议决定网关出口线：anthropic 直发 /v1/messages；openai 走 /chat/completions；responses 走
                /v1/responses。默认「自动识别」：保存后会用你填的第一个模型向三条候选路径各发 1 个 1-token
                探测请求，识别成功即写入卡片并按结果自动映射转换；识别不出时回退为 anthropic，可再点「识别协议」重试
                或手动选择。
              </div>
            </div>
          )}
        </div>
      </div>
      )}

      {section === 'backup' && (
      <div className="border border-card-border rounded-xl p-4">
        <div className="flex items-center justify-between gap-2 mb-3">
          <div>
            <div className="text-sm font-medium text-foreground">本机备份</div>
            <div className="text-[11px] text-foreground-muted mt-0.5">
              每次应用前自动备份；恢复前也会先备份现状，所以恢复可回退。备份含密钥，只存在本机 backups/ 目录。
            </div>
          </div>
          <button
            type="button"
            disabled={busy !== ''}
            onClick={backupNow}
            className="shrink-0 text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input disabled:opacity-40"
          >
            {busy === 'backup' ? '备份中…' : '备份当前'}
          </button>
        </div>
        {data.backups.length === 0 ? (
          <div className="text-xs text-foreground-muted py-2">还没有备份。点「备份当前」或应用一次模型就会生成。</div>
        ) : (
          <div className="max-h-56 overflow-y-auto divide-y divide-card-border">
            {data.backups.map((b) => (
              <div key={b.file} className="flex items-center gap-3 py-2">
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-foreground truncate">{fmtTime(b.ts)}</div>
                  <div className="text-[11px] text-foreground-muted font-mono truncate">
                    {b.model || '(未设置模型)'}{b.baseUrl ? ` · ${b.baseUrl}` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy !== ''}
                  onClick={() => restore(b)}
                  className="shrink-0 text-xs px-3 py-1.5 rounded-lg border border-card-border hover:bg-input disabled:opacity-40"
                >
                  {busy === b.file ? '恢复中…' : '恢复'}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      )}

      {section === 'catalog' && (
      <>
      {/* 搜索 */}
      <div className="flex items-center gap-3 flex-wrap">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索模型名称或 ID"
          className="flex-1 min-w-[200px] text-sm px-3 py-2 rounded-lg bg-input border border-card-border text-foreground placeholder:text-foreground-muted"
        />
        <label className="flex items-center gap-2 text-xs text-foreground-muted select-none">
          <input type="checkbox" checked={onlyAvailable} onChange={(e) => setOnlyAvailable(e.target.checked)} />
          只看本账号可用
        </label>
      </div>
      <div className="text-[11px] text-foreground-muted -mt-2">
        每个模型行右侧的「应用 ▾」直接选写到哪个槽位；行内徽标表示该模型当前被哪些槽位使用。
      </div>

      {/* 分组的模型列表 */}
      {groups.length === 0 && <div className="text-sm text-foreground-muted py-6">没有匹配的模型。</div>}
      <div className="space-y-5">
        {groups.map((g) => (
          <div key={g.name}>
            <div className="text-xs font-medium text-foreground-muted mb-2">{g.name}</div>
            <div className="border border-card-border rounded-xl divide-y divide-card-border overflow-hidden">
              {g.models.map((m) => {
                const usedBy = SLOTS.filter((s) => data.slots[s.key] === m.id).map((s) => s.label)
                const busyThis = applying === m.id
                return (
                  <div key={m.id} className="flex items-center gap-3 px-3 py-2.5">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm text-foreground truncate">{m.name}</span>
                        {usedBy.map((label) => (
                          <Badge key={label} tone="ok">{label}</Badge>
                        ))}
                        {!m.available && <Badge tone="warn">套餐不可用</Badge>}
                        {m.vision && <Badge tone="muted">视觉</Badge>}
                      </div>
                      <div className="text-[11px] text-foreground-muted font-mono truncate">{m.id}</div>
                    </div>
                    <div className="hidden sm:flex items-center gap-1.5 shrink-0">
                      <Badge tone="muted">{m.contextLabel}</Badge>
                      <Badge tone="muted">{m.price}/1M</Badge>
                      <Badge tone="muted">{m.minPlanLabel}</Badge>
                    </div>
                    <select
                      disabled={applying !== ''}
                      value=""
                      title="选择应用到的槽位"
                      onChange={(e) => {
                        const t = e.target.value
                        if (t) apply(m.id, t)
                      }}
                      className="shrink-0 text-xs px-2 py-1.5 rounded-lg border border-card-border bg-input text-foreground disabled:opacity-40"
                    >
                      <option value="" disabled>
                        {busyThis ? '应用中…' : '应用 ▾'}
                      </option>
                      {APPLY_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="text-[11px] text-foreground-muted">
        应用会同时写入 <code className="text-foreground">modelPicker</code>（/model 菜单里的整份清单）。已打开的
        Claude Code 会话需新开会话生效。
      </div>
      </>
      )}
    </div>
  )
}
