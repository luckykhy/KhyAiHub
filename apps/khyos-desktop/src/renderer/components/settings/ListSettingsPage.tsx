// khy-canary: Khy-20261102-310-19HAS183
import { errText } from '../../utils/errText'
import { Icon } from '../ui/Icon'
import { useCallback, useEffect, useState } from 'react'
import type { CommandGroup } from '../../../shared/commandGroup'

// ── Reusable list settings page (Pattern B, ZC-ALIGN-003 §2 → P13 真实化) ──
// Covers: 命令/钩子/技能/子智能体/记忆 — all backed by agentItemStore via
// agent:list/create/setEnabled/delete/import (preload → main → store 正门).
// The previous static empty-state version is gone: every button now responds.
// a11y evidence: s-32 (MCP), s-38 (命令) — identical structure.

interface AgentItem {
  id: string
  kind: string
  name: string
  description: string
  content: string
  enabled: boolean
  source: string
  sourceLabel?: string
  createdAt: number
  updatedAt: number
  // Terminal-discovered rows may be read-only (built-in / bridged) or not
  // support per-row toggling at all — hide controls instead of failing later.
  readOnly?: boolean
  toggleable?: boolean
  deletable?: boolean
  // Grouping key for the 命令 page, same source as the catalog main sends down
  // (model/data/… /skill/claude-code/plugin/other). Rows of the other four kinds
  // never carry it, so they never reach the grouped branch.
  groupKey?: string
}

interface KhyosAgentApi {
  agentList?: (kind: string) => Promise<{ ok: boolean; items?: AgentItem[]; groups?: CommandGroup[]; error?: string }>
  agentCreate?: (kind: string, input: { name: string; description?: string; content?: string }) =>
    Promise<{ ok: boolean; item?: AgentItem; error?: string }>
  agentSetEnabled?: (kind: string, id: string, enabled: boolean) => Promise<{ ok: boolean; error?: string }>
  agentDelete?: (kind: string, id: string) => Promise<{ ok: boolean; error?: string }>
  agentImport?: (kind: string, rows: unknown) => Promise<{ ok: boolean; created?: number; skipped?: number; error?: string }>
}

function api(): KhyosAgentApi {
  return (window as unknown as { __KHYOS__?: KhyosAgentApi }).__KHYOS__ || {}
}

interface ListSettingsPageProps {
  kind: string               // agentItemStore kind: command/hook/skill/subagent/memory
  noun: string               // e.g. '命令', '钩子', '技能'
  description: string        // empty-state hint
  importable?: boolean       // show 导入 button (default true)
  // Field labels for the 新建 form (e.g. 命令内容 / 钩子脚本 / 记忆内容)
  contentLabel: string
  contentPlaceholder?: string
  // Section heading + empty title (记忆库 reads better than 已安装记忆)
  installedLabel?: string
  emptyLabel?: string
}

