// khy-canary: Khy-20261102-321-54JC3FPS
import type { ReactNode } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Icon, type IconName } from './Icon'
import { BrandMark } from './BrandMark'
import { orderQuickActions, pickWelcomeLine, resolveTimeSlot } from './welcomeCopy'
import { chooseModel, groupByProvider, useModelCatalog, useSelectedModel, refreshModelCatalog, type ModelOption } from '../../utils/useModelCatalog'
import { useAppDispatch } from '../../state/store'
import { addToast } from '../../state/toastSlice'

interface EmptyStateProps {
  icon?: IconName
  title: string
  description?: string
  action?: { label: string; onClick: () => void }
}

// 空态图标取自 Icon 注册表（统一 1.6 描边）：此前这里是系统字体里的告警/对勾/
// 叉号/圆点这类字形，与相邻的线形图标在字重和基线上都对不齐。
export function EmptyState({ icon = 'idle', title, description, action }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center justify-center h-full text-center px-8 animate-fade-in">
      <span className="mb-4 text-foreground-subtle">
        <Icon name={icon} size={32} />
      </span>
      <h3 className="text-base font-medium text-foreground mb-2">{title}</h3>
      {description && (
        <p className="text-sm text-foreground-muted max-w-xs mb-4">{description}</p>
      )}
      {action && (
        <button
          onClick={action.onClick}
          className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-sm font-medium hover:bg-primary-hover active:bg-primary-active transition-colors"
        >
          {action.label}
        </button>
      )}
    </div>
  )
}

// 单色线性图标（stroke 走 currentColor）——对齐 ZCode 首页快捷卡片样式：
// 紧凑 pill、细线图标、无 emoji、无副文本。
export interface QuickAction {
  id: string
  label: string
  icon: IconName
  // 有 prompt → 填入 composer；toAutomations → 跳自动化页
  prompt?: string
  toAutomations?: boolean
}

// Khy AIHub 首页快捷动作。标签用「场景短语」而不是功能名（写周报 / 修个报错 /
// 过一遍代码），点击行为与预设 prompt 保持不变：有 prompt → 填入 composer；
// toAutomations → 跳自动化页。展示顺序由 welcomeCopy 的时段规则决定。
export const QUICK_ACTIONS: QuickAction[] = [
  { id: 'report', icon: 'report', label: '写周报', prompt: '总结本周工作进展：已完成 / 进行中 / 下周计划 / 风险与依赖，附关键数据与结论。' },
  { id: 'bugfix', icon: 'bug', label: '修个报错', prompt: '粘贴报错信息或日志，我来定位根因并给出最小修复：' },
  { id: 'ppt', icon: 'ppt', label: '做份 PPT', prompt: '生成一份 PPT：主题 / 受众 / 页数 / 风格：' },
  { id: 'review', icon: 'review', label: '过一遍代码', prompt: '审查以下代码，按「正确性 / 可读性 / 性能 / 安全」分级列出问题与改进建议，附修复示例：' },
  { id: 'doc', icon: 'doc', label: '补个文档', prompt: '为以下内容生成文档（README / API / 使用指南），说明目标读者与侧重：' },
  { id: 'idle', icon: 'idle', label: '挂个闲时任务', toAutomations: true },
]

