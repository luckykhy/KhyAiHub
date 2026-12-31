<template>
  <div class="ai-chat-page">
    <!-- 历史对话侧栏：新对话 + 最近对话列表（后端持久化，按用户隔离） -->
    <aside class="chat-sidebar" :class="{ 'is-collapsed': sidebarCollapsed }">
      <div class="chat-sidebar-top">
        <el-button class="chat-new-btn" type="primary" :icon="Plus" @click="newConversation"
          >新对话</el-button
        >
        <el-button
          class="chat-collapse-btn"
          text
          :icon="Fold"
          title="收起对话列表"
          @click="sidebarCollapsed = true"
        />
      </div>
      <!-- 项目工作区过滤：选中某项目 → 侧栏仅显示该项目对话，新对话归属该项目 -->
      <el-select
        class="chat-project-select"
        :model-value="activeProjectId ?? ''"
        placeholder="全部项目"
        clearable
        size="small"
        @update:model-value="onProjectChange"
      >
        <el-option label="全部项目" value="" />
        <el-option
          v-for="p in projectList"
          :key="p.id"
          :label="(p.icon ? p.icon + ' ' : '') + p.name"
          :value="p.id"
        />
      </el-select>
      <div class="chat-sidebar-label">
        <span>最近对话</span>
        <button
          type="button"
          class="chat-new-group-btn"
          title="新建分组"
          aria-label="新建分组"
          @click="newGroup"
        >
          <el-icon><Plus /></el-icon>
        </button>
      </div>
      <div
        v-loading="listLoading"
        class="chat-conv-list"
        :class="{ 'is-dragging': dragState.active }"
      >
        <template v-for="folder in folderedView" :key="`${folder.type}:${folder.id}`">
          <!-- Top-level folder: a project (or "未归属项目"). Always collapsible. -->
          <div
            class="chat-folder-head"
            role="button"
            :tabindex="0"
            :aria-label="`折叠 ${folder.name}`"
            @click="toggleFolder(folder.type, folder.id)"
            @keydown.enter.prevent="toggleFolder(folder.type, folder.id)"
            @keydown.space.prevent="toggleFolder(folder.type, folder.id)"
          >
            <el-icon class="chat-folder-caret">
              <CaretBottom v-if="!isFolderCollapsed(folder.type, folder.id)" />
              <CaretRight v-else />
            </el-icon>
            <span class="chat-folder-icon">
              <FolderOpened v-if="folder.type === 'project'" />
              <Folder v-else />
            </span>
            <span class="chat-folder-name" :title="folder.name">{{ folder.name }}</span>
            <span class="chat-folder-count">{{
              folder.subGroups.reduce((n, sg) => n + sg.items.length, 0) + folder.items.length
            }}</span>
          </div>

          <div
            v-show="!isFolderCollapsed(folder.type, folder.id)"
            class="chat-folder-body"
          >
            <!-- Custom sub-groups inside this project. -->
            <template v-for="sg in folder.subGroups" :key="`g:${sg.id}`">
              <div
                class="chat-subfolder-head"
                role="button"
                :tabindex="0"
                :aria-label="`折叠分组 ${sg.name}`"
                @click="toggleFolder('subgroup', sg.id)"
                @keydown.enter.prevent="toggleFolder('subgroup', sg.id)"
                @keydown.space.prevent="toggleFolder('subgroup', sg.id)"
              >
                <el-icon class="chat-folder-caret">
                  <CaretBottom v-if="!isFolderCollapsed('subgroup', sg.id)" />
                  <CaretRight v-else />
                </el-icon>
                <span class="chat-folder-icon"><Folder /></span>
                <span class="chat-subfolder-name" :title="sg.name">{{ sg.name }}</span>
                <span class="chat-folder-count">{{ sg.items.length }}</span>
                <el-dropdown
                  trigger="click"
                  @command="(cmd) => (cmd === 'rename' ? renameConversationGroup(sg.groupRef) : deleteConversationGroup(sg.groupRef))"
                >
                  <button type="button" class="chat-folder-menu" @click.stop title="分组操作">
                    <el-icon><MoreFilled /></el-icon>
                  </button>
                  <template #dropdown>
                    <el-dropdown-menu>
                      <el-dropdown-item command="rename">重命名分组</el-dropdown-item>
                      <el-dropdown-item command="delete" divided>删除分组</el-dropdown-item>
                    </el-dropdown-menu>
                  </template>
                </el-dropdown>
              </div>
              <div v-show="!isFolderCollapsed('subgroup', sg.id)" class="chat-subfolder-body">
                <ChatConvRow
                  v-for="c in sg.items"
                  :key="c.id"
                  :conv="c"
                  :active="c.id === activeId"
                  :dragging="dragState.active && dragState.id === c.id"
                  :drag-active="dragState.active"
                  :groups="groups"
                  :relative-time="relativeTime"
                  @select="selectConversation"
                  @rename="renameConversation"
                  @delete="deleteConversation"
                  @move="(gid) => handleMoveToGroup(c.id, gid)"
                  @pressstart="(e) => onItemPointerDown(e, c)"
                />
              </div>
            </template>

            <!-- Loose conversations (no custom group) directly under the project. -->
            <ChatConvRow
              v-for="c in folder.items"
              :key="c.id"
              :conv="c"
              :active="c.id === activeId"
              :dragging="dragState.active && dragState.id === c.id"
              :drag-active="dragState.active"
              :groups="groups"
              :relative-time="relativeTime"
              @select="selectConversation"
              @rename="renameConversation"
              @delete="deleteConversation"
              @move="(gid) => handleMoveToGroup(c.id, gid)"
              @pressstart="(e) => onItemPointerDown(e, c)"
            />
          </div>
        </template>
        <div v-if="!conversations.length && !listLoading" class="chat-conv-empty">暂无历史对话</div>
      </div>
    </aside>

    <div class="chat-main">
      <div class="chat-header">
        <el-button
          v-if="sidebarCollapsed"
          class="chat-expand-btn"
          text
          :icon="Expand"
          title="展开对话列表"
          @click="sidebarCollapsed = false"
        />
        <h2 class="khy-page-title">AI 对话</h2>
        <div class="chat-header-actions">
          <el-button plain title="查看点评统计与系统学到的回答偏好" @click="openFeedbackInsight">
            <el-icon><DataLine /></el-icon> 反馈
          </el-button>
          <el-dropdown trigger="click" @command="handleExportCommand">
            <!-- 页头动作区统一按 default 尺寸:此前「导出」是 small,紧邻的
                 「可用模型」与两个 el-select 是 default,中等宽度下按钮高度不齐。 -->
            <el-button plain title="导出对话">
              <el-icon><Download /></el-icon> 导出
            </el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="md">导出为 Markdown</el-dropdown-item>
                <el-dropdown-item command="html">导出为 HTML</el-dropdown-item>
                <el-dropdown-item command="json">导出为 JSON</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
        <div class="chat-config">
          <div class="model-selector">
            <el-select
              ref="modelSelectRef"
              v-model="selectedModel"
              placeholder="选择模型（F2 切换最近）"
              size="default"
              filterable
              :filter-method="filterModels"
              :loading="modelsLoading"
              @focus="reloadModels"
              @change="onModelChange"
              @keydown.f2.prevent="cycleRecentModel"
            >
              <el-option label="自动选择" value="" />
              <el-option-group
                v-if="recentModels.length"
                label="最近使用"
              >
                <el-option
                  v-for="m in recentModels"
                  :key="`recent-${m.adapter}/${m.id}`"
                  :label="m.name || m.id"
                  :value="`${m.adapter}/${m.id}`"
                >
                  <span>{{ m.name || m.id }}</span>
                  <el-tag size="small" type="info" class="model-recent-tag">最近</el-tag>
                  <el-tag
                    v-if="m.kind"
                    size="small"
                    :type="kindTagType(m.kind)"
                    class="model-kind-tag"
                    >{{ kindLabel(m.kind) }}</el-tag
                  >
                </el-option>
              </el-option-group>
              <el-option-group
                v-for="group in filteredModelGroups"
                :key="group.adapter"
                :label="group.source ? `${group.name} · ${group.source}` : group.name"
              >
                <el-option
                  v-for="m in group.models"
                  :key="m.id"
                  :label="m.name || m.id"
                  :value="`${group.adapter}/${m.id}`"
                >
                  <span>{{ m.name || m.id }}</span>
                  <el-tag
                    v-if="group.kind"
                    size="small"
                    :type="kindTagType(group.kind)"
                    class="model-kind-tag"
                    >{{ kindLabel(group.kind) }}</el-tag
                  >
                  <el-tag v-if="m.isDefault" size="small" type="warning" class="model-default-tag"
                    >默认</el-tag
                  >
                  <el-tag
                    v-if="isNewBadge(m)"
                    size="small"
                    :type="newTagType()"
                    effect="dark"
                    class="model-new-tag"
                    >{{ newLabel() }}</el-tag
                  >
                  <el-tag
                    size="small"
                    :type="verifyTagType(m.verifyStatus)"
                    effect="plain"
                    class="model-verify-tag"
                    >{{ verifyLabel(m.verifyStatus) }}</el-tag
                  >
                </el-option>
              </el-option-group>
            </el-select>
          </div>
          <div class="model-panel-trigger">
            <el-button size="default" plain @click="openModelPanel">可用模型</el-button>
          </div>
          <div class="transport-selector">
            <el-select v-model="transportMode" placeholder="传输方式" size="default">
              <el-option label="HTTP 流式" value="stream" />
              <el-option label="WebSocket" value="ws" />
            </el-select>
          </div>
          <RouteModeSelect v-model="routeMode" />
          <el-tooltip
            v-if="connectionStatus !== 'connected'"
            :content="daemonStatusTooltip"
            placement="bottom"
          >
            <button
              v-if="connectionStatus === 'failed'"
              type="button"
              class="daemon-health-chip daemon-health-failed"
              @click="onDaemonRetry"
            >
              <span class="daemon-health-dot" aria-hidden="true"></span>
              已停止重试 · 点此重试
            </button>
            <span
              v-else
              class="daemon-health-chip"
              :class="`daemon-health-${connectionStatus}`"
              role="status"
              :aria-label="`守护进程状态: ${connectionStatus}`"
            >
              <span class="daemon-health-dot" aria-hidden="true"></span>
              {{
                connectionStatus === 'checking'
                  ? '检测中'
                  : connectionStatus === 'reconnecting'
                    ? '重连中'
                    : '已断开'
              }}
            </span>
          </el-tooltip>
          <el-popover
            v-if="contextStats && contextStats.contextWindow"
            placement="bottom-end"
            :width="320"
            trigger="hover"
          >
            <template #reference>
              <button
                type="button"
                :class="['ctx-usage-chip', ctxHealthClass(contextStats)]"
                aria-label="上下文用量"
              >
                <span class="ctx-usage-dot" aria-hidden="true"></span>
                <span class="ctx-usage-pct">{{ ctxPercentLabel(contextStats) }}</span>
              </button>
            </template>
            <div class="ctx-usage-panel">
              <div class="ctx-usage-head">
                <strong>上下文用量</strong>
                <span class="ctx-usage-sub">
                  {{ ctxFormatTokens(contextStats.totalTokens) }} /
                  {{ ctxFormatTokens(contextStats.contextWindow) }} （剩
                  {{ ctxFormatTokens(contextStats.remainingTokens) }}）
                </span>
              </div>
              <div
                class="ctx-usage-bar"
                role="img"
                :aria-label="`已用 ${ctxPercentLabel(contextStats)}`"
              >
                <!-- 这是**上下文用量表**（已用/窗口），不是「一段等待的进度」：值来自当前
                     会话的事实，没有在跑的操作可等。所以刻意**不加**渐进节拍 —— 把 72% 的
                     用量从 0% 爬到 72% 会让用户在这一段时间里读到自己只用了很少，那是误报。 -->
                <div
                  :class="['ctx-usage-fill', ctxHealthClass(contextStats)]"
                  :style="{ width: Math.min(100, Math.round(contextStats.percentage)) + '%' }"
                ></div>
              </div>
              <!-- 上下文上限滑杆（auto 模式的分母手动挡）。整块钉死在 maxKnown 就绪上：
                   el-slider 的 :max 未就绪时无从谈起，硬渲染只会让 :min=32768 撞上组件
                   默认 max=100 抛非法 props 告警（disabled 不消除非法 props，所以用不
                   渲染）；旧 daemon 不下发该字段时滑杆不出现，持久化过的上限值仍随请求
                   生效。下界取 >= 而非 >0：maxKnown 连滑杆下限都不到的退化区间里渲染
                   滑杆同样落入 min>max 非法 props，一并杜绝。 -->
              <div v-if="maxKnownCtxWindow >= CTX_LIMIT_SLIDER_MIN" class="ctx-usage-limit">
                <div class="ctx-usage-limit-head">
                  <span class="ctx-usage-limit-label">上下文上限</span>
                  <button
                    aria-label="重置为跟随模型"
                    class="ctx-usage-limit-reset"
                    type="button"
                    @click="resetContextLimit"
                  >
                    跟随模型
                  </button>
                </div>
                <el-slider
                  v-model="ctxLimitSliderModel"
                  :max="maxKnownCtxWindow"
                  :min="CTX_LIMIT_SLIDER_MIN"
                  @change="onContextLimitCommitted"
                />
                <div class="ctx-usage-limit-note">
                  拖动设置对话上下文上限，下一条消息生效；实际不超过当前模型窗口
                </div>
                <!-- 生效上限与滑杆刻意分两行：滑杆是「用户拖的目标」，这行是「本轮实际
                     分母」—— 拖到 1M 天花板而当前模型只有 200k 时两个数字不同源，
                     混在一行必被误读成一个。 -->
                <div class="ctx-usage-limit-effective">
                  生效上限：{{ ctxFormatTokens(contextStats.contextWindow) }}
                </div>
              </div>
              <!-- 缓存命中率（ZCode 对齐） -->
              <div
                v-if="contextStats.cacheHitRate != null && contextStats.cacheHitRate > 0"
                class="ctx-usage-cache"
              >
                <span class="ctx-usage-cache-label">缓存命中</span>
                <span
                  :class="[
                    'ctx-usage-cache-value',
                    contextStats.cacheHitRate >= 70
                      ? 'is-high'
                      : contextStats.cacheHitRate >= 40
                        ? 'is-mid'
                        : 'is-low',
                  ]"
                >
                  {{ Math.round(contextStats.cacheHitRate) }}%
                </span>
              </div>
              <ul
                v-if="contextStats.categories && contextStats.categories.length"
                class="ctx-usage-cats"
              >
                <li v-for="cat in contextStats.categories" :key="cat.name">
                  <span class="ctx-cat-name">{{ cat.name }}</span>
                  <span class="ctx-cat-tok">{{ ctxFormatTokens(cat.tokens) }}</span>
                </li>
              </ul>
              <div
                v-if="contextStats.suggestions && contextStats.suggestions.length"
                class="ctx-usage-hints"
              >
                <div
                  v-for="(s, si) in contextStats.suggestions"
                  :key="si"
                  :class="['ctx-usage-hint', s.severity === 'warning' ? 'is-warn' : 'is-info']"
                >
                  <span class="ctx-hint-glyph" aria-hidden="true">{{
                    s.severity === 'warning' ? '⚠' : 'ℹ'
                  }}</span>
                  <div class="ctx-hint-body">
                    <div class="ctx-hint-title">
                      {{ s.title }}
                      <span v-if="s.savingsTokens" class="ctx-hint-save"
                        >可省 ~{{ ctxFormatTokens(s.savingsTokens) }}</span
                      >
                    </div>
                    <div v-if="s.detail" class="ctx-hint-detail">{{ s.detail }}</div>
                  </div>
                </div>
              </div>
            </div>
          </el-popover>
        </div>
      </div>

      <div class="chat-layout">
        <el-card class="chat-card" shadow="hover">
          <div
            ref="chatContainer"
            class="chat-window"
            role="log"
            aria-live="polite"
            aria-label="对话记录"
          >
            <div v-if="!messages.length && !loading" class="chat-empty" role="status">
              <div class="chat-empty-icon" aria-hidden="true">
                <el-icon><ChatDotRound /></el-icon>
              </div>
              <p class="chat-empty-title">开始和小K对话</p>
              <p class="chat-empty-sub">写代码、查资料，或聊聊任何话题——可以从下面的例子开始</p>
              <div class="chat-empty-prompts">
                <div
                  v-for="group in groupedPrompts"
                  :key="group.category"
                  class="chat-empty-prompt-group"
                >
                  <span class="chat-empty-prompt-cat">{{ group.category }}</span>
                  <div class="chat-empty-prompt-btns">
                    <el-button
                      v-for="(p, pi) in group.items"
                      :key="p.title + pi"
                      round
                      size="small"
                      @click="useExample(p)"
                      >{{ p.title }}</el-button
                    >
                  </div>
                </div>
              </div>
            </div>
            <!-- 体积预算丢最老消息的提示。放在 v-for 之前：被丢掉的恰是最早那几条，
                 提示要出现在它们本该在的位置，而不是堆在当前最新一条下面。 -->
            <div v-if="persistDropNote" class="chat-drop-note">{{ persistDropNote }}</div>
            <div
              v-for="(msg, i) in displayMessages"
              :key="msg.id || i"
              :class="['chat-message-row', msg.role === 'user' ? 'user' : 'assistant']"
            >
              <el-tag
                :type="msg.role === 'user' ? 'primary' : 'success'"
                size="small"
                class="chat-role-tag"
              >
                {{ msg.role === 'user' ? '你' : msg.model || '小K' }}
              </el-tag>
              <div
                :class="[
                  'chat-bubble',
                  msg.role === 'user' ? 'chat-bubble-user' : 'chat-bubble-assistant',
                ]"
              >
                <!-- Parts-based 渲染器（Generative UI / Vercel AI SDK 对齐） -->
                <div
                  v-if="msg.role === 'assistant' && deriveParts(msg).length"
                  class="chat-parts-view"
                >
                  <div class="chat-parts-toolbar">
                    <button
                      type="button"
                      class="chat-parts-toggle"
                      @click="togglePartsView(msg)"
                    >
                      <!-- ◨/◧ 在部分字体缺失会退化成方框;统一用 EP 的 caret 图形。 -->
                      <el-icon class="chat-toggle-ico"><CaretRight /></el-icon>
                      {{ msg.usePartsView ? '经典视图' : '结构化视图' }}
                    </button>
                  </div>
                  <ChatPartsRenderer v-if="msg.usePartsView" :parts="deriveParts(msg)" />
                </div>

                <!-- 经典视图（默认） -->
                <template v-if="msg.role !== 'assistant' || !msg.usePartsView">
                <!-- 思考折叠块（ZCode / Claude Code 对齐） -->
                <div
                  v-if="msg.thinking && msg.thinking.length"
                  class="chat-thinking-block"
                >
                  <button
                    type="button"
                    class="chat-thinking-toggle"
                    :aria-expanded="msg.thinkingExpanded ? 'true' : 'false'"
                    @click="toggleThinking(msg)"
                  >
                    <el-icon class="chat-thinking-icon">
                      <CaretBottom v-if="msg.thinkingExpanded" />
                      <CaretRight v-else />
                    </el-icon>
                    <span class="chat-thinking-label">{{
                      msg.thinkingExpanded ? '收起思考过程' : '查看思考过程'
                    }}</span>
                  </button>
                  <div v-if="msg.thinkingExpanded" class="chat-thinking-content">
                    <pre
                      v-for="(t, ti) in msg.thinking"
                      :key="ti"
                      class="chat-thinking-line"
                    >{{ t }}</pre>
                  </div>
                </div>
                <div
                  v-if="msg.steps && msg.steps.length"
                  class="chat-tool-steps"
                  role="list"
                  aria-label="工具调用过程"
                >
                  <div
                    v-if="cachedToolProgress(msg.steps)"
                    class="chat-tool-progress"
                    :class="{ 'is-active': cachedToolProgress(msg.steps).active }"
                    role="status"
                    aria-live="polite"
                  >
                    <el-icon v-if="cachedToolProgress(msg.steps).active" class="is-spin"
                      ><Loading
                    /></el-icon>
                    <el-icon v-else><Select /></el-icon>
                    <span class="chat-tool-progress-label">{{
                      cachedToolProgress(msg.steps).label
                    }}</span>
                  </div>
                  <div
                    v-for="step in msg.steps"
                    :key="step.key"
                    class="chat-tool-step-wrap"
                    role="listitem"
                  >
                    <div :class="['chat-tool-step', `is-${step.status}`]">
                      <span class="chat-tool-step-icon" aria-hidden="true">
                        <!-- 三态图标：unknown 用中性问号，不再借用 CloseBold ——
                             一个从没被证实的结果不该长成一次失败。 -->
                        <el-icon v-if="step.status === 'running'" class="is-spin"
                          ><Loading
                        /></el-icon>
                        <el-icon v-else-if="step.status === 'ok'"><Select /></el-icon>
                        <el-icon v-else-if="step.status === 'unknown'"><QuestionFilled /></el-icon>
                        <el-icon v-else><CloseBold /></el-icon>
                      </span>
                      <span class="chat-tool-step-name">{{ step.tool }}</span>
                      <span
                        v-if="step.durationMs != null"
                        class="chat-tool-step-duration"
                        :title="`本步骤耗时 ${step.durationMs}ms`"
                        >{{ formatStepDuration(step.durationMs) }}</span
                      >
                      <span v-if="step.input" class="chat-tool-step-input" :title="step.input">{{
                        step.input
                      }}</span>
                      <span
                        v-if="step.status === 'unknown' && step.note"
                        class="chat-tool-step-note"
                        >{{ step.note }}</span
                      >
                      <span
                        v-if="step.result && !step.sections"
                        class="chat-tool-step-result"
                        :title="step.result"
                        >{{ step.result }}</span
                      >
                      <span v-else-if="step.sections" class="chat-tool-step-badge"
                        >{{ step.sections.length }} 节结构化输出</span
                      >
                      <button
                        v-if="step.inputFull || step.result"
                        type="button"
                        class="chat-tool-step-toggle"
                        :aria-expanded="step.expanded ? 'true' : 'false'"
                        :title="step.expanded ? '收起参数与结果' : '展开完整参数与结果'"
                        @click="toggleStepExpand(step)"
                      >
                        {{ step.expanded ? '收起' : '详情' }}
                        <el-icon class="chat-toggle-ico">
                          <CaretBottom v-if="step.expanded" />
                          <CaretRight v-else />
                        </el-icon>
                      </button>
                    </div>
                    <ToolDiffView v-if="step.diff" :diff="step.diff" embedded />
                    <div
                      v-if="step.expanded"
                      class="chat-tool-step-detail"
                      role="group"
                      aria-label="工具调用完整参数与结果"
                    >
                      <div v-if="step.inputFull" class="chat-tool-detail-block">
                        <div class="chat-tool-detail-label">参数</div>
                        <pre class="chat-tool-detail-body">{{ step.inputFull }}</pre>
                      </div>
                      <div v-if="step.result && !step.sections" class="chat-tool-detail-block">
                        <div class="chat-tool-detail-label">
                          {{
                            step.status === 'error'
                              ? '错误'
                              : step.status === 'unknown'
                                ? '未返回结果'
                                : '结果'
                          }}
                        </div>
                        <pre class="chat-tool-detail-body">{{ step.result }}</pre>
                      </div>
                    </div>
                    <div
                      v-if="step.sections"
                      class="chat-tool-output"
                      role="group"
                      aria-label="命令输出分节"
                    >
                      <div
                        v-for="(sec, si) in step.sections"
                        :key="si"
                        class="chat-tool-output-section"
                      >
                        <div v-if="sec.title" class="chat-tool-output-title">{{ sec.title }}</div>
                        <pre v-if="sec.body" class="chat-tool-output-body">{{ sec.body }}</pre>
                      </div>
                    </div>
                  </div>
                </div>
                <div v-if="msg.content" class="chat-bubble-text">{{ msg.content }}</div>
                <div v-if="msg.error" class="chat-error-card" role="alert">
                  <div class="chat-error-head">
                    <span class="chat-error-icon" aria-hidden="true">⚠</span>
                    <span class="chat-error-category">{{ msg.error.category }}</span>
                    <span class="chat-error-code">[{{ msg.error.code }}]</span>
                  </div>
                  <div v-if="msg.error.why" class="chat-error-row">
                    <span class="chat-error-label">为什么</span>
                    <span class="chat-error-value">{{ msg.error.why }}</span>
                  </div>
                  <div v-if="msg.error.how" class="chat-error-row">
                    <span class="chat-error-label">我可以怎么办</span>
                    <span class="chat-error-value">{{ msg.error.how }}</span>
                  </div>
                  <div class="chat-error-actions">
                    <el-button
                      v-if="msg.error.retryable"
                      text
                      size="small"
                      title="基于同一提问重试"
                      @click="regenerate(msg)"
                    >
                      <el-icon><Refresh /></el-icon> 重试
                    </el-button>
                    <el-button
                      v-if="msg.error.requestId && !msg.error.sensitive"
                      text
                      size="small"
                      title="展开服务端分阶段时间线，钻取根因"
                      @click="toggleTrace(msg)"
                    >
                      <el-icon
                        ><Loading v-if="msg.error._traceLoading" class="is-spin" /><View v-else
                      /></el-icon>
                      {{ msg.error._traceOpen ? '收起追溯' : '技术详情 / 追溯' }}
                    </el-button>
                  </div>
                  <div v-if="msg.error._traceOpen" class="chat-error-trace">
                    <div v-if="msg.error._traceLoading" class="chat-error-trace-hint">
                      正在加载服务端时间线…
                    </div>
                    <template v-else-if="msg.error._trace && msg.error._trace.ok">
                      <div v-if="brokenStageLabel(msg.error._trace)" class="chat-error-broken">
                        断点阶段：{{ brokenStageLabel(msg.error._trace) }}
                      </div>
                      <div
                        v-if="!msg.error._trace.timeline || !msg.error._trace.timeline.length"
                        class="chat-error-trace-hint"
                      >
                        暂无可见的分阶段时间线（可能权限不足或记录已过期）。
                      </div>
                      <ol v-else class="chat-error-timeline">
                        <li
                          v-for="(ev, idx) in msg.error._trace.timeline"
                          :key="idx"
                          :class="[
                            'chat-error-stage',
                            { 'is-broken': isBrokenStage(msg.error._trace, idx) },
                          ]"
                        >
                          <span class="chat-error-stage-name">{{ stageLabel(ev.stage) }}</span>
                          <span class="chat-error-stage-type">{{ ev.type }}</span>
                          <span class="chat-error-stage-time">{{
                            formatTraceTime(ev.timestamp)
                          }}</span>
                        </li>
                      </ol>
                    </template>
                    <div v-else class="chat-error-trace-hint">
                      {{
                        (msg.error._trace && msg.error._trace.summary) ||
                        '未能获取追溯信息（记录可能已过期或权限不足）。'
                      }}
                    </div>
                  </div>
                </div>
                <div
                  v-if="msg.attachments && msg.attachments.length"
                  class="chat-bubble-attachments"
                >
                  <!-- D9 门控开:图片走认证 blob 缩略图(可点击预览),其余类型渲染
                       可下载 chip;拉取失败/过期 → 灰置「附件已不可用」。
                       门控关:下面的旧 <a target=_blank> markup 原样保留。 -->
                  <template v-if="attachmentThumbs">
                    <MessageAttachment v-for="att in msg.attachments" :key="att.id" :att="att" />
                  </template>
                  <template v-else>
                    <a
                      v-for="att in msg.attachments"
                      :key="att.id"
                      class="chat-attachment-chip"
                      :href="resolveApiUrl(att.url)"
                      target="_blank"
                      rel="noopener noreferrer"
                      :title="att.name"
                    >
                      <FileTypeIcon :format="attachmentFormat(att)" :size="13" />
                      <span class="chat-attachment-name">{{ att.name }}</span>
                    </a>
                  </template>
                </div>
                <div v-if="msg.role === 'assistant' && !loading" class="chat-bubble-actions">
                  <!-- 点评排在操作行最前：撤回/重做是「修正这一轮」，点赞/踩是「评价这一轮」，
                       前者改变对话、后者只沉淀偏好，语义上更轻，放在最左不打断修正动作。 -->
                  <MessageFeedbackActions
                    :busy="feedbackState.isBusy(msg.id)"
                    :rating="feedbackState.feedbackFor(msg.id)?.rating || null"
                    @up="onFeedbackUp(msg)"
                    @down="onFeedbackDown(msg)"
                    @clear="onFeedbackClear(msg)"
                  />
                  <el-button
                    text
                    size="small"
                    title="撤回本轮（删除并把原文回填输入框）"
                    @click="retract(msg)"
                  >
                    <el-icon><RefreshLeft /></el-icon> 撤回
                  </el-button>
                  <el-button
                    text
                    size="small"
                    title="基于同一提问重新生成"
                    @click="regenerate(msg)"
                  >
                    <el-icon><Refresh /></el-icon> 重做
                  </el-button>
                  <el-button
                    text
                    size="small"
                    title="把本轮提问保存到提示词库"
                    @click="savePromptToLibrary(msg)"
                  >
                    <el-icon><Collection /></el-icon> 存提示词
                  </el-button>
                </div>
                </template>
                <!-- /经典视图 -->
                <!-- 过程被体积预算裁过时的诚实提示。放在两个视图门之外（chat-parts-view
                     的 v-if 在 :447、经典视图在 :465），所以结构化视图的重放消息也看得到；
                     也不塞进 chat-tool-steps（:494 的门）——被第 2 级剥光 steps 的那批
                     恰是唯一需要提示的，会因那个 v-if 为假而永不显示。 -->
                <div
                  v-if="describeProcessTruncation(msg)"
                  class="chat-process-note"
                >{{ describeProcessTruncation(msg) }}</div>
                <!-- 断网 / 429 / token 不够：后端已判定可续接并给出提示。文案必须是
                      continuation.js:81-89 认得的命令词——那正则只匹配固定词组且 ≤30 字，
                      「回滚到上一步」这类句子不匹配，会落到 aiChatCore 的 else 分支把
                     lastSubstantivePrompt 覆写掉，反而毁掉断点锚点。所以按钮文案就是
                     「继续」本身，不是描述句。 -->
                <div v-if="msg.resumable" class="chat-resume-note">
                  <span>{{ msg.resumeHint || '输入「继续」即可从断点续写未完成的内容。' }}</span>
                  <el-button
                    size="small"
                    type="primary"
                    plain
                    @click="resumeFromBreakpoint(msg)"
                    >继续</el-button
                  >
                </div>
                <!-- 每轮汇总：两种视图共用，避免用户逐张工具卡翻红绿行。 -->
                <ToolDiffSummary
                  v-if="msg.role === 'assistant' && collectRoundDiffs(msg).length"
                  :files="collectRoundDiffs(msg)"
                />
              </div>
            </div>
            <!-- RUNTIME-002 读数三要素（哪条链路/等了多久/最后收到什么）在两种态各一份：
                 waiting 显示实测值，stopping 明确告知「已收到指令、正在收尾」。 -->
            <div v-if="loading && !stopping" class="chat-loading-row" role="status">
              <el-tag type="info" size="small"
                >等待回复 · {{ transportLabel }} · 已等待 {{ waitSeconds }}s · 最后事件
                {{ lastEventAt || '（暂无）' }}</el-tag
              >
            </div>
            <div v-else-if="stopping" class="chat-loading-row" role="status">
              <el-tag type="warning" size="small"
                >正在停止 · 已发出停止指令 · 最后事件 {{ lastEventAt || '（暂无）' }}</el-tag
              >
            </div>
          </div>

          <div v-if="thinkingLogs.length" class="thinking-panel">
            <div class="thinking-header">
              <el-tag type="warning" size="small">{{
                stopping ? '执行过程（正在停止）' : (loading ? '执行过程（实时）' : '执行过程（最近一次）')
              }}</el-tag>
              <el-button text size="small" @click="clearThinkingLogs">清空</el-button>
            </div>
            <div ref="thinkingContainer" class="thinking-list">
              <div v-for="item in thinkingLogs" :key="item.id" class="thinking-item">
                <el-tag :type="thinkingTagType(item.type)" size="small">{{
                  thinkingTypeText(item.type)
                }}</el-tag>
                <span class="thinking-time">{{ item.time }}</span>
                <span class="thinking-text">{{ item.text }}</span>
              </div>
            </div>
          </div>

          <div
            v-if="pendingAttachments.length || uploadingCount || failedUploads.length"
            class="chat-pending-attachments"
            role="list"
            aria-label="待发送附件"
          >
              <button
                v-for="att in pendingAttachments"
                :key="att.id"
                type="button"
                class="chat-pending-chip"
                role="listitem"
                :aria-label="`移除附件 ${att.name}`"
                @click="removeAttachment(att.id)"
              >
                <img
                  v-if="attachmentThumbs && att.thumbUrl"
                  :src="att.thumbUrl"
                  class="chat-pending-thumb"
                  alt=""
                  aria-hidden="true"
                >
                <FileTypeIcon
                  v-if="!attachmentThumbs || !att.thumbUrl"
                  class="chat-pending-ico"
                  :format="attachmentFormat(att)"
                  :size="14"
                  tone="semantic"
                />
                <span class="chat-pending-name" :title="att.name">{{ att.name }}</span>
                <span
                  v-if="attachmentThumbs && attachmentBadge(att)"
                  class="chat-pending-badge"
                  :title="'后端已解析该附件，发送时随说明书注入上下文'"
                >{{ attachmentBadge(att) }}</span>
                <span class="chat-pending-size">{{ formatSize(att.size) }}</span>
                <span class="chat-pending-remove" aria-hidden="true">×</span>
              </button>
            <div v-if="uploadingCount" class="chat-pending-chip chat-pending-uploading">
              <el-icon class="is-loading"><Loading /></el-icon>
              <span>{{ uploadStatusText }}</span>
            </div>
            <div
              v-for="(entry, fi) in failedUploads"
              :key="`failed-${fi}-${entry.name}`"
              class="chat-pending-chip chat-pending-failed"
              role="listitem"
              :aria-label="`附件 ${entry.name} 上传失败`"
            >
              <el-icon class="chat-pending-ico"><CircleClose /></el-icon>
              <span class="chat-pending-name" :title="`${entry.name}：${entry.reason || '上传失败'}`"
                >{{ entry.name }}（上传失败）</span
              >
              <button type="button" class="chat-pending-action" @click="retryFailedUpload(fi)">
                重试
              </button>
              <button
                type="button"
                class="chat-pending-action"
                aria-label="忽略该失败记录"
                @click="dismissFailedUpload(fi)"
              >
                忽略
              </button>
            </div>
          </div>

          <input
            ref="fileInputRef"
            type="file"
            multiple
            accept="image/*,video/*,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.md,.csv,.json,.zip,.tar,.gz,.rar,.7z,.py,.js,.ts,.go,.rs,.java,.c,.cpp,.html,.css"
            class="chat-file-input-hidden"
            tabindex="-1"
            aria-label="选择要上传的附件"
            @change="onFilesSelected"
          />
          <div
            v-for="entry in [...activeControlRequests.values()]"
            :key="entry.requestId"
            class="chat-control-request"
          >
            <p v-if="entry.restoreError" class="chat-control-retry">
              {{ entry.restoreError }}
              <el-button v-if="entry.lastResponse" size="small" :disabled="entry.submitting" @click="retryControl(entry)">重试确认</el-button>
              <span v-else>请在下方明确选择</span>
            </p>
            <ClarifyCard
              v-if="controlKind(entry) === 'clarification'"
              :payload="entry"
              :submitting="entry.submitting"
              @answer="submitClarifyAnswer"
              @dismiss="dismissControl(entry)"
            />
            <ApprovalCard
              v-else
              :payload="entry"
              :submitting="entry.submitting"
              @submit="submitControlResponse"
              @expired="submitControlResponse"
            />
          </div>
          <ChatInputBar
            ref="chatInputBarRef"
            :loading="loading"
            :stopping="stopping"
            :location-enabled="locationEnabled"
            :location-permission="locationPermission"
            :location-btn-title="locationBtnTitle"
            @send="sendMessage"
            @stop="stopGeneration"
            @attach="triggerAttachPicker"
            @toggle-location="toggleLocation"
            @voice-input="triggerVoiceInput"
            @paste-attachments="onPasteAttachments"
            @focus="onComposerFocus"
          />
        </el-card>

        <AgentStatePanel
          class="chat-side-panel"
          :orb-state="orbState"
          :persona="persona"
          :persona-error="personaLoadError"
          :thinking-tail="thinkingTail"
          :wait-seconds="waitSeconds"
          :memory-items="memoryItems"
          :tool-calls="toolCalls"
          :activity="activity"
        />
      </div>
    </div>

    <el-drawer
      v-model="modelPanelVisible"
      title="可用模型"
      direction="rtl"
      size="440px"
      @closed="modelPanelFocus.restoreFocus()"
    >
      <div v-loading="modelsLoading || overridesBusy">
        <LoadErrorBanner :message="modelsLoadError">
          <template #action>
            <el-button size="small" @click="reloadModels">重试</el-button>
          </template>
        </LoadErrorBanner>
        <KhyEmpty
          v-if="!modelGroups.length && !modelsLoadError"
          compact
          :icon-props="{ kind: 'coins' }"
          title="暂无可用模型"
          description="确认对应适配器已本地安装并登录，模型会自动出现在这里。"
        />
        <div v-else class="model-panel-list">
          <div v-for="group in modelGroups" :key="group.adapter" class="model-panel-group">
            <div class="model-panel-head">
              <el-tag v-if="group.kind" size="small" :type="kindTagType(group.kind)">{{
                kindLabel(group.kind)
              }}</el-tag>
              <el-tag v-if="group.protocol" size="small" type="info" effect="plain">{{
                group.protocol
              }}</el-tag>
              <span class="model-panel-name">{{ group.name }}</span>
              <span class="model-panel-count">{{ group.models.length }} 个</span>
              <el-button
                class="model-panel-verify"
                link
                type="primary"
                size="small"
                @click="verifyAdapter(group.adapter)"
                >验证全部</el-button
              >
            </div>
            <div v-if="group.source" class="model-panel-source">来源：{{ group.source }}</div>
            <div class="model-panel-rows">
              <div v-for="m in group.models" :key="m.id" class="model-panel-row">
                <div class="model-panel-row-main">
                  <span class="model-panel-row-name" :title="m.id">{{ m.name || m.id }}</span>
                  <el-tag v-if="m.isDefault" size="small" type="warning" effect="plain"
                    >默认</el-tag
                  >
                  <el-tag
                    v-if="m.discoverySource"
                    size="small"
                    :type="sourceTagType(m.discoverySource)"
                    effect="plain"
                    >{{ sourceLabel(m.discoverySource) }}</el-tag
                  >
                  <el-tag size="small" :type="verifyTagType(m.verifyStatus)" effect="plain">{{
                    verifyLabel(m.verifyStatus)
                  }}</el-tag>
                </div>
                <div class="model-panel-row-ops">
                  <el-button
                    link
                    size="small"
                    title="设为默认"
                    @click="setDefaultModel(group.adapter, m.id)"
                    >默认</el-button
                  >
                  <el-button
                    link
                    size="small"
                    title="重命名"
                    @click="renameModel(group.adapter, m.id, m.name)"
                    >改名</el-button
                  >
                  <el-button
                    v-if="m.custom"
                    link
                    type="danger"
                    size="small"
                    title="删除自定义模型"
                    @click="deleteCustomModel(group.adapter, m.id)"
                    >删除</el-button
                  >
                  <el-button
                    v-else
                    link
                    type="warning"
                    size="small"
                    title="从列表隐藏"
                    @click="hideModel(group.adapter, m.id)"
                    >隐藏</el-button
                  >
                </div>
              </div>
            </div>
            <el-button
              class="model-panel-add"
              link
              type="primary"
              size="small"
              @click="addModelToAdapter(group.adapter)"
              >+ 添加模型</el-button
            >
          </div>
        </div>
      </div>
    </el-drawer>

    <!-- 点评：点「没用」才弹原因，且关闭弹窗仍记这次踩（见组件内 settled 的说明）。 -->
    <MessageFeedbackDialog
      v-model="feedbackDownVisible"
      @submit="onFeedbackDownSubmit"
    />
    <FeedbackInsightDrawer
      v-model="feedbackInsightVisible"
      :error="feedbackStatsError"
      :loading="feedbackStatsLoading"
      :resetting="feedbackResetting"
      :stats="feedbackStats"
      @refresh="loadFeedbackStats()"
      @reset="onFeedbackResetLearned"
    />
  </div>