export function ListSettingsPage({
  kind,
  noun,
  description,
  importable = true,
  contentLabel,
  contentPlaceholder,
  installedLabel = '已安装',
  emptyLabel,
}: ListSettingsPageProps) {
  const [items, setItems] = useState<AgentItem[] | null>(null)
  const [groups, setGroups] = useState<CommandGroup[]>([])
  const [loadError, setLoadError] = useState('')
  const [search, setSearch] = useState('')
  const [creating, setCreating] = useState(false)
  const [importing, setImporting] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [noticeError, setNoticeError] = useState(false)
  const [pendingAction, setPendingAction] = useState('')

  const flash = useCallback((msg: string, isError = false) => {
    setNotice(msg)
    setNoticeError(isError)
    if (msg) {
      setTimeout(() => { setNotice('') }, 4000)
    }
  }, [])

  const load = useCallback(() => {
    const a = api()
    if (!a.agentList) {
      setLoadError(`${noun}数据不可用：preload 未注入 __KHYOS__，请重启应用`)
      return
    }
    a.agentList(kind).then((res) => {
      if (res?.ok && res.items) {
        setItems(res.items)
        // Only the command kind ships a catalog; for every other kind this is []
        // and the grouping gate stays shut.
        setGroups(res.groups || [])
        setLoadError('')
      } else {
        setLoadError(res?.error || `${noun}列表读取失败：请重启应用后重试`)
      }
    }).catch((err: unknown) => {
      setLoadError(`${noun}列表读取失败：${errText(err)}。若持续失败请重启应用`)
    })
  }, [kind, noun])

  useEffect(() => { load() }, [load])

  const q = search.trim().toLowerCase()
  // A group-name hit is a UNION, not a restriction: it brings the whole group in,
  // while a name/desc hit brings only that row (「安全」 thus also surfaces dev rows
  // whose description mentions it). Without the group name in the haystack the
  // grouping would look broken for words no row spells out.
  const labelOfGroup = (key?: string): string =>
    (key && (groups.find((g) => g.key === key)?.label || key)) || ''
  const rows = (items || []).filter(
    (it) =>
      !q ||
      it.name.toLowerCase().includes(q) ||
      it.description.toLowerCase().includes(q) ||
      labelOfGroup(it.groupKey).toLowerCase().includes(q)
  )
  // Bucketing only — no re-sorting: the in-group order stays main's
  // name.localeCompare. A row that somehow carries no key mirrors main's own
  // fallback into 'other'; keys the catalog doesn't know are appended in order of
  // appearance and fall back to the key itself as label (no invented 中文名).
  // 与 CLI `khy commands --all` 的未知键口径不同是已知的：那边按字母序排最后
  // （commandCatalogUi.js:299-300）。这里的触发源是插件注册命令的 category 取插件
  // 命名空间（contextFactory.js:69，不在 CATEGORIES）——顶英文组头好过编一个中文名。
  const groupOrder: CommandGroup[] = [...groups]
  for (const it of rows) {
    const key = it.groupKey || 'other'
    if (!groupOrder.some((g) => g.key === key)) groupOrder.push({ key, label: key })
  }
  const groupedRows = groupOrder
    .map((group) => ({ group, members: rows.filter((it) => (it.groupKey || 'other') === group.key) }))
    .filter((bucket) => bucket.members.length > 0)

  const handleCreate = useCallback(async (name: string, description: string, content: string) => {
    const a = api()
    setPendingAction(`保存${noun} ${name.trim() || '…'}…`)
    try {
      const res = await a.agentCreate?.(kind, { name, description, content })
      if (res?.ok && res.item) {
        setCreating(false)
        flash(`已创建${noun} ${res.item.name}`)
        load()
      } else {
        flash(res?.error || `创建失败：请检查名称后重试`, true)
      }
    } catch (err) {
      flash(`创建失败：${errText(err)}（主进程无响应时请重启应用）`, true)
    } finally {
      setPendingAction('')
    }
  }, [kind, noun, flash, load])

  const handleToggle = useCallback(async (id: string, enabled: boolean) => {
    const a = api()
    setPendingAction(`${enabled ? '启用' : '停用'}${noun}…`)
    try {
      const res = await a.agentSetEnabled?.(kind, id, enabled)
      if (!res?.ok) flash(res?.error || '切换失败：请重试', true)
      else load()
    } catch (err) {
      flash(`切换失败：${errText(err)}（主进程无响应时请重启应用）`, true)
    } finally {
      setPendingAction('')
    }
  }, [kind, noun, flash, load])

  const handleDelete = useCallback(async (id: string, name: string) => {
    const a = api()
    setPendingAction(`删除${noun} ${name}…`)
    try {
      const res = await a.agentDelete?.(kind, id)
      if (!res?.ok) flash(res?.error || '删除失败：请重试', true)
      else { flash(`已删除${noun} ${name}`); load() }
    } catch (err) {
      flash(`删除失败：${errText(err)}（主进程无响应时请重启应用）`, true)
    } finally {
      setPendingAction('')
    }
  }, [kind, noun, flash, load])

  const handleImport = useCallback(async (text: string) => {
    const a = api()
    let rows: unknown
    try {
      rows = JSON.parse(text)
    } catch {
      flash(`导入失败：内容不是合法 JSON，请复制 [{name, ${contentLabel}}] 形式后重试`, true)
      return
    }
    setPendingAction(`导入${noun}…`)
    try {
      const res = await a.agentImport?.(kind, rows)
      if (res?.ok) {
        setImporting(false)
        flash(`导入完成：新增 ${res.created ?? 0} 项，跳过 ${res.skipped ?? 0} 项（无效或重名）`)
        load()
      } else {
        flash(res?.error || '导入失败：请检查 JSON 内容后重试', true)
      }
    } catch (err) {
      flash(`导入失败：${errText(err)}（主进程无响应时请重启应用）`, true)
    } finally {
      setPendingAction('')
    }
  }, [kind, noun, contentLabel, flash, load])

  return (
    <div className="max-w-3xl">
      {/* ── Header: count + search ── */}
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <span className="text-sm font-medium text-foreground">{noun}</span>
          <span className="px-2 py-0.5 text-xs font-semibold rounded-full bg-brand/15 text-brand">
            {items ? items.length : '…'}
          </span>
        </div>
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={`搜索${noun}…`}
          className="bg-input border border-input-border rounded-lg px-3 py-1.5 text-sm text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused w-56"
        />
      </div>

      {loadError && (
        <div className="mb-4 px-4 py-3 text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-xl">
          {loadError}
        </div>
      )}
      {notice && (
        <div className={`mb-4 px-4 py-3 text-sm rounded-xl border ${
          noticeError
            ? 'text-destructive bg-destructive/10 border-destructive/20'
            : 'text-foreground/70 bg-surface border-card-border'
        }`}>
          {notice}
        </div>
      )}

      {/* ── Installed section ── */}
      <div className="mb-6">
        <div className="flex items-center justify-between mb-3">
          <span className="text-sm font-medium text-foreground/70">
            {installedLabel} <span className="text-foreground-muted">{items ? items.length : '…'}</span>
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setCreating(true)}
              className="px-3 py-1.5 text-sm text-foreground/70 hover:text-foreground hover:bg-surface-hover rounded-lg transition-colors"
            >
              新建
            </button>
            <button
              onClick={load}
              className="px-3 py-1.5 text-sm text-foreground/70 hover:text-foreground hover:bg-surface-hover rounded-lg transition-colors"
            >
              刷新
            </button>
            {importable && (
              <button
                onClick={() => setImporting(true)}
                className="px-3 py-1.5 text-sm text-foreground/70 hover:text-foreground hover:bg-surface-hover rounded-lg transition-colors"
              >
                更多操作
              </button>
            )}
          </div>
        </div>
        {items === null && !loadError ? (
          <div className="bg-card border border-card-border rounded-xl p-8 text-center text-sm text-foreground-muted">
            读取{noun}列表中…
          </div>
        ) : rows.length === 0 ? (
          <div className="bg-card border border-card-border rounded-xl p-8 text-center">
            <p className="text-sm text-foreground-muted mb-2">
              {search ? `没有匹配搜索的${noun}` : emptyLabel || `尚未安装${noun}`}
            </p>
            <p className="text-xs text-foreground-muted">{description}</p>
          </div>
        ) : kind === 'command' && groups.length > 0 ? (
          <div className="space-y-3">
            {groupedRows.map(({ group, members }) => (
              <CommandGroupSection
                key={group.key}
                group={group}
                members={members}
                noun={noun}
                searching={!!q}
                detailId={detailId}
                onDetail={(id) => setDetailId(detailId === id ? null : id)}
                onToggle={handleToggle}
                onDelete={handleDelete}
              />
            ))}
          </div>
        ) : (
          <div className="space-y-3">
            {rows.map((item) => (
              <ItemCard
                key={item.id}
                item={item}
                noun={noun}
                expanded={detailId === item.id}
                onDetail={() => setDetailId(detailId === item.id ? null : item.id)}
                onToggle={handleToggle}
                onDelete={handleDelete}
              />
            ))}
          </div>
        )}
      </div>

      {/* ── Bottom action row ── */}
      <div className="flex items-center gap-3 pt-2">
        <button
          onClick={() => setCreating(true)}
          className="px-4 py-2 text-sm font-medium rounded-lg transition-colors border border-brand/30 text-brand hover:bg-brand/10"
        >
          新建{noun}
        </button>
        {importable && (
          <button
            onClick={() => setImporting(true)}
            className="px-4 py-2 text-sm font-medium rounded-lg transition-colors border border-card-border text-foreground/70 hover:text-foreground hover:bg-surface-hover"
          >
            导入
          </button>
        )}
        {pendingAction && (
          <span className="text-xs text-foreground-muted">{pendingAction}</span>
        )}
      </div>

      {creating && (
        <CreateItemDialog
          noun={noun}
          contentLabel={contentLabel}
          contentPlaceholder={contentPlaceholder}
          onClose={() => setCreating(false)}
          onSubmit={handleCreate}
        />
      )}
      {importing && (
        <ImportTextDialog
          noun={noun}
          contentLabel={contentLabel}
          onClose={() => setImporting(false)}
          onSubmit={handleImport}
        />
      )}
    </div>
  )
}