export function ChatEmptyState({
  onQuickAction,
  composer,
  greeting,
  subtitle,
}: {
  onQuickAction?: (prompt: string) => void
  // 空态下 composer 嵌在问候语下方的居中卡片内（ZC-ALIGN-005 E3）；
  // 非空态传入 undefined，渲染器走底部固定 composer。
  composer?: ReactNode
  greeting?: string
  subtitle?: string
}) {
  const { t } = useTranslation()
  // P0-2：首屏模型引导。真源是 useModelCatalog 的模块级选项表 + 选中态镜像
  // （useSelectedModel，App 与 composer 的模型下拉共用同一份）——不写死分支：
  // 只要「未加载中且未选中」就给一步指引。两个分支各有归宿：
  //   · 有选项未选中：App 的首屏自动选择（pickDefaultModelId）随即使之消失，
  //     这里是它生效前的瞬时态，指引文案与可用的 picker 兜底；
  //   · 确实没有可用模型：稳定态，文案走 chat.error.noAvailableModel 如实告知
  //     （含采集失败时 host 给出的具体原因），不许假装就绪。
  const catalog = useModelCatalog()
  const selectedId = useSelectedModel()
  const needsModelPrompt = !catalog.loading && !selectedId
  // 欢迎页文案：每次挂载抽一次，避免同一会话内重渲染导致问候语跳动。
  // 时段与文案都从 welcomeCopy 数据文件取，运营改文案不需要动组件。
  const [now] = useState(() => new Date())
  const [slot] = useState(() => resolveTimeSlot(now))
  const [welcome] = useState(() => pickWelcomeLine(slot, now))
  const textGreeting = greeting ?? welcome.main
  const textSubtitle = subtitle ?? welcome.sub
  // 胶囊顺序按时段推荐；未知 id 追加在末尾，保证新增动作不会被静默丢掉。
  const orderedActions = useMemo(() => {
    const order = orderQuickActions(slot, now)
    const byId = new Map(QUICK_ACTIONS.map((action) => [action.id, action]))
    const ordered = order
      .map((id) => byId.get(id))
      .filter((action): action is QuickAction => Boolean(action))
    const rest = QUICK_ACTIONS.filter((action) => !order.includes(action.id))
    return [...ordered, ...rest]
  }, [slot, now])
  const handleCard = (action: QuickAction) => {
    if (action.toAutomations) {
      window.location.hash = '#/automations'
      return
    }
    if (action.prompt && onQuickAction) {
      onQuickAction(action.prompt)
      return
    }
  }

  // 快捷动作 pill：36px 高 / 999px 圆角 / 16px 图标 / 13px 文字。
  // hover 只做「边框变品牌色 + 4% 品牌底」，不加重动画；两组共用同一份样式
  // 与同一点击入口（handleCard），交互语义不变。
  const renderActionPill = (item: QuickAction) => (
    <button
      key={item.id}
      onClick={() => handleCard(item)}
      className="flex h-9 items-center gap-1.5 rounded-full border border-border bg-card/60 px-3.5 text-[13px] text-foreground/80 transition-colors hover:border-brand hover:bg-brand/[0.04] hover:text-foreground"
    >
      <span className="text-foreground-muted"><Icon name={item.icon} size={16} /></span>
      <span className="font-medium">{item.label}</span>
      {item.toAutomations && <span className="text-foreground-muted">→ 自动化</span>}
    </button>
  )

  return (
    <div className="relative flex-1 overflow-auto khy-welcome">
      {/* P1-7：右上角斜杠水印已移除。判据以真源为准（非观感）：
          品牌几何真源 core/works/brand/khy-brand-geometry.js 的主标是「内核环」
          （四段弧叶 + 菱形内核 + K 形负槽，组件副本见 ui/BrandMark.tsx），
          没有任何斜杠笔画；该字符是 ZCode 首页的装饰习惯，不属 Khy OS 品牌形。
          旧形态（120px 字符 + 0.04 档透明度叠加）「既像装饰又像 bug」，本条目不
          接受该中间态：不属品牌形 → 移除，而非调透明度保留。若日后要右上角
          品牌装饰，复用 <BrandMark> 并取一眼可辨为刻意标识的透明度；
          契约见 tests/uiEmptyStateWatermark.test.cjs。 */}

      <div className="flex flex-col items-center justify-center h-full min-h-full px-8 py-10 animate-fade-in khy-welcome-rise">
        {/* 品牌签名：BrandMark + 手绘「好运星轨」。弧线与星点由 globals.css
            的 .khy-welcome-signature 伪元素绘制，不额外增加 DOM，也不引入
            循环动画 —— 只在页面入场时随内容一起 fade+up。 */}
        <div className="khy-welcome-signature" aria-hidden="true">
          <span className="khy-welcome-star" />
          <BrandMark size={30} className="khy-welcome-mark" />
        </div>
        <h2 className="text-[30px] font-bold text-welcome-heading">{textGreeting}</h2>
        {/* 40px × 3px 品牌色短横线：在主问候与副文案之间建立节奏。 */}
        <span className="mt-3 mb-3 block h-[3px] w-10 rounded-full bg-brand" aria-hidden="true" />
        {/* P2-10：副标题容器宽度。max-w-sm(384px) 装不下默认副标题单行——
            31 个全角字符 × text-sm(14px) ≈ 434px，中文按字换行被拦腰斩断，
            实测断成「…调试问题、重」/「构项目。」，「重构」拆到两行。放宽到
            max-w-lg(512px)（仍窄于下方输入卡的 560px，视觉同列）留约 5 个
            全角字符的余量，常规窗宽下一行放得下；真窄到必须换行的视口由
            text-balance 均分两行，不把某个词单独甩出孤儿行。 */}
        {textSubtitle && (
          <p className="text-sm text-foreground-muted max-w-lg mb-5 text-center text-balance">{textSubtitle}</p>
        )}

        {/* P0-2：未选模型时的一步引导 —— 放在输入卡上方；「选择模型」是
            主行动（primary 按钮），不是工具栏里那个普通视觉重量的下拉。
            两个分支的归宿见上方 needsModelPrompt 注释。 */}
        {needsModelPrompt && (
          <div className="w-full max-w-[560px] mb-4 flex flex-col items-center gap-2">
            <p className="text-sm text-foreground-muted max-w-sm text-center">
              {catalog.options.length > 0 ? '先选一个模型即可开始' : t('chat.error.noAvailableModel')}
            </p>
            <ModelPromptPicker options={catalog.options} error={catalog.error} />
          </div>
        )}

        {/* 输入卡片 — 居中，宽度 560px；暖色浮起阴影与 20px 圆角由
            .khy-welcome-composer 在 globals.css 里统一接管，不改 Composer 逻辑。 */}
        {composer && (
          <div className="khy-welcome-composer w-full max-w-[560px] mb-4">{composer}</div>
        )}

        {/* 快捷动作 — 紧凑 pill 行，单色线性图标，无副文本。
            按点击后果分两组，同款 pill + 组间距区隔，不另造控件、不改交互：
            · 填入提示词组（有 prompt）：点了把预设提示词填进输入框；
            · 跳转页面组（toAutomations）：点了离开当前页去自动化页，pill 尾缀
              去处提示。外层 gap-4 大于组内 gap-2.5，两组不会混排成同一排语义。
            顺序由 welcomeCopy 的时段规则决定（深夜优先报错修复/代码审查，
            工作日上午优先周报/文档）。 */}
        <div className="flex flex-wrap justify-center gap-4">
          <div className="flex flex-wrap justify-center gap-2.5">
            {orderedActions.map((item) =>
              item.toAutomations ? null : renderActionPill(item)
            )}
          </div>
          <div className="flex flex-wrap justify-center gap-2.5">
            {orderedActions.filter((item) => item.toAutomations).map(renderActionPill)}
          </div>
        </div>
      </div>
    </div>
  )
}