</template>

<script setup>
import {
  computed,
  ref,
  reactive,
  shallowRef,
  nextTick,
  onMounted,
  onBeforeUnmount,
  markRaw,
  triggerRef,
  watch,
  defineAsyncComponent,
} from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import {
  ChatDotRound,
  Loading,
  Folder,
  Plus,
  Fold,
  Expand,
  EditPen,
  Delete,
  Select,
  CloseBold,
  RefreshLeft,
  Refresh,
  View,
  Collection,
  Download,
  CircleClose,
  CaretBottom,
  CaretRight,
  FolderOpened,
  MoreFilled,
  QuestionFilled,
  DataLine,
} from '@element-plus/icons-vue';
import request from '@/api/request';
import { errorText } from '@/utils/serverErrorText';
import { resolveWsUrl } from '@/utils/ws';
import { authedFetch } from '@/api/authedFetch';
import { useUserStore } from '@/stores/user';
import ChatPartsRenderer from './components/ChatPartsRenderer.vue';
// A single conversation row in the sidebar folder tree. Extracted so the
// two-level tree (sub-group items + loose items) can render it in two places
// without duplicating the row markup + ops dropdowns.
import ChatConvRow from './components/ChatConvRow.vue';
// 输入栏子组件：把输入文本的 ref 内聚到子组件，打字时只重渲染子组件，
// 不再触发本组件消息列表的 patch。同步引入（输入区需首屏立即可用）。
import ChatInputBar from './components/ChatInputBar.vue';
// [DESIGN-ARCH-163] D9 —— 已发送附件回显走认证 blob 通道（GET /api/ai/upload/:id
// 只认 Bearer 头，裸 <img src>/<a href> 必然 401），并把缩略图/预览收进子组件。
import MessageAttachment from './components/MessageAttachment.vue';
// 回答点评（赞/踩）与反馈概览。三个小块都拆成子组件 + 一个 composable，
// 原因见 useMessageFeedback 模块头（AIChat.vue 的体积基线装不下整块逻辑）。
import MessageFeedbackActions from './components/MessageFeedbackActions.vue';
import MessageFeedbackDialog from './components/MessageFeedbackDialog.vue';
import FeedbackInsightDrawer from './components/FeedbackInsightDrawer.vue';
import ToolDiffView from './components/ToolDiffView.vue';
import ToolDiffSummary from './components/ToolDiffSummary.vue';
import { readThumbsFlag, attachmentBadge, attachmentFormat } from '@/utils/attachmentView';
// 粘贴图片上传前缩放（1568 长边 + JPEG 重编码），避免把原始截图体积直接推给
// /api/ai/upload；服务端 imageNormalize 仍会兜底非 UI 上传入口。
import { resizeImageForUpload } from '@/utils/imageAttachments';
// Lazy-loaded: AgentStatePanel is a heavy side panel (orb animation, tool call
// timeline, activity feed). Deferring its chunk reduces the initial chat page
// bundle and lets the input + message area paint first.
const AgentStatePanel = defineAsyncComponent(() => import('./AgentStatePanel.vue'));
// 结构化澄清问询卡（[DESIGN-ARCH-164]）：把 control_request(AskUserQuestion) 从
// 只读文本升级为可交互选项卡；答复走既有发送通道回传。
import ClarifyCard from '../components/ClarifyCard.vue';
import ApprovalCard from '../components/ApprovalCard.vue';
import KhyEmpty from '@/components/KhyEmpty.vue';
import FileTypeIcon from '@/components/FileTypeIcon.vue';
import LoadErrorBanner from '@/components/LoadErrorBanner.vue';
import { useLoadError, loadInto } from '@/api/loadError';
import {
  resolveAiChatThinkingEvent,
  mapEventToOrbState,
  normalizeControlRequestPayload,
  upsertControlRequest,
  buildControlResponseEnvelope,
  makeClientResponseId,
  parseControlResponseAck,
  restorePendingControlRequests,
  controlRequestKind,
  buildApprovalResponse,
  formatToolParams,
  summarizeToolProgress,
  toolResultOutcome,
  settleOrphanSteps,
  buildPersistMessages,
  hydrateMessageFromStore,
  isPersistableMessage,
  describeProcessTruncation,
} from './aiChatEventUtils';
import {
  CTX_LIMIT_SLIDER_MIN,
  CTX_LIMIT_STORAGE_KEY,
  parseStoredContextLimit,
  reconcileContextLimitWithMaxKnown,
  sliderDisplayLimit,
} from './aiChatContextLimit';
import RouteModeSelect from './components/RouteModeSelect.vue';
import {
  kindLabel,
  kindTagType,
  sourceLabel,
  sourceTagType,
  verifyLabel,
  verifyTagType,
  isNewBadge,
  newLabel,
  newTagType,
} from '../utils/modelBadges';

// WeakMap cache: summarizeToolProgress iterates the steps array on every call.
// In the template it was invoked 3x per tool-step message per render frame.
// WeakMap keys by steps array identity; invalidated naturally when the array
// is replaced (message steps are reassigned, not mutated in-place).
const _toolProgressCache = new WeakMap();
function cachedToolProgress(steps) {
  if (_toolProgressCache.has(steps)) return _toolProgressCache.get(steps);
  const result = summarizeToolProgress(steps);
  _toolProgressCache.set(steps, result);
  return result;
}
import { parseToolOutputSections } from './toolOutputSections';
import { useChatConversations } from '@/composables/useChatConversations';
import { useMessageFeedback } from '@/composables/useMessageFeedback';
import { useProjects } from '@/composables/useProjects';
import { useGeolocation } from '@/composables/useGeolocation';
import { useDaemonHealth } from '@/composables/useDaemonHealth';
import { useModalFocus } from '@/composables/useModalFocus';
import { useBehaviorTracking } from '@/composables/useBehaviorTracking';

import { showSuccess, showError, showWarning, showInfo } from '@/api/notify';
// shallowRef 的消息列表：数组结构变更（push/splice）自动触发 v-for；
// 内容变更通过 _bumpMsgContentVersion 递增 ref 来驱动。
// displayMessages 把两者合并为一个 v-for 可用的响应式源。
const messages = shallowRef([]);
// 「最早 N 条记录因体积限制未保存」的 UI 提示。由 persistActiveOnce 写入；
// 放在消息流之前，因为被丢掉的恰是最早那几条，提示要出现在它们本该在的位置。
const persistDropNote = ref('');
const _msgContentVersionRef = ref(0);
const displayMessages = computed(() => {
  // 追踪 ref 依赖：_bumpMsgContentVersion 递增此 ref → computed 重新求值 → v-for 重渲染
  _msgContentVersionRef.value;
  return messages.value || [];
});

// rAF-batched render + scroll: one callback per frame handles both the Vue
// re-render trigger and the scroll position. Previously two rAFs could race —
// scrollToBottom's scrollHeight read could run before Vue committed the new DOM,
// producing a one-frame layout thrash (the "scroll stutter"). Here we trigger the
// render first, then wait for Vue's nextTick patch, then read scrollHeight — all
// within the same rAF frame.
let _msgBumpRafId = 0;
function _bumpMsgContentVersion() {
  if (_msgBumpRafId) return; // already scheduled for this frame
  _msgBumpRafId = requestAnimationFrame(() => {
    _msgBumpRafId = 0;
    _msgContentVersionRef.value += 1;
    // Wait for Vue to commit the DOM update before reading layout properties.
    // nextTick flushes the pending reactive update synchronously if we're already
    // in a microtask context, or on the next microtick — both well before the
    // next repaint, so scrollHeight is accurate and there is no forced layout
    // jank from reading a stale height.
    nextTick(() => {
      const el = chatContainer.value;
      if (!el) return;
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < SCROLL_BOTTOM_THRESHOLD;
      if (nearBottom) el.scrollTop = el.scrollHeight;
    });
  });
}

// 输入栏子组件引用：父组件通过它调用 setText/clear/focus，输入文本本身内聚在子组件内。
const chatInputBarRef = ref(null);
const loading = ref(false);
const chatContainer = ref(null);
const thinkingContainer = ref(null);
const thinkingLogs = ref([]);
// Active canonical control requests for the current assistant turn. Answers are
// routed back to the original request; they never call sendMessage().
// Typed by requestId: duplicate SSE/WS deliveries cannot create duplicate cards.
const activeControlRequests = ref(new Map());
const _clientSessionId = typeof crypto !== 'undefined' && crypto.randomUUID
  ? crypto.randomUUID()
  : `web-${Date.now()}-${Math.random().toString(36).slice(2)}`;
let _activeControlTurn = null;
let _wsSessionId = '';

// WebSocket 持久连接状态
let _wsInstance = null; // 当前活跃的 WebSocket（同 session 复用）
let _wsResolve = null; // 当前 sendMessageByWebSocket promise 的 resolve
let _wsReject = null; // 当前 sendMessageByWebSocket promise 的 reject
let _wsWatchdogTimer = null;
const WS_WATCHDOG_MS = 30000;

// Client-driven heartbeat state (independent of the turn watchdog above).
// _wsPongTimer doubles as the "pending ping" marker: non-null means a ping
// was sent and we are still waiting for its pong.
let _wsHeartbeatTimer = null;
let _wsPongTimer = null;
let _wsHeartbeatFailures = 0;

// ── Conversation history sidebar (backend-persisted, per-user) ──────────────
const {
  conversations,
  groups,
  activeId,
  listLoading,
  fetchList,
  fetchGroups,
  fetchAll,
  openConversation,
  createConversation,
  updateConversation,
  removeConversation,
  createGroup,
  renameGroup,
  deleteGroup,
  moveToGroup,
  reorder,
  relativeTime,
} = useChatConversations();

// 行为埋点(A5):显性只挂消息操作三条(撤回/重做/存提示词),隐性挂输入节奏、
// 停留与滚动深度。traceId 现取 activeId——会话会切换,不能钉在第一个对话上。
const behavior = useBehaviorTracking({
  source: 'web:ai-chat',
  traceId: () => activeId.value,
});
const sidebarCollapsed = ref(false);

// ── 回答点评（赞/踩）→ 反馈进化 ───────────────────────────────────────────────
// 采集在这里，归纳在 services/feedbackEvolution（后端）。前端只负责「表达判断」与
// 「把判断送出去」，不回读规则 —— 规则改了也不需要用户刷新页面。
const feedbackState = useMessageFeedback();
// 解构一次，让模板拿到的是 ref 本体（模板会自动解包 .value，不必到处写 .value）。
const {
  stats: feedbackStats,
  statsLoading: feedbackStatsLoading,
  statsError: feedbackStatsError,
  feedbackFor: feedbackForMessage,
  isBusy: feedbackIsBusy,
  loadForConversation: loadFeedbackForConversation,
  loadStats: loadFeedbackStats,
  resetLearned: resetLearnedPreferences,
} = feedbackState;
// 正在填原因的「踩」目标；null = 没有待填的踩。
const feedbackDownTarget = ref(null);
const feedbackDownVisible = ref(false);
const feedbackInsightVisible = ref(false);
const feedbackResetting = ref(false);

// 会话切换后回显已点评过的消息。放在 watch 里而不是每个加载分支各写一遍：
// selectConversation / onProjectChange / 首屏恢复都会改 activeId，漏一处就回显不全。
watch(
  activeId,
  (id) => {
    void loadFeedbackForConversation(id);
  },
  { immediate: true }
);

// 这条回复是被哪句提问触发的 —— 存进点评里，管理员复盘时才知道上下文。
function triggeringPromptOf(msg) {
  const idx = messages.value.findIndex((m) => m.id === msg.id);
  if (idx < 0) return '';
  for (let i = idx - 1; i >= 0; i--) {
    if (messages.value[i].role === 'user') return messages.value[i].content || '';
  }
  return '';
}

async function submitMessageRating(msg, rating, extra) {
  const res = await feedbackState.submit(
    msg,
    rating,
    {
      conversationId: activeId.value,
      routeMode: routeMode.value,
      prompt: triggeringPromptOf(msg),
    },
    extra
  );
  if (!res.ok) showWarning(res.error || '点评提交失败');
  return res;
}

function onFeedbackUp(msg) {
  behavior.track('click', { messageId: msg.id, action: 'feedback-up' });
  void submitMessageRating(msg, 'up');
}

function onFeedbackDown(msg) {
  behavior.track('click', { messageId: msg.id, action: 'feedback-down' });
  feedbackDownTarget.value = msg;
  feedbackDownVisible.value = true;
}

function onFeedbackClear(msg) {
  void submitMessageRating(msg, 'none');
}

async function onFeedbackDownSubmit(payload) {
  const msg = feedbackDownTarget.value;
  feedbackDownTarget.value = null;
  if (!msg) return;
  await submitMessageRating(msg, 'down', payload);
}

async function openFeedbackInsight() {
  feedbackInsightVisible.value = true;
  await loadFeedbackStats();
}

async function onFeedbackResetLearned() {
  feedbackResetting.value = true;
  try {
    await resetLearnedPreferences();
    showSuccess('已清空学到的偏好，之后只统计新的点评');
  } catch (err) {
    showError(err?.message || '清空失败');
  } finally {
    feedbackResetting.value = false;
  }
}

// ── Coding project workspace filter (aligns to Hermes coding projects) ──────
// The sidebar can scope its history to one project; new conversations inherit
// the active project. null = 全部 (all conversations visible, default behavior).
const {
  projects: projectList,
  activeProjectId,
  list: listProjects,
  setActiveProject,
} = useProjects();

// ── Browser geolocation sharing (opt-in, persisted) ────────────────────────────
// When the toggle is on and coordinates are cached, each streamed chat request
// carries `clientLocation` so the backend can answer location-aware questions.
const {
  enabled: locationEnabled,
  permissionState: locationPermission,
  lastCoords,
  setEnabled: setLocationEnabled,
  requestLocation,
  queryPermissionState,
} = useGeolocation();

// ── Daemon health monitor (keep-alive + auto-restart) ──────────────────────
// Daemon status chip. The heartbeat itself is owned by startDaemonHeartbeat() in
// main.js (alive for the whole SPA lifetime); this only reads the same module-level
// singleton state instead of starting its own timers — otherwise it would zero out
// on leaving the chat page and the daemon would be idled out from under an open stack.
const {
  connectionStatus,
  daemonState,
  lastCheckedAt: daemonLastChecked,
  reconnectAttempts: daemonReconnectAttempts,
  retriesExhausted: daemonRetriesExhausted,
  retryNow: retryDaemon,
} = useDaemonHealth();

