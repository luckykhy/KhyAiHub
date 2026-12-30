// Single source of truth for the sidebar. Declared once, consumed three ways:
// sidebar rendering, the router's auth metadata, and the header title lookup.
// Add a page here and it shows up in both places; the wiring test fails if the
// router table and this list drift apart.
//
// Two shells, two path namespaces: the user group (bare paths) renders inside
// views/Layout.vue, the admin group (/admin/*) inside views/AdminLayout.vue.
// visibleNavGroups({ scope }) keeps each shell from rendering the other half;
// the router stamps requiresAdmin over the whole /admin subtree.
//
// `section` is a display-only label: AppShell renders one labeled block per
// consecutive run of the same section, so a 16-item group reads as a handful
// of recognizable areas instead of one flat list. It carries no routing or
// role semantics — paths, order of groups and requiredRole stay the authority.
import {
  Aim,
  ChatDotRound,
  ChatDotSquare,
  Collection,
  Connection,
  Cpu,
  DataAnalysis,
  DataLine,
  Document,
  Download,
  Folder,
  Grid,
  Guide,
  HomeFilled,
  Key,
  Link,
  Lock,
  Message,
  Monitor,
  Money,
  PriceTag,
  Share,
  Setting,
  Shop,
  ShoppingBag,
  SetUp,
  Tickets,
  User,
  Wallet,
} from '@element-plus/icons-vue';
import { ROLE } from '@/auth/roles';
import { hasRole } from '@/auth/permissions';

// requiredRole is a floor on the whole group: every item in it needs at least
// that tier. Entries used to carry a `daemon` namespace flag that auto-hid them
// when that namespace returned 404 — that made 工作流/插件市场 vanish from the
// sidebar whenever the ai-backend daemon was down, which read as "the feature
// was deleted". The flag is gone: every declared page is always visible, and a
// page whose backend is unavailable reports that itself (its own error state)
// instead of the sidebar silently hiding the entry.
export const NAV = [
  {
    label: '用户中心',
    requiredRole: ROLE.USER,
    items: [
      { path: '/home', label: '用户首页', icon: HomeFilled, section: '对话与创作', desc: '工作台总览与快速开始' },
      {
        path: '/chat',
        label: 'AI 对话',
        icon: ChatDotSquare,
        section: '对话与创作',
        desc: '与小K对话：写代码、读图、查资料',
      },
      { path: '/features', label: '功能索引', icon: Guide, section: '对话与创作', desc: '按类别浏览 khy 的全部能力' },
      { path: '/messages', label: '消息中心', icon: Message, section: '对话与创作', desc: '跨会话消息、未读与通知偏好' },
      { path: '/prompts', label: '提示词库', icon: Collection, section: '对话与创作', desc: '保存与复用常用提示词' },
      {
        path: '/projects',
        label: '项目工作区',
        icon: Folder,
        section: '项目与能力',
        desc: '命名的多文件夹编码工作区（对齐 Hermes coding projects）',
      },
      {
        path: '/workflows',
        label: '工作流',
        icon: Share,
        section: '项目与能力',
        desc: '可视化编排多步自动化流程',
      },
      { path: '/khyos', label: 'KHY OS 内核', icon: Cpu, section: '项目与能力', desc: '内核终端与系统级操作' },
      {
        path: '/envs',
        label: '开发环境',
        icon: SetUp,
        section: '项目与能力',
        desc: '盘点已装工具链与版本、一键安装缺失项、清单导出/导入（换电脑一键恢复）',
      },
      {
        path: '/marketplace',
        label: '插件市场',
        icon: Shop,
        section: '项目与能力',
        desc: '导入 OpenAPI 插件扩展能力',
      },
      {
        path: '/eco-markets',
        label: '生态市场',
        section: '项目与能力',
        // ShoppingBag，不是 Collection：Collection 已经是「提示词库」的图标，
        // 两个不同入口共用一个图标在侧栏里分不开。与「插件市场」的 Shop 也是
        // 有意区分的两件东西（这里是外部生态的勘察编目，那边是 OpenAPI 插件）。
        icon: ShoppingBag,
        desc: '各外部生态独立成市：条目、兼容判定与导入路由一页可查',
      },
      { path: '/keys', label: '我的网关', icon: Connection, section: '项目与能力', desc: '查看我的模型接入与密钥' },
      { path: '/proxies', label: '代理管理', icon: Link, section: '项目与能力', desc: '粘贴订阅链接，导入代理节点订阅组' },
      {
        path: '/downloads',
        label: '下载客户端',
        icon: Download,
        section: '资源与账户',
        desc: '桌面版与安卓版安装包，网页/桌面/APK 四端互跳',
      },
      {
        path: '/tasks',
        label: '任务监控',
        section: '资源与账户',
        // Monitor 与「管理控制台 → 监控中心」共用：两者不是同一件事（那边是
        // 平台指标归因，这边是本机在跑/排队的具体活儿），但同一抽象用同一图标
        // 反而好认，且分处两个外壳不会并排出现。
        icon: Monitor,
        desc: '只读查看本进程在跑的会话工具调用与队列/后台任务，可展开详情',
      },
      {
        path: '/security',
        label: '账户安全',
        icon: Lock,
        section: '资源与账户',
        desc: '改密、密保问题、生物识别与登录会话审计',
      },
      {
        path: '/markdown',
        label: 'Markdown',
        icon: Document,
        section: '工具',
        desc: '所见即所得 Markdown 编辑（无需登录）',
      },
    ],
  },
  {
    label: '管理控制台',
    requiredRole: ROLE.ADMIN,
    items: [
      { path: '/admin/overview', label: '总览', icon: DataAnalysis, section: '总览与评测', desc: '系统全局指标与健康状态' },
      {
        path: '/admin/gui-eval',
        label: 'GUI 评测',
        icon: Aim,
        section: '总览与评测',
        desc: 'GUI Agent 任务定义、执行与自动评分',
      },
      {
        path: '/admin/web-frontend-eval',
        label: '前端标注',
        icon: DataLine,
        section: '总览与评测',
        desc: '2D/3D Web 前端轨迹数据标注与 QC',
      },
      { path: '/admin/models', label: '网关管理', icon: Connection, section: '网关与渠道', desc: '模型编排、密钥池与供应商' },
      {
        path: '/admin/channels',
        label: '渠道 API',
        icon: Key,
        section: '网关与渠道',
        desc: '各 AI 渠道端点、加密 Key 与 Agent 配置指南',
      },
      { path: '/admin/bridge', label: '桥接渠道', icon: Link, section: '网关与渠道', desc: '桥接 Token 与 OAuth 渠道' },
      {
        path: '/admin/settings/wx',
        label: '微信绑定',
        icon: ChatDotRound,
        section: '网关与渠道',
        desc: '微信个人号扫码绑定与账号→工作空间/Agent 路由',
      },
      { path: '/admin/accounts', label: '账号池', icon: User, section: '账号与商业化', desc: '统一调度的账号与负载均衡' },
      {
        path: '/admin/assets-customers',
        label: '资产与客户',
        icon: Wallet,
        section: '账号与商业化',
        desc: '客户、令牌与资产管理',
      },
      { path: '/admin/payments', label: '支付订单', icon: Money, section: '账号与商业化', desc: '额度充值下单、扫码支付与到账' },
      { path: '/admin/pricing', label: '计费定价', icon: PriceTag, section: '账号与商业化', desc: '模型计费与定价策略' },
      { path: '/admin/usage', label: '用量日志', icon: Tickets, section: '监控与运营', desc: '调用明细与用量审计' },
      { path: '/admin/monitor', label: '监控中心', icon: Monitor, section: '监控与运营', desc: '实时监控与归因追溯' },
      {
        path: '/admin/tasks',
        label: '任务看板',
        icon: Grid,
        section: '监控与运营',
        desc: '大型任务按「执行体泳道 × 状态列」编排，支持暂停/恢复/取消',
      },
      { path: '/admin/settings', label: '统一设置', icon: Setting, section: '平台设置', desc: '平台级配置与开关' },
    ],
  },
];

