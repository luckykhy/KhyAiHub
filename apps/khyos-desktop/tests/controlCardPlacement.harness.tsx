// controlCardPlacement.harness.tsx — MessageList 的服务端渲染挂载点。
//
// 为什么不用 jsdom：本包 devDependencies 里没有 jsdom（pnpm 不提升，require 不到），
// 现有的 jsdom 型 DOM 测试（toolExecutionPlacement 等）因此整文件红着。本文件改用
// react-dom/server 出**真实**渲染标记来验结构，不引入新依赖、也不新添一处红。
//
// 注意 SSR 的边界：工具执行面板是 React.lazy，服务端只出 Suspense fallback，
// 所以断言只围绕「审批卡落在滚动容器的内容列里、排在本轮消息行之后」，
// 不依赖面板本体。
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider } from 'react-redux'
import { store } from '../src/renderer/state/store'
import { MessageList } from '../src/renderer/components/message/MessageBubble'
import { ElicitationPanel } from '../src/renderer/components/message/ElicitationPanel'
import { setMessages, clearMessages } from '../src/renderer/state/messageSlice'
import {
  beginToolTurn,
  startToolExecution,
  clearExecutions,
} from '../src/renderer/state/toolExecutionSlice'

// 真卡片（不是贴图占位）：测的就是它渲染出来以后落在哪。
export function makeControlCard() {
  return (
    <ElicitationPanel
      questions={[
        {
          id: 'decision',
          question: '允许 Agent 执行 httpRequest？目标：{"tool":"httpRequest"}',
          options: ['允许本次', '始终允许', '拒绝'],
          allowCustom: false,
        },
      ]}
      onSubmit={() => {}}
      onDismiss={() => {}}
    />
  )
}

const USER_TEXT = 'github上自动选择模型的智能体有哪些'

/**
 * 灌一轮「用户提问 + 空助手轮 + 一个在跑的工具执行」，SSR 出整棵消息列表的标记。
 *
 * @param withCard 是否带待决的审批/提问卡
 */
export function renderMarkup(withCard: boolean) {
  store.dispatch(clearMessages())
  store.dispatch(clearExecutions())
  store.dispatch(setMessages({
    sessionId: 's1',
    messages: [
      { id: 'u1', role: 'user', content: USER_TEXT, timestamp: 1, status: 'complete' },
      { id: 'a1', role: 'assistant', content: '', timestamp: 2, status: 'streaming' },
    ],
  }))
  store.dispatch(beginToolTurn({ messageId: 'a1' }))
  store.dispatch(startToolExecution({
    id: 'c1',
    name: 'httpRequest',
    input: { url: 'https://api.github.com/search/repositories?q=llm+router' },
    requiresConfirmation: false,
  }))
  return renderToStaticMarkup(
    <Provider store={store}>
      <MessageList
        onQuickAction={() => {}}
        showReasoning={false}
        controlCard={withCard ? makeControlCard() : undefined}
        controlPending={withCard}
      />
    </Provider>
  )
}

export { USER_TEXT }