// 终态后的文案不许描述已经停掉的动作：预算用尽时后台一次都不会再重试，
// 继续写「正在尝试自动重启」就是把一个不会发生的事说成正在发生。
const daemonStatusTooltip = computed(() => {
  if (connectionStatus.value === 'checking') return '正在检测守护进程状态，请稍候';
  if (connectionStatus.value === 'reconnecting') {
    return `守护进程已断开，正在自动重连（第 ${daemonReconnectAttempts.value} 次）`;
  }
  // 用 reconnectAttempts 自己报数，不在视图里另抄一份上限常量（规则 1 零硬编码）。
  if (connectionStatus.value === 'failed' || daemonRetriesExhausted.value) {
    return `已连续 ${daemonReconnectAttempts.value} 次自动重启未成功，已停止自动重试，请点此重试`;
  }
  return '守护进程连接已断开，等待下一轮健康检查';
});

function onDaemonRetry() {
  retryDaemon();
}

const locationBtnTitle = computed(() => {
  if (locationPermission.value === 'denied') {
    return '浏览器定位权限被拒绝，请在浏览器地址栏权限设置中开启';
  }
  return locationEnabled.value
    ? '位置共享已开启：发送消息时附带当前坐标，点击关闭'
    : '开启位置共享：发送消息时附带当前坐标';
});

async function toggleLocation() {
  if (locationEnabled.value) {
    setLocationEnabled(false);
    showInfo('已关闭位置共享：后续消息不再附带定位坐标');
    return;
  }
  // Probe first so a known-denied permission never triggers a browser prompt.
  const state = await queryPermissionState();
  if (state === 'denied') {
    showWarning('浏览器定位权限被拒绝，请在浏览器地址栏权限设置中开启');
    return;
  }
  const { status } = await requestLocation();
  if (status === 'granted') {
    setLocationEnabled(true);
    showSuccess('已开启位置共享：后续消息将附带当前坐标');
  } else if (status === 'denied') {
    showWarning('浏览器定位权限被拒绝，请在浏览器地址栏权限设置中开启');
  } else if (status === 'timeout') {
    showError('获取定位超时：请确认系统定位服务已开启后重试');
  } else {
    showError('获取定位失败：当前浏览器或设备不支持定位服务');
  }
}

// Attach cached coordinates to an outgoing chat payload when the location
// toggle is on. Shared by the streaming and fallback transports so both carry
// the exact same `clientLocation` shape: { latitude, longitude, accuracy }.
function attachClientLocation(payload) {
  if (locationEnabled.value && lastCoords.value) {
    payload.clientLocation = {
      latitude: lastCoords.value.latitude,
      longitude: lastCoords.value.longitude,
      accuracy: lastCoords.value.accuracy,
    };
  }
  return payload;
}

// Lazily fetch coordinates right before sending. Needed because the toggle
// state restored from localStorage starts with `lastCoords` = null (a fix is
// only requested on manual toggle). Never blocks the send: on failure the
// message simply goes out without coordinates.
async function ensureLocationFresh() {
  if (!locationEnabled.value || lastCoords.value) return;
  const { status } = await requestLocation();
  if (status === 'granted') return;
  if (status === 'denied') {
    // Turn the toggle off so the warning is not repeated on every message.
    setLocationEnabled(false);
    showWarning('浏览器定位权限被拒绝，请在浏览器地址栏权限设置中开启');
  } else if (status === 'timeout') {
    showWarning('获取定位超时：请确认系统定位服务已开启后重试，本条消息将不附带坐标');
  } else {
    showWarning('获取定位失败：请确认浏览器或设备支持定位服务，本条消息将不附带坐标');
  }
}

// Persist the current transcript: create on the first turn (server derives the
// title), update thereafter. Never throws — history persistence must not break
// the chat flow.
//
// Serialized via `_persistChain`: overlapping turns must not both take the
// "first turn → create" branch. `loading` is cleared before persistActive()
// resolves (it is fire-and-forget in runAssistantTurn's finally), so a fast
// second send could otherwise run while the first create POST is still in
// flight — with `activeId` still null it would POST a *second* row for the same
// first conversation, surfacing one conversation as several in the sidebar.
// Chaining guarantees the first create assigns `activeId` before the next
// persist reads it, so subsequent turns correctly take the update branch.
let _persistChain = Promise.resolve();
function persistActive() {
  _persistChain = _persistChain.catch(() => {}).then(() => persistActiveOnce());
  return _persistChain;
}
async function persistActiveOnce() {
  // Allow persisting an emptied transcript when it already exists server-side
  // (e.g. 撤回 cleared the only turn) so the stored row is synced to empty
  // rather than left holding the stale prior content. A brand-new, never-saved
  // conversation still does not create an empty row.
  if (!messages.value.length && activeId.value == null) return;
  // isPersistableMessage 而不是「assistant 且 content 为空」：旧判据会把只产生
  // 工具调用、最终没有可见文本的轮次整条删掉，那一步的过程记录连库都进不去。
  // buildPersistMessages 负责投影 + 脱敏 + 按字节降级，且**绝不整条删消息**。
  const built = buildPersistMessages(messages.value.filter(isPersistableMessage));
  // 丢最老消息这件事必须让人看见：它意味着「更早的对话记录不在库里了」。
  // 只写一行日志的话，用户重开会发现历史短了却毫无解释。
  persistDropNote.value = built.dropped > 0
    ? `最早 ${built.dropped} 条记录因体积限制未保存`
    : '';
  // 压缩与丢弃都只走用户可见的两条通路（chat-process-note / chat-drop-note，
  // 由 describeProcessTruncation 生成），不在这里另写一行诊断日志：本文件既有的
  // 三条告警全在 catch 里，成功路径每回合打一行只会淹掉真失败。
  try {
    if (activeId.value == null) {
      await createConversation({ messages: built.messages, projectId: activeProjectId.value });
    } else {
      await updateConversation(activeId.value, { messages: built.messages });
    }
  } catch (err) {
    // 不能只写一行日志了事：撞上 aiManagementServer 的 MAX_BODY_BYTES 时
    // parseBody 是 req.destroy() 不是 413，静默的后果是「历史不再更新」。
    console.warn('[chat] persist conversation failed:', err?.message || err);
    showError(`对话记录保存失败：${err?.message || err}。过程记录可能不会在重新打开后保留。`);
  }
}

// ── Context-usage indicator (reuses the CC context-visualization backend) ────
// After each turn we ask the backend to measure the live transcript and return a
// per-category breakdown, % full, remaining tokens and actionable optimization
// hints. Skipped for short single-turn exchanges (<2 messages or <200 total chars)
// to avoid a round-trip that produces near-empty breakdowns anyway.
const contextStats = ref(null);
let _ctxStatsChain = Promise.resolve();
let _ctxStatsDebounceTimer = null;
const CTX_MIN_MESSAGES = 2;
const CTX_MIN_CHARS = 200;
function refreshContextStats() {
  // Debounce: if a previous refresh is already pending, just (re)schedule.
  if (_ctxStatsDebounceTimer) clearTimeout(_ctxStatsDebounceTimer);
  _ctxStatsDebounceTimer = setTimeout(() => {
    _ctxStatsDebounceTimer = null;
    _ctxStatsChain = _ctxStatsChain.catch(() => {}).then(refreshContextStatsOnce);
  }, 400);
  return _ctxStatsChain;
}
async function refreshContextStatsOnce() {
  const msgs = messages.value;
  if (!msgs.length) {
    contextStats.value = null;
    return;
  }
  // Skip for trivial exchanges: a single greeting round-trip or very short
  // chat doesn't benefit from a full context breakdown.
  const totalChars = msgs.reduce(
    (sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0),
    0
  );
  if (msgs.length < CTX_MIN_MESSAGES || totalChars < CTX_MIN_CHARS) return;
  const payload = msgs.map((m) => ({ role: m.role, content: m.content }));
  try {
    // Send the active model so the backend can resolve its real context window
    // via the gateway cache instead of falling back to the generic default.
    const { data } = await request.post('/api/ai/context-stats', {
      messages: payload,
      model: selectedModel.value || undefined,
      // 用户设过上限时把分母交出去；后端 Math.min 钳位（不超过当轮模型真实窗口）。
      contextWindow: autoCtxLimit.value || undefined,
    });
    const stats = data?.data ?? data;
    // Gate off / empty transcript → backend returns null; hide the indicator.
    contextStats.value = stats && typeof stats === 'object' ? stats : null;
    // maxKnownContextWindow 挂在信封顶层而非 data.data —— stats 为 null（gate off）
    // 时滑杆可用性判定仍可达。0 = 旧 daemon 未下发，滑杆整块不渲染。非 0 到达后
    // 对持久化上限做上界复检：真源表缩水时钳回并写回，防越界值随请求出门。
    maxKnownCtxWindow.value = Number(data?.maxKnownContextWindow) || 0;
    const reconciled = reconcileContextLimitWithMaxKnown(
      autoCtxLimit.value,
      maxKnownCtxWindow.value
    );
    if (reconciled !== autoCtxLimit.value) {
      autoCtxLimit.value = reconciled;
      persistContextLimit(reconciled);
    }
  } catch {
    // Auxiliary indicator: keep the last-known value rather than flicker to null.
  }
}

// Present-form helpers for the indicator (kept tiny; the numbers come from backend).
function ctxPercentLabel(stats) {
  if (!stats || !Number.isFinite(stats.percentage)) return '';
  return `${Math.round(stats.percentage)}%`;
}
function ctxHealthClass(stats) {
  const p = stats && Number.isFinite(stats.percentage) ? stats.percentage : 0;
  if (p >= 80) return 'ctx-critical';
  if (p >= 50) return 'ctx-warning';
  return 'ctx-healthy';
}
function ctxFormatTokens(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v < 1000) return String(Math.round(v));
  const k = v / 1000;
  const s = k >= 10 ? Math.round(k).toString() : k.toFixed(1).replace(/\.0$/, '');
  return `${s}k`;
}

// ── Context-limit slider (auto 模式的分母手动挡) ─────────────────────────────
// null = 跟随模型（默认，与历史行为一致：不发任何覆盖字段）；非空 = 用户拖出的
// 上限，随三条发送路径透传 contextWindowLimit、随 context-stats 请求透传
// contextWindow 作分母。天花板不是前端写死的常数：maxKnownCtxWindow 由后端按
// 已知模型窗口目录算好下发（0 = 未就绪/旧 daemon，此时滑杆整块不渲染，但已
// 持久化的上限值仍随请求生效）。
const autoCtxLimit = ref(null);
const maxKnownCtxWindow = ref(0);

function persistContextLimit(value) {
  // localStorage 不可用（隐私模式）只丢跨会话记忆，本轮照常生效，静默即可。
  try {
    if (value == null) localStorage.removeItem(CTX_LIMIT_STORAGE_KEY);
    else localStorage.setItem(CTX_LIMIT_STORAGE_KEY, String(value));
  } catch {
    /* storage unavailable */
  }
}

// 默认态（未手动设置）thumb 停在当前实际分母钳进 [min, max] 的位置，而不是
// 最小刻度 —— 用户看到的是「现在的分母在哪」，拖一下从这里起算。
const ctxLimitSliderModel = computed({
  get: () =>
    sliderDisplayLimit(
      autoCtxLimit.value,
      contextStats.value?.contextWindow,
      maxKnownCtxWindow.value
    ),
  set: (v) => {
    autoCtxLimit.value = v;
  },
});

// 拖动过程中 v-model 已把值写进 autoCtxLimit，这里只负责收尾：持久化 + 用新
// 分母重算一次用量（400ms 防抖在 refreshContextStats 里，不用再包一层）。
function onContextLimitCommitted() {
  persistContextLimit(autoCtxLimit.value);
  refreshContextStats();
}

function resetContextLimit() {
  autoCtxLimit.value = null;
  persistContextLimit(null);
  refreshContextStats();
}

// Start a fresh conversation: clear the canvas; the row is created lazily on the
// first send (matches 清言 — no empty conversations pile up).
function newConversation() {
  if (loading.value) {
    showWarning('请等待当前回复完成');
    return;
  }
  messages.value = markRaw([]);
  _msgContentVersionRef.value = 0;
  contextStats.value = null;
  thinkingLogs.value = [];
  chatInputBarRef.value?.clear();
  for (const a of pendingAttachments.value) {
    if (a.thumbUrl) {
      try {
        URL.revokeObjectURL(a.thumbUrl);
      } catch {
        /* noop */
      }
    }
  }
  pendingAttachments.value = [];
  failedUploads.value = [];
  activeId.value = null;
}

// Switching models is a context change — clear any draft so the user doesn't
// accidentally send text intended for a different model.
function onModelChange() {
  chatInputBarRef.value?.clear();
  if (selectedModel.value) {
    const [adapter, ...rest] = selectedModel.value.split('/');
    pushRecentModel(adapter, rest.join('/'));
  }
}

// Switch the active coding-project filter: re-fetch the sidebar scoped to the
// chosen project (null = 全部) and reset to a fresh conversation so the current
// transcript isn't mis-filed under the newly selected project.
async function onProjectChange(id) {
  if (loading.value) {
    showWarning('请等待当前回复完成');
    return;
  }
  setActiveProject(id);
  newConversation();
  try {
    await fetchAll(activeProjectId.value);
    if (conversations.value.length) {
      messages.value = markRaw(
        (await openConversation(conversations.value[0].id)).map((m) =>
          markRaw(hydrateMessageFromStore(m))
        )
      );
      nextTick(scrollToBottom);
      refreshContextStats();
    }
  } catch (err) {
    console.warn('[chat] project switch reload failed:', err?.message || err);
  }
}

async function selectConversation(id) {
  if (id === activeId.value) return;
  if (loading.value) {
    showWarning('请等待当前回复完成');
    return;
  }
  try {
    messages.value = markRaw(
      (await openConversation(id)).map((m) => markRaw(hydrateMessageFromStore(m)))
    );
    thinkingLogs.value = [];
    nextTick(scrollToBottom);
    refreshContextStats();
  } catch (err) {
    showError(`加载对话失败：${err?.message || '未知错误'}`);
  }
}

async function renameConversation(c) {
  try {
    const { value } = await ElMessageBox.prompt('重命名对话', '修改标题', {
      inputValue: c.title,
      confirmButtonText: '保存',
      cancelButtonText: '取消',
      inputValidator: (v) => (v && v.trim() ? true : '标题不能为空'),
    });
    await updateConversation(c.id, { title: value.trim() });
    showSuccess('已重命名');
  } catch (err) {
    if (err !== 'cancel') showError('重命名失败');
  }
}

async function deleteConversation(c) {
  try {
    await ElMessageBox.confirm(`删除对话「${c.title}」？此操作不恢复。`, '删除确认', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    });
    const wasActive = c.id === activeId.value;
    await removeConversation(c.id);
    if (wasActive) newConversation();
    showSuccess('已删除');
  } catch (err) {
    if (err !== 'cancel') showError('删除失败');
  }
}

// ── Foldered sidebar: project folders → custom sub-groups + drag reorder ──────
// Two-level tree. The project is the ONLY top-level folder dimension; custom
// groups ("分组") are sub-folders nested inside the project their conversations
// belong to. Long-press drag reorders conversations across the whole visible
// flat sequence (a single linear sortOrder the backend already sorts by).
//
// Top-level entry shape:
//   { type:'project'|'ungrouped', id, name, icon, projectRef,
//     subGroups: [{ type:'group', id, name, groupRef, items }],
//     items: [<loose conversations, no groupId>] }
// A custom group appears as a sub-folder only inside the project of the
// conversations filed under it — so an empty group (no members) is not shown
// until the user files a conversation into it via "移入分组".

const collapsedFolders = ref(new Set());

function folderKey(type, id) {
  return `${type}:${id}`;
}
function isFolderCollapsed(type, id) {
  return collapsedFolders.value.has(folderKey(type, id));
}
function toggleFolder(type, id) {
  const key = folderKey(type, id);
  const next = new Set(collapsedFolders.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  collapsedFolders.value = next;
}

// Build the two-level foldered structure used by the sidebar.
const folderedView = computed(() => {
  const list = conversations.value;
  // Stable sort helper: manual sortOrder first (nulls last), then updatedAt desc.
  const byDisplay = (a, b) => {
    const sa = a.sortOrder == null ? Number.MAX_SAFE_INTEGER : a.sortOrder;
    const sb = b.sortOrder == null ? Number.MAX_SAFE_INTEGER : b.sortOrder;
    if (sa !== sb) return sa - sb;
    const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    if (ta !== tb) return tb - ta;
    return (b.id || 0) - (a.id || 0);
  };

  const groupMap = new Map(groups.value.map((g) => [g.id, g]));

  // Partition a set of conversations (within one project) into sub-groups +
  // loose items. A conversation whose groupId has no matching group row (e.g.
  // the group was deleted but the reference lingered) falls back to loose.
  function buildSubFolders(convs) {
    const sorted = convs.slice().sort(byDisplay);
    const loose = [];
    const byGroup = new Map();
    for (const c of sorted) {
      if (c.groupId != null && groupMap.has(c.groupId)) {
        const arr = byGroup.get(c.groupId) || [];
        arr.push(c);
        byGroup.set(c.groupId, arr);
      } else {
        loose.push(c);
      }
    }
    const subGroups = [...byGroup.entries()].map(([gid, items]) => ({
      type: 'group',
      id: gid,
      name: groupMap.get(gid).name || '新建分组',
      groupRef: groupMap.get(gid),
      items,
    }));
    subGroups.sort((a, b) => {
      const sa = a.groupRef.sortOrder == null ? Number.MAX_SAFE_INTEGER : a.groupRef.sortOrder;
      const sb = b.groupRef.sortOrder == null ? Number.MAX_SAFE_INTEGER : b.groupRef.sortOrder;
      return sa - sb || (a.id || 0) - (b.id || 0);
    });
    return { subGroups, items: loose };
  }

  // Bucket conversations by projectId.
  const byProject = new Map();
  const unprojected = [];
  for (const c of list) {
    if (c.projectId != null) {
      const arr = byProject.get(c.projectId) || [];
      arr.push(c);
      byProject.set(c.projectId, arr);
    } else {
      unprojected.push(c);
    }
  }

  // Top-level project folders in projectList order.
  const folders = projectList.value
    .filter((p) => byProject.has(p.id))
    .map((p) => ({
      type: 'project',
      id: p.id,
      name: p.name || '未命名项目',
      icon: p.icon,
      projectRef: p,
      ...buildSubFolders(byProject.get(p.id)),
    }));

  // Conversations whose project no longer exists in projectList (deleted
  // project) — surface under a synthetic folder so they aren't orphaned.
  for (const [pid, convs] of byProject) {
    if (!projectList.value.some((p) => p.id === pid)) {
      folders.push({
        type: 'project',
        id: pid,
        name: `项目 #${pid}`,
        icon: '',
        projectRef: null,
        ...buildSubFolders(convs),
      });
    }
  }

  // 未归属项目 bucket: conversations with no projectId.
  if (unprojected.length) {
    folders.push({
      type: 'ungrouped',
      id: 0,
      name: '未归属项目',
      icon: '',
      projectRef: null,
      ...buildSubFolders(unprojected),
    });
  }
  return folders;
});

// Flat ordered list of conversations as currently displayed (for drag math).
// Render order must match this: within each top-level folder, sub-group items
// first (in sub-group order), then loose items.
const flatOrder = computed(() =>
  folderedView.value.flatMap((f) => [
    ...f.subGroups.flatMap((sg) => sg.items),
    ...f.items,
  ])
);

// ── Long-press drag reorder ───────────────────────────────────────────────────
// A pointer held >350ms on an item enters drag mode; moving the pointer up/down
// reorders the item within the visible flat list; releasing persists the new
// order. No scroll region / no ANSI — pure DOM reordering via the reactive list.
const dragState = reactive({
  active: false,
  id: null,
  startY: 0,
  overIndex: -1,
  moved: false,
});
const DRAG_HOLD_MS = 350;

function onItemPointerDown(e, conv) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  // Ignore presses that start on an action button so rename/delete still work.
  if (e.target.closest('.chat-conv-op-btn') || e.target.closest('.chat-conv-move')) return;
  const id = conv.id;
  const startY = e.clientY;

  // Cleanup helper bound to this interaction's listeners.
  let moveListener = null;
  let upListener = null;
  const detach = () => {
    if (moveListener) window.removeEventListener('pointermove', moveListener);
    if (upListener) window.removeEventListener('pointerup', upListener);
    moveListener = upListener = null;
  };

  const timer = setTimeout(() => {
    // Hold confirmed → enter drag mode. Switch listeners to drag handlers.
    detach();
    dragState.active = true;
    dragState.id = id;
    dragState.startY = startY;
    dragState.overIndex = flatOrder.value.findIndex((c) => c.id === id);
    dragState.moved = false;
    moveListener = (ev) => {
      const delta = ev.clientY - dragState.startY;
      if (Math.abs(delta) > 4 && !dragState.moved) {
        dragState.moved = true;
        // A real drag happened → swallow the click that follows pointerup so
        // the row's @click doesn't switch conversations.
        suppressNextClick();
      }
      const items = Array.from(document.querySelectorAll('.chat-conv-item[data-draggable]'));
      let targetIndex = items.length;
      for (let i = 0; i < items.length; i++) {
        const rect = items[i].getBoundingClientRect();
        if (ev.clientY < rect.top + rect.height / 2) {
          targetIndex = i;
          break;
        }
      }
      // Live reorder: splice the dragged item to the target slot in the flat
      // sequence, then re-stamp sortOrder = flat index. folderedView sorts by
      // sortOrder, so the list visibly reshuffles as the pointer moves — this
      // is what makes the drag perceptible (drop-only reorder felt broken).
      const flat = flatOrder.value.slice();
      const fromIdx = flat.findIndex((c) => c.id === id);
      if (fromIdx !== -1) {
        let toIdx = targetIndex;
        if (toIdx > fromIdx) toIdx -= 1; // account for removal shift
        if (toIdx !== fromIdx && toIdx >= 0 && toIdx <= flat.length) {
          const [moved] = flat.splice(fromIdx, 1);
          flat.splice(toIdx, 0, moved);
          flat.forEach((c, i) => {
            c.sortOrder = i;
          });
        }
      }
      dragState.overIndex = targetIndex;
    };
    upListener = () => finishDrag();
    window.addEventListener('pointermove', moveListener);
    window.addEventListener('pointerup', upListener);
  }, DRAG_HOLD_MS);

  // Before the hold fires, cancel on a real pointerup or a sizable move so a
  // tap / swipe never accidentally enters drag mode.
  moveListener = (ev) => {
    if (!dragState.active && Math.abs(ev.clientY - startY) > 8) detach();
  };
  upListener = () => {
    detach();
    clearTimeout(timer);
  };
  window.addEventListener('pointermove', moveListener);
  window.addEventListener('pointerup', upListener);

  function finishDrag() {
    detach();
    const moved = dragState.moved;
    dragState.active = false;
    dragState.id = null;
    if (!moved) return; // hold without movement → nothing to persist
    // Persist the current live order as the canonical sortOrder.
    const items = flatOrder.value.map((c, i) => ({ id: c.id, sortOrder: i }));
    reorder(items).catch(async (err) => {
      showError(`调整顺序失败：${err?.message || '未知错误'}`);
      await fetchList(activeProjectId.value);
    });
  }
}

// One-shot click suppressor: prevents the click that follows a drag pointerup
// from reaching a row's @click (= switching conversations). Captured at window
// so it runs before the row's bubble-phase listener.
let _clickSuppressor = null;
function suppressNextClick() {
  if (_clickSuppressor) window.removeEventListener('click', _clickSuppressor, true);
  _clickSuppressor = (e) => {
    e.preventDefault();
    e.stopPropagation();
    window.removeEventListener('click', _clickSuppressor, true);
    _clickSuppressor = null;
  };
  window.addEventListener('click', _clickSuppressor, true);
}

// ── Custom group CRUD ─────────────────────────────────────────────────────────
async function newGroup() {
  try {
    const { value } = await ElMessageBox.prompt('新建分组', '分组名称', {
      inputValue: '',
      inputPlaceholder: '例如：常用对话、待整理…',
      confirmButtonText: '创建',
      cancelButtonText: '取消',
      inputValidator: (v) => (v && v.trim() ? true : '名称不能为空'),
    });
    await createGroup(value.trim());
    showSuccess('已创建分组，用「移入分组」把对话归入后即作为子文件夹显示');
  } catch (err) {
    if (err !== 'cancel') showError(`创建分组失败：${err?.message || '未知错误'}`);
  }
}

async function renameConversationGroup(g) {
  try {
    const { value } = await ElMessageBox.prompt('重命名分组', '修改名称', {
      inputValue: g.name,
      confirmButtonText: '保存',
      cancelButtonText: '取消',
      inputValidator: (v) => (v && v.trim() ? true : '名称不能为空'),
    });
    await renameGroup(g.id, value.trim());
    showSuccess('已重命名');
  } catch (err) {
    if (err !== 'cancel') showError(`重命名分组失败：${err?.message || '未知错误'}`);
  }
}

async function deleteConversationGroup(g) {
  try {
    await ElMessageBox.confirm(`删除分组「${g.name}」？组内对话保留，移入「未分组」。`, '删除确认', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    });
    await deleteGroup(g.id);
    showSuccess('已删除分组');
  } catch (err) {
    if (err !== 'cancel') showError(`删除分组失败：${err?.message || '未知错误'}`);
  }
}

// Move a conversation into a custom group (or out, when groupId is null).
async function handleMoveToGroup(convId, groupId) {
  try {
    await moveToGroup(convId, groupId);
  } catch (err) {
    showError(`移动失败：${err?.message || '未知错误'}`);
  }
}

// Attachment state: files the user has uploaded and will send with the next
// message. Each entry is the structured descriptor returned by /api/ai/upload
// ({ id, name, mimeType, size, kind, url }). Only ids are sent with the chat
// request; the backend resolves them back to files (keeps the body tiny).
const pendingAttachments = ref([]);
const uploadingCount = ref(0);
// 上传读数（RUNTIME-002）：第几个、共几个、哪个文件、多大、已用几秒。「上传中…」
// 在一个 200MB 的文件上等两分钟时，用户看不出是在传还是已经死了。
const uploadCurrent = ref(null);
const uploadElapsed = ref(0);
let _uploadClockTimer = null;
function startUploadClock() {
  stopUploadClock();
  _uploadClockTimer = setInterval(() => {
    uploadElapsed.value += 1;
  }, 1000);
}
function stopUploadClock() {
  if (_uploadClockTimer) {
    clearInterval(_uploadClockTimer);
    _uploadClockTimer = null;
  }
}
const uploadStatusText = computed(() => {
  const cur = uploadCurrent.value;
  if (!cur) return '';
  return `第 ${cur.index}/${cur.total} 个 · ${cur.name} · ${formatSize(cur.size)} / 已用 ${uploadElapsed.value}s`;
});
const fileInputRef = ref(null);

// 附件图标改由 FileTypeIcon 按**格式**取字形（pdf / docx / xlsx / md / txt 各不同）。
// 原先这里是一张 element-plus 粗分表（document / text / code 三个 kind 全用同一个
// Document 图标），pdf 与 docx、md 与 txt 在 chip 上完全一样，认不出格式。

// [DESIGN-ARCH-163] D9 门控：localStorage 'khy.attachmentThumbs' === '0' 时
// 输入区缩略图/状态徽标/失败留痕与输出区 blob 回显全部不渲染，DOM 回到旧观感。
const attachmentThumbs = readThumbsFlag(localStorage);
// 上传失败留痕（门控开时才记录）：{ name, file }，可重试或忽略。
const failedUploads = ref([]);

