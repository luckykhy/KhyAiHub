// .md 文件关联的跨进程契约（main / preload / renderer 三方共用）。
//
// 状态形状与后端 services/mdAssociation.js 的 getStatus() 逐字段对应——桌面端不做
// 第二套判定（「算不算已注册」由注册表实读回答），这里只是它的 TS 影子。
// 值语义真源在后端；改字段先改后端，否则桌面端会把旧形状当新形状渲染。

export type MdAssociationStatus = {
  platform: string
  supported: boolean
  /** KHY_MD_EDITOR 总闸（default-on） */
  gate?: boolean
  progId?: string
  exts?: string[]
  toolsDir?: string | null
  /** 权威探测：ProgID 键是否在（win32）/ desktop 文件是否在（linux） */
  registered?: boolean
  /** 每个扩展名的默认打开方式是否指向 khyosMarkdown */
  defaultFor?: Record<string, boolean>
  /** win32：KhyosMarkdown.exe 能否找到 node（找不到则双击静默失败） */
  nodeReady?: boolean
  /** 不可用的一句话原因（平台不支持 / 门控关 / 拓展缺失） */
  reason?: string
}

export type MdAssociationSnapshot = {
  ok: boolean
  status?: MdAssociationStatus
  error?: string
}

export type MdAssociationActionResult = MdAssociationSnapshot & {
  /** 服务层识别码（tools-missing / nonzero-exit / idle-timeout …） */
  reason?: string
  /** 脚本原始输出（排障用） */
  output?: string
}
