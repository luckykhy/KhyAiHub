<template>
  <div v-if="visible" class="clarify-card" role="form" aria-label="结构化澄清问询">
    <div class="clarify-header">
      <el-tag type="warning" size="small">需要你选择</el-tag>
      <span class="clarify-title">{{ title }}</span>
      <button type="button" class="clarify-dismiss" aria-label="拒绝回答并结束问询" @click="dismiss">×</button>
    </div>

    <div v-for="(q, qi) in questions" :key="q.questionId" class="clarify-question">
      <div class="clarify-q-head">
        <el-tag v-if="q.header" size="small" effect="plain">{{ q.header }}</el-tag>
        <span class="clarify-q-text">{{ q.question }}</span>
        <span v-if="q.multiSelect" class="clarify-multi-hint">（可多选）</span>
      </div>
      <p v-if="q.description" class="clarify-q-desc">{{ q.description }}</p>

      <div class="clarify-options" role="group" :aria-label="q.question">
        <button
          v-for="opt in q.options"
          :key="opt.id"
          type="button"
          class="clarify-option"
          :class="{ selected: isPicked(qi, opt.id), recommended: opt.id === q.recommendedOptionId }"
          :aria-pressed="isPicked(qi, opt.id)"
          @click="pick(qi, q.multiSelect, opt.id)"
        >
          <span class="clarify-option-label">
            {{ opt.label }}
            <span v-if="opt.id === q.recommendedOptionId" class="clarify-recommended">推荐</span>
          </span>
          <span v-if="opt.description" class="clarify-option-desc">{{ opt.description }}</span>
          <span v-if="opt.preview != null" class="clarify-option-preview">预览：{{ previewText(opt.preview) }}</span>
        </button>
        <button
          v-if="q.allowCustom"
          type="button"
          class="clarify-option clarify-other"
          :class="{ selected: !!freeText[qi] }"
          @click="focusOther(qi)"
        >
          <span class="clarify-option-label">Other</span>
          <span class="clarify-option-desc">使用你自己的答案</span>
        </button>
      </div>

      <input
        aria-label="自由输入答案"
        v-if="q.allowCustom"
        :ref="(el) => setOtherRef(qi, el)"
        v-model="freeText[qi]"
        type="text"
        class="clarify-free-input"
        placeholder="或在此输入你自己的答案…"
        @keydown.enter.prevent="submitAll"
      />
    </div>

    <div class="clarify-actions">
      <el-button type="primary" size="small" :disabled="!hasAnyAnswer || submitting" @click="submitAll">
        {{ submitting ? '等待服务端回执…' : '提交选择' }}
      </el-button>
      <span v-if="!hasAnyAnswer" class="clarify-hint">点选选项或填写 Other 后可提交</span>
      <span v-else class="clarify-hint">答复会回到当前任务，不会新增用户消息</span>
    </div>
  </div>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue';
import {
  buildClarificationAnswers,
  buildClarificationResponse,
  maskSecretsForDisplay,
  normalizeClarificationQuestions,
  normalizeControlRequestPayload,
} from '../views/aiChatEventUtils.js';

const props = defineProps({
  payload: { type: Object, default: null },
  submitting: { type: Boolean, default: false },
});
const emit = defineEmits(['answer', 'dismiss']);

const normalized = computed(() => normalizeControlRequestPayload(props.payload));
const questions = computed(() => normalizeClarificationQuestions(props.payload));
const visible = computed(() => questions.value.length > 0);
const title = computed(() => String(normalized.value.request.presentation?.title || '').trim());

const picked = reactive({});
const freeText = reactive({});
const otherRefs = new Map();
watch(questions, () => {
  for (const [index, question] of questions.value.entries()) {
    picked[index] = question.multiSelect ? [] : '';
    freeText[index] = '';
  }
});