// Sidebar filter. Role gates are re-checked by the router guard on navigation,
// so a hand-typed hidden path lands on /403 instead of a blank page. Daemon
// availability is deliberately NOT re-checked there: a deep link to a hidden
// daemon page still loads, and that page reports its own 404 rather than being
// bounced.
//
// `daemon` is a record of namespace -> availability. An item with `daemon` set
// is hidden only when its namespace is explicitly false; anything unknown stays
// visible, so a probe hiccup can never hide the whole sidebar.
export function visibleNavGroups(user, daemon = {}, { scope } = {}) {
  return NAV.filter((group) => {
    const floor = group.requiredRole ?? ROLE.USER;
    // scope splits the two shells: the user shell renders only groups below the
    // admin tier, the admin shell only the admin-tier groups. Unset = old
    // behaviour (both halves), kept for callers that genuinely want everything.
    if (scope === 'user' && floor >= ROLE.ADMIN) return false;
    if (scope === 'admin' && floor < ROLE.ADMIN) return false;
    return hasRole(user, floor);
  })
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => !item.daemon || daemon[item.daemon] !== false),
    }))
    .filter((group) => group.items.length > 0);
}

export const NAV_PATHS = NAV.flatMap((group) => group.items.map((item) => item.path));

// Header title lookup. Detail routes are not declared here, so this returns null
// and the caller falls back to the brand text.
export function navLabelFor(path) {
  for (const group of NAV) {
    const hit = group.items.find((item) => item.path === path);
    if (hit) return hit.label;
  }
  return null;
}
