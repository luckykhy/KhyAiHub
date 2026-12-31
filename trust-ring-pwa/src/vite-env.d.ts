/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 平台构建时注入的支付 API 基址；预览走同源代理 */
  readonly VITE_PAY_BASE?: string
  /** 后端接口基址；留空表示走平台 mock / 相对路径 */
  readonly VITE_API_BASE?: string
  /** 'true' 时使用本地 mock 数据（默认 true） */
  readonly VITE_USE_MOCK?: string
  /** 项目完整 ID（p_...），平台注入；用途与核验见 references/12-runtime-config.md，存储命名空间取自 VITE_PWA_RUNTIME.publicAppId */
  readonly VITE_PROJECT_ID?: string
  /** '1' 时构建 Khy 客户端内嵌版（信任环 H5 放进 Khy Flutter APK 的 assets） */
  readonly VITE_KHY_EMBED?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

/**
 * 应用函数（AppFunctions）运行时，由 vite.shared.ts 的插件在构建期生成：
 * capsule/functions 存在时导出真实的 handler / 函数规格，否则 supported=false。
 */
declare module 'virtual:app-functions' {
  export const supported: boolean
  export const methods: Readonly<Record<string, string>>
  export const specs: Readonly<
    Record<string, {
      hostCapabilities: string[]
      allowedHosts: string[]
      timeoutMs: number
      parameters: Array<{ name: string; type: string; required?: boolean; nullable?: boolean }>
    }>
  >
  export const types: Readonly<Record<string, { properties?: Array<{ name: string; type: string; required?: boolean; nullable?: boolean }> }>>
  export const handlers: Readonly<Record<string, (args: unknown, ctx: unknown) => unknown>>
}

/** 构建期注入：工程是否声明了 capsule/functions（canIUse('functions.invoke') 用它如实回答） */
declare const __PORTABLE_APP_FUNCTIONS__: boolean