function setOtherRef(index, el) {
  if (el) otherRefs.set(index, el);
  else otherRefs.delete(index);
}
function focusOther(index) {
  otherRefs.get(index)?.focus();
}
function previewText(value) {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(maskSecretsForDisplay(value));
    return String(text || '').slice(0, 240);
  } catch {
    return '预览不可用';
  }
}
function isPicked(qi, label) {
  const cur = picked[qi];
  return Array.isArray(cur) ? cur.includes(label) : cur === label;
}
function pick(qi, multiSelect, label) {
  if (multiSelect) {
    const cur = Array.isArray(picked[qi]) ? picked[qi] : [];
    picked[qi] = cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label];
  } else {
    picked[qi] = label;
    freeText[qi] = '';
  }
}

const hasAnyAnswer = computed(() =>
  questions.value.some((_, qi) => {
    const cur = picked[qi];
    const free = String(freeText[qi] || '').trim();
    return free || (Array.isArray(cur) ? cur.length > 0 : !!cur);
  })
);

function dismiss() {
  emit('dismiss');
}

function submitAll() {
  if (!hasAnyAnswer.value || props.submitting) return;
  const selections = {};
  for (const [index, question] of questions.value.entries()) {
    selections[question.questionId] = String(freeText[index] || '').trim() || picked[index] || '';
  }
  const answers = buildClarificationAnswers(questions.value, selections);
  const requestId = normalized.value.requestId;
  emit('answer', {
    requestId,
    answers,
    response: buildClarificationResponse(requestId, answers, normalized.value.request),
  });
}
</script>

<style scoped>
.clarify-card {
  margin: 8px 0;
  padding: 12px 14px;
  border: 1px solid var(--el-border-color, #dcdfe6);
  border-radius: 10px;
  background: var(--el-fill-color-light, #f5f7fa);
}
.clarify-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}
.clarify-title {
  font-size: 13px;
  color: var(--el-text-color-secondary, #909399);
  flex: 1;
}
.clarify-dismiss {
  border: none;
  background: transparent;
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  color: var(--el-text-color-secondary, #909399);
}
.clarify-question {
  margin-bottom: 12px;
}
.clarify-q-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
  flex-wrap: wrap;
}
.clarify-q-text {
  font-size: 14px;
  font-weight: 600;
}
.clarify-q-desc,
.clarify-option-desc,
.clarify-option-preview {
  font-size: 12px;
  color: var(--el-text-color-secondary, #909399);
}
.clarify-q-desc {
  margin: 0 0 6px;
}
.clarify-multi-hint {
  font-size: 12px;
  color: var(--el-text-color-secondary, #909399);
}
.clarify-options {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.clarify-option {
  text-align: left;
  border: 1px solid var(--el-border-color, #dcdfe6);
  border-radius: 8px;
  padding: 8px 10px;
  background: var(--el-bg-color, #fff);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.clarify-option:hover,
.clarify-option.recommended {
  border-color: var(--el-color-primary, #409eff);
}
.clarify-option.selected {
  border-color: var(--el-color-primary, #409eff);
  background: var(--el-color-primary-light-9, #ecf5ff);
}
.clarify-option-label {
  display: block;
  font-size: 14px;
  font-weight: 600;
}
.clarify-recommended {
  margin-left: 6px;
  font-size: 11px;
  font-weight: 400;
  color: var(--el-color-primary, #409eff);
}
.clarify-option-desc,
.clarify-option-preview {
  display: block;
  margin-top: 2px;
}
.clarify-other {
  border-style: dashed;
}
.clarify-free-input {
  margin-top: 8px;
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--el-border-color, #dcdfe6);
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 13px;
  background: var(--el-bg-color, #fff);
  color: var(--el-text-color-primary, #303133);
}
.clarify-free-input:focus {
  border-color: var(--el-color-primary, #409eff);
}
.clarify-free-input:focus-visible {
  box-shadow: 0 0 0 3px var(--khy-primary-soft);
}
.clarify-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.clarify-hint {
  font-size: 12px;
  color: var(--el-text-color-secondary, #909399);
}
</style>
