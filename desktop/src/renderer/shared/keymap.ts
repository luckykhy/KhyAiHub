// khy-canary: Khy-20261102-341-AS10456F
// keymap.ts — pure leaf (zero IO, deterministic, never throws).
//
// 目的：把桌面端「按键 → 动作名」这条决策收敛成**单一真源**，供三处派生：
//   1. 全局输入链（App.tsx 的 keydown、AppLayout 的面板快捷键）
//   2. 命令面板右侧的键位徽标（CommandCenter）
//   3. 窗口菜单项右侧的键位提示（TitleBar）
//
// 此前同一个 'Ctrl+O' 字符串在 main/menu.ts、CommandCenter、TitleBar 各写一遍，
// 改一处漏两处 —— 结果命令面板理直气壮地展示着 Ctrl+N / Ctrl+O，按下却没有任何
// 反应（menu.ts 根本没有被任何文件引入，主进程还 Menu.setApplicationMenu(null)
// 把原生菜单摘了）。[DESIGN-ARCH-125] P-03 把这张表立起来当唯一真源。
//
// 2026-09-26：menu.ts 已按 [DESIGN-ARCH-125] §5.2 step 4 的「二选一」删除（取「删掉它」
// 分支，§6 陷阱 #7 禁止把原生菜单装回去）。它剩下三条仍有价值的键位迁入本表：see below.
//
// 范式与 TUI 侧 services/backend/src/cli/tui/chatChords.js 对齐：叶子只做
// 「按键 → 动作名」纯映射，**绝不执行动作**（打开选择器 / 切换面板都涉及 React
// 状态与 IPC 副作用，留在各自的薄壳里）。
//
// 位置说明：放在 renderer/shared 而不是 src/shared —— 后者被 tsconfig.node.json
// 的 include 覆盖（主进程/preload 工程，产物进 dist-ts），而本叶子只服务渲染层，
// 主进程与 preload 都不 import 它。放进 src/shared 会让渲染层的每次新增都依赖
// node 工程先重新构建。
//
// 例外边界（2026-11-12 立）：src/shared/commandGroup.ts 也在 src/shared，且被 main
// 与 renderer 共用。判定口径是「有没有 main/preload 消费方」，不是「叶子够不够纯」：
// 两边都要消费的契约型叶子只能放 src/shared（放 renderer/shared 则 main 无法 import，
// 那是更坏的方向耦合）；仍只服务渲染层的叶子留 renderer/shared。仓内因此有两个
// shared 家，按这条口径分流，不按目录名猜。
//
// 诚实边界：这张表**只登记已接线的动作**。没接线的能力不进表 —— 命令面板按本表
// 渲染徽标，表里没有就不显示键位；能力本身没接线就不渲染那条命令。
// 不为「看起来完整」补空壳键位（违诚实红线）。

export type DesktopAction =
  | 'newTask'
  | 'openWorkspace'
  | 'commandCenter'
  | 'cycleThoughtLevel'
  | 'openSettings'
  | 'toggleSidePane'
  | 'toggleTerminal'
  | 'toggleEditorWorkbench'
  | 'toggleFocusMode'
  | 'openKeyManager'
  | 'openModels'
  | 'toggleFullScreen'
  | 'toggleDevTools'

export interface KeyBinding {
  action: DesktopAction
  /** 展示用键位字符串 —— 窗口菜单与命令面板的徽标都从这里取，不各自手写 */
  keys: string
  /** 匹配用：主键（小写）+ 修饰位 */
  key: string
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
  /** 人类可读动作名（命令面板/帮助用） */
  label: string
}

