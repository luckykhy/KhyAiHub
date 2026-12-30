// 会话快照 → 侧栏一行的整形（纯函数）。
//
// 消费者有两个：host 的 session.list 转发、main 的直读快路径（sessionCatalog）。
// 两边读的是同一个 sessionPersistence.js、同一份磁盘快照，所以**整形必须只有
// 这一份**：标题回退口径一漂，同一个会话在两条通路上就会是两个名字。

import { extractHumanUserText, sanitizeSessionTitle } from './desktopDisplaySafety.ts'

export type SessionRowInput = {
  title?: string
  firstUserMessage?: string
}

/**
 * 补齐侧栏需要的两个显示字段。
 *
 * title：占位符（(untitled) 之类）回退到首条用户消息，口径见 sanitizeSessionTitle。
 * firstUserMessage：先剥掉注入的脚手架文本，否则侧栏搜索会命中模型看的提示词
 * 而不是人问的那句话。
 */
export function shapeSessionRow<T extends SessionRowInput>(
  session: T,
): T & { title: string; firstUserMessage: string } {
  const firstUserMessage = extractHumanUserText(session.firstUserMessage)
  return {
    ...session,
    title: sanitizeSessionTitle(session.title, firstUserMessage),
    firstUserMessage,
  }
}
