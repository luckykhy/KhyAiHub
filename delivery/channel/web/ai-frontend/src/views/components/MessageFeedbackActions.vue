<template>
  <div class="msg-feedback-actions" role="group" aria-label="这条回复有帮助吗">
    <button
      type="button"
      :class="['fb-btn', { 'is-active-up': rating === 'up' }]"
      :disabled="busy"
      :aria-pressed="rating === 'up' ? 'true' : 'false'"
      :title="rating === 'up' ? '已标记有用，再点一次取消' : '有用'"
      @click="$emit(rating === 'up' ? 'clear' : 'up')"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M7 10v12" />
        <path
          d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"
        />
      </svg>
      <span class="fb-btn-text">有用</span>
    </button>
    <button
      type="button"
      :class="['fb-btn', { 'is-active-down': rating === 'down' }]"
      :disabled="busy"
      :aria-pressed="rating === 'down' ? 'true' : 'false'"
      :title="rating === 'down' ? '已标记没用，再点一次取消' : '没用'"
      @click="$emit(rating === 'down' ? 'clear' : 'down')"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M17 14V2" />
        <path
          d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"
        />
      </svg>
      <span class="fb-btn-text">没用</span>
    </button>
  </div>
</template>

<script setup>
// 点赞/踩按钮。图标用内联 SVG 而不是 emoji：仓库有 check:no-emoji 守卫，
// 且 @element-plus/icons-vue 没有拇指字形，外链图标包不值得为一个按钮引入。
defineProps({
  rating: { type: String, default: null },
  busy: { type: Boolean, default: false },
});
defineEmits(['up', 'down', 'clear']);
</script>

<style scoped>
.msg-feedback-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.fb-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border: none;
  border-radius: var(--el-border-radius-base);
  background: transparent;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.6;
  cursor: pointer;
  transition: color 0.15s ease, background-color 0.15s ease;
}

.fb-btn svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.fb-btn:hover:not(:disabled) {
  color: var(--el-color-primary);
  background: var(--el-fill-color-light);
}

.fb-btn:disabled {
  cursor: progress;
  opacity: 0.6;
}

.fb-btn.is-active-up {
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
}

.fb-btn.is-active-down {
  color: var(--el-color-danger);
  background: var(--el-color-danger-light-9);
}

.fb-btn-text {
  /* 窄屏只留图标：按钮排已经和「撤回/重做/存提示词」挤在一行。 */
  white-space: nowrap;
}

@media (max-width: 720px) {
  .fb-btn-text {
    display: none;
  }
}
</style>