// NOTE: fixed-threshold ladder (B/KB/MB/GB) with per-unit precision (1dp for
// KB/MB, 2dp for GB); NOT equivalent to ProxyManagement.vue formatBytes
// (loop algorithm + dynamic precision + '—' fallback) — do not merge.
function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// 步骤耗时：sub 秒保留一位，秒以上不带小数——这行宽度有限，多余精度没有读者。
function formatStepDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
}

function triggerAttachPicker() {
  if (loading.value) return;
  fileInputRef.value?.click();
}

async function triggerVoiceInput() {
  if (loading.value) return;
  // 输入框聚焦已由子组件在 emit('voice-input') 前完成，此处只负责触发系统语音听写。
  try {
    await request.post('/api/system/trigger-voice-input', null, { silent: true });
    showSuccess('已开启语音输入，请开始说话');
  } catch (e) {
    // The old `'…' + (e?.response?.data?.error || e?.message || e)` concatenated an
    // object under the Khy envelope into "[object Object]", dropping the server's
    // own sentence on the floor.
    showError('开启语音输入失败：' + errorText(e, '请重试'));
  }
}

function removeAttachment(id) {
  const att = pendingAttachments.value.find((a) => a.id === id);
  if (att && att.thumbUrl) {
    try {
      URL.revokeObjectURL(att.thumbUrl);
    } catch {
      /* noop */
    }
  }
  pendingAttachments.value = pendingAttachments.value.filter((a) => a.id !== id);
}

async function onFilesSelected(event) {
  const input = event.target;
  const files = Array.from(input?.files || []);
  if (input) input.value = ''; // allow re-selecting the same file
  if (!files.length) return;
  await uploadAttachmentFiles(files);
}

// 上传超时按体积自适应：30s 对几 MB 绰绰有余，对上百 MB 必然误杀；而一刀切
// 放宽又会让一个卡死的大文件挂到天荒地老。所以「下限 + 按 MB 放宽 + 封顶」。
const UPLOAD_BASE_TIMEOUT_MS = readTimeoutEnv('VITE_AI_UPLOAD_BASE_TIMEOUT_MS', 30000);
const UPLOAD_MS_PER_MB = readTimeoutEnv('VITE_AI_UPLOAD_MS_PER_MB', 5000);
const UPLOAD_MAX_TIMEOUT_MS = readTimeoutEnv('VITE_AI_UPLOAD_MAX_TIMEOUT_MS', 120000);
function uploadTimeoutFor(file) {
  const mb = Math.max(0.1, (Number(file?.size) || 0) / (1024 * 1024));
  return Math.min(UPLOAD_MAX_TIMEOUT_MS, UPLOAD_BASE_TIMEOUT_MS + Math.ceil(mb) * UPLOAD_MS_PER_MB);
}

// createRequestSignal 超时是用 new DOMException('timeout', 'AbortError') 中止的
// （@khy/ui-shared/http/createRequestSignal.js），它和用户主动取消长得一模一样。
// 不翻译的话用户只会看到一句没有信息量的「signal is aborted without reason」。
function isUploadTimeout(err) {
  return err?.name === 'AbortError' && /timeout/i.test(String(err?.message || ''));
}

function uploadFailureReason(file, err) {
  const size = formatSize(file?.size || 0);
  if (isUploadTimeout(err)) {
    return `超时（已用 ${Math.round(uploadTimeoutFor(file) / 1000)}s）：文件可能超过单次上传上限（${size}），请压缩后重试`;
  }
  return err?.message || '网络错误';
}
// 统一的逐文件上传循环：选择器与剪贴板粘贴（D8.1）共用同一条 /api/ai/upload 管线。
async function uploadAttachmentFiles(files) {
  for (const [index, originalFile] of files.entries()) {
    // 粘贴的截图常见 3000~6000 px：先在浏览器里等比缩到长边 1568 并重编码，
    // 上传体积与视觉 token 一起下降；失败时 resizeImageForUpload 原样返回。
    const file = await resizeImageForUpload(originalFile);
    const form = new FormData();
    form.append('file', file);
    uploadingCount.value += 1;
    uploadCurrent.value = {
      index: index + 1,
      total: files.length,
      name: file.name || '(未命名)',
      size: file.size || 0,
    };
    uploadElapsed.value = 0;
    startUploadClock();
    try {
      // 上传走统一带认证入口:注入 token、按体积自适应的超时(卡死不再无限等待)、
      // 401 自动登出。失败提示仍由本地处理(逐文件反馈)。
      const res = await authedFetch(resolveApiUrl('/api/ai/upload'), {
        method: 'POST',
        body: form,
        timeout: uploadTimeoutFor(file),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        const reason = data.message || `HTTP ${res.status}`;
        showError(`「${file.name}」上传失败：${reason}`);
        if (attachmentThumbs) failedUploads.value.push({ name: file.name, file, reason });
        continue;
      }
      const list = Array.isArray(data.attachments) ? data.attachments : [];
      // D9：图片附件先在输入区做本地 objectURL 缩略图（免二次网络请求）；
      // 只挂到第一个描述符上，避免两个 chip 共享同一 URL 被提前 revoke。
      let thumbUrl = '';
      if (attachmentThumbs && String(file.type || '').startsWith('image/')) {
        try {
          thumbUrl = URL.createObjectURL(file);
        } catch {
          thumbUrl = '';
        }
      }
      for (const att of list) {
        if (!att || !att.id) continue;
        if (thumbUrl) {
          pendingAttachments.value.push({ ...att, thumbUrl });
          thumbUrl = '';
        } else {
          pendingAttachments.value.push(att);
        }
      }
      if (thumbUrl) {
        try {
          URL.revokeObjectURL(thumbUrl);
        } catch {
          /* noop */
        }
      }
    } catch (err) {
      const reason = uploadFailureReason(file, err);
      showError(`「${file.name}」（${formatSize(file.size || 0)}）上传失败：${reason}`);
      if (attachmentThumbs) failedUploads.value.push({ name: file.name, file, reason });
    } finally {
      stopUploadClock();
      uploadingCount.value = Math.max(0, uploadingCount.value - 1);
    }
  }
}

function retryFailedUpload(index) {
  const entry = failedUploads.value[index];
  if (!entry) return;
  failedUploads.value.splice(index, 1);
  uploadAttachmentFiles([entry.file]);
}

function dismissFailedUpload(index) {
  failedUploads.value.splice(index, 1);
}

// [DESIGN-ARCH-163] D8.1 —— 剪贴板粘贴的图片/文件接入既有上传管线。
// 门控（可关）：localStorage 'khy.webPasteAttachment' === '0' 时退回旧的丢图行为。
// 截图 Blob 到达时文件名常为 'blob'/空，仅补一个带扩展名的可读名字，字节不动。
async function onPasteAttachments(files) {
  try {
    if (localStorage.getItem('khy.webPasteAttachment') === '0') return;
  } catch {
    /* localStorage 不可用（隐私模式）→ 按默认开启处理 */
  }
  const list = Array.from(files || []).map(normalizePastedFile).filter(Boolean);
  if (!list.length) return;
  await uploadAttachmentFiles(list);
}

function normalizePastedFile(file, i) {
  if (!file) return null;
  const raw = String(file.name || '');
  if (raw && !/^blob$/i.test(raw)) return file;
  const sub = String(file.type || '').split(';')[0].split('/')[1] || '';
  const ext = sub.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin';
  const name = `粘贴文件-${Date.now()}-${i + 1}.${ext}`;
  try {
    return new File([file], name, { type: file.type || 'application/octet-stream' });
  } catch {
    return file;
  }
}

// C2 — digital-human status panel state
const orbState = ref('idle');
// 独立于 loading 的「已请求停止」态。
//
// 为什么不能再复用 loading：loading 由流的 finally 清零（runAssistantTurn 的 finally），
// 而 WS 路径按 ESC 后本地什么都不 abort，只能等服务器回应或 WS_STOP_FALLBACK_MS(2500ms)
// 兜底关 socket——那期间 spinner（v-if="loading"）会一直转。stopping 由**用户意图**置位，
// 不等流结算，所以 spinner 能立刻停；流在后台继续跑，finally 照旧收尾。
// 注意 loading 还门着发送/重做/切对话/撤回，所以不能一按 ESC 就把 loading 放掉。
const stopping = ref(false);
const persona = ref({ present: false, sections: [] });
// 人格档案没读到时，面板不能显示「未设置人格档案」——那是把一次 500 说成用户的配置。
const personaLoadError = useLoadError();
// orb thinking 态要显示的最后一条分析内容（thinking 文本或「工具调用：X」）。
const thinkingTail = ref('');
const memoryItems = ref([]);
const toolCalls = ref([]);
const activity = ref([]);

function setOrbState(channel, payload) {
  // 已请求停止时，入站事件不许把 orb 从 'stopping' 覆写回 speaking/thinking——
  // 否则用户看到球还在动，以为没停掉。
  if (stopping.value) return;
  const next = mapEventToOrbState(channel, payload);
  if (!next || next === orbState.value) return;
  orbState.value = next;
}

function pushBounded(listRef, value, cap = 40) {
  const v = String(value || '').trim();
  if (!v) return;
  // 去重 1：与队尾相同则跳过，避免 tool_call / tool_result 在 WS 与 SSE
  // 双路径或重复广播下，把同一条 Search(医师资格考试…)刷成 N 行；
  // length 仍是真实入队次数(用 listRef.value.length)，所以 "1/共 9" 这种
  // 计数仍能反映累计活动量，只是 UI 列表不会刷屏堆叠。
  if (listRef.value.length && listRef.value[listRef.value.length - 1] === v) return;
  // 去重 2：5s 滑动窗口内同命令重复推送直接吃掉（适配同一个 Search 在后端
  // 被重试/补发的场景；用户能看到的"通知 1 条"瞬间只会弹一次）。
  const now = Date.now();
  const sig = `${listRef._owner || 'list'}|${v}`;
  const lastAt = pushBounded._seen?.get(sig);
  if (lastAt && now - lastAt < 5000) return;
  (pushBounded._seen ||= new Map()).set(sig, now);
  listRef.value.push(v);
  if (listRef.value.length > cap) listRef.value = listRef.value.slice(-cap);
}

async function loadPersonaCard() {
  await loadInto('AI 人格档案', personaLoadError, async () => {
    const { data } = await request.get('/api/ai/persona');
    const payload = data?.data || data;
    if (payload && typeof payload === 'object') {
      persona.value = {
        present: !!payload.present,
        sections: Array.isArray(payload.sections) ? payload.sections : [],
      };
    }
  });
}

const selectedModel = ref('');
const modelGroups = ref([]);
const modelsLoading = ref(false);
const modelsLoadError = useLoadError();
const transportMode = ref('stream'), routeMode = ref('');
const modelSelectRef = ref(null);
const searchQuery = ref('');
const recentModels = ref([]);
let modelsLoaded = false;
let currentStreamAbortController = null;

const RECENT_LIMIT = 5;
const RECENT_STORAGE_KEY = 'khy-recent-models';

function loadRecentModels() {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (raw) recentModels.value = JSON.parse(raw);
  } catch {
    recentModels.value = [];
  }
}

function saveRecentModels() {
  try {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(recentModels.value));
  } catch {
    /* storage full or unavailable */
  }
}

function findModelInGroups(adapter, modelId) {
  for (const g of modelGroups.value) {
    if (g.adapter !== adapter) continue;
    const m = g.models.find((x) => x.id === modelId);
    if (m) return { ...m, adapter: g.adapter, kind: g.kind, name: m.name || m.id };
  }
  return null;
}

function pushRecentModel(adapter, modelId) {
  const model = findModelInGroups(adapter, modelId);
  if (!model) return;
  const key = `${adapter}/${modelId}`;
  recentModels.value = [
    model,
    ...recentModels.value.filter((m) => `${m.adapter}/${m.id}` !== key),
  ].slice(0, RECENT_LIMIT);
  saveRecentModels();
}

function scoreMatch(query, text) {
  if (!text) return 0;
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  if (lower === q) return 100;
  if (lower.startsWith(q)) return 80;
  if (lower.includes(q)) return 60;
  let ti = 0;
  let score = 0;
  let streak = 0;
  for (const c of q) {
    const idx = lower.indexOf(c, ti);
    if (idx === -1) return 0;
    streak = idx === ti ? streak + 1 : 1;
    score += streak * 2;
    ti = idx + 1;
  }
  return Math.max(1, score);
}

function filterModels(query) {
  searchQuery.value = query;
}

const filteredModelGroups = computed(() => {
  const q = searchQuery.value.trim();
  if (!q) return modelGroups.value;
  return modelGroups.value
    .map((g) => {
      const filtered = g.models.filter((m) => {
        const name = (m.name || m.id || '').toLowerCase();
        const id = (m.id || '').toLowerCase();
        const group = g.name.toLowerCase();
        const qq = q.toLowerCase();
        return (
          scoreMatch(q, m.name || m.id) > 0 ||
          scoreMatch(q, m.id) > 0 ||
          scoreMatch(q, g.name) > 0 ||
          name.includes(qq) ||
          id.includes(qq) ||
          group.includes(qq)
        );
      });
      if (!filtered.length) return null;
      return { ...g, models: filtered };
    })
    .filter(Boolean);
});

function cycleRecentModel() {
  if (recentModels.value.length < 2) return;
  const current = selectedModel.value;
  const recentKeys = recentModels.value.map((m) => `${m.adapter}/${m.id}`);
  const currentIdx = recentKeys.indexOf(current);
  const nextIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % recentKeys.length;
  selectedModel.value = recentKeys[nextIdx];
  onModelChange();
}
let currentChatSocket = null;
let manualAbortRequested = false;
const userStore = useUserStore();

// Normalize a single model entry, carrying through the local/cloud + source
// provenance fields the backend now exposes (provider/connectionMode/discoverySource).
function normalizeModelEntry(m, groupKind) {
  return {
    id: m.id || m.name,
    name: m.name || m.id,
    isDefault: m.isDefault === true,
    provider: m.provider || null,
    connectionMode: m.connectionMode || (groupKind === 'local' ? 'local' : 'cloud'),
    discoverySource: m.discoverySource || null,
    custom: m.custom === true,
    verifyStatus: m.verifyStatus || 'unknown',
  };
}

async function loadModels() {
  if (modelsLoaded) return;
  modelsLoading.value = true;
  try {
    // 模型列表是一次性读取，走普通 REST 即可；流式端点需要 SSE 解析与 gw 实例，
    // 本页刻意不引入 useGateway composable。
    const data = await loadInto('可用模型', modelsLoadError, async () => {
      const { data: body } = await request.get('/api/ai-gateway/models');
      return body?.data || body || [];
    });
    // 读失败时保持 modelGroups 原样：清空再显示「暂无可用模型」等于告诉用户
    // 去配置一台根本没坏的东西。
    if (!data) return;
    modelGroups.value = (Array.isArray(data) ? data : [])
      .filter((a) => a.available !== false)
      .map((a) => ({
        adapter: a.adapter || a.name,
        name: a.name || a.adapter,
        kind: a.kind || null,
        source: a.source || '',
        protocol: a.protocol || '',
        models: (a.models || [{ id: a.adapter || a.name, name: a.name }]).map((m) =>
          normalizeModelEntry(m, a.kind)
        ),
      }));
    modelsLoaded = true;
  } finally {
    modelsLoading.value = false;
  }
}

// Starter prompts shown in the empty state to give the page a purposeful,
// content-first entry point (instead of a blank screen). Clicking one fills the
// composer without auto-sending, so the user stays in control.
//
// Source of truth is the backend built-in catalog (GET /api/ai/prompts/builtin,
// backed by services/backend/src/services/promptTemplateCatalog.js). We fetch it on
// mount; if the backend is unreachable / gated off / empty, we fall back to the local
// mirror below so the empty state is NEVER blank. The mirror is a small subset covering
// the main angles — intentionally duplicated (not drift): "never blank even offline".
const FALLBACK_PROMPT_TEMPLATES = [
  {
    title: '写一个脚本',
    category: '编码',
    prompt: '用 Python 写一个读取 CSV 并做分组统计的脚本，带简单的错误处理和注释。',
  },
  {
    title: '解释这段代码',
    category: '编码',
    prompt: '逐段解释下面这段代码在做什么，指出可能的坑或改进点：\n\n',
  },
  {
    title: '提炼要点',
    category: '分析总结',
    prompt: '帮我总结下面内容的核心要点，用简洁的分点列出，并指出最关键的一条：\n\n',
  },
  {
    title: '帮我看报错',
    category: '调试',
    prompt: '我遇到这个报错，帮我把它翻译成人话，分析可能的原因，并给出排查步骤：\n\n',
  },
  {
    title: '拆解成任务清单',
    category: '规划',
    prompt: '帮我把下面这个需求拆成可执行的任务清单，标出依赖关系和优先级：\n\n',
  },
  {
    title: '润色这段文字',
    category: '写作',
    prompt: '帮我润色下面这段文字，让它更通顺、专业，同时保持原意：\n\n',
  },
  {
    title: '中英互译',
    category: '翻译',
    prompt: '帮我把下面内容翻译成地道的英文（如果原文是英文则翻成中文），保留专业术语：\n\n',
  },
  {
    title: '通俗讲清一个概念',
    category: '学习',
    prompt:
      '用通俗的比喻和一个简单例子，讲清楚【在此填入概念，如"梯度下降"】这个概念，假设我是初学者。',
  },
];

// The live template list (backend-driven, with local fallback). Each entry is
// { title, category, prompt }. Rendered grouped by category in the empty state.
const examplePrompts = ref(FALLBACK_PROMPT_TEMPLATES.slice());

// Group templates by category for the empty-state render, preserving first-seen order.
const groupedPrompts = computed(() => {
  const groups = [];
  const index = new Map();
  for (const t of examplePrompts.value) {
    const item = typeof t === 'string' ? { title: t, category: '', prompt: t } : t;
    const cat = item.category || '常用';
    if (!index.has(cat)) {
      index.set(cat, groups.length);
      groups.push({ category: cat, items: [] });
    }
    groups[index.get(cat)].items.push(item);
  }
  return groups;
});

// Fetch the backend built-in template catalog once; fall back to the local mirror on
// any failure/empty. silent:true so a transient failure never pops an error toast — the
// fallback already keeps the UI populated.
async function loadPromptTemplates() {
  try {
    const { data } = await request.get('/api/ai/prompts/builtin', { silent: true });
    const payload = data?.data || data;
    const templates = payload && Array.isArray(payload.templates) ? payload.templates : [];
    if (templates.length) {
      examplePrompts.value = templates;
    }
  } catch {
    /* backend unreachable / gated off — keep local fallback, never blank */
  }
}

function useExample(t) {
  // Accept both the new object shape and any legacy plain-string entry (defensive).
  chatInputBarRef.value?.setText(typeof t === 'string' ? t : (t && t.prompt) || '');
}

// 输入框聚焦时预建 WebSocket：提前完成 TCP/TLS/认证，按下回车时连接已就绪。
// 零阻塞：即使连接未完成，sendMessageByWebSocket 会等待或回退到 SSE。
// 占位符轮播、聚焦态跟踪已随输入框迁入 ChatInputBar 子组件；此处仅处理 WS 预热。
function onComposerFocus() {
  if (transportMode.value === 'ws' && typeof WebSocket !== 'undefined') {
    try {
      _preWarmWs();
    } catch {
      /* best effort */
    }
  }
}

// Drawer state for the dedicated "available models" panel
const modelPanelVisible = ref(false);
const modelPanelFocus = useModalFocus();
function openModelPanel() {
  modelPanelFocus.captureTrigger();
  modelPanelVisible.value = true;
  // 每次打开都刷新：桌面/终端可能刚新增或隐藏模型（跨端可选，2026-12-17）。
  reloadModels();
}
// Model badge helpers (kindLabel/kindTagType/sourceLabel/sourceTagType/
// verifyLabel/verifyTagType) moved byte-identically to utils/modelBadges.js.

// Edit operations on the per-adapter curation layer. Each persists via the
// model-overrides endpoint, then force-reloads the catalog so the drawer and the
// model selector both reflect the change.
const overridesBusy = ref(false);
async function reloadModels() {
  modelsLoaded = false;
  await loadModels();
}
async function patchOverride(adapter, patch) {
  overridesBusy.value = true;
  try {
    await request.put(`/api/ai-gateway/model-overrides/${adapter}`, patch);
    await reloadModels();
  } catch (e) {
    showError('保存失败：' + (e?.message || e));
  } finally {
    overridesBusy.value = false;
  }
}
async function hideModel(adapter, modelId) {
  // Hidden models are absent from the visible list, so merge with the persisted
  // hidden set (fetched fresh) to avoid clobbering earlier hides.
  await patchOverride(adapter, { hidden: await mergedHidden(adapter, modelId) });
}
async function mergedHidden(adapter, addId) {
  // Fetch current overrides to preserve previously-hidden ids.
  let existing = [];
  try {
    const { data } = await request.get('/api/ai-gateway/model-overrides');
    const ov = (data?.data || data)?.overrides || {};
    existing = Array.isArray(ov[adapter]?.hidden) ? ov[adapter].hidden : [];
  } catch {
    /* ignore */
  }
  return Array.from(new Set([...existing, addId]));
}
async function setDefaultModel(adapter, modelId) {
  await patchOverride(adapter, { defaultModel: modelId });
}
async function renameModel(adapter, modelId, currentName) {
  try {
    const { value } = await ElMessageBox.prompt('输入新的显示名', '重命名模型', {
      inputValue: currentName || modelId,
      confirmButtonText: '保存',
      cancelButtonText: '取消',
    });
    let existing = {};
    try {
      const { data } = await request.get('/api/ai-gateway/model-overrides');
      const ov = (data?.data || data)?.overrides || {};
      existing = ov[adapter]?.renamed || {};
    } catch {
      /* ignore */
    }
    await patchOverride(adapter, { renamed: { ...existing, [modelId]: value } });
  } catch {
    /* cancelled */
  }
}
async function deleteCustomModel(adapter, modelId) {
  // Custom (user-added) models are removed from the `added` list.
  let existing = [];
  try {
    const { data } = await request.get('/api/ai-gateway/model-overrides');
    const ov = (data?.data || data)?.overrides || {};
    existing = Array.isArray(ov[adapter]?.added) ? ov[adapter].added : [];
  } catch {
    /* ignore */
  }
  await patchOverride(adapter, { added: existing.filter((m) => m.id !== modelId) });
}
async function addModelToAdapter(adapter) {
  try {
    const { value } = await ElMessageBox.prompt('输入模型 ID（如 my-model）', '添加模型', {
      confirmButtonText: '添加',
      cancelButtonText: '取消',
    });
    const id = String(value || '').trim();
    if (!id) return;
    let existing = [];
    try {
      const { data } = await request.get('/api/ai-gateway/model-overrides');
      const ov = (data?.data || data)?.overrides || {};
      existing = Array.isArray(ov[adapter]?.added) ? ov[adapter].added : [];
    } catch {
      /* ignore */
    }
    if (existing.some((m) => m.id === id)) {
      showWarning('该模型已存在');
      return;
    }
    await patchOverride(adapter, { added: [...existing, { id, name: id }] });
  } catch {
    /* cancelled */
  }
}
async function verifyAdapter(adapter) {
  overridesBusy.value = true;
  try {
    showInfo(`正在验证 ${adapter} 的模型列表…`);
    await request.post(`/api/ai-gateway/models/${adapter}/verify`);
    await reloadModels();
    showSuccess('验证完成');
  } catch (e) {
    showError('验证失败：' + (e?.message || e));
  } finally {
    overridesBusy.value = false;
  }
}