export const KEY_BINDINGS: KeyBinding[] = [
  { action: 'newTask', keys: 'Ctrl+N', key: 'n', ctrl: true, label: '新建任务' },
  { action: 'openWorkspace', keys: 'Ctrl+O', key: 'o', ctrl: true, label: '打开工作区' },
  { action: 'commandCenter', keys: 'Ctrl+K', key: 'k', ctrl: true, label: '命令面板' },
  { action: 'cycleThoughtLevel', keys: 'Ctrl+T', key: 't', ctrl: true, label: '思考强度' },
  { action: 'openSettings', keys: 'Ctrl+,', key: ',', ctrl: true, label: '设置' },
  { action: 'toggleSidePane', keys: 'Ctrl+Alt+B', key: 'b', ctrl: true, alt: true, label: '切换面板' },
  { action: 'toggleTerminal', keys: 'Ctrl+J', key: 'j', ctrl: true, label: '切换终端' },
  // 专注模式：一键收起左右两栏，主区占满（工作区密度整改 P0）。消费点在 AppLayout。
  { action: 'toggleFocusMode', keys: 'Ctrl+Shift+F', key: 'f', ctrl: true, shift: true, label: '专注模式（收起左右栏）' },
  // 与 VS Code 的 Ctrl+Shift+E 对齐（资源管理器/编辑器视图切换）；消费点在
  // AppLayout（它持有主区视图状态）。Ctrl+E 不取：与 shell 行编辑习惯冲突。
  { action: 'toggleEditorWorkbench', keys: 'Ctrl+Shift+E', key: 'e', ctrl: true, shift: true, label: '切换代码编辑器' },
  // 以下三条原属 src/main/menu.ts（该文件零 importer，已按 [DESIGN-ARCH-125] §5.2
  // step 4 删除）。键位沿用其原值，不作重新设计：
  //   openKeyManager —— [DESIGN-ARCH-091] §5.1 入口① 的加速键，此前无处可触达
  //   toggleFullScreen / toggleDevTools —— 全应用另无实现路径（连 globalShortcut 都没有）
  { action: 'openKeyManager', keys: 'Ctrl+Shift+K', key: 'k', ctrl: true, shift: true, label: '密钥与端点管理' },
  // openModels 与 openKeyManager 同形态（[DESIGN-ARCH-091] §5.1 入口①）：开模型
  // 管理独立窗口（#/model-manager）。此前 App.tsx 已写好 `action === 'openModels'`
  // 分支，但本表漏登记 —— 分支永不命中，Ctrl+Shift+M 按下没有任何反应，而 main 的
  // models:openWindow 通道与 preload 的 openModelsWindow 都已就位（消费点在 App.tsx
  // 的全局键位链）。键位取 Ctrl+Shift+M：与 Ctrl+Shift+K 相邻且不撞表内任何组合。
  { action: 'openModels', keys: 'Ctrl+Shift+M', key: 'm', ctrl: true, shift: true, label: '模型管理' },
  { action: 'toggleFullScreen', keys: 'F11', key: 'f11', label: '切换全屏' },
  { action: 'toggleDevTools', keys: 'F12', key: 'f12', label: '切换开发者工具' },
]

export interface KeyboardLike {
  key?: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

/**
 * 把一次按键解析成动作名（纯映射，绝不执行、绝不抛异常）。
 * @returns 命中的动作名；否则 null（含缺参、带表外修饰位的组合）。
 */
export function resolveDesktopAction(ev?: KeyboardLike | null): DesktopAction | null {
  if (!ev || typeof ev !== 'object') return null
  const rawKey = typeof ev.key === 'string' ? ev.key.toLowerCase() : ''
  if (!rawKey) return null
  // 本表不绑定 Cmd/Meta 组合（桌面端是 Windows 优先的无边框 + 自绘标题栏形态），
  // 带 meta 直接不认，避免在 macOS 上误吞系统快捷键。
  if (ev.metaKey) return null
  const ctrl = !!ev.ctrlKey
  const alt = !!ev.altKey
  const shift = !!ev.shiftKey
  for (const binding of KEY_BINDINGS) {
    if (binding.key !== rawKey) continue
    // 修饰位必须**精确**匹配：Ctrl+Shift+K 不该被 Ctrl+K 吞掉。
    if (!!binding.ctrl !== ctrl) continue
    if (!!binding.alt !== alt) continue
    if (!!binding.shift !== shift) continue
    return binding.action
  }
  return null
}

/** 取某动作的展示键位。无绑定返回空串，调用方据此不渲染徽标（不显示假快捷键）。 */
export function keyLabelFor(action: DesktopAction): string {
  const hit = KEY_BINDINGS.find((b) => b.action === action)
  return hit ? hit.keys : ''
}
