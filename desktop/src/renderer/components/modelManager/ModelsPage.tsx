// khy-canary: Khy-20261119-501-Q7XB4M2K
// ModelsPage — 模型管理（受管模型列表，hash 路由 #/model-manager，独立窗口同 hash）。
//
// 与 KeyManagerPage 的分工：那边维护「端点卡片 + 密钥 + 协议」（Card 是容器，
// T2 端点预设 / T1 Provider 与密钥），本页把 Card.models[] 与 Card.defaultModel
// 收成一张「受管模型列表」——逐条增、删、改、设默认、测连通，并一键
// 「应用到 Claude Code」。
//
// 数据不新建存储：受管条目是 cc_switch.json 卡片的派生视图（main 侧
// listManagedModels 每次现算），增删改全部落回 Card.models[]/defaultModel
// （既有 updateCard 白名单），应用走既有 agentWriters.applyProxyMode /
// applyDirectMode，代理态走既有 proxyStatus。本页只经 keyManager/api.ts 的
// KhyOsApi 消费，渲染层不碰明文 key（models:catalog 由 main 按 cardId 解析）。
//
// 七个数据通道（models:managed / add / update / remove / apply / probe /
// catalog）由 main/keyManager/ipc.ts 注册、preload 以字面量 invoke 暴露；
// 窗口通道 models:openWindow 由 main/index.ts 注册。均不在本文件声明，
// 按 pinnedContract 的名字消费，不自建第二套。

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  khyosApi,
  type Card,
  type ManagedModel,
  type ManagedModelsResult,
  type ModelsCatalogResult,
  type ModelsProbeResult,
  type ProxyState
} from '../../keyManager/api'
import { Icon } from '../ui/Icon'
import { SkeletonList } from '../ui/Skeleton'
import { APP_BRAND_NAME } from '../../../shared/brand'

// A 2xx response only counts as usable when it contains non-empty generated text.
// 纯内存态（不落盘）：刷新页面即重新探测，不假装「历史上通过」。
const PROBE_LABEL: Record<ModelsProbeResult['status'], string> = {
  ok: '已生成文本',
  auth: '鉴权失败',
  rate: '限流',
  upstream: '上游错误',
  timeout: '超时',
  empty: '响应无文本'
}

const PROBE_CLS: Record<ModelsProbeResult['status'], string> = {
  ok: 'border-success/30 text-success-text bg-success/10',
  auth: 'border-destructive/30 text-destructive bg-destructive/10',
  rate: 'border-warning/30 text-warning-text bg-warning/10',
  upstream: 'border-warning/30 text-warning-text bg-warning/10',
  timeout: 'border-card-border text-foreground-muted bg-input',
  empty: 'border-warning/30 text-warning-text bg-warning/10'
}

// 非 anthropic 线卡片禁「应用（直连）」时附的文案：与 agentWriters.ts
// preflight(claude-code, direct) 的 warning 同一句（OpenAI 线必须经 khy
// 代理转 anthropic 线，直连过去 Claude Code 读不懂）。
const DIRECT_BLOCKED_HINT =
  '卡片为 OpenAI 线，Claude Code 需经 khy 代理转 anthropic 线（建议 Mode B 聚合模式）：「应用（直连）」已禁用，请用「应用到 Claude Code」'

// Claude Code 的期望管理：启动时读 settings.json，本页不做热切换。
const CC_RESTART_HINT = '重启 Claude Code 或新开会话生效'

type CcState = ManagedModelsResult['cc']

interface CatalogState extends ModelsCatalogResult {
  cardId: string
}

interface EditState {
  cardId: string
  from: string
  to: string
  makeDefault: boolean
}

// ── shared bits ──────────────────────────────────────────────────────────────

function Notice({ kind, children }: { kind: 'ok' | 'err' | 'info'; children: React.ReactNode }) {
  const cls =
    kind === 'ok'
      ? 'border-success/40 text-success-text bg-success/10'
      : kind === 'err'
        ? 'border-destructive/40 text-destructive bg-destructive/10'
        : 'border-card-border text-foreground/70 bg-input'
  return <div className={`text-xs rounded-lg border px-3 py-2 my-2 ${cls}`}>{children}</div>
}

// 统一小徽标：默认 / CC 当前 / 协议 / 探针状态共用一套形态。
function Badge({ children, className }: { children: React.ReactNode; className: string }) {
  return <span className={`text-xs px-1.5 py-0.5 rounded border ${className}`}>{children}</span>
}

// 行内「更多」菜单 ─────────────────────────────────────────────────────────────
// 受管模型每行原先平铺 5 个按钮（应用 / 应用（直连）/ 测连通 / 编辑 / 删除），
// 218 条时每行被撑成两排按钮、高 100px+，真正的信息（模型名、可路由名、默认 /
// CC 状态）反倒被挤成一行小字。现在主操作「应用」留在行上，其余收进 ⋯。
interface MenuItem {
  label: string
  onSelect: () => void
  disabled?: boolean
  /** 禁用原因：既做 tooltip，也避免用户点了没反应还不知道为什么 */
  hint?: string
  danger?: boolean
}