// ── Item row card ──
function ItemCard({ item, noun, expanded, onDetail, onToggle, onDelete }: {
  item: AgentItem
  noun: string
  expanded: boolean
  onDetail: () => void
  onToggle: (id: string, enabled: boolean) => void
  onDelete: (id: string, name: string) => void
}) {
  const [confirmDelete, setConfirmDelete] = useState(false)
  const imported = item.source.startsWith('imported:')
  const showToggle = item.toggleable !== false && !item.readOnly
  const showDelete = item.deletable !== false && !item.readOnly
  return (
    <div className="bg-card border border-card-border rounded-xl p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            {showToggle && (
              <span className={`w-2 h-2 rounded-full flex-shrink-0 ${item.enabled ? 'bg-success' : 'bg-foreground/30'}`} />
            )}
            <span className="text-sm font-mono font-medium text-foreground">{item.name}</span>
            {item.sourceLabel && (
              <span className="px-1.5 py-0.5 text-xs rounded bg-surface text-foreground-muted">{item.sourceLabel}</span>
            )}
            {imported && (
              <span className="px-1.5 py-0.5 text-xs rounded bg-surface text-foreground-muted">已导入</span>
            )}
            {item.readOnly && (
              <span className="px-1.5 py-0.5 text-xs rounded bg-surface text-foreground-muted">只读</span>
            )}
          </div>
          {item.description && (
            <p className="text-xs text-foreground-muted">{item.description}</p>
          )}
          {expanded && item.content && (
            <pre className="mt-2 p-3 bg-surface border border-card-border rounded-lg text-xs text-foreground/70 whitespace-pre-wrap break-words max-h-64 overflow-y-auto">
              {item.content}
            </pre>
          )}
          {confirmDelete && (
            <div className="mt-2 flex items-center gap-2 text-xs">
              <span className="text-foreground-muted">删除后不可恢复，确认删除？</span>
              <button
                onClick={() => onDelete(item.id, item.name)}
                className="px-2 py-1 rounded bg-destructive/10 text-destructive hover:bg-destructive/20 transition-colors"
              >
                确认删除
              </button>
              <button
                onClick={() => setConfirmDelete(false)}
                className="px-2 py-1 rounded text-foreground-muted hover:text-foreground transition-colors"
              >
                取消
              </button>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            onClick={onDetail}
            className="px-2 py-1 text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover rounded transition-colors"
          >
            {expanded ? '收起' : '详情'}
          </button>
          {showToggle && (
            <button
              onClick={() => onToggle(item.id, !item.enabled)}
              className={`relative w-9 h-5 rounded-full transition-colors ${
                item.enabled ? 'bg-brand' : 'bg-foreground/20'
              }`}
              role="switch"
              aria-checked={item.enabled}
              aria-label={`${item.enabled ? '停用' : '启用'}${noun} ${item.name}`}
            >
              <span
                className={`absolute left-0.5 top-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ${
                  item.enabled ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
          )}
          {showDelete && (
            <button
              onClick={() => setConfirmDelete(true)}
              className="px-2 py-1 text-xs text-foreground-muted hover:text-destructive hover:bg-destructive/10 rounded transition-colors"
            >
              删除
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

// ── 命令分组块 ──
// Collapsed by default on purpose: one expanded group of 20+ cards pushes the
// group map off the first screen (model has 23 cards here). Searching force-opens
// every visible group and clearing the box folds them again — the fold is
// component state, not persisted (same contract as PluginMarketplace cards).
function CommandGroupSection({ group, members, noun, searching, detailId, onDetail, onToggle, onDelete }: {
  group: CommandGroup
  members: AgentItem[]
  noun: string
  searching: boolean
  detailId: string | null
  onDetail: (id: string) => void
  onToggle: (id: string, enabled: boolean) => void
  onDelete: (id: string, name: string) => void
}) {
  const [open, setOpen] = useState(false)
  const bodyOpen = open || searching
  return (
    <div className="bg-card border border-card-border rounded-xl overflow-hidden">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={bodyOpen}
        className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-surface-hover transition-colors"
      >
        <span className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-medium text-foreground">{group.label}</span>
          <span className="text-xs text-foreground-muted">
            {searching ? `匹配 ${members.length} 条` : `${members.length} 条`}
          </span>
        </span>
        <Icon name={bodyOpen ? 'chevron-up' : 'chevron-down'} size={14} />
      </button>
      {bodyOpen && (
        <div className="px-4 pb-4 space-y-3">
          {members.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              noun={noun}
              expanded={detailId === item.id}
              onDetail={() => onDetail(item.id)}
              onToggle={onToggle}
              onDelete={onDelete}
            />
          ))}
        </div>
      )}
    </div>
  )
}

// ── 新建 dialog: name + description + content ──
function CreateItemDialog({ noun, contentLabel, contentPlaceholder, onClose, onSubmit }: {
  noun: string
  contentLabel: string
  contentPlaceholder?: string
  onClose: () => void
  onSubmit: (name: string, description: string, content: string) => void
}) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [content, setContent] = useState('')

  const valid = name.trim().length > 0
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="khy-list-create-title"
        className="relative w-full max-w-md bg-popover border border-popover-border rounded-2xl shadow-2xl overflow-hidden animate-slide-down"
      >
        <div className="px-6 py-4 border-b border-popover-border">
          <h3 id="khy-list-create-title" className="text-base font-semibold text-popover-foreground">新建{noun}</h3>
          <p className="text-xs text-foreground-muted mt-1">名称必填，保存后在本页管理</p>
        </div>
        <div className="px-6 py-4 space-y-4">
          <div>
            <label htmlFor="khy-list-create-name" className="text-xs font-medium text-foreground/70 mb-1 block">名称</label>
            <input
              id="khy-list-create-name"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={`例如 my-${noun}`}
              className="w-full bg-input border border-input-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused"
            />
          </div>
          <div>
            <label htmlFor="khy-list-create-description" className="text-xs font-medium text-foreground/70 mb-1 block">描述（可选）</label>
            <input
              id="khy-list-create-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="一句话说明用途"
              className="w-full bg-input border border-input-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused"
            />
          </div>
          <div>
            <label htmlFor="khy-list-create-content" className="text-xs font-medium text-foreground/70 mb-1 block">{contentLabel}（可选）</label>
            <textarea
              id="khy-list-create-content"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={5}
              placeholder={contentPlaceholder || `在此填写${noun}内容`}
              className="w-full bg-input border border-input-border rounded-lg px-3 py-2 text-sm font-mono text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused resize-none"
            />
          </div>
        </div>
        <div className="px-6 py-4 border-t border-popover-border flex items-center justify-end gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm text-foreground-muted hover:text-foreground rounded-lg hover:bg-surface-hover transition-colors"
          >
            取消
          </button>
          <button
            onClick={() => onSubmit(name, description, content)}
            disabled={!valid}
            className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-sm font-medium disabled:opacity-50 hover:opacity-90 transition-opacity"
          >
            保存
          </button>
        </div>
      </div>
    </div>
  )
}

// ── 导入 dialog: paste JSON array [{name, content}] ──
function ImportTextDialog({ noun, contentLabel, onClose, onSubmit }: {
  noun: string
  contentLabel: string
  onClose: () => void
  onSubmit: (text: string) => void
}) {
  const [text, setText] = useState('')
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full max-w-md bg-popover border border-popover-border rounded-2xl shadow-2xl overflow-hidden animate-slide-down">
        <div className="px-6 py-4 border-b border-popover-border">
          <h3 className="text-base font-semibold text-popover-foreground">导入{noun}</h3>
          <p className="text-xs text-foreground-muted mt-1">粘贴 JSON 数组，形如 [{`{ "name": "…", "content": "…" }`}]</p>
        </div>
        <div className="px-6 py-4">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={6}
            placeholder={`[{"name":"my-item","content":"${contentLabel}内容"}]`}
            className="w-full bg-input border border-input-border rounded-lg px-3 py-2 text-sm font-mono text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused resize-none"
          />
        </div>
        <div className="px-6 py-4 border-t border-popover-border flex items-center justify-end gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm text-foreground-muted hover:text-foreground rounded-lg hover:bg-surface-hover transition-colors"
          >
            取消
          </button>
          <button
            onClick={() => onSubmit(text)}
            disabled={!text.trim()}
            className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-sm font-medium disabled:opacity-50 hover:opacity-90 transition-opacity"
          >
            导入
          </button>
        </div>
      </div>
    </div>
  )
}