// P0-2 空态主行动：「选择模型」。无可用模型时它是首屏唯一行动点——composer
// 工具栏里那个同功能下拉是普通视觉重量（h-7 淡色文字钮），用户第一眼指不到
// 它，首屏才会「看起来不能用」。选项表与 composer 的 ModelSelector 同一份
// （useModelCatalog 模块级缓存 + groupByProvider 分组），选中经 chooseModel
// 走既有持久化通道（settingsStore）落盘，两侧选中态不分叉。
function ModelPromptPicker({ options, error }: { options: ModelOption[]; error: string }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  // 就地订阅同一份模块级目录（理由同 Composer 的 ModelSelector）：options/error 是父
  // 组件传下来的 props，loading 不在其中，而重试按钮必须在采集中禁用。
  const catalog = useModelCatalog()
  // 持久化失败要说出来（与 App.handleModelChange 同款）：首屏选完重启回到
  // 旧模型却毫无提示，比报错更让人困惑。
  const dispatch = useAppDispatch()
  const handlePick = (id: string) => {
    setOpen(false)
    void chooseModel(id).then((res) => {
      if (!res.ok && res.error) dispatch(addToast({ type: 'error', title: res.error }))
    })
  }

  // 与 ModelSelector 同款：点外面收起。监听只挂在自己展开期间，不常驻。
  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  const groups = groupByProvider(options)

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-medium hover:bg-primary-hover active:bg-primary-active transition-colors"
      >
        <span>{t('chat.toolbar.model.label')}</span>
        <Icon name="chevron-down" size={14} className="shrink-0 opacity-70" />
      </button>
      {open && (
        <div className="absolute bottom-full mb-2 left-1/2 -translate-x-1/2 w-72 max-h-72 overflow-auto bg-popover border border-popover-border rounded-lg shadow-xl animate-slide-down z-50">
          {options.length === 0 ? (
            // 诚实边界：确实没有可选模型时说清原因（采集错误）或事实本身，
            // 不许给一个空面板让用户以为是自己没点对。
            <div className="flex items-center gap-2 px-3 py-3 text-xs text-foreground-muted">
              <span className="flex-1">{error || t('chat.error.noAvailableModel')}</span>
              {/* 逃生舱（refreshModelCatalog）此前只有 Composer 那一处有 UI，
                  首屏选模型面板没有——而首屏恰恰是采集失败时用户唯一能看到的面。
                  host 恢复后这里仍冻在「请重启应用」，重启并不是真的必要。 */}
              <button
                type="button"
                disabled={catalog.loading}
                onClick={() => void refreshModelCatalog()}
                className="shrink-0 rounded border border-popover-border px-1.5 py-0.5 text-[11px] text-foreground disabled:opacity-50"
              >
                {catalog.loading ? '重试中…' : '重试'}
              </button>
            </div>
          ) : (
            groups.map((g) => (
              <div key={g.key} className="py-1">
                <div className="px-3 pt-1 pb-0.5 text-[10px] text-foreground-muted">{g.label}</div>
                {g.options.map((o) => (
                  <button
                    key={o.id}
                    onClick={() => handlePick(o.id)}
                    className="w-full text-left px-3 py-1.5 text-sm text-popover-foreground hover:bg-surface-hover transition-colors flex items-center gap-2"
                  >
                    <span className="truncate flex-1">{o.label}</span>
                    {/* 静态目录兜底条目未经上游确认，标出来（同 ModelSelector 的调暗约定） */}
                    {!o.fromUpstream && (
                      <span className="shrink-0 rounded border border-popover-border px-1 py-px text-[10px] text-foreground-muted">内置目录</span>
                    )}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  )
}
