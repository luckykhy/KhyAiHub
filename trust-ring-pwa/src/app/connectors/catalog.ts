import {
  BarChart3,
  BookOpen,
  Building2,
  Cloud,
  Database,
  LineChart,
  Map,
  Network,
  TrendingUp,
  Wallet,
  type LucideIcon,
} from 'lucide-react'

export type ConnectorAccess = 'public' | 'oauth' | 'credential' | 'payment'

export interface ConnectorCategory {
  id: string
  title: string
  hint: string
}

export interface ConnectorInfo {
  id: string
  connectorId: string
  name: string
  categoryId: string
  tagline: string
  description: string
  access: ConnectorAccess
  accessLabel: string
  /** 当前安装包是否已经完成运行时接入；未就绪的能力只在首次使用时连接 */
  ready: boolean
  statusLabel: string
  capabilities: string[]
  usage: string
  icon: LucideIcon
}

export const CONNECTOR_CATEGORIES: ConnectorCategory[] = [
  { id: 'finance', title: '金融研究', hint: '行情、投研与知识检索' },
  { id: 'life', title: '出行与支付', hint: '地图与支付服务' },
  { id: 'data', title: '电商与企业数据', hint: 'TikTok 电商、数据采集与企业信息' },
  { id: 'work', title: '工作与文件', hint: '思维导图与云盘' },
]