function resolveApiUrl(path) {
  const base = String(request.defaults.baseURL || '').trim();
  if (!base) return path;
  if (/^https?:\/\//i.test(base)) return `${base.replace(/\/+$/, '')}${path}`;
  return `${base.replace(/\/+$/, '')}${path}`;
}

// WebSocket watchdog windows (env-tunable, no magic constants). The auth phase
// gets a short window; once authenticated the watchdog switches to an idle
// window that is re-armed on every inbound frame, so a silently stalled socket
// (half-open TCP / backend hang) still rejects instead of leaving `loading`
// stuck true and freezing every loading-bound control.
function readTimeoutEnv(key, fallback) {
  const raw = Number(import.meta.env?.[key]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}
const WS_AUTH_TIMEOUT_MS = readTimeoutEnv('VITE_AI_WS_AUTH_TIMEOUT_MS', 15000);
const WS_IDLE_TIMEOUT_MS = readTimeoutEnv('VITE_AI_WS_IDLE_TIMEOUT_MS', 60000);
// SSE 读循环的空闲看门狗，与 WS 同一口径（RUNTIME-003 活动式超时）。按入站
// 字节重装：只要还在吐数据就一直不算挂住，只有「一个字节都不来」才判死。
// 后端半开（进程还占着连接但不再写）时 reader.read() 会永远 pending，没有这个
// 计时器 loading 永远转下去。
const STREAM_IDLE_TIMEOUT_MS = readTimeoutEnv('VITE_AI_STREAM_IDLE_TIMEOUT_MS', 60000);
const WS_STOP_FALLBACK_MS = readTimeoutEnv('VITE_AI_WS_STOP_FALLBACK_MS', 2500);
// Heartbeat: ping every 20s; each ping expects a pong within 10s (short probe
// timeout, activity-aware — a pong resets the failure streak immediately).
const WS_HEARTBEAT_INTERVAL_MS = readTimeoutEnv('VITE_AI_WS_HEARTBEAT_INTERVAL_MS', 20000);
const WS_HEARTBEAT_PONG_TIMEOUT_MS = readTimeoutEnv('VITE_AI_WS_HEARTBEAT_PONG_TIMEOUT_MS', 10000);
const WS_HEARTBEAT_MAX_FAILURES = 2;

function makeMsgId() {
  return `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeThinkingLog(type, text) {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    type: type || 'status',
    text: String(text || '').trim(),
    time: new Date().toLocaleTimeString(),
  };
}

// ── rAF-batched thinking log + activity writer ────────────────────────────
// During token streaming the SSE/WS handlers can fire 30–80 times per second.
// Pushing to thinkingLogs.value or activity.value on each event forces a
// synchronous Vue DOM re-render per call — that is the primary input-freeze cause.
// We collect into a local queue and flush once per animation frame, collapsing
// all updates into a single Vue tick + single scroll per frame.
//
// The queue is also flushed explicitly on turn start (clear) and turn end (done)
// so the user never misses the final state.

let _thinkingQueue = [];
let _thinkingRafId = 0;
let _activityQueue = [];
let _activityRafId = 0;

function _flushThinkingQueue() {
  if (!_thinkingQueue.length) {
    _thinkingRafId = 0;
    return;
  }
  const batch = _thinkingQueue;
  _thinkingQueue = [];
  _thinkingRafId = 0;
  const logs = thinkingLogs.value;
  for (let i = 0; i < batch.length; i++) {
    const item = batch[i];
    if (!item.text) continue;
    logs.push(item);
  }
  if (logs.length > 160) {
    thinkingLogs.value = logs.slice(-160);
  }
  scrollThinkingToBottom();
}

function _flushActivityQueue() {
  if (!_activityQueue.length) {
    _activityRafId = 0;
    return;
  }
  const batch = _activityQueue;
  _activityQueue = [];
  _activityRafId = 0;
  const arr = activity.value;
  for (let i = 0; i < batch.length; i++) {
    const v = String(batch[i] || '').trim();
    if (!v) continue;
    arr.push(v);
  }
  if (arr.length > 40) {
    activity.value = arr.slice(-40);
  }
}

function addThinkingLog(type, text) {
  const item = makeThinkingLog(type, text);
  if (!item.text) return;
  _thinkingQueue.push(item);
  if (!_thinkingRafId) {
    _thinkingRafId = requestAnimationFrame(() => _flushThinkingQueue());
  }
}

function clearThinkingLogs() {
  _thinkingQueue = [];
  if (_thinkingRafId) {
    cancelAnimationFrame(_thinkingRafId);
    _thinkingRafId = 0;
  }
  if (_activityRafId) {
    cancelAnimationFrame(_activityRafId);
    _activityRafId = 0;
  }
  thinkingLogs.value = [];
}

// rAF-batched activity push (used in WS/SSE event handlers).
// Each event may call pushBounded(activity, text) — batch into one frame.
function _enqueueActivity(text) {
  // 两条传输链路的事件文案都从这里过一次，顺手留一份尾巴给 orb 的 thinking 态
  // （规则 2.4：显示在分析什么，而不是停在「思考中」）。
  thinkingTail.value = text;
  _activityQueue.push(text);
  if (!_activityRafId) {
    _activityRafId = requestAnimationFrame(() => _flushActivityQueue());
  }
}

// 执行过程的分档标签：完成 / 用户停止 / 异常 / 未返回 / 推进状态各占一档，
// 不再把所有非异常行都染成黄色「状态」、也不把用户停止染成绿色「完成」。
function thinkingTagType(type) {
  if (type === 'error') return 'danger';
  if (type === 'done') return 'success';
  if (type === 'cancelled' || type === 'control') return 'warning';
  return 'info';
}

function thinkingTypeText(type) {
  if (type === 'error') return '异常';
  if (type === 'done') return '完成';
  if (type === 'cancelled') return '已停止';
  if (type === 'control') return '控制';
  if (type === 'unknown') return '未返回';
  if (type === 'thinking') return '思考';
  if (type === 'heartbeat') return '心跳';
  return '状态';
}

function scrollThinkingToBottom() {
  if (_thinkingScrollRafId) return;
  _thinkingScrollRafId = requestAnimationFrame(() => {
    _thinkingScrollRafId = 0;
    if (thinkingContainer.value) {
      thinkingContainer.value.scrollTop = thinkingContainer.value.scrollHeight;
    }
  });
}

function extractSseData(rawEvent) {
  const lines = String(rawEvent || '').split('\n');
  const dataLines = [];
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    dataLines.push(line.slice(5).trimStart());
  }
  if (!dataLines.length) return null;
  return dataLines.join('\n');
}

// Record a tool_use / tool_result event onto the assistant message so the
// conversation bubble shows the full agentic flow inline (call → result),
// not just the final text. A tool_result is matched back to its tool_use by
// id when available, so the same step shows both its invocation and outcome.
function appendToolStep(assistantMessage, payload) {
  if (!assistantMessage) return;
  if (!Array.isArray(assistantMessage.steps)) assistantMessage.steps = [];
  const steps = assistantMessage.steps;
  const type = String(payload?.type || '');
  const tool = String(payload?.tool || payload?.name || 'tool').trim() || 'tool';
  // Internal pseudo-tools (_system_retry / _system_summarize / _task_notification
  // / _teammate_message) are status carriers, not real tool invocations. They are
  // surfaced in the thinking log via describeToolEvent; rendering them as an inline
  // tool-step card would show a misleading green ✓ on "_system_retry" and leak the
  // internal name into the conversation bubble.
  if (tool.startsWith('_')) return;
  const id = String(payload?.id || '').trim();

  if (type === 'tool_use') {
    const now = Date.now();
    steps.push({
      key: `${id || tool}-${steps.length}`,
      id,
      tool,
      input: summarizeStepInput(payload?.input),
      // #7 透明化:保留完整(脱敏)参数供「详情」展开,不再只留 120 字截断芯片。
      inputFull: formatToolParams(payload?.input),
      expanded: false,
      status: 'running',
      result: '',
      // 耗时从「发出」起算，不是从「收到结果」起算 —— 一个跑了两分钟才回话的
      // 工具，它的价值就在这两分钟上。
      startedAt: now,
      endedAt: null,
      durationMs: null,
    });
    // steps 数组被原地变异(push),而 _toolProgressCache 以数组引用为 key;
    // 必须使缓存失效,否则进度摘要会卡在首次计算值。
    _toolProgressCache.delete(steps);
    scrollToBottom();
    return;
  }

  if (type === 'tool_result') {
    const outcome = toolResultOutcome(payload);
    const detail = String(payload?.text || '').trim();
    // Pair with the most recent still-running step that shares the id (or, if no
    // id, the latest running step for the same tool).
    let target = null;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const s = steps[i];
      if (s.status !== 'running') continue;
      if (id && s.id && s.id === id) {
        target = s;
        break;
      }
      if (!id && s.tool === tool) {
        target = s;
        break;
      }
    }
    const now = Date.now();
    const stampDuration = (s) => {
      s.endedAt = now;
      s.durationMs = Number.isFinite(s.startedAt) && now >= s.startedAt ? now - s.startedAt : null;
    };
    if (target) {
      // 三态：缺失 success 是「未返回」，不是「完成」。
      target.status = outcome;
      target.result = detail;
      if (outcome === 'unknown') target.note = '结果未返回（原因未标注）';
      stampDuration(target);
      // `=== label ===` 分节表头 → 预解析成带标题的块供结构化渲染;无表头 → null(回退单行)。
      target.sections = parseToolOutputSections(detail);
    } else {
      steps.push({
        key: `${id || tool}-${steps.length}`,
        id,
        tool,
        input: '',
        inputFull: '',
        expanded: false,
        status: outcome,
        result: detail,
        note: outcome === 'unknown' ? '结果未返回（原因未标注）' : '',
        startedAt: null,
        endedAt: now,
        durationMs: null,
        sections: parseToolOutputSections(detail),
      });
    }
    // 同上: 原地变异 steps 后使缓存失效,确保进度摘要重新计算。
    _toolProgressCache.delete(steps);
    scrollToBottom();
  }
}

// Write/Edit 的 before/after 原件由后端单独发一条 tool_diff（tool_result 文本里
// 已经被拍平，红绿行无从还原）。挂到对应的工具步骤上，让详情里既有参数/结果也有 ± 行。
function appendToolDiff(assistantMessage, payload) {
  if (!assistantMessage) return false;
  const rows = Array.isArray(payload?.rows) ? payload.rows : [];
  if (!rows.length) return false;
  if (!Array.isArray(assistantMessage.steps)) assistantMessage.steps = [];
  const steps = assistantMessage.steps;
  const tool = String(payload?.tool || '').trim();
  const diff = {
    filePath: String(payload?.filePath || ''),
    rows,
    added: Number(payload?.added) || 0,
    removed: Number(payload?.removed) || 0,
    truncated: Boolean(payload?.truncated),
  };
  // onToolDiff 在工具执行完成、tool_result 事件之前发出，所以正常能配到那个还
  // 在 running 的步骤；同一工具连续跑多次时取「最近且尚未挂过 diff」的那个。
  let target = null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (!s || s.diff) continue;
    if (tool && s.tool !== tool) continue;
    target = s;
    if (s.status === 'running') break;
  }
  if (target) {
    target.diff = diff;
  } else {
    steps.push({
      key: `${tool || 'diff'}-${steps.length}`,
      id: '',
      tool: tool || 'diff',
      input: '',
      inputFull: '',
      expanded: false,
      status: 'ok',
      result: '',
      startedAt: null,
      endedAt: Date.now(),
      durationMs: null,
      diff,
    });
  }
  _toolProgressCache.delete(steps);
  return true;
}

// 本轮汇总：一条消息里所有带 diff 的步骤，喂给 ToolDiffSummary。
function collectRoundDiffs(msg) {
  if (!msg || !Array.isArray(msg.steps)) return [];
  const out = [];
  for (const step of msg.steps) {
    if (!step || !step.diff) continue;
    out.push({
      filePath: step.diff.filePath || step.tool,
      added: step.diff.added || 0,
      removed: step.diff.removed || 0,
      diff: step.diff,
    });
  }
  return out;
}

// #7 展开/收起某条工具步骤的完整参数与结果面板。
function toggleStepExpand(step) {  if (!step) return;
  step.expanded = !step.expanded;
  // shallowRef 消息列表:深层属性(step.expanded)变更需手动通知才能重渲染。
  _bumpMsgContentVersion();
}

// 展开/收起思考折叠块（ZCode / Claude Code 对齐：▸/▾ 折叠）。
function toggleThinking(msg) {
  if (!msg) return;
  msg.thinkingExpanded = !msg.thinkingExpanded;
  _bumpMsgContentVersion();
}

// 切换 Parts-based 结构化视图（Generative UI 入口）
function togglePartsView(msg) {
  if (!msg) return;
  msg.usePartsView = !msg.usePartsView;
  _bumpMsgContentVersion();
}

// ── Parts-based 消息模型（Vercel AI SDK 对齐 / Generative UI 基础） ─────────

/**
 * 将消息转换为类型化 parts 数组（Parts-based 消息模型）。
 * 兼容现有 content/steps/thinking 字段，同时支持原生 parts 数据。
 * 这是 Generative UI 的基础：每种 part 类型由专用组件渲染。
 */
function deriveParts(msg) {
  // 收口必须早于下面那个短路：从库里 hydrate 出来的 steps 可能整体停在 running
  // （那一轮是在别处断的），若不先收口，短路分支会把转圈的状态原样带进 UI。
  // 幂等：无孤儿时零改动。live 侧 persistActiveOnce 之前已经收口过一次，这里是
  // 重放侧的第二道（也是唯一一道对老数据生效的）。
  if (Array.isArray(msg.steps) && msg.steps.length) {
    settleOrphanSteps(msg.steps);
  }

  // 如果消息已有原生 parts 数组，直接使用
  if (Array.isArray(msg.parts) && msg.parts.length) {
    return msg.parts;
  }

  const parts = [];

  // 思考过程 → thinking part
  if (msg.thinking && msg.thinking.length) {
    parts.push({
      type: 'thinking',
      text: msg.thinking.join('\n'),
      expanded: msg.thinkingExpanded || false,
    });
  }

  // 工具步骤 → tool-call + tool-result parts
  if (msg.steps && msg.steps.length) {
    // 历史/外部来源带进来的 steps 可能整体停在 running（那一轮是在别处断的）。
    // 收口一次再渲染，否则结构化视图里也会转圈。幂等：无孤儿时零改动。
    settleOrphanSteps(msg.steps);
    for (const step of msg.steps) {
      parts.push({
        type: 'tool-call',
        toolName: step.tool,
        args: step.inputFull ? safeParse(step.inputFull) : { command: step.input },
      });
      if (step.result || step.error) {
        parts.push({
          type: 'tool-result',
          toolName: step.tool,
          result: step.result || step.error,
          error: step.status === 'error',
        });
      }
      // 红绿 ± 行（Write/Edit）跟在对应结果之后，结构化视图里也能看到改了什么。
      if (step.diff) {
        parts.push({ type: 'tool-diff', toolName: step.tool, diff: step.diff });
      }
    }
  }

  // 文本内容 → text part
  if (msg.content) {
    parts.push({ type: 'text', text: msg.content });
  }

  return parts;
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return { raw: s };
  }
}

// ── 会话导出（ZCode 对齐：MD/HTML/JSON 导出） ──────────────────────────────
function handleExportCommand(format) {
  const msgs = messages.value;
  if (!msgs.length) {
    showWarning('暂无对话内容可导出');
    return;
  }
  switch (format) {
    case 'md':
      exportAsMarkdown(msgs);
      break;
    case 'html':
      exportAsHtml(msgs);
      break;
    case 'json':
      exportAsJson(msgs);
      break;
  }
}

function exportAsMarkdown(msgs) {
  const lines = ['# AI 对话记录\n'];
  const now = new Date().toLocaleString('zh-CN');
  lines.push(`> 导出时间：${now}\n`);
  for (const msg of msgs) {
    if (msg.role === 'user') {
      lines.push(`## 用户\n${msg.content}\n`);
    } else {
      lines.push(`## 小K\n${msg.content || ''}\n`);
      if (msg.thinking && msg.thinking.length) {
        lines.push('<details>\n<summary>思考过程</summary>\n');
        for (const t of msg.thinking) lines.push(t);
        lines.push('\n</details>\n');
      }
    }
  }
  downloadFile(lines.join('\n'), 'chat-export.md', 'text/markdown');
}

