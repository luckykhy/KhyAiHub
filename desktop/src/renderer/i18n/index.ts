// khy-canary: Khy-20261102-338-NY0PA951
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zhCN from './zh-CN.json'
import enUS from './en-US.json'

i18n.use(initReactI18next).init({
  resources: {
    'zh-CN': { translation: zhCN },
    'en-US': { translation: enUS },
  },
  lng: 'zh-CN',
  // 分级翻译（dsh-go 方案阶段 4）：en-US 覆盖高频聊天面键，缺失键优雅回退
  // zh-CN（不做半吊子全量翻译制造中英混杂）。语言切换走 settings 的 desktopLocale。
  fallbackLng: { 'en-US': ['en-US', 'zh-CN'], 'zh-CN': ['zh-CN'] },
  interpolation: { escapeValue: false },
  saveMissing: true,
  missingKeyHandler: (lng, ns, key) => { if (import.meta.env.DEV) console.error('[i18n] MISSING KEY: ' + ns + ':' + key + ' (' + lng + ')') }
})

export default i18n