export const CONNECTORS: ConnectorInfo[] = [
  {
    id: 'orientfutures_kb',
    connectorId: 'ic_orientfutures_kb',
    name: '东方证券期货知识库',
    categoryId: 'finance',
    tagline: '投研知识、手续费与保证金业务入口',
    description:
      '检索东方证券期货已审核的投研知识内容，阅读章节原文，查看手续费标准、保证金参数、云开户与智达 App 等业务入口。',
    access: 'public',
    accessLabel: '免授权',
    ready: true,
    statusLabel: '用时读取',
    capabilities: ['投研知识目录', '章节原文', '手续费与保证金入口', '云开户与智达 App 入口'],
    usage: '不需要登录，也不会提前加载；首次点开知识库时才读取目录，打开章节时才读取正文。',
    icon: BookOpen,
  },
  {
    id: 'ifind',
    connectorId: 'ic_ifind',
    name: '同花顺 iFinD',
    categoryId: 'finance',
    tagline: '股票摘要、证券指标与市场统计',
    description:
      '接入同花顺 iFinD 官方数据能力，用于查询股票摘要、证券指标、高频行情、宏观与行业经济指标、公告新闻与智能选券。',
    access: 'credential',
    accessLabel: '账号连接',
    ready: false,
    statusLabel: '用时连接',
    capabilities: ['股票摘要', '证券指标', '实时行情快照', '公告与资讯检索', '智能选券', '市场统计'],
    usage: '首次使用时再连接；运行时由平台代持凭据，不在页面里输入或保存密钥。',
    icon: BarChart3,
  },
  {
    id: 'tushare',
    connectorId: 'ic_tushare',
    name: 'Tushare',
    categoryId: 'finance',
    tagline: 'A 股日线、基础资料与交易日历',
    description:
      '查询 A 股日线行情、股票基础信息、交易日历与每日估值指标，支持自选组合只读查询与目录浏览。',
    access: 'credential',
    accessLabel: '账号连接',
    ready: false,
    statusLabel: '用时连接',
    capabilities: ['A 股日线行情', '股票基础信息', '交易日历', '每日估值指标', '接口目录'],
    usage: '首次使用时再连接；日线接口需 120 积分起，其余常见接口通常需 2000 积分起。',
    icon: LineChart,
  },
  {
    id: 'amap',
    connectorId: 'ic_amap_jsapi',
    name: '高德地图',
    categoryId: 'life',
    tagline: '地理编码、天气、路线与周边检索',
    description:
      '提供地址转坐标、坐标反查、天气查询、骑行 / 步行 / 驾车 / 公交路线规划、距离测量与 POI 搜索。',
    access: 'credential',
    accessLabel: '服务连接',
    ready: false,
    statusLabel: '用时连接',
    capabilities: ['地理编码', '天气查询', '路线规划', '距离测量', 'POI 搜索'],
    usage: '首次使用时再连接；服务凭据由平台连接器配置代持，不会写进页面。',
    icon: Map,
  },
  {
    id: 'fastmoss',
    connectorId: 'ic_fastmoss',
    name: 'FastMoss TikTok Shop 数据分析',
    categoryId: 'data',
    tagline: 'TikTok 商品、达人与店铺趋势',
    description:
      '查看 TikTok Shop 的商品、达人、视频与店铺表现，用于发现类目爆品、带货达人和增长趋势。',
    access: 'oauth',
    accessLabel: '账号授权',
    ready: false,
    statusLabel: '用时连接',
    capabilities: ['商品分析', '达人分析', '视频表现', '店铺趋势'],
    usage: '首次使用时再打开官方授权页，用自己的 FastMoss 账号授权，授权完成前不读取任何数据。',
    icon: TrendingUp,
  },
  {
    id: 'xmind',
    connectorId: 'ic_xmind',
    name: 'XMind 思维导图',
    categoryId: 'work',
    tagline: '创建、读取与整理思维导图',
    description:
      '把想法整理成思维导图，支持查看已有导图、读取节点并在授权后继续编辑；删除类操作会先确认。',
    access: 'oauth',
    accessLabel: '账号授权',
    ready: false,
    statusLabel: '用时连接',
    capabilities: ['查看导图', '读取节点', '创建与编辑结构', '删除前确认'],
    usage: '首次使用时再打开官方授权页；任何创建、编辑或删除都会先征得你的确认。',
    icon: Network,
  },
  {
    id: 'baidu_netdisk',
    connectorId: 'ic_baidu_netdisk',
    name: '百度网盘',
    categoryId: 'work',
    tagline: '把文件保存到自己的网盘应用目录',
    description:
      '使用你自己的百度网盘账号授权，把文件保存到本人网盘应用目录，单文件最大 50 MiB，按分片安全上传。',
    access: 'oauth',
    accessLabel: '账号授权',
    ready: false,
    statusLabel: '用时连接',
    capabilities: ['授权连接', '剩余空间检查', '分片上传', '保存确认'],
    usage: '首次使用时再授权自己的百度网盘账号；上传前会先检查空间并确认文件。',
    icon: Cloud,
  },
  {
    id: 'bazhuayu',
    connectorId: 'ic_bazhuayu',
    name: '八爪鱼数据采集',
    categoryId: 'data',
    tagline: '云端采集网页数据并取回结果',
    description:
      '选择模板或规则创建云端采集任务，查看运行进度，完成后再把采集到的数据取回来。',
    access: 'oauth',
    accessLabel: '账号授权',
    ready: false,
    statusLabel: '用时连接',
    capabilities: ['模板检索', '任务列表', '启动与停止', '进度查看', '结果导出'],
    usage: '首次使用时再授权你的八爪鱼云采集账号；开始任务和导出前都会先确认范围。',
    icon: Database,
  },
  {
    id: 'tyc',
    connectorId: 'ic_tyc',
    name: '天眼查',
    categoryId: 'data',
    tagline: '企业工商、股东、风险与关联关系',
    description:
      '搜索企业并查看工商登记、股东与主要人员、风险与知识产权，也能沿集团和关联关系继续查看。',
    access: 'oauth',
    accessLabel: '账号授权',
    ready: false,
    statusLabel: '用时连接',
    capabilities: ['企业检索', '工商信息', '股东与主要人员', '风险与知识产权'],
    usage: '首次使用时再授权自己的天眼查账号；查询范围与可能消耗的额度会先说明。',
    icon: Building2,
  },
  {
    id: 'alipay',
    connectorId: '',
    name: '支付宝',
    categoryId: 'life',
    tagline: '按需接入的收款与权益能力',
    description:
      '用于商品展示、购买与权益核销等真实收款场景；未确认前不会展示收款码，也不会模拟支付。',
    access: 'payment',
    accessLabel: '支付服务',
    ready: false,
    statusLabel: '用时连接',
    capabilities: ['商品与购买入口', '权益校验', '额度核销', '支付回跳'],
    usage: '只有确认需要真实收款并完成连接后才启用；平时不连接、不展示收款入口。',
    icon: Wallet,
  },
]

export function getConnector(id: string): ConnectorInfo | undefined {
  return CONNECTORS.find((item) => item.id === id)
}

export const CONNECTOR_COUNT = CONNECTORS.length
export const READY_CONNECTOR_COUNT = CONNECTORS.filter((item) => item.ready).length
