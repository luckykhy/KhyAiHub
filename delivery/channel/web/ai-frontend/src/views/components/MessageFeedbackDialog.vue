<template>
  <el-dialog
    v-model="visible"
    :close-on-click-modal="false"
    append-to-body
    class="msg-feedback-dialog"
    title="这条回复哪里不对？"
    width="440px"
    @closed="onClosed"
  >
    <p class="fb-hint">
      选几个原因会帮系统学会「下次别这样」。不选也可以，点「跳过」同样记为没用。
    </p>

    <div class="fb-reasons" role="group" aria-label="不满意的原因">
      <button
        v-for="item in FEEDBACK_REASONS"
        :key="item.code"
        type="button"
        :class="['fb-reason', { 'is-picked': picked.includes(item.code) }]"
        :aria-pressed="picked.includes(item.code) ? 'true' : 'false'"
        @click="toggle(item.code)"
      >
        {{ item.label }}
      </button>
    </div>

    <el-input
      v-model="comment"
      class="fb-comment"
      :maxlength="500"
      :rows="3"
      placeholder="补充一句（可选）"
      show-word-limit
      type="textarea"
    />

    <template #footer>
      <el-button @click="skip">跳过</el-button>
      <el-button type="primary" @click="confirm">提交</el-button>
    </template>
  </el-dialog>
</template>

<script setup>
// 「踩」的原因采集。不选原因也算一次踩 —— 用户点了踩就是在表达不满，
// 追问原因只是为了让进化机制学得到东西，不能因为用户懒得选就把这次踩丢掉。
import { ref, watch } from 'vue';
import { FEEDBACK_REASONS } from '@/api/messageFeedback';

const visible = defineModel({ type: Boolean, default: false });
const emit = defineEmits(['submit']);

const picked = ref([]);
const comment = ref('');
// 关闭动作有两种来源（提交 / 点 X / Esc），用这个标记区分「已经结算过」，
// 避免 @closed 把一次正常提交又当跳过重放一遍。
let settled = false;

watch(visible, (open) => {
  if (open) {
    picked.value = [];
    comment.value = '';
    settled = false;
  }
});

function toggle(code) {
  const idx = picked.value.indexOf(code);
  if (idx >= 0) picked.value.splice(idx, 1);
  else picked.value.push(code);
}

function _settle() {
  if (settled) return;
  settled = true;
  emit('submit', { reasons: [...picked.value], comment: comment.value.trim() });
}

function confirm() {
  _settle();
  visible.value = false;
}

function skip() {
  _settle();
  visible.value = false;
}

function onClosed() {
  // 点 X / Esc / 点遮罩关掉：仍然记这次踩，原因取已勾选的（可能为空）。
  _settle();
}
</script>

<style scoped>
.fb-hint {
  margin: 0 0 12px;
  color: var(--el-text-color-secondary);
  font-size: 13px;
  line-height: 1.6;
}

.fb-reasons {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}

.fb-reason {
  padding: 4px 12px;
  border: 1px solid var(--el-border-color);
  border-radius: 999px;
  background: transparent;
  color: var(--el-text-color-regular);
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s ease;
}

.fb-reason:hover {
  border-color: var(--el-color-primary);
  color: var(--el-color-primary);
}

.fb-reason.is-picked {
  border-color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
}

.fb-comment {
  margin-top: 2px;
}
</style>
