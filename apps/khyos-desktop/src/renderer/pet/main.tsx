/**
 * 独立桌宠窗的入口。刻意什么都不挂：没有路由、没有全局状态、没有 i18n ——
 * 这个窗存在的意义是「一帧都不许等」，任何共享初始化都是白付的首帧成本。
 */
import { createRoot } from 'react-dom/client'
import { PetRoot } from './PetRoot'

const container = document.getElementById('root')
if (!container) throw new Error('桌宠窗缺少 #root 容器')
createRoot(container).render(<PetRoot />)