function exportAsHtml(msgs) {
  const escape = (s) =>
    String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const now = new Date().toLocaleString('zh-CN');
  const body = msgs
    .map((msg) => {
      if (msg.role === 'user') {
        return `<div class="msg user"><div class="role">用户</div><div class="content">${escape(msg.content)}</div></div>`;
      }
      let html = `<div class="msg assistant"><div class="role">小K</div><div class="content">${escape(msg.content)}</div>`;
      if (msg.thinking && msg.thinking.length) {
        html += `<details class="thinking"><summary>思考过程</summary><pre>${msg.thinking.map(escape).join('\n')}</pre></details>`;
      }
      html += '</div>';
      return html;
    })
    .join('\n');
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>AI 对话记录</title>
<style>body{font-family:sans-serif;max-width:800px;margin:20px auto;padding:0 16px;color:var(--khy-text-strong)}
.msg{margin:12px 0;padding:10px 14px;border-radius:8px}
.user{background:var(--khy-primary-soft)}.assistant{background:var(--khy-gray-50)}
.role{font-weight:600;font-size:12px;color:var(--khy-gray-500);margin-bottom:4px}
.thinking{margin-top:8px;font-size:12px;color:var(--khy-gray-400)}
pre{white-space:pre-wrap;font-family:monospace}</style></head>
<body><h1>AI 对话记录</h1><p>导出时间：${now}</p>${body}</body></html>`;
  downloadFile(html, 'chat-export.html', 'text/html');
}

function exportAsJson(msgs) {
  const data = {
    version: 1,
    exportedAt: new Date().toISOString(),
    messages: msgs.map((m) => ({
      role: m.role,
      content: m.content || '',
      thinking: m.thinking || [],
      steps: m.steps || [],
    })),
  };
  downloadFile(JSON.stringify(data, null, 2), 'chat-export.json', 'application/json');
}

function downloadFile(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showSuccess(`已导出：${filename}`);
}

// Compact a tool input object to a short single-line preview for the step chip.
function summarizeStepInput(input) {
  if (input == null) return '';
  if (typeof input === 'string') {
    const s = input.replace(/\s+/g, ' ').trim();
    return s.length > 120 ? `${s.slice(0, 120)}…` : s;
  }
  let s = '';
  try {
    s = JSON.stringify(input);
  } catch {
    s = String(input);
  }
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > 120 ? `${s.slice(0, 120)}…` : s;
}

// A terminal structured failure (E0x from the backend failsafe). Carries the
// human-readable attribution so runAssistantTurn can stop WITHOUT falling back to
// the plain endpoint (which would mask the failure behind another attempt).
class StructuredChatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StructuredChatError';
    this.structured = true;
  }
}

// Attach a structured E0x attribution to an assistant message so the bubble renders
// the human-readable failure card (发生了什么 / 为什么 / 我可以怎么办) plus the
// trace drill-down. `logEvent` is the normalized object from structuredErrorEvent.
function applyStructuredError(assistantMessage, logEvent) {
  if (!assistantMessage || !logEvent || !logEvent.code) return;
  assistantMessage.error = {
    code: logEvent.code,
    category: logEvent.category || '执行失败',
    why: logEvent.reason || '',
    how: logEvent.suggestion || '',
    retryable: logEvent.retryable === true,
    sensitive: logEvent.sensitive === true,
    requestId: logEvent.requestId || '',
    _trace: null, // lazily fetched on drill-down
    _traceLoading: false,
    _traceOpen: false,
  };
}

function controlKind(entry) {
  return controlRequestKind(entry);
}

function receiveControlRequest(channel, payload) {
  const normalized = normalizeControlRequestPayload(payload);
  if (!normalized.requestId) return;
  const transport = channel === 'ws' ? 'ws' : 'stream';
  const sessionId = normalized.sessionId || (transport === 'ws' ? _wsSessionId : _clientSessionId);
  const runId = normalized.runId;
  if (!sessionId || !runId) return;
  const existing = activeControlRequests.value.get(normalized.requestId);
  if (existing) return;
  if (!_activeControlTurn) {
    _activeControlTurn = { transport, sessionId, runId, interrupted: false };
  }
  activeControlRequests.value = upsertControlRequest(activeControlRequests.value, payload, {
    transport,
    sessionId,
    runId,
  });
  if (transport === 'ws' && _wsWatchdogTimer) {
    clearTimeout(_wsWatchdogTimer);
    _wsWatchdogTimer = null;
  }
  scrollToBottom();
}

function _removeControlRequest(requestId) {
  const entry = activeControlRequests.value.get(requestId);
  if (entry?.ackTimer) clearTimeout(entry.ackTimer);
  const next = new Map(activeControlRequests.value);
  next.delete(requestId);
  activeControlRequests.value = next;
}

function _settleControlAck(payload, entry) {
  const ack = parseControlResponseAck(payload, entry);
  if (ack.status === 'unknown') return false;
  if (entry.ackTimer) clearTimeout(entry.ackTimer);
  if (ack.terminal) {
    _removeControlRequest(entry.requestId);
    addThinkingLog('control', ack.status === 'expired'
      ? '该确认已失效，当前任务不会继续执行此操作'
      : '确认已受理，继续当前任务');
  } else {
    entry.submitting = false;
    entry.restoreError = ack.retryable ? `确认未受理（${ack.code || 'REJECTED'}），可重试` : '';
    if (!ack.retryable) _removeControlRequest(entry.requestId);
    else showError(entry.restoreError);
  }
  return true;
}

function _armControlAckTimeout(entry) {
  if (entry.ackTimer) clearTimeout(entry.ackTimer);
  entry.ackTimer = setTimeout(() => {
    if (!activeControlRequests.value.has(entry.requestId) || !entry.submitting) return;
    entry.submitting = false;
    entry.restoreError = '确认回执超时，连接已断开；可重试，不会自动批准';
    if (_activeControlTurn) _activeControlTurn.interrupted = true;
    activeControlRequests.value = restorePendingControlRequests(
      activeControlRequests.value,
      '确认回执超时，可重试确认或拒绝'
    );
    addThinkingLog('control', entry.restoreError);
    _cleanupWsTurn(makeControlTurnEndedError());
    try { _wsInstance?.close(4000, 'control ack timeout'); } catch { /* noop */ }
  }, WS_WATCHDOG_MS);
}

async function submitControlResponse(payload) {
  const requestId = String(payload?.requestId || '');
  const entry = activeControlRequests.value.get(requestId);
  if (!entry || entry.submitting) return;
  const response = payload.response || entry.lastResponse;
  if (!response) return;
  entry.submitting = true;
  entry.restoreError = '';
  entry.lastResponse = response;
  // Stable across retries: a lost ack can be safely retried without creating a
  // second decision for the same user action.
  entry.clientResponseId = entry.clientResponseId || makeClientResponseId(requestId);
  try {
    if (entry.transport === 'ws') {
      if (!_wsInstance || _wsInstance.readyState !== WebSocket.OPEN) {
        throw new Error('WebSocket 已断开，请重试确认');
      }
      _wsInstance.send(JSON.stringify(buildControlResponseEnvelope(entry, response, entry.clientResponseId)));
      _armControlAckTimeout(entry);
      addThinkingLog('status', '已提交确认，等待服务端回执');
      return;
    }
    const res = await authedFetch(resolveApiUrl('/api/ai/control-response'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildControlResponseEnvelope(entry, response, entry.clientResponseId)),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if ([404, 409, 410].includes(res.status)) {
        _removeControlRequest(requestId);
        addThinkingLog('control', '该确认已失效，当前任务不会继续执行此操作');
        return;
      }
      throw new Error(data.message || `确认提交失败（HTTP ${res.status}）`);
    }
    _settleControlAck(data, entry);
    if (!activeControlRequests.value.has(requestId)) {
      addThinkingLog('status', '已提交确认，继续当前任务');
    }
  } catch (err) {
    entry.submitting = false;
    entry.restoreError = err?.message || '确认提交失败';
    showError(entry.restoreError);
  }
}

function retryControl(entry) {
  submitControlResponse({ requestId: entry.requestId, response: entry.lastResponse });
}

function dismissControl(entry) {
  submitControlResponse({
    requestId: entry.requestId,
    response: buildApprovalResponse(entry.request, 'deny', {}),
  });
}

function suspendPendingControls(reason) {
  if (_activeControlTurn) _activeControlTurn.interrupted = true;
  if (activeControlRequests.value.size) {
    activeControlRequests.value = restorePendingControlRequests(activeControlRequests.value, reason);
    addThinkingLog('control', `${reason}；不会自动批准或重放任务`);
  }
}

function endPendingControls(reason) {
  if (_activeControlTurn) _activeControlTurn.interrupted = true;
  if (activeControlRequests.value.size) {
    for (const entry of activeControlRequests.value.values()) {
      if (entry.ackTimer) clearTimeout(entry.ackTimer);
    }
    addThinkingLog('control', reason === 'cancelled' ? '已取消本次确认，未执行待审批操作' : '连接已断开，未执行的待审批操作已结束');
  }
  activeControlRequests.value = new Map();
}

function makeControlTurnEndedError() {
  const err = new Error('当前任务的控制连接已结束');
  err.controlTurnEnded = true;
  return err;
}

function resetControlTurn() {
  // A disconnected turn leaves its requestIds pending for an explicit retry.
  // Clearing them here would silently discard the user's last chance to deny.
  if (_activeControlTurn?.interrupted && activeControlRequests.value.size) return;
  for (const entry of activeControlRequests.value.values()) {
    if (entry.ackTimer) clearTimeout(entry.ackTimer);
  }
  activeControlRequests.value = new Map();
  _activeControlTurn = null;
}

let _lastStreamPiece = '';

function handleStreamEvent(rawEvent, assistantMessage) {
  const dataText = extractSseData(rawEvent);
  if (!dataText) return;

  let payload = null;
  try {
    payload = JSON.parse(dataText);
  } catch {
    payload = { type: 'chunk', content: dataText };
  }

  const type = String(payload?.type || 'chunk');
  setOrbState('stream', payload);
  // 「最后事件」读数：等待标签与空闲超时的报错文案都靠它说明卡在了哪一步。
  lastEventAt.value = type;

  // 响应防抖抗拼接：后端判定本轮已流出的文本是废稿（无理由套话拒绝重试），
  // 丢弃已累积的气泡内容，等待修正内容替换——而非把修正内容追加在废稿后面。
  if (type === 'reset') {
    assistantMessage.content = '';
    if (Array.isArray(assistantMessage.steps)) assistantMessage.steps = [];
    _lastStreamPiece = '';
    const resetLog = resolveAiChatThinkingEvent('stream', payload);
    if (resetLog) addThinkingLog(resetLog.type, resetLog.text);
    _bumpMsgContentVersion();
    return;
  }

  // Inline tool flow (call → result) on the assistant bubble, in addition to
  // the thinking-panel log below.
  if (type === 'tool_use' || type === 'tool_result') {
    appendToolStep(assistantMessage, payload);
    _bumpMsgContentVersion();
  }

  // 红绿 ± 行：后端在工具执行完成时单独下发，落到对应步骤上。
  if (type === 'tool_diff') {
    if (appendToolDiff(assistantMessage, payload)) _bumpMsgContentVersion();
    return;
  }

  // 思考链内容：直接展示 AI 推理过程文本（通过 onChunk 从 gateway 透传的 thinking 增量）
  // 不走 resolveAiChatThinkingEvent 的通用映射，保留原始文本。
  // /api/ai/chat/stream 走 aiManagementChatHttp 时发的是 `thinking`+text（不是
  // `thinking_content`），只认后者会把推理正文降级成一条「状态」行、且不进折叠块。
  if (type === 'thinking_content' || (type === 'thinking' && String(payload.text || '').trim())) {
    const text = String(payload.text || '').trim();
    if (text) {
      addThinkingLog('thinking', text);
      // 同时填充到消息的 thinking 数组（行内折叠块）
      if (assistantMessage && Array.isArray(assistantMessage.thinking)) {
        assistantMessage.thinking.push(text);
        _bumpMsgContentVersion();
      }
      setOrbState('stream', { type: 'thinking' });
    }
    return;
  }

  // Canonical collaboration request (approval or clarification). The answer is
  // posted back to this request; it must not create a new user turn.
  if (type === 'control_request') {
    receiveControlRequest('stream', payload);
  }

  const logEvent = resolveAiChatThinkingEvent('stream', payload);
  if (logEvent) {
    addThinkingLog(logEvent.type, logEvent.text);
    _enqueueActivity(logEvent.text);
    if (type === 'error') {
      // Structured E0x → render the human-readable card and stop terminally (no
      // plain-endpoint fallback). Legacy errors (no code) keep the throw→fallback.
      if (logEvent.code) {
        applyStructuredError(assistantMessage, logEvent);
        _bumpMsgContentVersion();
        throw new StructuredChatError(logEvent.text);
      }
      _bumpMsgContentVersion();
      throw new Error(payload.message || '流式响应失败');
    }
    return;
  }

  if (type === 'chunk') {
    const piece = String(payload.content || '');
    if (!piece) return;
    assistantMessage.content += piece;
    _bumpMsgContentVersion();
    return;
  }

  // 用户可见的中间消息(如视觉路由说明)——SSE 路径同 WS:以段落分隔追加到气泡内容,
  // 后续 chunk/最终答复自然衔接其后(resolveAiChatThinkingEvent 对该类型返 null,故不被日志块吞掉)。
  if (type === 'assistant_message') {
    const piece = String(payload.content || payload.text || '').trim();
    if (!piece) return;
    assistantMessage.content += (assistantMessage.content ? '\n\n' : '') + piece;
    _bumpMsgContentVersion();
    return;
  }

  if (type === 'done') {
    _lastStreamPiece = '';
    //  authoritative 答复：以 done 事件的 content 为准（覆盖中间可能残留的部分内容）。
    if (payload.content) {
      assistantMessage.content = String(payload.content);
    }
    if (payload.model) {
      assistantMessage.model = String(payload.model);
    }
    applyResumeHint(assistantMessage, payload); addThinkingLog('done', `步骤 3/3：生成完成，来源=${payload.model || payload.adapter || 'AI'}`);
    _bumpMsgContentVersion();
    return;
  }
}

function closeCurrentChatSocket() {
  // 持久连接：不清闭 _wsInstance（留给下一条消息复用），只断开当前操作引用。
  const ws = currentChatSocket;
  currentChatSocket = null;
  if (!ws || ws === _wsInstance) return;
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = null;
  ws.onclose = null;
  try {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  } catch {
    /* noop */
  }
}

// 完全关闭持久连接（切换会话 / 退出页面时调用）。
function closePersistentChatSocket() {
  endPendingControls('disconnected');
  const ws = _wsInstance;
  _wsInstance = null;
  _wsAuthed = false;
  _wsConnecting = false;
  _wsReconnectBackoff = 1000;
  _wsAbortController = null;
  _lastStreamPiece = '';
  currentChatSocket = null;
  _stopWsHeartbeat();
  if (_wsReconnectTimer) {
    clearTimeout(_wsReconnectTimer);
    _wsReconnectTimer = null;
  }
  if (!ws) return;
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = null;
  ws.onclose = null;
  try {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  } catch {
    /* noop */
  }
}

function handleWsEvent(payload, assistantMessage, done) {
  const type = String(payload?.type || '');
  if (type === 'connected') {
    _wsSessionId = String(payload.sessionId || '');
    return;
  }

  setOrbState('ws', payload);
  // 响应防抖抗拼接：丢弃废稿气泡，等待修正内容替换（详见 stream 分支注释）。
  if (type === 'reset') {
    assistantMessage.content = '';
    if (Array.isArray(assistantMessage.steps)) assistantMessage.steps = [];
    _lastStreamPiece = '';
    const resetLog = resolveAiChatThinkingEvent('ws', payload);
    if (resetLog) _enqueueActivity(resetLog.text);
    _bumpMsgContentVersion();
    return;
  }
  if (type === 'tool_call') {
    pushBounded(toolCalls, String(payload.command || payload.tool || 'unknown'));
  }
  if (type === 'tool_use' || type === 'tool_result') {
    appendToolStep(assistantMessage, payload);
    _bumpMsgContentVersion();
  }
  // 红绿 ± 行（WS 与 SSE 同一份事件契约）。
  if (type === 'tool_diff') {
    if (appendToolDiff(assistantMessage, payload)) _bumpMsgContentVersion();
    return;
  }
  // 思考链内容：WS 路径同样透传 thinking 增量文本。
  // 后端 WS 发的是 `thinking`+text，与 `thinking_content` 同义，别再让推理正文
  // 落进「状态」行。
  if (type === 'thinking_content' || (type === 'thinking' && String(payload.text || '').trim())) {
    const text = String(payload.text || '').trim();
    if (text) {
      addThinkingLog('thinking', text);
      // 同时填充到消息的 thinking 数组（行内折叠块）
      if (assistantMessage && Array.isArray(assistantMessage.thinking)) {
        assistantMessage.thinking.push(text);
        _bumpMsgContentVersion();
      }
      setOrbState('ws', { type: 'thinking' });
    }
    return;
  }
  const logEvent = resolveAiChatThinkingEvent('ws', payload);
  if (logEvent) _enqueueActivity(logEvent.text);

  if (type === 'control_response_ack') {
    const requestId = String(payload.requestId || '');
    const entry = activeControlRequests.value.get(requestId);
    if (!entry) return;
    _settleControlAck(payload, entry);
    return;
  }

  // Canonical collaboration request — same handler and response route as SSE.
  if (type === 'control_request') {
    receiveControlRequest('ws', payload);
  }
  if (type === 'text') {
    const piece = String(payload.text || '');
    if (!piece) return;
    assistantMessage.content += piece;
    _bumpMsgContentVersion();
    return;
  }

  // 用户可见的中间消息(如视觉路由说明:文本模型先说明「我无法识别图片，正在调用视觉模型」)。
  // 这是 khy 在回合中对用户说的一句话 → 以段落分隔追加到气泡内容，后续视觉识别/最终答复
  // 经 text 事件自然衔接其后，用户在同一个气泡里看到完整的「说明 → 识别 → 作答」流程。
  if (type === 'assistant_message') {
    const piece = String(payload.content || payload.text || '').trim();
    if (!piece) return;
    assistantMessage.content += (assistantMessage.content ? '\n\n' : '') + piece;
    _bumpMsgContentVersion();
    return;
  }

  if (type === 'chat_complete') {
    _lastStreamPiece = '';
    if (!assistantMessage.content && payload.reply) {
      assistantMessage.content = String(payload.reply);
    }
    if (payload.provider && payload.provider !== 'cancelled') {
      assistantMessage.model = String(payload.provider);
    }
    if (payload.provider === 'cancelled' || manualAbortRequested) {
      done({ cancelled: true });
      return;
    }
    if (logEvent) {
      addThinkingLog(logEvent.type, logEvent.text);
    }
    _bumpMsgContentVersion();
    done({ cancelled: false });
    return;
  }

  if (type === 'error') {
    // Plain WS error (no error_code — those are handled in _doConnectWs onmessage).
    // Settle the turn so runAssistantTurn can fall back to SSE instead of hanging
    // until the watchdog fires and overwriting whatever content we have.
    done({ cancelled: false });
    return;
  }

  if (type === 'status') return addThinkingLog('status', String(payload.text || '')); if (logEvent) addThinkingLog(logEvent.type, logEvent.text);
}

async function sendMessageByWebSocket(text, assistantMessage, attachmentIds = []) {
  if (typeof window === 'undefined' || typeof WebSocket === 'undefined') {
    throw new Error('当前浏览器不支持 WebSocket');
  }

  const payload = { type: 'chat', message: text, sessionId: _clientSessionId, collaboration: { wireVersion: 2 } };
  if (attachmentIds.length) payload.attachments = attachmentIds;
  if (selectedModel.value) {
    const [adapter, ...rest] = selectedModel.value.split('/');
    payload.preferredAdapter = adapter;
    payload.preferredModel = rest.join('/');
  }
  if (autoCtxLimit.value) payload.contextWindowLimit = autoCtxLimit.value; if (routeMode.value) payload.routeMode = routeMode.value;

  addThinkingLog('status', '步骤 1/3：正在建立 WebSocket 连接并等待认证');

  return new Promise((resolve, reject) => {
    // 持久 WebSocket：同 session 复用一条连接，消除每条消息的 TCP 握手 + 认证往返。
    // 连接和认证只发生一次；后续消息直接 send → 等 chat_complete / error。
    if (_wsInstance && _wsInstance.readyState === WebSocket.OPEN && _wsAuthed) {
      _wsResolve = resolve;
      _wsReject = reject;
      _wsAssistantMessage = assistantMessage;
      _wsPayload = payload;
      try {
        _wsInstance.send(JSON.stringify(payload));
      } catch (e) {
        reject(e);
      }
      addThinkingLog('status', '步骤 2/3：AI 请求已发送（复用连接）');
      _armWsWatchdog();
      return;
    }

    // Need to (re)connect: reject any previous pending turn cleanly.
    if (_wsResolve) {
      try {
        _wsResolve({ cancelled: true });
      } catch {
        /* noop */
      }
    }
    _wsResolve = resolve;
    _wsReject = reject;
    _wsAssistantMessage = assistantMessage;
    _wsPayload = payload;

    if (_wsConnecting) {
      addThinkingLog('status', '等待现有连接就绪...');
      return;
    }

    _armWsWatchdog();
    _doConnectWs();
  });
}

function _armWsWatchdog() {
  if (_wsWatchdogTimer) clearTimeout(_wsWatchdogTimer);
  _wsWatchdogTimer = setTimeout(() => {
    _cleanupWsTurn('WebSocket 响应超时');
  }, WS_WATCHDOG_MS);
}

// ── Client heartbeat (ping/pong) ────────────────────────────────────────────
// Starts after auth_ok; sends {type:'ping', ts} every WS_HEARTBEAT_INTERVAL_MS.
// Two consecutive missed pongs close the socket so the existing exponential
// backoff reconnect path in onclose takes over. Fully independent of the turn
// watchdog: a pong may re-arm the watchdog, but failure detection never
// depends on it.
function _startWsHeartbeat() {
  _stopWsHeartbeat();
  _wsHeartbeatTimer = setInterval(_sendWsPing, WS_HEARTBEAT_INTERVAL_MS);
}

function _stopWsHeartbeat() {
  if (_wsHeartbeatTimer) {
    clearInterval(_wsHeartbeatTimer);
    _wsHeartbeatTimer = null;
  }
  if (_wsPongTimer) {
    clearTimeout(_wsPongTimer);
    _wsPongTimer = null;
  }
  _wsHeartbeatFailures = 0;
}

function _sendWsPing() {
  if (!_wsInstance || _wsInstance.readyState !== WebSocket.OPEN || !_wsAuthed) return;
  if (_wsPongTimer) return; // previous probe still pending; let its timeout decide
  const ts = Date.now();
  try {
    _wsInstance.send(JSON.stringify({ type: 'ping', ts }));
  } catch {
    return;
  }
  // Short probe timeout (≤10s): no pong in time counts as one heartbeat failure.
  _wsPongTimer = setTimeout(() => {
    _wsPongTimer = null;
    _wsHeartbeatFailures += 1;
    if (_wsHeartbeatFailures >= WS_HEARTBEAT_MAX_FAILURES) {
      addThinkingLog(
        'status',
        `心跳检测失败（连续 ${WS_HEARTBEAT_MAX_FAILURES}/${WS_HEARTBEAT_MAX_FAILURES} 次无响应），正在重连 WebSocket...`
      );
      const ws = _wsInstance;
      _stopWsHeartbeat();
      // Close and let the onclose exponential-backoff reconnect path take over.
      try {
        ws?.close();
      } catch {
        /* noop */
      }
    }
  }, WS_HEARTBEAT_PONG_TIMEOUT_MS);
}

// 在用户聚焦输入框时预建连接（零阻塞）。连接建立和认证完成后静默等待，
// 用户按下回车时直接复用已就绪的连接，消除首条消息的握手延迟。
function _preWarmWs() {
  if (_wsInstance && _wsInstance.readyState === WebSocket.OPEN && _wsAuthed) return;
  if (_wsConnecting) return;
  _doConnectWs();
}

function _cleanupWsTurn(reason) {
  _wsConnecting = false;
  const reject = _wsReject;
  _wsResolve = null;
  _wsReject = null;
  _wsAssistantMessage = null;
  _wsPayload = null;
  if (_wsWatchdogTimer) {
    clearTimeout(_wsWatchdogTimer);
    _wsWatchdogTimer = null;
  }
  if (_wsReconnectTimer) {
    clearTimeout(_wsReconnectTimer);
    _wsReconnectTimer = null;
  }
  if (reject) reject(new Error(reason || 'WebSocket 会话失败'));
}

function _doConnectWs() {
  _wsConnecting = true;
  try {
    _wsInstance = new WebSocket(resolveWsUrl('/ws'));
  } catch (e) {
    _wsConnecting = false;
    _cleanupWsTurn('WebSocket 创建失败');
    return;
  }
  currentChatSocket = _wsInstance;

  _wsInstance.onopen = () => {
    addThinkingLog('status', '步骤 1/3：WebSocket 已连接，正在发送认证信息');
    _wsInstance.send(
      JSON.stringify({
        type: 'auth',
        token: userStore.token || '',
      })
    );
  };

  _wsInstance.onmessage = (event) => {
    let payloadData = null;
    try {
      payloadData = JSON.parse(String(event.data || '{}'));
    } catch {
      return;
    }

    const type = String(payloadData?.type || '');
    if (type) lastEventAt.value = type;

    if (type === 'pong') {
      // Any pong proves the link is alive: clear the pending probe and the
      // failure streak. Re-arm the turn watchdog only if it is currently armed.
      if (_wsPongTimer) {
        clearTimeout(_wsPongTimer);
        _wsPongTimer = null;
      }
      _wsHeartbeatFailures = 0;
      if (_wsWatchdogTimer) _armWsWatchdog();
      return;
    }

    if (type === 'auth_ok') {
      _wsAuthed = true;
      _wsConnecting = false;
      if (_wsWatchdogTimer) {
        clearTimeout(_wsWatchdogTimer);
        _wsWatchdogTimer = null;
      }
      _startWsHeartbeat();
      addThinkingLog('status', '步骤 2/3：WebSocket 认证成功，AI 请求已发送');
      const payload = _wsPayload;
      _wsPayload = null;
      if (payload) {
        try {
          _wsInstance.send(JSON.stringify(payload));
        } catch (e) {
          _cleanupWsTurn('发送请求失败');
        }
      }
      _armWsWatchdog();
      return;
    }

    if (type === 'auth_error') {
      _cleanupWsTurn(payloadData.message || 'WebSocket 认证失败');
      return;
    }

    if (!_wsAuthed && type !== 'connected') return;

    if (type === 'error') {
      if (payloadData.error_code) {
        const logEvent = resolveAiChatThinkingEvent('ws', payloadData);
        if (logEvent) {
          addThinkingLog(logEvent.type, logEvent.text);
          _enqueueActivity(logEvent.text);
        }
        const assistantMessage = _wsAssistantMessage;
        _wsAssistantMessage = null;
        if (assistantMessage) applyStructuredError(assistantMessage, logEvent || {});
        // Resolve BEFORE cleanup nulls _wsResolve (same ordering bug as the
        // chat_complete callback below — without this, the watchdog rejects and
        // runAssistantTurn's catch block calls sendMessageByFallback, overwriting
        // the structured error card we just rendered).
        _wsResolve?.({ structured: true });
        _cleanupWsTurn(null);
        return;
      }
      // Resolve before cleanup so the promise settles with the server's message
      // instead of falling through to the watchdog → catch → fallback path.
      const wsErr = new Error(payloadData.message || 'WebSocket 会话失败');
      _wsReject?.(wsErr);
      _cleanupWsTurn(null);
      return;
    }

    // Route to the shared handler; _wsAssistantMessage is captured in the closure.
    // Resolve the promise BEFORE _cleanupWsTurn nulls the refs, otherwise the
    // assignment is a no-op and the promise hangs until the watchdog rejects —
    // causing runAssistantTurn's catch block to call sendMessageByFallback and
    // OVERWRITE the content that handleWsEvent already correctly populated.
    handleWsEvent(payloadData, _wsAssistantMessage, (result) => {
      const r = _wsResolve;
      const rej = _wsReject;
      _cleanupWsTurn(null);
      if (r) r(result);
      else if (rej) rej(new Error('WebSocket 会话失败'));
    });
  };

  _wsInstance.onerror = () => {
    _cleanupWsTurn('WebSocket 连接失败');
  };

  _wsInstance.onclose = () => {
    _wsConnecting = false;
    _wsAuthed = false;
    _stopWsHeartbeat();
    if (_wsWatchdogTimer) {
      clearTimeout(_wsWatchdogTimer);
      _wsWatchdogTimer = null;
    }
    // 连接断开时：如果还有待处理的 turn，settle 它以便回退到 SSE。若已经出现
    // 控制请求，则必须结束原 turn，不能把用户消息重放成新轮次。
    if (_wsResolve || _wsReject) {
      const r = _wsResolve;
      const rej = _wsReject;
      const hadControlTurn = !!_activeControlTurn;
      _wsResolve = null;
      _wsReject = null;
      _wsAssistantMessage = null;
      _wsPayload = null;
      if (hadControlTurn) {
        if (activeControlRequests.value.size) {
          if (_activeControlTurn) _activeControlTurn.interrupted = true;
          activeControlRequests.value = restorePendingControlRequests(
            activeControlRequests.value,
            '连接已断开，待确认请求已保留；可重试确认或拒绝'
          );
          addThinkingLog('control', '连接已断开，待确认请求已保留；不会自动批准或重放任务');
        } else {
          endPendingControls('disconnected');
        }
        if (r) r({ cancelled: true });
        else if (rej) rej(makeControlTurnEndedError());
      } else if (r) r({ wsClosed: true });
      else if (rej) rej(new Error('WebSocket 连接已关闭'));
    }
    // Schedule a clean reconnect for the next message (exponential backoff capped).
    if (_wsReconnectTimer) clearTimeout(_wsReconnectTimer);
    const backoff = Math.min(5000, (_wsReconnectBackoff || 1000) * 1.5);
    _wsReconnectBackoff = backoff;
    _wsReconnectTimer = setTimeout(() => {
      _wsReconnectTimer = null;
      _wsReconnectBackoff = 1000;
      _wsInstance = null;
    }, backoff);
  };
}

let _wsAuthed = false;
let _wsConnecting = false;
let _wsAssistantMessage = null;
let _wsPayload = null;
let _wsReconnectTimer = null;
let _wsReconnectBackoff = 1000;
let _wsAbortController = null; // 复用 SSE AbortController，避免回退时泄漏

async function sendMessageByStream(text, assistantMessage, attachmentIds = []) {
  if (
    typeof window === 'undefined' ||
    typeof window.fetch !== 'function' ||
    typeof TextDecoder === 'undefined'
  ) {
    throw new Error('当前浏览器不支持流式响应读取');
  }

  const payload = { message: text, question: text, sessionId: _clientSessionId, collaboration: { wireVersion: 2 } };
  if (attachmentIds.length) payload.attachments = attachmentIds;
  if (selectedModel.value) {
    const [adapter, ...rest] = selectedModel.value.split('/');
    payload.preferredAdapter = adapter;
    payload.preferredModel = rest.join('/');
  }
  if (autoCtxLimit.value) payload.contextWindowLimit = autoCtxLimit.value; if (routeMode.value) payload.routeMode = routeMode.value;
  await ensureLocationFresh();
  attachClientLocation(payload);

  const SSE_MAX_RETRIES = 3;
  const SSE_BASE_BACKOFF_MS = 2000;

  for (let attempt = 0; attempt <= SSE_MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const backoffMs = SSE_BASE_BACKOFF_MS * Math.pow(1.5, attempt - 1);
      addThinkingLog('status', `流式连接中断，${Math.round(backoffMs / 1000)}s 后自动重连（第 ${attempt}/${SSE_MAX_RETRIES} 次）…`);
      assistantMessage.content = '';
      if (Array.isArray(assistantMessage.steps)) assistantMessage.steps = [];
      _lastStreamPiece = '';
      _bumpMsgContentVersion();
      // 可中断退避：旧代码等完整个 backoffMs 才检查 manualAbortRequested，
      // 于是退避期中按 ESC 还要白等最多数秒。race 之后 :3732 那道检查立即生效。
      await Promise.race([
        new Promise((r) => setTimeout(r, backoffMs)),
        new Promise((r) => {
          if (manualAbortRequested) r();
        }),
      ]);
      if (manualAbortRequested) throw new Error('用户已取消');
    }

    // attempt 0 也要设防：否则 WS 兜底/建连失败分支在按过 ESC 后调进来时会整轮重发。
    if (manualAbortRequested) throw new Error('用户已取消');

    currentStreamAbortController = new AbortController();
    if (attempt === 0) {
      addThinkingLog('status', '步骤 1/3：正在建立流式连接并发送请求');
    }

    try {
      const res = await authedFetch(resolveApiUrl('/api/ai/chat/stream'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: currentStreamAbortController.signal,
        stream: true,
      });

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
      }

      if (!res.body || typeof res.body.getReader !== 'function') {
        throw new Error('浏览器未提供可读流接口');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let receivedDone = false;

      // 空闲看门狗：每次入站数据重装，超时带上「已 Ns 未收到数据（最后事件：X）」
      // 直接 reject 到本轮外面。streamIdleTimer / streamIdleReject 必须成对清理 ——
      // 取消与正常收尾两条路径都会漏掉计时器，让它去 reject 一个已结束的 Promise。
      let streamIdleTimer = null;
      let streamIdleReject = null;
      const armStreamIdleWatchdog = () => {
        if (streamIdleTimer) clearTimeout(streamIdleTimer);
        streamIdleTimer = setTimeout(() => {
          streamIdleTimer = null;
          const idleSeconds = Math.round(STREAM_IDLE_TIMEOUT_MS / 1000);
          const err = new Error(
            `已 ${idleSeconds}s 未收到任何数据（最后事件：${lastEventAt.value || '（无）'}），已中断，可点重试`
          );
          // 标记出来：空闲超时不进静默重试循环——对同一个已经挂住的后端再等一轮
          // 只是把同一个 60s 重新等一遍，用户期间拿不到任何反馈。
          err.streamIdleTimeout = true;
          // 判死后必须主动释放这条流：只 reject 等于把半开的 response body 挂在
          // 连接池里，下一轮重试会再攒一条。
          try {
            void reader.cancel();
          } catch {
            /* already closed */
          }
          streamIdleReject?.(err);
        }, STREAM_IDLE_TIMEOUT_MS);
      };
      const clearStreamIdleWatchdog = () => {
        if (streamIdleTimer) {
          clearTimeout(streamIdleTimer);
          streamIdleTimer = null;
        }
        streamIdleReject = null;
      };

      let streamDone = false;
      try {
        while (!streamDone) {
          // race 一个永不 resolve 的拒答 promise：只有看门狗会 reject 它，读到数据
          // 时胜出的是 reader.read()，那个 promise 随本轮作用域一起丢弃。
          const idleRace = new Promise((_, reject) => {
            streamIdleReject = reject;
          });
          armStreamIdleWatchdog();
          const chunk = await Promise.race([reader.read(), idleRace]);
          streamDone = chunk.done;
          if (streamDone) break;

          buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
          const events = buffer.split('\n\n');
          buffer = events.pop() || '';

          for (const rawEvent of events) {
            handleStreamEvent(rawEvent, assistantMessage);
            try {
              const parsed = JSON.parse(rawEvent.replace(/^data:\s*/m, ''));
              if (parsed && parsed.type === 'done') receivedDone = true;
            } catch { /* not JSON — skip */ }
          }
        }
      } finally {
        clearStreamIdleWatchdog();
      }

      const tail = buffer.trim();
      if (tail) {
        handleStreamEvent(tail, assistantMessage);
        try {
          const parsed = JSON.parse(tail.replace(/^data:\s*/m, ''));
          if (parsed && parsed.type === 'done') receivedDone = true;
        } catch { /* not JSON — skip */ }
      }

      if (receivedDone) return;
      if (manualAbortRequested) throw new Error('用户已取消');
      if (_activeControlTurn) {
        suspendPendingControls('连接已断开，待确认请求已保留；可重试确认或拒绝');
        throw makeControlTurnEndedError();
      }

      // Stream ended without a done event — network blip or server crash.
      // Retry unless this is the last attempt.
      if (attempt < SSE_MAX_RETRIES) {
        continue;
      }
      // Last attempt exhausted — the fallback handler in runAssistantTurn
      // will switch to non-streaming mode.
      addThinkingLog('error', `流式连接在 ${SSE_MAX_RETRIES + 1} 次尝试后仍不稳定，将切换为普通响应模式`);
      return;

    } catch (err) {
      const aborted = manualAbortRequested || err?.name === 'AbortError';
      if (aborted) throw err;
      if (err?.controlTurnEnded) throw err;
      if (_activeControlTurn) {
        suspendPendingControls('连接已断开，待确认请求已保留；可重试确认或拒绝');
        throw makeControlTurnEndedError();
      }
      // 空闲超时已是本轮终态：再自动重试只会让用户对着同一个挂住的后端再等一轮。
      if (err?.streamIdleTimeout) throw err;
      if (attempt < SSE_MAX_RETRIES) {
        continue;
      }
      throw err;
    }
  }
}

async function sendMessageByFallback(text, attachmentIds = []) {
  const body = { message: text, question: text };
  if (attachmentIds.length) body.attachments = attachmentIds;
  if (selectedModel.value) {
    const [adapter, ...rest] = selectedModel.value.split('/');
    body.preferredAdapter = adapter;
    body.preferredModel = rest.join('/');
  }
  // 非流式回退（WS 断线 / 空响应两条路径都汇到这里）不能静默丢上限，否则
  // 用户看到的「切换为普通响应模式」那一轮分母悄悄变了。
  if (autoCtxLimit.value) body.contextWindowLimit = autoCtxLimit.value; if (routeMode.value) body.routeMode = routeMode.value;
  // Same location handling as the streaming path so the fallback transport
  // does not silently drop `clientLocation`.
  await ensureLocationFresh();
  attachClientLocation(body);
  const { data } = await request.post('/api/ai/chat', body);
  return {
    content: data.answer || data.reply || data.content || JSON.stringify(data),
    model: data.model || '',
  };
}

// Run one assistant turn: drive the transport (WS→SSE fallback), accumulate the
// reply into the given `assistantMessage` object, and finalize. Shared by the
// initial send (sendMessage) and re-runs (regenerate) so both behave identically.
async function runAssistantTurn(text, assistantMessage, attachmentIds = []) {
  manualAbortRequested = false;
  resetControlTurn();
  loading.value = true;
  _startWaitClock();
  clearThinkingLogs();
  addThinkingLog('status', '请求已提交：等待 AI 网关建立处理链路');
  scrollToBottom();

  try {
    let transportResult = null;
    if (transportMode.value === 'ws') {
      try {
        transportResult = await sendMessageByWebSocket(text, assistantMessage, attachmentIds);
      } catch (wsErr) {
        // 先判停止，再擦内容：WS 建连失败时按过 ESC 的话，旧代码会先把半截答案
        // 抹掉、再整轮重发（sendMessageByStream attempt 0 不查 manualAbortRequested），
        // 于是「停止」变成「重问一遍」。
        if (manualAbortRequested) {
          addThinkingLog('cancelled', '已按用户请求停止生成');
          return;
        }
        if (_activeControlTurn || wsErr?.controlTurnEnded) {
          suspendPendingControls('连接已断开，待确认请求已保留；可重试确认或拒绝');
          if (!assistantMessage.content.trim()) assistantMessage.content = '任务已中断，待确认请求已保留，请确认或拒绝。';
          addThinkingLog('error', '控制连接已结束，请处理保留的确认请求');
          return;
        }
        addThinkingLog(
          'error',
          `WebSocket 模式失败，正在回退到 HTTP 流式：${wsErr?.message || '未知异常'}`
        );
        // WS 可能已写入部分内容到 assistantMessage——SSE 回退必须从干净状态开始，
        // 否则两条路径的文本会叠加在同一个气泡里，表现为「重复输出」。
        assistantMessage.content = '';
        if (Array.isArray(assistantMessage.steps)) assistantMessage.steps = [];
        _lastStreamPiece = '';
        _bumpMsgContentVersion();
        await sendMessageByStream(text, assistantMessage, attachmentIds);
      }
    } else {
      await sendMessageByStream(text, assistantMessage, attachmentIds);
    }

    if (transportResult?.cancelled) {
      if (!assistantMessage.content.trim()) {
        assistantMessage.content = '已停止生成。';
      }
      addThinkingLog('cancelled', '已按用户请求停止生成');
      return;
    }

    // 用户按过停止时，wsClosed 是**我们自己的兜底定时器**关的（stopGeneration 里
    // WS_STOP_FALLBACK_MS 到期后的 ws.close()），不是网络故障。若不在这里拦一道，
    // 下面会走「WS 断线 → 擦掉已生成内容 → 整轮重发」，表现为：按一次 ESC，
    // 答案被清空、同一个问题重新问一遍模型、spinner 转满整整两轮。
    // （sendMessageByStream 在 attempt 0 不检查 manualAbortRequested，所以重发不会被拒。）
    if (manualAbortRequested) {
      if (!assistantMessage.content.trim()) {
        assistantMessage.content = '已停止生成。';
      }
      addThinkingLog('cancelled', '已按用户请求停止生成');
      return;
    }

    // WebSocket 非正常断开（连接在 turn 进行中丢失）→ 回退到 SSE。
    if (transportResult?.wsClosed) {
      addThinkingLog('error', 'WebSocket 连接中断，正在切换到 HTTP 流式…');
      assistantMessage.content = '';
      if (Array.isArray(assistantMessage.steps)) assistantMessage.steps = [];
      _lastStreamPiece = '';
      _bumpMsgContentVersion();
      await sendMessageByStream(text, assistantMessage, attachmentIds);
      return;
    }

    // A structured E0x failure is the terminal answer for this turn — the card is
    // already shown. Do NOT mask it behind a plain-endpoint retry.
    if (transportResult?.structured || assistantMessage.error) {
      addThinkingLog('error', '本轮已归因失败，详见消息内的失败卡片');
      return;
    }

    if (!assistantMessage.content.trim()) {
      const fallback = await sendMessageByFallback(text, attachmentIds);
      assistantMessage.content = fallback.content;
      assistantMessage.model = fallback.model;
      addThinkingLog('status', '未收到流式文本，已自动切换为普通响应模式');
    }
  } catch (err) {
    const aborted = manualAbortRequested || err?.name === 'AbortError';
    if (aborted) {
      if (!assistantMessage.content.trim()) {
        assistantMessage.content = '已停止生成。';
      }
      addThinkingLog('cancelled', '已按用户请求停止生成');
      return;
    }

    // A control request binds this turn to its original SSE/WS connection. A
    // disconnect after the prompt must never replay the user message as a new
    // turn (that could execute a freshly approved action twice).
    if (err?.controlTurnEnded) {
      if (!assistantMessage.content.trim()) assistantMessage.content = '任务已中断，未执行的待审批操作已取消。';
      addThinkingLog('error', '控制连接已结束，请重新发起任务');
      return;
    }

    // Structured E0x from the SSE path: card already attached, stop terminally.
    if (err?.structured || assistantMessage.error) {
      addThinkingLog('error', '本轮已归因失败，详见消息内的失败卡片');
      return;
    }

    // SSE 空闲看门狗判死：数据停在半路上，回退到普通端点大概率同样挂住。这里
    // 直接落一张可重试的失败卡（retryable → 消息内出现「重试」按钮），并把
    // 已收到的半截文本留着，不假装这一轮什么都没发生。
    if (err?.streamIdleTimeout) {
      assistantMessage.error = {
        category: '响应中断',
        code: 'STREAM_IDLE_TIMEOUT',
        why: err.message,
        how: '请检查后端服务是否仍在运行，然后点「重试」重新发送本次提问。',
        retryable: true,
        _trace: null,
        _traceOpen: false,
        _traceLoading: false,
        sensitive: false,
      };
      _bumpMsgContentVersion();
      addThinkingLog('error', err.message);
      return;
    }

    addThinkingLog('error', `流式模式失败，正在回退：${err?.message || '未知异常'}`);
    try {
      const fallback = await sendMessageByFallback(text, attachmentIds);
      assistantMessage.content = fallback.content;
      assistantMessage.model = fallback.model;
      addThinkingLog('done', '回退到普通响应模式成功');
    } catch (fallbackErr) {
      assistantMessage.content = '';
      assistantMessage.error = {
        category: '网络连接失败',
        code: 'NETWORK_ERROR',
        why: fallbackErr.message || '无法连接到 AI 服务，可能是网络中断或后端不可用。',
        how: '请检查网络连接后点击「重试」再次发送，或稍后重试。',
        retryable: true,
        _trace: null,
        _traceOpen: false,
        _traceLoading: false,
        sensitive: false,
      };
      _bumpMsgContentVersion();
      addThinkingLog('error', `所有传输模式均失败：${fallbackErr?.message || '未知异常'}`);
    }
  } finally {
    resetControlTurn();
    loading.value = false;
    // 只加不减：下面 8 项原有收尾一个都不动。stopping 与兜底定时器在这里统一收，
    // 因为「提前停」只是让 UI 先变，流的结算与该收的尾一件都不能少。
    stopping.value = false;
    clearTimeout(_wsStopFallbackTimer);
    _wsStopFallbackTimer = null;
    _stopWaitClock();
    currentStreamAbortController = null;
    orbState.value = 'idle';
    // 收口孤儿步骤：这一轮结束了，仍停在 running 的工具其结果永远不会来了
    // （连接断了 / 超时了 / 用户停了）。不收口就会留一个永远转圈的图标，
    // 而且用户永远等不到那个结果。收口后会失效一次进度缓存。
    if (settleOrphanSteps(assistantMessage.steps)) {
      _toolProgressCache.delete(assistantMessage.steps);
      _bumpMsgContentVersion();
    }
    scrollToBottom();
    // Persist this turn to backend history (create on first turn, else update).
    persistActive();
    // Refresh the context-usage indicator from the live transcript.
    refreshContextStats();
  }
}

// 断点续接入口（按钮）。
//
// 发出去的必须是 continuation.js:81-89 认得的那几个命令词之一。**绝不能**发
// 「从第 3 步继续」这类句子：它不匹配那条正则，会落到 aiChatCore 的
// `else if (processedMessage.trim().length > 5)` 分支，把 `lastSubstantivePrompt`
// 覆写成这句废话——于是真正的断点锚点被毁，下一次「继续」再也找不到原任务。
// 发「继续」时，aiChatCore.js:2051 的 isContinuationCommand 会重注入原始任务 +
// `_buildResumePlanPrompt(lastExecutionPlan.steps)`，模型因此知道已完成哪些步骤。
async function resumeFromBreakpoint() {
  if (loading.value) {
    showWarning('上一轮回复还在生成中，请先停止或等它结束');
    return;
  }
  await sendMessage('继续');
}

// 把后端透传出来的续接提示落到消息上。
//
// 抽成模块级函数是硬约束：handleStreamEvent 落在 AIChat.vue 3023–3642 那个由
// exportAsHtml 的 HTML 模板串造出来的 618 行幻影函数里，往里加一行都会推高
// check-file-ratchet 的 maxFuncLines（实测加 9 行即从 618 变 627、新增一条 HARD FAIL）。
//
// 提示内容来自后端 toolUseLoopCore → continuation.js：断网 / 429 / token 不够时它
// 已经判定「可续接」并给出 continueHint。以前 SSE 的 done 事件不转发这两个字段，
// 用户只看到一堵散文，于是手动重问——那才是「前面的工作白费」。
function applyResumeHint(assistantMessage, payload) {
  if (!payload || !payload.resumable) return;
  assistantMessage.resumable = true;
  assistantMessage.resumeHint = String(
    payload.continueHint || '输入「继续」即可从断点续写未完成的内容。'
  );
}

async function sendMessage(rawText) {
  const text = String(rawText ?? '').trim();
  // 消息快照只存服务器可回源的描述符：输入区的本地 objectURL 在此回收并剥离，
  // 避免 blob: 链接被持久化后在 reload/撤回恢复时变成死链。
  const attachments = pendingAttachments.value.map((a) => {
    if (!a.thumbUrl) return a;
    try {
      URL.revokeObjectURL(a.thumbUrl);
    } catch {
      /* noop */
    }
    const { thumbUrl, ...rest } = a;
    return rest;
  });
  const attachmentIds = attachments.map((a) => a.id);
  // 空内容与「回合进行中」必须分开报：旧代码把两者塞进同一个
  // `if ((!text && !attachmentIds.length) || loading.value) return;`，于是用户在回合
  // 进行中打字回车时**什么都不会发生**——没有提示、没有排队，连输入框都不清
  // （clear() 在本 return 之后），消息凭空消失。空内容静默 return 是对的（没东西可发），
  // 但「正在生成」必须给一句人能看懂的话。
  if (!text && !attachmentIds.length) return;
  if (loading.value) {
    showWarning('上一轮回复还在生成中，请先停止或等它结束再发送');
    return;
  }
  if (activeControlRequests.value.size) {
    showWarning('仍有待确认请求，请先确认或拒绝；不会重放上一轮任务');
    return;
  }
  if (uploadingCount.value > 0) {
    showWarning(`附件上传中（剩余 ${uploadingCount.value} 个），完成后即可发送`);
    return;
  }

  messages.value.push(
    markRaw({
      id: makeMsgId(),
      role: 'user',
      content: text,
      attachments: attachments.length ? attachments : undefined,
    })
  );
  chatInputBarRef.value?.clear();
  pendingAttachments.value = [];

  const assistantMessage = markRaw({
    id: makeMsgId(),
    role: 'assistant',
    content: '',
    model: '',
    steps: [],
    thinking: [],
    thinkingExpanded: false,
    usePartsView: false,
    parts: [],
    error: null,
  });
  messages.value.push(assistantMessage);

  await runAssistantTurn(text, assistantMessage, attachmentIds);
}

/**
 * Clarification answers belong to the original control request. Keeping this
 * separate from sendMessage is what lets the model continue in the same turn.
 */
function submitClarifyAnswer(payload) {
  if (!payload || !payload.requestId || !payload.response) return;
  submitControlResponse(payload);
}

// Locate the nearest preceding user message for an assistant reply at `idx`.
function findTriggeringUserIndex(idx) {
  for (let i = idx - 1; i >= 0; i--) {
    if (messages.value[i].role === 'user') return i;
  }
  return -1;
}

// 重做：re-run the same user prompt and regenerate this reply in place. Later
// messages are untouched (the assistant object is reset, not removed).
async function regenerate(msg) {
  if (loading.value) {
    showWarning('请等待当前回复完成');
    return;
  }
  const idx = messages.value.findIndex((m) => m.id === msg.id);
  if (idx < 0 || msg.role !== 'assistant') return;
  const userIdx = findTriggeringUserIndex(idx);
  if (userIdx < 0) {
    showWarning('找不到对应的用户消息，无法重做');
    return;
  }
  const userMsg = messages.value[userIdx];
  const text = userMsg.content || '';
  const attachmentIds = (userMsg.attachments || []).map((a) => a.id);
  behavior.track('correct', { messageId: msg.id }); // 重做 = 对回答不满,要求纠正重生成
  // Reset the reply in place (mirrors the SSE 'reset' event handling).
  msg.content = '';
  msg.steps = [];
  msg.model = '';
  msg.error = null;
  await runAssistantTurn(text, msg, attachmentIds);
}

// 保存到提示词库：save the user prompt that produced this reply as a manual,
// active prompt template. Lets the user title it first. Best-effort — a failure
// only surfaces a toast, never disturbs the chat.
async function savePromptToLibrary(msg) {
  const idx = messages.value.findIndex((m) => m.id === msg.id);
  if (idx < 0 || msg.role !== 'assistant') return;
  const userIdx = findTriggeringUserIndex(idx);
  if (userIdx < 0) {
    showWarning('找不到对应的提问，无法保存');
    return;
  }
  const content = (messages.value[userIdx].content || '').trim();
  if (!content) {
    showWarning('提问内容为空，无法保存');
    return;
  }
  behavior.track('click', { messageId: msg.id, action: 'save-prompt' });
  let title;
  try {
    const r = await ElMessageBox.prompt('给这条提示词起个标题', '保存到提示词库', {
      confirmButtonText: '保存',
      cancelButtonText: '取消',
      inputValue: content.length > 40 ? `${content.slice(0, 40)}…` : content,
    });
    title = r.value;
  } catch {
    return; // cancelled
  }
  try {
    await request.post('/api/ai/prompts', {
      title: (title || '').trim(),
      content,
      source: 'manual',
    });
    showSuccess('已保存到提示词库');
  } catch (err) {
    showError(errorText(err, '保存失败'));
  }
}
// Human-readable labels for the timeline stages traceAuditService emits.
const TRACE_STAGE_LABELS = {
  session_start: '会话开始',
  model_request: '模型请求',
  tool_call: '工具调用',
  tool_result: '工具结果',
  model_response: '模型响应',
  delivery_final: '交付收尾',
  language_first_chunk: '首段输出',
  language_final_response: '最终回复',
  session_end: '会话结束',
  unknown: '未知阶段',
  other: '其他',
};
function stageLabel(stage) {
  return TRACE_STAGE_LABELS[String(stage || '').trim()] || String(stage || '未知阶段');
}

// Map the delivery summary's brokenStage (a semantic phase) to a human sentence.
const BROKEN_STAGE_LABELS = {
  before_tool_call: '模型已发起请求，但在调用工具前中断',
  tool_execution: '工具已调用，但未返回结果（执行中断）',
  after_tool_result: '工具已返回结果，但模型未继续响应',
  final_conclusion: '已产生响应，但收尾结论缺失',
  delivery_event_missing: '已产生响应，但交付事件缺失',
};
function brokenStageLabel(trace) {
  const bs = trace && trace.delivery && trace.delivery.brokenStage;
  if (!bs) return '';
  return BROKEN_STAGE_LABELS[bs] || `断点：${bs}`;
}

// The chain stopped at its last recorded stage when delivery is not 'completed';
// highlight that row so the eye lands on "断在哪一环".
function isBrokenStage(trace, idx) {
  if (!trace || !Array.isArray(trace.timeline) || !trace.timeline.length) return false;
  const status = trace.delivery && trace.delivery.status;
  if (status === 'completed') return false;
  return idx === trace.timeline.length - 1;
}

function formatTraceTime(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return String(ts);
    return (
      d.toLocaleTimeString('zh-CN', { hour12: false }) +
      '.' +
      String(d.getMilliseconds()).padStart(3, '0')
    );
  } catch {
    return String(ts);
  }
}

// Toggle the trace panel; fetch the server-side timeline on first open and cache
// it on msg.error._trace so re-opening is instant. All failure states are handled
// locally — a fetch error never throws into the bubble.
async function toggleTrace(msg) {
  const err = msg && msg.error;
  if (!err) return;
  err._traceOpen = !err._traceOpen;
  // shallowRef 消息列表:深层属性(err._traceOpen/_traceLoading/_trace)变更需手动通知才能重渲染。
  _bumpMsgContentVersion();
  if (!err._traceOpen || err._trace || err._traceLoading || !err.requestId) return;
  err._traceLoading = true;
  try {
    const res = await authedFetch(
      resolveApiUrl(
        `/api/ai-gateway/monitor/attribution?requestId=${encodeURIComponent(err.requestId)}`
      ),
      { silent: true }
    );
    err._trace = await res
      .json()
      .catch(() => ({ ok: false, summary: '响应解析失败', timeline: [] }));
  } catch (e) {
    err._trace = { ok: false, summary: `追溯请求失败：${e?.message || '网络异常'}`, timeline: [] };
  } finally {
    err._traceLoading = false;
    _bumpMsgContentVersion();
  }
}

// 撤回：retract this whole turn (the reply + the user message that triggered it)
// and restore the user's text/attachments into the composer for editing.
function retract(msg) {
  if (loading.value) {
    showWarning('请等待当前回复完成');
    return;
  }
  const idx = messages.value.findIndex((m) => m.id === msg.id);
  if (idx < 0 || msg.role !== 'assistant') return;
  behavior.track('reject', { messageId: msg.id }); // 撤回 = 拒绝这条回答
  const userIdx = findTriggeringUserIndex(idx);
  if (userIdx >= 0) {
    const userMsg = messages.value[userIdx];
    chatInputBarRef.value?.setText(userMsg.content || '');
    if (userMsg.attachments && userMsg.attachments.length) {
      pendingAttachments.value = userMsg.attachments.slice();
    }
    messages.value.splice(userIdx, idx - userIdx + 1);
  } else {
    messages.value.splice(idx, 1);
  }
  persistActive();
}

// WS 停止兜底定时器的句柄。原实现没有保存它、全仓也没有 clearTimeout：即使服务器
// 秒回 cancelled、这一轮立刻正常结束，2.5s 后它仍会把那条健康的持久 socket 关掉。
let _wsStopFallbackTimer = null;

function stopGeneration() {
  if (!loading.value) return;
  // 连按两次不停两次：第一次已经把 stopping 置上，第二次直接退出。
  if (stopping.value) return;
  manualAbortRequested = true;
  // 用户意图立刻生效，不等流结算——这是 spinner 能马上停的唯一原因。
  stopping.value = true;
  endPendingControls('cancelled');
  // SSE abort 无条件先行：WS 模式下那两条 SSE 兜底腿（runAssistantTurn 里的
  // catch(wsErr) 与 wsClosed 分支）按 ESC 也必须能中断，所以不按 transportMode 分流。
  if (currentStreamAbortController) {
    try {
      currentStreamAbortController.abort();
    } catch {
      /* noop */
    }
  }
  _stopWaitClock();
  orbState.value = 'stopping';
  addThinkingLog('status', '收到停止指令：正在停止…');

  // 持久 WebSocket：通过 _wsInstance 发送 stop（同 session 复用）。
  const ws = _wsInstance;
  if (ws && ws.readyState === WebSocket.OPEN) {
    addThinkingLog('status', '收到停止指令：正在通过 WebSocket 终止当前生成');
    clearTimeout(_wsStopFallbackTimer);
    try {
      ws.send(JSON.stringify({ type: 'stop' }));
    } catch {
      /* noop */
    }
    // Fallback: if the server ignores the stop frame, close the socket so the
    // existing onclose handler settles the promise (manualAbortRequested →
    // cancelled) instead of hanging on `loading` until the idle watchdog fires.
    _wsStopFallbackTimer = setTimeout(() => {
      _wsStopFallbackTimer = null;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try {
          ws.close();
        } catch {
          /* noop */
        }
      }
    }, WS_STOP_FALLBACK_MS);
    return;
  }

  // 重连窗口里 _wsInstance 为 null 或 CONNECTING：旧行为什么都不 abort，spinner 最多
  // 再转到 WS_WATCHDOG_MS。改为直接结算这一轮。
  if (ws) {
    _stopWsHeartbeat();
    _cleanupWsTurn('用户已停止');
  }
}

// Coalesce scroll requests to one per animation frame. During token streaming
// scrollToBottom() is called dozens of times per second; reading scrollHeight on
// every call forces a synchronous reflow each time and is the main chat-freeze
// cause. rAF batching collapses a burst of calls into a single layout read+write.
//
// Scroll-position awareness: if the user has manually scrolled up (more than
// 80px from bottom), we do NOT force-scroll — this preserves their reading
// position during long responses. Auto-scroll only resumes when they scroll
// back near the bottom.
const SCROLL_BOTTOM_THRESHOLD = 80;
function isNearBottom(el) {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < SCROLL_BOTTOM_THRESHOLD;
}
let _scrollRafId = 0;
let _thinkingScrollRafId = 0;
// During streaming, _bumpMsgContentVersion() handles scroll in the same rAF as
// the render trigger (single frame, no layout thrash). scrollToBottom() is used
// by non-streaming callers (conversation switch, mount, plan approval); during
// streaming it defers to _bumpMsgContentVersion to avoid a second competing rAF.
function scrollToBottom() {
  const el = chatContainer.value;
  if (el && !isNearBottom(el)) return; // user is reading — don't interrupt
  // During streaming: defer to _bumpMsgContentVersion which already has a rAF
  // scheduled for this frame that scrolls after Vue commits the DOM.
  if (_msgBumpRafId) return;
  if (_scrollRafId) return;
  _scrollRafId = requestAnimationFrame(() => {
    _scrollRafId = 0;
    const el2 = chatContainer.value;
    if (el2) el2.scrollTop = el2.scrollHeight;
  });
}

// 等待读数三要素（RUNTIME-002 动作+目标+进度）：哪条链路、等了多久、最后收到什么。
// 编译期常量文案（「正在接收增量内容」）在流挂住时永远不变，用户只能靠猜。
const loadingSince = ref(0);
const clockTick = ref(0);
const lastEventAt = ref('');
let _waitClockTimer = null;
function _startWaitClock() {
  _stopWaitClock();
  loadingSince.value = Date.now();
  clockTick.value = loadingSince.value;
  lastEventAt.value = '';
  thinkingTail.value = '';
  _waitClockTimer = setInterval(() => {
    clockTick.value = Date.now();
  }, 1000);
}
function _stopWaitClock() {
  if (_waitClockTimer) {
    clearInterval(_waitClockTimer);
    _waitClockTimer = null;
  }
}
const transportLabel = computed(() =>
  transportMode.value === 'ws' ? 'WebSocket 通道' : 'HTTP 流式通道'
);
const waitSeconds = computed(() =>
  loadingSince.value ? Math.max(0, Math.round((clockTick.value - loadingSince.value) / 1000)) : 0
);

onMounted(async () => {
  // 恢复持久化的上下文上限：挂载时只校验下界（上界要等 maxKnownContextWindow
  // 异步到达后由 refreshContextStatsOnce 复检钳回，见该函数内注释）。
  try {
    autoCtxLimit.value = parseStoredContextLimit(localStorage.getItem(CTX_LIMIT_STORAGE_KEY));
  } catch {
    /* storage unavailable → 跟随模型 */
  }
  loadModels();
  loadPersonaCard();
  loadPromptTemplates();
  loadRecentModels();
  window.addEventListener('keydown', handleGlobalKeyDown);
  behavior.observeDwell();
  behavior.observeScroll(chatContainer.value);
  behavior.observeInput(chatInputBarRef.value?.$el);
  // Restore location sharing without prompting: only refresh coordinates
  // silently when the browser permission is already granted.
  if (locationEnabled.value) {
    queryPermissionState().then((state) => {
      if (state === 'granted') requestLocation();
    });
  }
  // Load history list and restore the most recent conversation, so returning to
  // the page resumes where the user left off (cross-device via backend store).
  try {
    // Load the project list for the sidebar selector (best-effort — the chat
    // works without it), then fetch history scoped to the active project.
    listProjects().catch(() => {});
    await fetchAll(activeProjectId.value);
    fetchGroups().catch(() => {});
    if (conversations.value.length) {
      messages.value = markRaw(
        (await openConversation(conversations.value[0].id)).map((m) =>
          markRaw(hydrateMessageFromStore(m))
        )
      );
      nextTick(scrollToBottom);
      refreshContextStats();
    }
  } catch (err) {
    console.warn('[chat] load history failed:', err?.message || err);
  }
});

function handleGlobalKeyDown(e) {
  if (e.key === 'F2' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const tag = document.activeElement?.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
      e.preventDefault();
      cycleRecentModel();
    }
  }
  // Esc = 停止生成。焦点在输入框里也要认——用户打字时最常想按的就是 Esc，
  // 而旧代码只在非 INPUT/TEXTAREA 时才处理快捷键，于是聊天中按 Esc 完全无用。
  // （Claude Code 的 Esc 同样是全局的。）
  if (e.key === 'Escape' && loading.value) {
    e.preventDefault();
    stopGeneration();
  }
}

onBeforeUnmount(() => {
  behavior.stop();
  window.removeEventListener('keydown', handleGlobalKeyDown);
  if (_scrollRafId) {
    cancelAnimationFrame(_scrollRafId);
    _scrollRafId = 0;
  }
  if (_msgBumpRafId) {
    cancelAnimationFrame(_msgBumpRafId);
    _msgBumpRafId = 0;
  }
  if (_thinkingScrollRafId) {
    cancelAnimationFrame(_thinkingScrollRafId);
    _thinkingScrollRafId = 0;
  }
  if (_thinkingRafId) {
    cancelAnimationFrame(_thinkingRafId);
    _thinkingRafId = 0;
  }
  if (_activityRafId) {
    cancelAnimationFrame(_activityRafId);
    _activityRafId = 0;
  }
  _thinkingQueue = [];
  _activityQueue = [];
  if (_ctxStatsDebounceTimer) {
    clearTimeout(_ctxStatsDebounceTimer);
    _ctxStatsDebounceTimer = null;
  }
  _stopWaitClock();
  // 路由切换后不留残影：stopping 与兜底定时器都要清，否则下次进页面
  // 可能带着一个已置位的 stopping（球卡在 stopping）或一个待关 socket 的定时器。
  stopping.value = false;
  clearTimeout(_wsStopFallbackTimer);
  _wsStopFallbackTimer = null;
  if (currentStreamAbortController) {
    try {
      currentStreamAbortController.abort();
    } catch {
      /* noop */
    }
    currentStreamAbortController = null;
  }
  closeCurrentChatSocket();
  closePersistentChatSocket();
  // Fallback persist: catch a turn whose stream was interrupted by navigation.
  persistActive();
});
</script>

<style scoped>
.ai-chat-page {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  max-width: 1320px;
  margin: 0 auto;
}

/* ── History sidebar ── */
.chat-sidebar {
  flex: 0 0 260px;
  width: 260px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--khy-border);
  border-radius: var(--khy-radius-lg, 12px);
  background: var(--khy-bg-soft, var(--el-fill-color-blank, transparent));
  position: sticky;
  top: 16px;
  max-height: calc(100vh - 110px);
}

.chat-sidebar.is-collapsed {
  display: none;
}

.chat-sidebar-top {
  display: flex;
  align-items: center;
  gap: 8px;
}

.chat-project-select {
  width: 100%;
  margin-top: 8px;
}

.chat-new-btn {
  flex: 1;
}

.chat-sidebar-label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--khy-text-muted, var(--el-text-color-secondary));
  padding: 2px 2px 0;
}
.chat-sidebar-label span {
  flex: 1;
}
.chat-new-group-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--khy-text-muted, var(--el-text-color-secondary));
  cursor: pointer;
}
.chat-new-group-btn:hover {
  background: var(--el-fill-color-light);
  color: var(--el-color-primary);
}

.chat-conv-list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 60px;
}

.chat-conv-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  cursor: pointer;
  transition:
    background 0.15s ease,
    transform 0.15s ease;
}

.chat-conv-item:hover {
  background: var(--el-fill-color-light);
  transform: translateX(2px);
}

/* 键盘可达:焦点态与 hover 等价——显示操作按钮 + 背景高亮,保证无鼠标的操作者能看到改派/删除 */
.chat-conv-item:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: -2px;
  background: var(--el-fill-color-light);
}
.chat-conv-item:focus-visible .chat-conv-ops {
  display: flex;
}

.chat-conv-item.active {
  background: var(--el-color-primary-light-9);
}

/* Active accent bar — matches the main sidebar's current-route marker. */
.chat-conv-item.active::before {
  content: '';
  position: absolute;
  left: 2px;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 16px;
  border-radius: 3px;
  background: linear-gradient(180deg, var(--khy-primary), var(--khy-primary-strong));
}

.chat-conv-main {
  flex: 1;
  min-width: 0;
}

.chat-conv-title {
  font-size: 13px;
  color: var(--khy-text-strong, var(--el-text-color-primary));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.chat-conv-time {
  font-size: 11px;
  color: var(--khy-text-muted, var(--el-text-color-secondary));
  margin-top: 2px;
}

.chat-conv-ops {
  display: none;
  gap: 4px;
  flex-shrink: 0;
}

.chat-conv-item:hover .chat-conv-ops {
  display: flex;
}

.chat-conv-op {
  cursor: pointer;
  font-size: 14px;
  color: var(--khy-text-muted, var(--el-text-color-secondary));
}

.chat-conv-op:hover {
  color: var(--el-color-primary);
}

/* 按钮化的操作图标(键盘可达):重置默认按钮样式,与旧 .chat-conv-op 图标观感一致 */
.chat-conv-op-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  border: none;
  background: transparent;
  color: inherit;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  border-radius: 4px;
  color: var(--khy-text-muted, var(--el-text-color-secondary));
}
.chat-conv-op-btn:hover,
.chat-conv-op-btn:focus-visible {
  color: var(--el-color-primary);
  outline: none;
}
.chat-conv-op-btn:focus-visible {
  box-shadow: 0 0 0 2px var(--el-color-primary-light-5);
}
.chat-conv-op-btn-danger:hover,
.chat-conv-op-btn-danger:focus-visible {
  color: var(--el-color-danger);
}
.chat-conv-op-btn-danger:focus-visible {
  box-shadow: 0 0 0 2px var(--el-color-danger-light-5);
}

.chat-conv-empty {
  font-size: 12px;
  text-align: center;
  padding: 24px 0;
  color: var(--khy-text-muted, var(--el-text-color-secondary));
}

/* ── Foldered sidebar ── */
.chat-folder-head {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  margin-top: 4px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--khy-text-secondary, var(--el-text-color-primary));
  cursor: pointer;
  user-select: none;
}
.chat-folder-head:hover {
  background: var(--el-fill-color-light);
}
.chat-folder-caret {
  font-size: 10px;
  color: var(--khy-text-muted, var(--el-text-color-secondary));
}
.chat-folder-icon {
  display: inline-flex;
  color: var(--el-color-primary);
}
.chat-folder-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-folder-count {
  font-size: 11px;
  color: var(--khy-text-muted, var(--el-text-color-secondary));
  background: var(--el-fill-color);
  border-radius: 8px;
  padding: 0 6px;
  line-height: 16px;
}
.chat-folder-menu {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--khy-text-muted, var(--el-text-color-secondary));
  cursor: pointer;
  opacity: 0;
}
.chat-folder-head:hover .chat-folder-menu,
.chat-folder-head:focus-within .chat-folder-menu {
  opacity: 1;
}
.chat-folder-head:focus-within {
  outline: 2px solid var(--el-color-primary);
  outline-offset: -2px;
}
.chat-folder-menu:focus-visible {
  opacity: 1;
  outline: 2px solid var(--el-color-primary);
  outline-offset: 1px;
}
@media (pointer: coarse) {
  .chat-folder-menu {
    opacity: 1;
    width: 28px;
    height: 28px;
  }
}
.chat-folder-menu:hover {
  background: var(--el-fill-color-dark);
  color: var(--el-color-primary);
}
.chat-folder-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-left: 14px;
}

/* Sub-folder (custom group inside a project). */
.chat-subfolder-head {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--khy-text-secondary, var(--el-text-color-primary));
  cursor: pointer;
  user-select: none;
}
.chat-subfolder-head:hover {
  background: var(--el-fill-color-light);
}
.chat-subfolder-head:hover .chat-folder-menu {
  opacity: 1;
}
.chat-subfolder-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-subfolder-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-left: 14px;
}

/* Long-press drag: lift the dragged item, dim it, add a drop cue. */
.chat-conv-item.dragging {
  opacity: 0.45;
  transform: scale(0.98);
  cursor: grabbing;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
}
.chat-conv-item[data-draggable='1'] {
  cursor: grabbing;
}
/* While dragging, suppress text selection across the whole list so the hold +
   move doesn't start a selection drag that fights the reorder. */
.chat-conv-list.is-dragging,
.chat-conv-list.is-dragging .chat-conv-item {
  user-select: none;
  -webkit-user-select: none;
}
.chat-conv-move {
  color: var(--el-color-primary);
}

.chat-main {
  flex: 1;
  min-width: 0;
  max-width: 1040px;
}

.chat-expand-btn {
  margin-right: 4px;
}

.chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
  gap: 12px;
  flex-wrap: wrap;
}

.chat-header .khy-page-title {
  margin: 0;
}

.chat-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 12px;
}
.chat-config {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.model-selector {
  min-width: 220px;
}

.model-selector .el-select {
  width: 100%;
}

.transport-selector {
  min-width: 150px;
}

.transport-selector .el-select {
  width: 100%;
}

/* ── Context-usage indicator ─────────────────────────────────────────────── */
.ctx-usage-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border: 1px solid var(--el-border-color, var(--khy-border));
  border-radius: 14px;
  background: var(--el-fill-color-blank, var(--khy-white));
  cursor: default;
  font-size: 12px;
  line-height: 1;
  color: var(--el-text-color-regular, var(--khy-gray-500));
  transition: border-color 0.2s ease;
}
.ctx-usage-chip:hover {
  border-color: var(--el-color-primary, var(--khy-primary));
}
.ctx-usage-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--khy-success);
}
.ctx-usage-chip.ctx-warning .ctx-usage-dot {
  background: var(--khy-warning);
}
.ctx-usage-chip.ctx-critical .ctx-usage-dot {
  background: var(--khy-danger);
}
.ctx-usage-pct {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.ctx-usage-panel {
  font-size: 12px;
  color: var(--el-text-color-regular, var(--khy-gray-500));
}
.ctx-usage-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}
.ctx-usage-sub {
  color: var(--el-text-color-secondary, var(--khy-gray-400));
  font-variant-numeric: tabular-nums;
}
.ctx-usage-bar {
  height: 6px;
  border-radius: 3px;
  background: var(--el-fill-color, var(--khy-gray-50));
  overflow: hidden;
  margin-bottom: 10px;
}
.ctx-usage-fill {
  height: 100%;
  border-radius: 3px;
  background: var(--khy-success);
  transition: width 0.3s ease;
}
.ctx-usage-fill.ctx-warning {
  background: var(--khy-warning);
}
.ctx-usage-fill.ctx-critical {
  background: var(--khy-danger);
}
.ctx-usage-limit {
  border-top: 1px solid var(--el-border-color-lighter, var(--khy-gray-100));
  padding-top: 8px;
  margin-top: 2px;
}
.ctx-usage-limit-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ctx-usage-limit-label {
  font-weight: 600;
  color: var(--el-text-color-primary, var(--khy-gray-700));
}
.ctx-usage-limit-reset {
  border: none;
  background: none;
  padding: 0;
  font-size: 12px;
  color: var(--el-color-primary, var(--khy-primary));
  cursor: pointer;
}
.ctx-usage-limit-reset:hover {
  text-decoration: underline;
}
.ctx-usage-limit-note {
  font-size: 12px;
  color: var(--el-text-color-secondary, var(--khy-gray-400));
  margin-top: 2px;
}
.ctx-usage-limit-effective {
  font-size: 12px;
  color: var(--el-text-color-regular, var(--khy-gray-500));
  font-variant-numeric: tabular-nums;
  margin-top: 4px;
}
.ctx-usage-cache {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
  padding: 4px 0;
  border-bottom: 1px solid var(--el-border-color-lighter, var(--khy-gray-100));
}
.ctx-usage-cache-label {
  font-size: 12px;
  color: var(--el-text-color-regular, var(--khy-gray-500));
}
.ctx-usage-cache-value {
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.ctx-usage-cache-value.is-high {
  color: var(--el-color-success, var(--khy-success));
}
.ctx-usage-cache-value.is-mid {
  color: var(--el-color-warning, var(--khy-warning));
}
.ctx-usage-cache-value.is-low {
  color: var(--el-color-danger, var(--khy-danger));
}
.ctx-usage-cats {
  list-style: none;
  margin: 0 0 8px;
  padding: 0;
}
.ctx-usage-cats li {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 2px 0;
}
.ctx-cat-name {
  color: var(--el-text-color-regular, var(--khy-gray-500));
}
.ctx-cat-tok {
  color: var(--el-text-color-secondary, var(--khy-gray-400));
  font-variant-numeric: tabular-nums;
}
.ctx-usage-hints {
  border-top: 1px solid var(--el-border-color-lighter, var(--khy-gray-100));
  padding-top: 8px;
}
.ctx-usage-hint {
  display: flex;
  gap: 6px;
  padding: 4px 0;
}
.ctx-hint-glyph {
  flex: 0 0 auto;
}
.ctx-usage-hint.is-warn .ctx-hint-glyph {
  color: var(--khy-warning);
}
.ctx-usage-hint.is-info .ctx-hint-glyph {
  color: var(--khy-gray-400);
}
.ctx-hint-title {
  font-weight: 600;
  color: var(--el-text-color-primary, var(--khy-gray-700));
}
.ctx-hint-save {
  margin-left: 6px;
  font-weight: 400;
  color: var(--el-color-success, var(--khy-success));
  font-variant-numeric: tabular-nums;
}
.ctx-hint-detail {
  color: var(--el-text-color-secondary, var(--khy-gray-400));
  margin-top: 2px;
}

.model-default-tag {
  margin-left: 6px;
  vertical-align: middle;
}

.model-kind-tag {
  margin-left: 6px;
  vertical-align: middle;
}

.model-verify-tag {
  margin-left: 6px;
  vertical-align: middle;
}

.model-new-tag {
  margin-left: 6px;
  vertical-align: middle;
}

.model-recent-tag {
  margin-left: 6px;
  vertical-align: middle;
}

.model-panel-trigger {
  min-width: 96px;
}

.model-panel-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.model-panel-group {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  padding: 10px 12px;
}

.model-panel-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.model-panel-name {
  font-weight: 600;
}

.model-panel-count {
  margin-left: auto;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.model-panel-source {
  margin: 6px 0 8px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.model-panel-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.model-default-mark {
  margin-left: 4px;
  opacity: 0.8;
}

.model-panel-verify {
  margin-left: 8px;
}

.model-panel-rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
}

.model-panel-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px;
  border-radius: 6px;
  background: var(--el-fill-color-light);
}

.model-panel-row-main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}

.model-panel-row-name {
  font-size: 13px;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-panel-row-ops {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

.model-panel-add {
  margin-top: 8px;
}

.chat-layout {
  display: flex;
  gap: 16px;
  align-items: stretch;
  max-width: 1240px;
  margin: 0 auto;
}

.chat-card {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 920px;
  display: flex;
  flex-direction: column;
}

/* Make the card body a full-height flex column so the composer row is pinned to
   the bottom edge. */
.chat-card :deep(.el-card__body) {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.chat-side-panel {
  flex: 0 0 280px;
  width: 280px;
  align-self: stretch;
  overflow-y: auto;
  padding-right: 2px;
}

@media (max-width: 900px) {
  .chat-layout {
    flex-direction: column;
    align-items: stretch;
  }
  .chat-side-panel {
    flex-basis: auto;
    width: 100%;
    align-self: auto;
    overflow-y: visible;
  }
}

.chat-window {
  flex: 1 1 auto;
  min-height: 320px;
  overflow-y: auto;
  padding: 16px;
  margin-bottom: 16px;
  border: 1px solid var(--khy-border-light);
  border-radius: var(--khy-radius-lg);
  background: var(--khy-bg-soft);
  /* Contain layout/style recalculations to the chat window during streaming
     re-renders, preventing the rest of the page from being repainted. */
  contain: content;
}

/* Empty state — purposeful entry point instead of a blank canvas. A soft chat
   glyph keeps it on-brand for a conversation surface (no generic placeholder box). */
.chat-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  text-align: center;
}

.chat-empty-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 56px;
  height: 56px;
  margin-bottom: 14px;
  border-radius: 50%;
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
  animation: chat-empty-pulse 2.8s ease-in-out infinite;
}

@keyframes chat-empty-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 var(--khy-primary-soft);
  }
  50% {
    box-shadow: 0 0 0 10px transparent;
  }
}

@media (prefers-reduced-motion: reduce) {
  .chat-empty-icon {
    animation: none;
  }
}

.chat-empty-icon .el-icon {
  font-size: 28px;
}

.chat-empty-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.chat-empty-sub {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--el-text-color-secondary);
}

.chat-empty-prompts {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  margin-top: 16px;
}

.chat-empty-prompt-group {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  max-width: 640px;
}

.chat-empty-prompt-cat {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  letter-spacing: 0.5px;
}

.chat-empty-prompt-btns {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}

.chat-message-row {
  margin-bottom: 14px;
  text-align: left;
  animation: chat-msg-in 0.25s ease-out;
}

@keyframes chat-msg-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.chat-message-row.user {
  text-align: right;
}

.chat-role-tag {
  margin-bottom: 4px;
}

.chat-bubble {
  display: inline-block;
  max-width: 84%;
  padding: 10px 14px;
  border-radius: var(--khy-radius-lg);
  text-align: left;
  line-height: 1.55;
  color: var(--khy-text-main);
  border: 1px solid transparent;
  box-shadow: var(--khy-shadow);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  transition: box-shadow 0.2s ease;
}

.chat-bubble:hover {
  box-shadow: var(--khy-shadow-lift);
}

/* User bubble: a saturated brand gradient with white text — the modern chat
   read, and it's what the in-bubble attachment chips (translucent-white bg)
   were already designed for. Dark mode uses a deeper gradient so white text
   keeps a comfortable contrast against the lighter dark-theme primary token.
   光晕由品牌色现算:原先写死的 rgba 蓝与 --khy-primary 色相不同,气泡偏紫;
   改为跟着令牌取色,品牌色一换光晕跟着变。 */
.chat-bubble-user {
  background: linear-gradient(135deg, var(--khy-primary), var(--khy-primary-strong));
  border-color: transparent;
  color: var(--khy-white);
  border-bottom-right-radius: 4px;
  box-shadow: 0 6px 18px color-mix(in srgb, var(--khy-primary) 26%, transparent);
}

html.dark .chat-bubble-user {
  background: linear-gradient(135deg, var(--khy-primary), var(--khy-primary-strong));
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
}

.chat-bubble-assistant {
  background: var(--khy-bg-card);
  border-color: var(--khy-border);
  border-bottom-left-radius: 4px;
}

/* Per-reply 撤回 / 重做 actions — revealed on hover (or keyboard focus). */
.chat-bubble-actions {
  display: flex;
  gap: 4px;
  margin-top: 6px;
  opacity: 0;
  transition: opacity 0.15s ease;
}
.chat-message-row:hover .chat-bubble-actions,
.chat-bubble-actions:focus-within {
  opacity: 1;
}

/* Inline tool-call flow shown above the assistant's text answer. */
.chat-tool-steps {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 8px;
}

.chat-tool-step {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 8px;
  background: var(--khy-primary-soft);
  border: 1px solid var(--khy-border);
  font-size: 12px;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
}

.chat-tool-step.is-error {
  background: var(--el-color-danger-light-9);
  border-color: var(--el-color-danger-light-5);
}

.chat-tool-step.is-ok {
  border-color: var(--el-color-success-light-5);
}

.chat-tool-step-icon {
  display: inline-flex;
  flex: 0 0 auto;
  color: var(--el-color-primary);
}

.chat-tool-step.is-ok .chat-tool-step-icon {
  color: var(--el-color-success);
}
.chat-tool-step.is-error .chat-tool-step-icon {
  color: var(--el-color-danger);
}
/* unknown：中性灰。它既没成功也没失败，穿绿色或红色都是替后端编一个结论。 */
.chat-tool-step.is-unknown {
  background: transparent;
  border-style: dashed;
}

.chat-tool-step.is-unknown .chat-tool-step-icon {
  color: var(--khy-text-muted);
}

.chat-tool-step-duration {
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--khy-text-muted);
  font-variant-numeric: tabular-nums;
}

.chat-tool-step-note {
  flex: 0 1 auto;
  font-size: 11px;
  color: var(--khy-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
}

.chat-tool-step-icon .is-spin {
  animation: khy-tool-spin 1s linear infinite;
}

@keyframes khy-tool-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

.chat-tool-step-name {
  flex: 0 0 auto;
  font-weight: 600;
  color: var(--khy-text-main);
}

.chat-tool-step-input,
.chat-tool-step-result {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--khy-text-secondary);
}

.chat-tool-step-result {
  color: var(--khy-text-main);
  opacity: 0.85;
}

/* ── 结构化命令输出:`=== label ===` 分节块(对齐 CC 的分节展示) ───────────── */
.chat-tool-step-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* 有分节时,芯片行只作紧凑摘要;徽标提示可展开的结构化输出。 */
.chat-tool-step-badge {
  flex: 0 0 auto;
  font-size: 11px;
  font-weight: 600;
  color: var(--el-color-primary);
  background: var(--khy-primary-soft);
  border: 1px solid var(--khy-border-light);
  border-radius: 6px;
  padding: 0 6px;
}

.chat-tool-output {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-left: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--khy-border);
  border-left: 3px solid var(--el-color-primary);
  background: var(--khy-bg-soft);
}

.chat-tool-output-section {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.chat-tool-output-title {
  font-size: 12px;
  font-weight: 700;
  color: var(--khy-text-main);
  letter-spacing: 0.02em;
}

.chat-tool-output-title::before {
  content: '▸ ';
  color: var(--el-color-primary);
}

.chat-tool-output-body {
  margin: 0;
  font-family: var(--khy-font-mono);
  font-size: 12px;
  line-height: 1.5;
  color: var(--khy-text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  max-height: 320px;
  overflow-y: auto;
}

/* ── #6 一眼看清进度:工具步骤进度摘要芯片 ───────────────────────────────── */
.chat-tool-progress {
  display: flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  font-size: 12px;
  font-weight: 600;
  color: var(--khy-text-secondary);
  background: var(--khy-bg-soft);
  border: 1px solid var(--khy-border-light);
  border-radius: 6px;
  padding: 2px 8px;
}

.chat-tool-progress.is-active {
  color: var(--el-color-primary);
  background: var(--khy-primary-soft);
  border-color: var(--khy-border-light);
}

.chat-tool-progress .is-spin {
  animation: khy-tool-spin 1s linear infinite;
}

/* 无障碍:运动敏感用户 / prefers-reduced-motion —— 停止 spinner 与 daemon 心跳脉冲。
   忙状态仍由相邻的 status 文本/role="status" 传达,不依赖持续动画。 */
@media (prefers-reduced-motion: reduce) {
  .chat-tool-step-icon .is-spin,
  .chat-tool-progress .is-spin,
  .chat-error-actions .is-spin {
    animation: none;
  }
  .daemon-health-reconnecting .daemon-health-dot,
  .daemon-health-checking .daemon-health-dot {
    animation: none;
    opacity: 1;
  }
}

/* ── #7 工具调用透明化:「详情」可展开完整参数 + 结果 ─────────────────────── */
.chat-tool-step-toggle {
  flex: 0 0 auto;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  font-weight: 600;
  color: var(--el-color-primary);
  background: transparent;
  border: 1px solid var(--khy-border-light);
  border-radius: 6px;
  padding: 0 6px;
  line-height: 18px;
  cursor: pointer;
  transition: background 0.15s ease;
}

.chat-tool-step-toggle:hover {
  background: var(--khy-primary-soft);
}

.chat-tool-step-detail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-left: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--khy-border);
  border-left: 3px solid var(--el-color-primary);
  background: var(--khy-bg-soft);
}

.chat-tool-detail-block {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.chat-tool-detail-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--khy-text-main);
  letter-spacing: 0.02em;
}

.chat-tool-detail-label::before {
  content: '▸ ';
  color: var(--el-color-primary);
}

.chat-tool-detail-body {
  margin: 0;
  font-family: var(--khy-font-mono);
  font-size: 12px;
  line-height: 1.5;
  color: var(--khy-text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  max-height: 320px;
  overflow-y: auto;
}

/* ── Failure attribution card (人话三段 + 追溯下钻) ───────────────────────── */
.chat-error-card {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--el-color-danger-light-9);
  border: 1px solid var(--el-color-danger-light-5);
  font-size: 13px;
  line-height: 1.5;
}

.chat-error-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  color: var(--el-color-danger);
}

.chat-error-icon {
  font-size: 14px;
}
.chat-error-category {
  flex: 1 1 auto;
  min-width: 0;
}
.chat-error-code {
  flex: 0 0 auto;
  font-family: var(--el-font-family-mono, monospace);
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--el-color-danger-light-7);
  color: var(--el-color-danger);
}

.chat-error-row {
  display: flex;
  gap: 6px;
  margin-top: 6px;
  color: var(--khy-text-main);
}
.chat-error-label {
  flex: 0 0 auto;
  font-weight: 600;
  color: var(--khy-text-secondary);
}
.chat-error-value {
  flex: 1 1 auto;
  min-width: 0;
  white-space: pre-wrap;
}

.chat-error-actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.chat-error-trace {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px dashed var(--el-color-danger-light-5);
}

.chat-error-trace-hint {
  font-size: 12px;
  color: var(--khy-text-secondary);
}

.chat-error-broken {
  font-size: 12px;
  font-weight: 600;
  color: var(--el-color-danger);
  margin-bottom: 6px;
}

.chat-error-timeline {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.chat-error-stage {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--khy-primary-soft);
  border: 1px solid var(--khy-border);
  font-size: 12px;
}
.chat-error-stage.is-broken {
  background: var(--el-color-danger-light-8);
  border-color: var(--el-color-danger-light-5);
}
.chat-error-stage-name {
  flex: 0 0 auto;
  font-weight: 600;
  color: var(--khy-text-main);
}
.chat-error-stage-type {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--khy-text-secondary);
  font-family: var(--el-font-family-mono, monospace);
  font-size: 11px;
}
.chat-error-stage-time {
  flex: 0 0 auto;
  color: var(--khy-text-secondary);
  font-size: 11px;
}

/* ── Parts-based 视图（Generative UI） ────────────────────────────────────── */
.chat-parts-view {
  margin-bottom: 8px;
}
.chat-parts-toolbar {
  display: flex;
  justify-content: flex-end;
  margin-bottom: 6px;
}
.chat-parts-toggle {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  background: none;
  border: 1px solid var(--el-border-color-lighter, var(--khy-gray-100));
  border-radius: 4px;
  padding: 2px 8px;
  font-size: 11px;
  color: var(--el-text-color-secondary, var(--khy-gray-400));
  cursor: pointer;
  transition: all 0.15s;
}
.chat-parts-toggle:hover {
  color: var(--el-color-primary, var(--khy-primary));
  border-color: var(--el-color-primary, var(--khy-primary));
}

/* ── 思考折叠块（ZCode / Claude Code 对齐：▸/▾ 折叠） ─────────────────────── */
.chat-thinking-block {
  margin-bottom: 8px;
  border-left: 2px solid var(--el-color-primary-light-5, var(--khy-primary-soft));
  padding-left: 8px;
}
/* 过程记录被体积预算裁过的提示。形态逐字对齐 ToolDiffView.vue 的 tool-diff-note；
   hex 只出现在 var() 的回退位（designTokenCompliance 的 hasBareHex 会剥掉回退位）。 */
.chat-process-note,
.chat-drop-note {
  margin: 4px 0 8px;
  padding: 2px 8px;
  font-size: 12px;
  color: var(--el-color-warning, #d97706);
}
/* 断点续接提示：左侧人话 + 右侧一个「继续」按钮。 */
.chat-resume-note {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 4px 0 8px;
  padding: 4px 8px;
  font-size: 12px;
  color: var(--el-color-info, #409eff);
}
.chat-thinking-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: none;
  border: none;
  padding: 2px 0;
  cursor: pointer;
  font-size: 12px;
  color: var(--el-text-color-secondary, var(--khy-gray-400));
  transition: color 0.15s;
}
.chat-thinking-toggle:hover {
  color: var(--el-color-primary, var(--khy-primary));
}
.chat-thinking-icon {
  font-size: 10px;
  width: 12px;
  text-align: center;
}

/* 展开/折叠统一用 EP 的 caret 图形(随字号与主题走),不再混用 ▾▸ / ▲▼ / ◨◧ ——
   同一屏里字符宽度、基线与字体回退各不相同,折叠区的视觉语言会散掉。 */
.chat-toggle-ico {
  font-size: 10px;
}
.chat-thinking-label {
  font-weight: 500;
}
.chat-thinking-content {
  margin-top: 6px;
  padding: 8px 10px;
  background: var(--el-fill-color-lighter, var(--khy-gray-50));
  border-radius: 6px;
  max-height: 240px;
  overflow-y: auto;
}
.chat-thinking-line {
  margin: 0;
  font-family: var(--khy-font-mono, monospace);
  font-size: 11px;
  line-height: 1.5;
  color: var(--el-text-color-regular, var(--khy-gray-500));
  white-space: pre-wrap;
  word-break: break-word;
}
.chat-bubble-text {
  white-space: pre-wrap;
}

.chat-loading-row {
  text-align: left;
  margin-top: 6px;
}

.thinking-panel {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  background: var(--el-fill-color-lighter);
  padding: 10px 12px;
  margin-bottom: 12px;
}

.thinking-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}

.thinking-list {
  max-height: 160px;
  overflow-y: auto;
  border-top: 1px dashed var(--el-border-color-lighter);
  padding-top: 8px;
}

.thinking-item {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.thinking-time {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  min-width: 64px;
}

.thinking-text {
  color: var(--el-text-color-regular);
  font-size: 13px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.chat-file-input-hidden {
  display: none;
}

/* Pending-attachment chips sit just above the composer. */
.chat-pending-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

/* 待发送附件 chip 现为 <button>(键盘可达):重置默认按钮样式,保留原观感 */
.chat-pending-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 240px;
  padding: 4px 10px;
  background: var(--el-fill-color-light, var(--khy-gray-50));
  border: 1px solid var(--el-border-color, var(--khy-border));
  border-radius: 16px;
  font-size: 12px;
  font-family: inherit;
  line-height: 18px;
  cursor: pointer;
}
.chat-pending-chip:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 1px;
}
.chat-pending-ico {
  flex: 0 0 auto;
}

.chat-pending-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chat-pending-size {
  color: var(--el-text-color-secondary, var(--khy-gray-400));
  flex: 0 0 auto;
}

.chat-pending-remove {
  cursor: pointer;
  flex: 0 0 auto;
  color: var(--el-text-color-secondary, var(--khy-gray-400));
}

.chat-pending-remove:hover {
  color: var(--el-color-danger, var(--khy-danger));
}

.chat-pending-uploading {
  color: var(--el-text-color-secondary, var(--khy-gray-400));
}

/* D9 —— 输入区本地缩略图 / 解析状态徽标 / 上传失败留痕 */
.chat-pending-thumb {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  object-fit: cover;
  flex: 0 0 auto;
  background: var(--el-fill-color, var(--khy-gray-50));
}
.chat-pending-badge {
  flex: 0 0 auto;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 11px;
  line-height: 16px;
  color: var(--el-color-success, var(--khy-success, #67c23a));
  background: var(--el-color-success-light-9, rgba(103, 194, 58, 0.12));
}
.chat-pending-failed {
  cursor: default;
  border-color: var(--el-color-danger, #f56c6c);
  color: var(--el-color-danger, #f56c6c);
}
.chat-pending-action {
  flex: 0 0 auto;
  padding: 0 8px;
  border: 1px solid currentColor;
  border-radius: 10px;
  background: transparent;
  color: inherit;
  font-size: 11px;
  line-height: 16px;
  font-family: inherit;
  cursor: pointer;
}
.chat-pending-action:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 1px;
}

/* Attachment chips rendered inside a sent user bubble. */
.chat-bubble-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.chat-attachment-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 200px;
  padding: 3px 8px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.18);
  font-size: 12px;
  text-decoration: none;
  color: inherit;
}

.chat-attachment-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 900px) {
  .chat-window {
    flex: 0 0 auto;
    height: min(60vh, 500px);
  }
}

@media (max-width: 768px) {
  .chat-config {
    width: 100%;
  }

  .model-selector {
    width: 100%;
  }

  .transport-selector {
    width: 100%;
  }
}

/* ── Daemon health indicator ── */
.daemon-health-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: var(--khy-radius-sm, 6px);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  border: 1px solid;
}

.daemon-health-checking {
  color: var(--khy-warning, #d97706);
  border-color: var(--khy-warning, #d97706);
  background: color-mix(in srgb, var(--khy-warning, #d97706) 10%, transparent);
}

.daemon-health-reconnecting {
  color: var(--khy-warning, #d97706);
  border-color: var(--khy-warning, #d97706);
  background: color-mix(in srgb, var(--khy-warning, #d97706) 10%, transparent);
}

.daemon-health-disconnected {
  color: var(--khy-danger, #dc2626);
  border-color: var(--khy-danger, #dc2626);
  background: color-mix(in srgb, var(--khy-danger, #dc2626) 10%, transparent);
}

.daemon-health-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

/* 终态 chip 是真按钮（点了就手动重试），得自己把 button 的默认外观抹平并给
   出 hover/焦点反馈 —— 否则它看起来跟只读 chip 一模一样，用户不知道能点。 */
.daemon-health-failed {
  font-family: inherit;
  cursor: pointer;
  color: var(--khy-danger, #dc2626);
  border-color: var(--khy-danger, #dc2626);
  background: color-mix(in srgb, var(--khy-danger, #dc2626) 10%, transparent);
}

.daemon-health-failed:hover {
  background: color-mix(in srgb, var(--khy-danger, #dc2626) 20%, transparent);
}

.daemon-health-failed:focus-visible {
  outline: 2px solid var(--khy-danger, #dc2626);
  outline-offset: 2px;
}

.daemon-health-reconnecting .daemon-health-dot,
.daemon-health-checking .daemon-health-dot {
  animation: daemon-pulse 1.5s ease-in-out infinite;
}

@keyframes daemon-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}
</style>