function RowMenu({ items }: { items: MenuItem[] }) {
  const [open, setOpen] = useState(false)
  // 菜单在可滚动列表内部向下弹出时会被容器裁掉（底部几行尤其明显）。
  // 打开前按按钮到视口底部的距离决定朝上还是朝下，并给菜单自身加高度上限。
  const [dropUp, setDropUp] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const toggle = () => {
    const next = !open
    if (next && btnRef.current) {
      setDropUp(window.innerHeight - btnRef.current.getBoundingClientRect().bottom < 280)
    }
    setOpen(next)
  }
  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  return (
    <div ref={ref} className="relative flex-shrink-0">
      <button
        ref={btnRef}
        type="button"
        onClick={toggle}
        aria-haspopup="menu"
        aria-expanded={open}
        title="更多操作"
        className="inline-flex items-center justify-center w-7 h-7 rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover"
      >
        <Icon name="more-horizontal" size={14} />
      </button>
      {open && (
        <div
          role="menu"
          className={`absolute right-0 w-56 max-h-64 overflow-auto bg-popover border border-popover-border rounded-lg shadow-xl py-1 z-30 ${
            dropUp ? 'bottom-full mb-1' : 'top-full mt-1'
          }`}
        >
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              disabled={it.disabled}
              title={it.disabled ? it.hint : undefined}
              onClick={() => {
                setOpen(false)
                it.onSelect()
              }}
              className={`w-full text-left px-3 py-1.5 text-xs transition-colors ${
                it.disabled
                  ? 'text-foreground-muted cursor-not-allowed'
                  : it.danger
                    ? 'text-destructive hover:bg-destructive/10'
                    : 'text-popover-foreground hover:bg-surface-hover'
              }`}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function ModelsPage({ standalone = false }: { standalone?: boolean }) {
  const api = khyosApi()
  if (!api) {
    return (
      <div className="h-full flex items-center justify-center text-sm text-foreground-muted bg-panel">
        模型管理模块不可用：preload 未就绪，请重启 {APP_BRAND_NAME} 桌面端
      </div>
    )
  }
  return <ModelsPane api={api} standalone={standalone} />
}

function ModelsPane({
  api,
  standalone = false
}: {
  api: NonNullable<ReturnType<typeof khyosApi>>
  standalone?: boolean
}) {
  const [tick, setTick] = useState(0)
  const bump = useCallback(() => setTick((t) => t + 1), [])
  const [loading, setLoading] = useState(true)
  // 块3 主数据：受管模型列表（models:managed 是唯一数据源）
  const [models, setModels] = useState<ManagedModel[]>([])
  const [cc, setCc] = useState<CcState | null>(null)
  // 块4 卡片下拉：cards:list 一次拿到卡片（含 protocol / models / defaultModel）
  const [cards, setCards] = useState<Card[]>([])
  // 块1 网关态：proxyStatus()（带 /health 探活），与 probe 的代理态判定同源
  const [proxy, setProxy] = useState<ProxyState | null>(null)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [busy, setBusy] = useState('')
  // 块3 行内探针状态（内存态，不落盘）
  const [probes, setProbes] = useState<Record<string, ModelsProbeResult>>({})
  // 块4 新增表单
  const [addCardId, setAddCardId] = useState('')
  const [addModel, setAddModel] = useState('')
  const [addDefault, setAddDefault] = useState(false)
  const [catalog, setCatalog] = useState<CatalogState | null>(null)
  const [picked, setPicked] = useState<Set<string>>(() => new Set<string>())
  // 块5 行内编辑 / 替换
  const [edit, setEdit] = useState<EditState | null>(null)

  // ── 两栏（2026-12-10）─────────────────────────────────────────────────────
  // 218 条受管模型平铺成一列卡片时，每行要占 100~140px（5 个按钮 + 4 行副文本 +
  // 一行重复警告），一屏只能看 4 条，且「换一家卡片」只能靠滚。改成左栏端点卡片、
  // 右栏该卡片模型的形态后，密度与 ZCode 的模型设置一致：左栏一眼看全有多少家、
  // 每家几条，右栏只关心当前这家。
  const [selCard, setSelCard] = useState('')
  const [cardQuery, setCardQuery] = useState('')
  const [modelQuery, setModelQuery] = useState('')
  const [showAdd, setShowAdd] = useState(false)

  // 一次拉齐三块数据：受管列表 + 卡片下拉 + 网关态。tick 变化（任何写操作后）
  // 整体重读，不维护第二份缓存。
  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const mr = await api.modelsManaged()
        if (mr.ok && mr.data && !cancelled) {
          setModels(mr.data.models)
          setCc(mr.data.cc)
        }
        const cr = await api.cardsList()
        if (cr.ok && cr.data && !cancelled) setCards(cr.data.cards)
        const ps = await api.proxyStatus()
        if (ps.ok && ps.data && !cancelled) setProxy(ps.data)
      } catch (e) {
        if (!cancelled) {
          setMsg({
            kind: 'err',
            text: `加载失败：${e instanceof Error ? e.message : String(e)}（请确认主进程已注册 models:* 通道并重启桌面端）`
          })
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])

  const errText = (e: unknown, what: string) =>
    `${what}失败：${e instanceof Error ? e.message : String(e)}`

  // 「去端点与密钥管理」的唯一出口。主窗整屏分支跳 hash（有返回）；独立无框窗
  // （standalone）改成**再开一个独立管理窗** —— 在 frame:false 的管理窗里跳
  // #/key-manager 会把本页换成 KeyManagerPage，而它的 ✕ 是 api.closeWindow()，
  // 关掉的是本窗自己，用户得到「密钥窗 + 模型窗消失」的错位结果。
  // 顶栏按钮与块4 零卡片态的「去创建 →」共用这一个函数，不留第二条路。
  const goKeyManager = () => {
    if (standalone) {
      void api.openKeyManagerWindow?.()
      return
    }
    window.location.hash = '#/key-manager'
  }

  // ── 块1：一键启动本地网关 ──────────────────────────────────────────────────
  async function doStartProxy() {
    setBusy('proxy-start')
    setMsg(null)
    try {
      const r = await api.proxyStart()
      if (!r.ok) {
        setMsg({ kind: 'err', text: r.error || '启动失败：backend 服务不可用，请改用 khy CLI 启动网关' })
        return
      }
      setMsg({ kind: 'ok', text: `本地网关已启动：${r.data?.detail || ''}` })
      bump()
    } catch (e) {
      setMsg({ kind: 'err', text: errText(e, '启动网关') })
    } finally {
      setBusy('')
    }
  }

  // ── 块2：撤销 Claude Code 激活（既有 agents:revert 通道） ──────────────────
  async function doRevertCc() {
    setBusy('revert')
    setMsg(null)
    try {
      const r = await api.agentsRevert('claude-code')
      if (!r.ok) {
        setMsg({ kind: 'err', text: r.error || '撤销失败' })
        return
      }
      setMsg({ kind: 'ok', text: `已撤销 Claude Code 激活：${r.data?.detail || ''}` })
      bump()
    } catch (e) {
      setMsg({ kind: 'err', text: errText(e, '撤销激活') })
    } finally {
      setBusy('')
    }
  }

  // ── 块4：加入受管模型 ──────────────────────────────────────────────────────
  async function doAdd() {
    const model = addModel.trim()
    if (!addCardId) {
      setMsg({ kind: 'err', text: '请先选择一张端点卡片：模型条目挂在端点卡片下' })
      return
    }
    if (!model) {
      setMsg({ kind: 'err', text: '模型 id 不能为空（去空白后）' })
      return
    }
    setBusy('add')
    setMsg(null)
    try {
      const r = await api.modelsAdd({ cardId: addCardId, model, makeDefault: addDefault })
      if (!r.ok) {
        setMsg({ kind: 'err', text: r.error || '加入失败' })
        return
      }
      setMsg({ kind: 'ok', text: `已加入受管模型 ${model}${addDefault ? '（并设为默认）' : ''}` })
      setAddModel('')
      setAddDefault(false)
      bump()
    } catch (e) {
      setMsg({ kind: 'err', text: errText(e, '加入模型') })
    } finally {
      setBusy('')
    }
  }

  // ── 块4：从端点拉模型目录（main 按 cardId 解析明文 key，渲染层不传 key） ────
  async function doCatalog() {
    if (!addCardId) {
      setMsg({ kind: 'err', text: '请先选择一张端点卡片' })
      return
    }
    setBusy('catalog')
    setMsg(null)
    try {
      const r = await api.modelsCatalog({ cardId: addCardId })
      if (!r.ok || !r.data) {
        setMsg({ kind: 'err', text: r.error || '目录拉取失败' })
        return
      }
      setCatalog({ cardId: addCardId, verified: r.data.verified, models: r.data.models, error: r.data.error })
      setPicked(new Set<string>())
      // verified:false（如非 openai 协议）的文案在下方目录区原样透显，不在此重复弹
    } catch (e) {
      setMsg({ kind: 'err', text: errText(e, '拉取目录') })
    } finally {
      setBusy('')
    }
  }

  // ── 块4：目录勾选批量加入（已在卡片里的跳过，不让查重错误刷屏） ────────────
  async function doAddPicked() {
    const card = cards.find((c) => c.id === addCardId)
    const inCard = new Set<string>([...(card?.models || []), ...(card?.defaultModel ? [card.defaultModel] : [])])
    const fresh = catalog ? catalog.models.filter((x) => picked.has(x) && !inCard.has(x)) : []
    if (fresh.length === 0) {
      setMsg({ kind: 'err', text: '没有可新增的模型：勾选项已在卡片中，或尚未勾选' })
      return
    }
    setBusy('batch')
    setMsg(null)
    const added: string[] = []
    try {
      for (const model of fresh) {
        const r = await api.modelsAdd({ cardId: addCardId, model, makeDefault: false })
        if (r.ok) added.push(model)
      }
    } catch (e) {
      // 中途抛错也如实报已成功的条数，并刷新列表（部分成果不许看不见）
      setMsg({ kind: 'err', text: `${errText(e, '批量加入')}（已成功 ${added.length} 个，列表已刷新）` })
      bump()
      return
    } finally {
      setBusy('')
    }
    setMsg({ kind: 'ok', text: `已批量加入 ${added.length}/${fresh.length} 个模型（默认模型未改动，需要请单独设默认）` })
    setPicked(new Set<string>())
    bump()
  }

  // ── 块5：编辑 / 替换（改名 + 设默认） ─────────────────────────────────────
  async function doUpdate() {
    if (!edit) return
    const to = edit.to.trim()
    if (!to && !edit.makeDefault) {
      setMsg({ kind: 'err', text: '未指定修改内容：可改模型 id 或勾选「设为默认」' })
      return
    }
    // 原名原样提交不算改名：main 侧查重会把「目标已存在」当错误，这里先短路。
    const rename = to && to !== edit.from ? to : undefined
    setBusy('update')
    setMsg(null)
    try {
      const r = await api.modelsUpdate({ cardId: edit.cardId, from: edit.from, to: rename, makeDefault: edit.makeDefault })
      if (!r.ok) {
        setMsg({ kind: 'err', text: r.error || '保存失败' })
        return
      }
      const warn = r.data?.ccWarning ? `；${r.data.ccWarning}` : ''
      setMsg({ kind: 'ok', text: `已保存模型改动（${edit.from}${rename ? ` → ${rename}` : ''}）${warn}` })
      setEdit(null)
      bump()
    } catch (e) {
      setMsg({ kind: 'err', text: errText(e, '保存模型改动') })
    } finally {
      setBusy('')
    }
  }

  // ── 块3：删除 ──────────────────────────────────────────────────────────────
  async function doRemove(m: ManagedModel) {
    // 删除是终态操作：默认模型被删还会静默回落，必须让用户在写操作前看到后果。
    const extra = m.isDefault ? '\n它是当前默认模型，删除后会回落为剩余首个模型或清空。' : ''
    if (!window.confirm(`删除受管模型「${m.model}」？${extra}`)) return
    setBusy(`${m.id}:remove`)
    setMsg(null)
    try {
      const r = await api.modelsRemove({ cardId: m.cardId, model: m.model })
      if (!r.ok) {
        setMsg({ kind: 'err', text: r.error || '删除失败' })
        return
      }
      const parts = [`已删除受管模型 ${m.model}`]
      if (r.data?.defaultModelCleared) parts.push('（该模型是卡片默认，已回落为剩余首个模型或清空）')
      if (r.data?.ccWarning) parts.push(`；${r.data.ccWarning}`)
      setMsg({ kind: 'ok', text: parts.join('') })
      bump()
    } catch (e) {
      setMsg({ kind: 'err', text: errText(e, '删除模型') })
    } finally {
      setBusy('')
    }
  }

  // ── 块6：应用到 Claude Code ───────────────────────────────────────────────
  async function doApply(m: ManagedModel, mode: 'proxy' | 'direct') {
    setBusy(`${m.id}:${mode}`)
    setMsg(null)
    try {
      const r = await api.modelsApply({ app: 'claude-code', cardId: m.cardId, model: m.model, mode })
      if (!r.ok) {
        setMsg({ kind: 'err', text: r.error || '应用失败' })
        return
      }
      setMsg({
        kind: 'ok',
        text: `${r.data?.detail || '已应用到 Claude Code'}；已写入 ${r.data?.targetPath || ''}；${CC_RESTART_HINT}`
      })
      bump()
    } catch (e) {
      setMsg({ kind: 'err', text: errText(e, '应用模型') })
    } finally {
      setBusy('')
    }
  }

  // ── 块3：真·测连通（经网关用该模型发一句测试请求，主进程 proxyStatus 判活） ──
  async function doProbe(m: ManagedModel) {
    setBusy(`${m.id}:probe`)
    setMsg(null)
    try {
      const r = await api.modelsProbe({ cardId: m.cardId, model: m.model })
      if (!r.ok || !r.data) {
        setMsg({ kind: 'err', text: r.error || '探测失败' })
        return
      }
      const d: ModelsProbeResult = r.data
      setProbes((prev) => ({ ...prev, [m.id]: d }))
      setMsg({
        kind: d.status === 'ok' ? 'ok' : 'err',
        text: `探测 ${m.model}：${PROBE_LABEL[d.status]}（${d.latencyMs}ms）${d.detail}${d.sample ? ` · 样例：${d.sample}` : ''}`
      })
    } catch (e) {
      setMsg({ kind: 'err', text: errText(e, '测连通') })
    } finally {
      setBusy('')
    }
  }

  const ccActive = cc !== null && cc.mode !== 'none'

  // ── 分组：以端点卡片为主键 ────────────────────────────────────────────────
  // 模型条目是 Card.models[] 的派生视图，天然挂在卡片下（modelsAdd 也要求 cardId）。
  // 卡片在 cards:list 里没有的「孤儿条目」也要单独成组——否则那些条目在界面上
  // 无处可删，只能去改 cc_switch.json。
  interface CardGroup {
    cardId: string
    name: string
    protocol: string
    keyId: string
    baseUrl: string
    models: ManagedModel[]
  }
  const groupMap = new Map<string, CardGroup>()
  for (const c of cards) {
    groupMap.set(c.id, {
      cardId: c.id,
      name: c.name,
      protocol: c.protocol,
      keyId: c.keyId,
      baseUrl: c.baseUrl,
      models: []
    })
  }
  for (const m of models) {
    const g = groupMap.get(m.cardId) ?? {
      cardId: m.cardId,
      name: m.cardName || m.cardId,
      protocol: m.protocol,
      keyId: m.keyId,
      baseUrl: m.baseUrl,
      models: []
    }
    g.models.push(m)
    groupMap.set(m.cardId, g)
  }
  const groups = [...groupMap.values()]

  // 打开时停在哪家：优先 CC 正在用的那张卡，其次有默认模型的那张，再否则第一家。
  const autoCard =
    models.find((m) => m.ccActive)?.cardId ?? models.find((m) => m.isDefault)?.cardId ?? ''
  const activeGroup = groups.find((g) => g.cardId === selCard) ?? groups.find((g) => g.cardId === autoCard) ?? groups[0]

  const cq = cardQuery.trim().toLowerCase()
  const leftGroups = cq ? groups.filter((g) => g.name.toLowerCase().includes(cq)) : groups

  const mq = modelQuery.trim().toLowerCase()
  const groupModels = (activeGroup?.models ?? []).filter(
    (m) => !mq || m.model.toLowerCase().includes(mq) || m.routableName.toLowerCase().includes(mq)
  )

  // 批量测连通：一条一条来，单条失败不中断整批（探测本身是要发真实请求的，
  // 并发打过去更容易触发上游限流，反而把结果说不清）。
  async function doProbeAll(g: CardGroup) {
    setBusy(`probe-all:${g.cardId}`)
    setMsg(null)
    const next: Record<string, ModelsProbeResult> = {}
    let okCount = 0
    try {
      for (const m of g.models) {
        try {
          const r = await api.modelsProbe({ cardId: m.cardId, model: m.model })
          if (r.ok && r.data) {
            next[m.id] = r.data
            if (r.data.status === 'ok') okCount++
          }
        } catch {
          /* 单条异常跳过，continue 下一家 */
        }
      }
      setProbes((prev) => ({ ...prev, ...next }))
      const bad = g.models.length - okCount
      setMsg({
        kind: bad === 0 ? 'ok' : 'err',
        text: `批量测连通 ${g.name}：${okCount} 条通过${bad > 0 ? `，${bad} 条未通过（见各行徽标）` : ''}`
      })
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="flex flex-col h-full bg-background">
      {/* 块0 顶栏。两种窗口形态的出口是**互补**的，不是同一套：
          · 主窗整屏分支（侧栏入口）不渲染 AppLayout/侧栏/TitleBar → 必须自带
            「返回工作区」，否则用户卡死在本页；
          · 独立无框窗（frame:false）既没有系统关闭钮也没有侧栏 → 必须自带 ✕，
            而「返回工作区」在那里面是死路（见下）。 */}
      <div className="flex items-center justify-between h-11 px-4 border-b border-border flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          {/* 「返回工作区」只在主窗整屏分支有意义：那个分支不渲染 AppLayout/侧栏/
              TitleBar，没有这条出口用户就卡死在本页（侧栏入口是唯一进来的路）。
              独立无框窗（standalone）反过来：点它会把 1080×720 的管理窗变成一屏
              AppLayout 工作区，而且那个窗既没有侧栏也没有 TitleBar —— 进去就出不来。
              所以 standalone 时这条不渲染，出口由下面的 ✕ 承担。 */}
          {!standalone && (
            <button
              onClick={() => {
                window.location.hash = ''
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-foreground/70 hover:text-foreground hover:bg-surface-hover rounded-lg transition-colors flex-shrink-0"
            >
              <Icon name="chevron-left" size={12} />
              返回工作区
            </button>
          )}
          {/* 端点与密钥管理：主窗里跳 hash（整屏替换，有返回）；独立窗里改成
              **再开一个独立管理窗** —— 在无框管理窗里跳 #/key-manager 会把本页
              换成 KeyManagerPage，而它的 ✕ 是 api.closeWindow()，关掉的是本窗自己，
              用户得到「第二个密钥管理窗 + 模型窗消失」的错位结果。 */}
          <button
            onClick={goKeyManager}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs text-foreground/70 hover:text-foreground hover:bg-surface-hover rounded-lg transition-colors flex-shrink-0"
          >
            <Icon name="settings" size={12} />
            端点与密钥管理
          </button>
          <span className="text-sm font-semibold text-foreground truncate">模型管理</span>
        </div>
        {/* ✕：standalone（frame:false 的独立窗）没有系统关闭钮，必须由页面画。
            主窗整屏分支有 TitleBar 的窗口控制按钮，不重复画。 */}
        {standalone && (
          <button
            onClick={() => void api.closeWindow?.()}
            className="text-foreground-muted hover:text-foreground leading-none px-2 flex-shrink-0"
            aria-label="关闭窗口"
          >
            <Icon name="close" size={14} />
          </button>
        )}
      </div>

      <main className="flex-1 flex flex-col min-h-0">
        {/* 全局状态条（网关 / Claude Code 当前态 / 操作回执）：这三块属于整页，
            跟着左栏卡片切换只会闪，所以放在两栏之上，不重复进右栏。 */}
        <div className="flex-shrink-0 px-6 pt-4 pb-3 border-b border-border">
          <div className="max-w-[1120px] space-y-2">
            {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
            {proxy && (
              <div
                className={`rounded-lg border px-3 py-2 flex items-center gap-3 ${
                  proxy.running ? 'border-success/40 bg-success/10' : 'border-warning/40 bg-warning/10'
                }`}
              >
                <div className="flex-1 min-w-0">
                  <div className={`text-xs font-medium ${proxy.running ? 'text-success-text' : 'text-warning-text'}`}>
                    {proxy.running ? `khy 本地网关运行中：${proxy.endpoint}` : proxy.detail}
                  </div>
                  <div className="text-[11px] text-foreground-muted mt-0.5 truncate">
                    {proxy.running
                      ? 'OpenAI 等线格式模型经本地网关翻译成 Anthropic 线（换模型 / 换 key 都是 khy 侧操作）'
                      : '聚合模式不可用：anthropic 线卡片仍可直连，OpenAI 线卡片需先启动网关'}
                  </div>
                </div>
                {!proxy.running && (
                  <button
                    onClick={() => void doStartProxy()}
                    disabled={busy === 'proxy-start'}
                    className="px-3 py-1.5 text-xs rounded-lg bg-primary text-primary-foreground disabled:opacity-50 flex-shrink-0"
                  >
                    {busy === 'proxy-start' ? '启动中…' : '启动网关'}
                  </button>
                )}
              </div>
            )}
            <div className="rounded-lg border border-card-border bg-card px-3 py-2 flex items-center gap-3">
              <Icon name="chat" size={13} className="text-foreground-muted flex-shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="text-xs text-foreground truncate">
                  Claude Code 当前态：
                  {ccActive && cc
                    ? `${cc.model || '(卡片默认)'}（${cc.routableName || '—'}）· 卡片 ${cc.cardName} · ${
                        cc.mode === 'proxy' ? 'khy 聚合' : '直连'
                      }${cc.lastApplied ? ` · 上次应用 ${new Date(cc.lastApplied).toLocaleString()}` : ''}`
                    : '未激活'}
                </div>
                <div className="text-[11px] text-foreground-muted mt-0.5">
                  期望管理：Claude Code 启动时读取 settings.json；替换后需{CC_RESTART_HINT}，本页不做热切换。
                </div>
              </div>
              {ccActive && (
                <button
                  onClick={() => void doRevertCc()}
                  disabled={busy === 'revert'}
                  className="px-3 py-1.5 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover disabled:opacity-50 flex-shrink-0"
                >
                  {busy === 'revert' ? '撤销中…' : '撤销激活'}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* ── 两栏主体 ─────────────────────────────────────────────────────── */}
        <div className="flex-1 flex min-h-0">
          {/* 左栏：端点卡片（模型条目挂在卡片下，这里就是「分组」） */}
          <aside className="w-[248px] flex-shrink-0 border-r border-border flex flex-col min-h-0">
            <div className="flex-shrink-0 px-3 pt-3 pb-2 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-foreground-muted">
                  端点卡片（{groups.length}）
                </span>
                <button
                  onClick={goKeyManager}
                  title="新建 / 维护端点与密钥"
                  className="inline-flex items-center justify-center w-6 h-6 rounded-md text-foreground-muted hover:text-foreground hover:bg-surface-hover"
                >
                  <Icon name="plus" size={12} />
                </button>
              </div>
              <div className="relative">
                <Icon
                  name="search"
                  size={12}
                  className="absolute left-2 top-1/2 -translate-y-1/2 text-foreground-muted"
                />
                <input
                  value={cardQuery}
                  onChange={(e) => setCardQuery(e.target.value)}
                  placeholder="搜索卡片…"
                  className="w-full bg-input border border-input-border rounded-lg pl-7 pr-2 py-1.5 text-xs text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused"
                />
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3 space-y-0.5">
              {leftGroups.map((g) => {
                const selected = g.cardId === activeGroup?.cardId
                // 绿点 = 现在就能用（anthropic 线可直连，或网关在跑、OpenAI 线可代理）；
                // 橙点 = 要先用网关才能生效。左栏先给这个判断，省得点进去才发现。
                const usable = g.protocol === 'anthropic' || proxy?.running === true
                const hasDefault = g.models.some((m) => m.isDefault)
                return (
                  <button
                    key={g.cardId}
                    onClick={() => {
                      setSelCard(g.cardId)
                      setModelQuery('')
                      setShowAdd(false)
                    }}
                    className={`w-full text-left px-2.5 py-2 rounded-lg transition-colors ${
                      selected ? 'bg-surface-hover text-foreground' : 'text-foreground/80 hover:bg-surface-hover/60'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                          usable ? 'bg-success' : 'bg-warning'
                        }`}
                      />
                      <span className="text-sm truncate flex-1">{g.name}</span>
                      <span className="text-[11px] text-foreground-muted flex-shrink-0">
                        {g.models.length}
                      </span>
                    </div>
                    <div className="text-[10px] text-foreground-muted pl-3.5 mt-0.5 truncate">
                      {g.protocol}
                      {hasDefault ? ' · 已设默认' : ''}
                    </div>
                  </button>
                )
              })}
              {leftGroups.length === 0 && (
                <div className="px-2 py-3 text-xs text-foreground-muted">
                  {groups.length === 0 ? '还没有端点卡片' : '没有匹配的卡片'}
                </div>
              )}
            </div>
            <div className="flex-shrink-0 border-t border-border px-3 py-2">
              <button
                onClick={goKeyManager}
                className="text-xs text-foreground-muted hover:text-foreground inline-flex items-center gap-1"
              >
                <Icon name="settings" size={12} />
                端点与密钥管理
              </button>
            </div>
          </aside>

          {/* 右栏：该卡片的受管模型 */}
          <section className="flex-1 min-w-0 flex flex-col min-h-0">
            {loading ? (
              <div role="status" aria-live="polite" aria-busy="true" className="flex-1 overflow-y-auto px-6 pt-4">
                <span className="sr-only">正在读取受管模型列表</span>
                <SkeletonList rows={5} className="max-w-[840px]" />
              </div>
            ) : !activeGroup ? (
              <div className="flex-1 flex items-center justify-center p-8">
                <div className="text-center max-w-sm space-y-2">
                  <div className="text-sm text-foreground-muted">
                    还没有端点卡片：模型条目挂在端点卡片下，请先创建一张。
                  </div>
                  <button onClick={goKeyManager} className="text-xs text-brand hover:underline">
                    去「端点与密钥管理」创建 →
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto">
                <div className="max-w-[840px] px-6 pt-4 pb-16">
                  {/* 卡片头 */}
                  <div className="flex items-start gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h2 className="text-sm font-semibold text-foreground truncate">
                          {activeGroup.name}
                        </h2>
                        <Badge className="border-card-border bg-input text-foreground/70">
                          {activeGroup.protocol}
                        </Badge>
                        <Badge className="border-card-border bg-input text-foreground/70">
                          key {activeGroup.keyId ? activeGroup.keyId.slice(0, 8) : '未绑定'}
                        </Badge>
                        <span className="text-[11px] text-foreground-muted">
                          {activeGroup.models.length} 个模型
                        </span>
                      </div>
                      <div
                        className="text-[11px] text-foreground-muted mt-1 truncate"
                        title={activeGroup.baseUrl}
                      >
                        端点 {activeGroup.baseUrl || '—'}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      <button
                        onClick={() => void doProbeAll(activeGroup)}
                        disabled={busy !== '' || activeGroup.models.length === 0}
                        className="px-2.5 py-1.5 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover disabled:opacity-50"
                      >
                        {busy === `probe-all:${activeGroup.cardId}` ? '探测中…' : '全部测连通'}
                      </button>
                      <button
                        onClick={() => {
                          setAddCardId(activeGroup.cardId)
                          setCatalog(null)
                          setPicked(new Set<string>())
                          setShowAdd((v) => !v)
                        }}
                        className="px-2.5 py-1.5 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover inline-flex items-center gap-1"
                      >
                        <Icon name="plus" size={12} />
                        添加模型
                      </button>
                    </div>
                  </div>

                  {/* 非 anthropic 线的提示：原来每行都印一遍（218 行就是 218 遍），
                      现在按卡片印一次即可。 */}
                  {activeGroup.protocol !== 'anthropic' && (
                    <div className="text-[11px] text-warning-text mt-2 leading-relaxed">
                      {DIRECT_BLOCKED_HINT}
                    </div>
                  )}

                  {/* 该卡片的模型搜索 */}
                  <div className="mt-3 mb-2 flex items-center gap-2">
                    <div className="relative flex-1 max-w-[260px]">
                      <Icon
                        name="search"
                        size={12}
                        className="absolute left-2 top-1/2 -translate-y-1/2 text-foreground-muted"
                      />
                      <input
                        value={modelQuery}
                        onChange={(e) => setModelQuery(e.target.value)}
                        placeholder="搜索该卡片的模型…"
                        className="w-full bg-input border border-input-border rounded-lg pl-7 pr-2 py-1.5 text-xs text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused"
                      />
                    </div>
                    <span className="text-[11px] text-foreground-muted">
                      {mq ? `${groupModels.length} / ${activeGroup.models.length}` : `${groupModels.length} 条`}
                    </span>
                    <div className="flex-1" />
                    <button
                      onClick={() => bump()}
                      className="text-xs text-foreground-muted hover:text-foreground inline-flex items-center gap-1"
                    >
                      <Icon name="reload" size={12} />
                      刷新
                    </button>
                  </div>

                  {/* 模型行 */}
                  {activeGroup.models.length === 0 ? (
                    <div className="bg-card border border-card-border rounded-xl px-4 py-8 text-center text-xs text-foreground-muted">
                      这张卡片还没有受管模型，用上方「添加模型」加入。
                    </div>
                  ) : (
                    <div className="bg-card border border-card-border rounded-xl divide-y divide-card-border overflow-visible">
                      {groupModels.map((m) => {
                        const probe = probes[m.id]
                        const card = cards.find((c) => c.id === m.cardId)
                        const directBlocked = (card?.protocol || m.protocol) !== 'anthropic'
                        const editing = edit !== null && edit.cardId === m.cardId && edit.from === m.model
                        return (
                          <div key={m.id} className="px-3 py-2 hover:bg-surface-hover/40 transition-colors">
                            <div className="flex items-center gap-3">
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="text-sm text-foreground truncate" title={m.model}>
                                    {m.model}
                                  </span>
                                  {m.isDefault && (
                                    <Badge className="border-brand/30 bg-brand/10 text-brand flex-shrink-0">
                                      默认
                                    </Badge>
                                  )}
                                  {m.ccActive && (
                                    <Badge className="border-success/30 bg-success/10 text-success-text flex-shrink-0">
                                      CC 当前
                                    </Badge>
                                  )}
                                  {probe && (
                                    <Badge className={`${PROBE_CLS[probe.status]} flex-shrink-0`}>
                                      {`${PROBE_LABEL[probe.status]} · ${probe.latencyMs}ms`}
                                    </Badge>
                                  )}
                                </div>
                                {/* 可路由三名：Claude Code 实际收到的模型名，短列表里也要留，
                                    否则用户分不清「行上的 id」和「CC 里该填什么」。 */}
                                <div
                                  className="text-[11px] text-foreground-muted mt-0.5 truncate font-mono"
                                  title="Claude Code 实际收到的模型名（可路由三名）"
                                >
                                  {m.routableName}
                                </div>
                                {probe && (
                                  <div className="text-[11px] text-foreground-muted mt-0.5 truncate" title={probe.detail}>
                                    {probe.detail}
                                    {probe.sample ? ` · 样例：${probe.sample}` : ''}
                                  </div>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 flex-shrink-0">
                                <button
                                  onClick={() => void doApply(m, 'proxy')}
                                  disabled={busy !== ''}
                                  title="应用到 Claude Code（经 khy 网关；可用「⋯ → 应用（直连）」走直连）"
                                  className="px-2.5 py-1.5 text-xs rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
                                >
                                  {busy === `${m.id}:proxy` ? '应用中…' : '应用'}
                                </button>
                                <RowMenu
                                  items={[
                                    {
                                      label: busy === `${m.id}:direct` ? '应用中…' : '应用（直连）',
                                      onSelect: () => void doApply(m, 'direct'),
                                      disabled: busy !== '' || directBlocked,
                                      hint: directBlocked ? DIRECT_BLOCKED_HINT : undefined
                                    },
                                    {
                                      label: busy === `${m.id}:probe` ? '探测中…' : '测连通',
                                      onSelect: () => void doProbe(m),
                                      disabled: busy !== ''
                                    },
                                    {
                                      label: '编辑 / 设默认',
                                      onSelect: () =>
                                        setEdit({
                                          cardId: m.cardId,
                                          from: m.model,
                                          to: m.model,
                                          makeDefault: m.isDefault
                                        })
                                    },
                                    {
                                      label: busy === `${m.id}:remove` ? '删除中…' : '删除',
                                      onSelect: () => void doRemove(m),
                                      disabled: busy !== '',
                                      danger: true
                                    }
                                  ]}
                                />
                              </div>
                            </div>
                            {editing && edit && (
                              <div className="mt-2 border border-brand/40 rounded-lg p-2.5 space-y-2 bg-input/40">
                                <div className="text-[11px] font-medium text-foreground-muted">
                                  编辑 / 替换模型 — {m.cardName}
                                </div>
                                <div className="flex gap-2 items-center flex-wrap">
                                  <input
                                    value={edit.to}
                                    onChange={(e) => setEdit({ ...edit, to: e.target.value })}
                                    placeholder="模型 id（留空则不改名）"
                                    className="flex-1 min-w-[200px] bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:border-input-border-focused"
                                  />
                                  <label className="inline-flex items-center gap-1.5 text-xs text-foreground/70">
                                    <input
                                      type="checkbox"
                                      checked={edit.makeDefault}
                                      onChange={(e) => setEdit({ ...edit, makeDefault: e.target.checked })}
                                    />
                                    设为默认
                                  </label>
                                  <button
                                    onClick={() => void doUpdate()}
                                    disabled={busy === 'update'}
                                    className="px-3 py-1.5 text-xs rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
                                  >
                                    {busy === 'update' ? '保存中…' : '保存'}
                                  </button>
                                  <button
                                    onClick={() => setEdit(null)}
                                    className="px-3 py-1.5 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover"
                                  >
                                    取消
                                  </button>
                                </div>
                                <div className="text-[11px] text-foreground-muted">
                                  替换 Claude Code 当前模型 = 设默认 + 应用到 Claude Code；改名只改模型 id，不改端点/密钥。
                                </div>
                              </div>
                            )}
                          </div>
                        )
                      })}
                      {groupModels.length === 0 && (
                        <div className="px-3 py-6 text-center text-xs text-foreground-muted">
                          没有匹配「{modelQuery}」的模型
                        </div>
                      )}
                    </div>
                  )}

                  {/* 新增：钉在右栏、默认指向当前卡片（原来在页面底部，218 行要滚到底才找得到） */}
                  {showAdd && (
                    <div className="mt-4 bg-card border border-card-border rounded-xl p-4 space-y-3">
                      <div className="flex items-center justify-between">
                        <div className="text-xs font-medium text-foreground-muted">
                          添加受管模型 → {activeGroup.name}
                        </div>
                        <button
                          onClick={() => setShowAdd(false)}
                          className="text-foreground-muted hover:text-foreground"
                          aria-label="收起添加面板"
                        >
                          <Icon name="close" size={12} />
                        </button>
                      </div>
                      {cards.length === 0 ? (
                        /* 零卡片态（首次使用）：不死空态，给出唯一修复动作 */
                        <div className="text-xs text-foreground-muted">
                          还没有端点卡片：模型条目挂在端点卡片下，请先到「端点与密钥管理」创建。
                          <button onClick={goKeyManager} className="ml-2 text-brand hover:underline">
                            去创建 →
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="flex gap-2 flex-wrap items-center">
                            <select
                              value={addCardId}
                              onChange={(e) => {
                                setAddCardId(e.target.value)
                                setCatalog(null)
                                setPicked(new Set<string>())
                              }}
                              className="khy-select bg-input border border-input-border rounded-lg px-2 py-1.5 text-xs min-w-[180px] focus:outline-none"
                            >
                              <option value="">选择端点卡片…</option>
                              {cards.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.name} [{c.protocol}]
                                </option>
                              ))}
                            </select>
                            <input
                              value={addModel}
                              onChange={(e) => setAddModel(e.target.value)}
                              placeholder="模型 id（如 gpt-4o-mini）"
                              className="flex-1 min-w-[180px] bg-input border border-input-border rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:border-input-border-focused"
                            />
                            <label className="inline-flex items-center gap-1.5 text-xs text-foreground/70">
                              <input
                                type="checkbox"
                                checked={addDefault}
                                onChange={(e) => setAddDefault(e.target.checked)}
                              />
                              设为默认
                            </label>
                            <button
                              onClick={() => void doAdd()}
                              disabled={busy === 'add'}
                              className="px-3 py-1.5 text-xs rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
                            >
                              {busy === 'add' ? '加入中…' : '加入'}
                            </button>
                            <button
                              onClick={() => void doCatalog()}
                              disabled={busy === 'catalog'}
                              className="px-2.5 py-1.5 text-xs rounded-lg border border-card-border text-foreground/70 hover:bg-surface-hover disabled:opacity-50"
                            >
                              {busy === 'catalog' ? '拉取中…' : '拉取端点目录'}
                            </button>
                          </div>
                          {catalog && catalog.cardId === addCardId && (
                            <div className="border-t border-card-border pt-3 space-y-2">
                              {!catalog.verified ? (
                                /* 非 openai 协议：main 的 verified:false 文案原样透显 */
                                <div className="text-xs text-warning-text">
                                  {catalog.error || '该协议无公开模型目录，请手工填写模型 id'}
                                </div>
                              ) : (
                                <>
                                  <div className="text-xs text-foreground-muted">
                                    端点目录（{catalog.models.length} 个，勾选后批量加入；已在卡片中的不可勾选）
                                  </div>
                                  <div className="max-h-52 overflow-auto grid grid-cols-2 gap-1">
                                    {catalog.models.map((x) => {
                                      const card = cards.find((c) => c.id === addCardId)
                                      const inCard = card?.models.includes(x) || card?.defaultModel === x
                                      return (
                                        <label
                                          key={x}
                                          className={`flex items-center gap-1.5 text-xs px-2 py-1 rounded border border-card-border ${
                                            inCard
                                              ? 'text-foreground-muted'
                                              : 'text-foreground/70 hover:bg-surface-hover'
                                          }`}
                                        >
                                          <input
                                            type="checkbox"
                                            checked={picked.has(x)}
                                            disabled={inCard}
                                            onChange={(e) =>
                                              setPicked((prev) => {
                                                const next = new Set(prev)
                                                if (e.target.checked) next.add(x)
                                                else next.delete(x)
                                                return next
                                              })
                                            }
                                          />
                                          <span className="truncate">{x}</span>
                                          {inCard && (
                                            <span className="text-foreground-muted flex-shrink-0">
                                              已在卡片中
                                            </span>
                                          )}
                                        </label>
                                      )
                                    })}
                                  </div>
                                  <button
                                    onClick={() => void doAddPicked()}
                                    disabled={busy === 'batch' || picked.size === 0}
                                    className="px-3 py-1.5 text-xs rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
                                  >
                                    {busy === 'batch' ? '加入中…' : `加入勾选项（${picked.size}）`}
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {/* 审计出口：写操作都有独立审计 op，明细在 KeyManager 页健康与审计 */}
                  <div className="text-[11px] text-foreground-muted mt-6">
                    操作审计见 密钥与端点管理页 → 健康与审计（models:apply / models:probe 有独立审计 op）
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  )
}
