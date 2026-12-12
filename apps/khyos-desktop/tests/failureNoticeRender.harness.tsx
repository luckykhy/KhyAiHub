// failureNoticeRender.harness.tsx — 失败通知卡片的服务端渲染挂载点。
//
// 为什么用 SSR：本包没有 jsdom（与 controlCardPlacement.harness.tsx 同一理由），
// react-dom/server 出**真实**标记，验的是「这段后端文案进 MessageBubble 之后到底
// 被拆成几行、有没有行被吞」。打包必须走 esbuild CLI 子进程（同文件注释：同进程
// buildSync 会留下句柄让 node --test 不退出）。
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider } from 'react-redux'
import { store } from '../src/renderer/state/store'
import { MessageList } from '../src/renderer/components/message/MessageBubble'
import { setMessages, clearMessages } from '../src/renderer/state/messageSlice'
import { clearExecutions } from '../src/renderer/state/toolExecutionSlice'

// 取自后端真跑输出（renderCliFailureEnvelope + buildChannelFailureAdvice），与
// tests/failureNoticeParse.test.cjs 同一份样本：22 个非空行。
export const INCIDENT = [
  '⚠ 本次请求未能完成 —— 目标通道不可用',
  '[CHANNEL_UNAVAILABLE]',
  '通道: api [cancelled] — 请求超时 (504): 上游在时限内没有返回结果',
  '→ 运行 `khy gateway status` 查看各通道实测状态',
  '→ 运行 `khy gateway model` 改选可用通道',
  '',
  '真实失败原因:',
  '- api [cancelled]: 请求超时 (504): 上游在时限内没有返回结果。请稍后重试；若持续超时请检查 /proxy 代理配置并运行 khy gateway status 检查通道',
  '▸ 另有 11 个通道未参与本次请求（未安装/未启用或失败冷却中）：kiro, cursor, trae 等 11 个',
  '',
  '⚠ 通道失败原因与下一步:',
  '  → 首选通道 "api" 已被钉选(strict 生效,显式钉选),本轮失败不会自动回退到其它可用通道',
  '',
  '所有 AI 通道均不可用。',
  '',
  '免费方案 (推荐):',
  '  • Kiro IDE — 免费 Claude 4 额度: https://kiro.dev',
  '  • Ollama 本地模型 — 无需网络，运行 /models 安装',
  '',
  '快速配置:',
  '  • ai config — 配置 API 密钥',
  '  • /proxy — 配置代理 (Clash/VPN)',
].join('\n')

/** 把一条助手消息灌进 store，SSR 出整棵消息列表的标记。 */
export function renderMarkup(content: string) {
  store.dispatch(clearMessages())
  store.dispatch(clearExecutions())
  store.dispatch(
    setMessages({
      sessionId: 's1',
      messages: [
        { id: 'u1', role: 'user', content: '这是什么模型', timestamp: 1, status: 'complete' },
        { id: 'a1', role: 'assistant', content, timestamp: 2, status: 'complete' },
      ],
    })
  )
  return renderToStaticMarkup(
    <Provider store={store}>
      <MessageList onQuickAction={() => {}} showReasoning={false} />
    </Provider>
  )
}
