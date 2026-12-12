<template>
  <div class="approval-card" role="form" aria-label="工具执行审批">
    <div class="approval-header">
      <el-tag :type="riskTag" size="small">{{ riskLabel }}</el-tag>
      <el-tag v-if="request.stage && request.stage !== 'enforce'" type="info" size="small">协作预览</el-tag>
      <span class="approval-title">{{ title }}</span>
      <span v-if="expiryLabel" class="approval-expiry" :class="{ urgent: secondsLeft <= 30 }">
        {{ expiryLabel }}
      </span>
    </div>
    <p class="approval-summary">{{ summary }}</p>

    <div v-if="items.length" class="approval-items">
      <div v-for="item in items" :key="item.itemId" class="approval-item">
        <label v-if="batch" class="approval-item-check">
          <input v-model="checkedItems" type="checkbox" :value="item.itemId" :aria-label="`允许 ${item.toolName} ${item.resource}`" />
          <span>{{ item.toolName }}</span>
        </label>
        <span v-else class="approval-item-tool">{{ item.toolName }}</span>
        <span class="approval-item-target" :title="item.resource">{{ item.resource }}</span>
        <el-tag size="small" :type="itemRiskTag(item.risk)" effect="plain">{{ item.risk }}</el-tag>
      </div>
    </div>

    <details class="approval-details">
      <summary>查看参数与依据</summary>
      <pre class="approval-json">{{ detailsText }}</pre>
      <pre v-if="diffPreviewText" class="approval-json">{{ diffPreviewText }}</pre>
    </details>

    <div v-if="selectedAction?.decision === 'allow' && request.requireTyped" class="approval-typed">
      <label :for="typedId">此操作需要输入 {{ typedConfirmation }} 确认</label>
      <input
        :id="typedId"
        v-model="typed"
        class="approval-typed-input"
        type="text"
        autocomplete="off"
        aria-label="高风险操作确认串"
        :placeholder="typedConfirmation"
        @keyup.enter="submit"
      />
    </div>

    <div class="approval-actions">
      <el-button
        v-for="action in actions"
        :key="action.id"
        :type="action.decision === 'deny' ? 'danger' : (action.recommended ? 'primary' : 'default')"
        size="small"
        :disabled="localSubmitting || submitting || expired || (batch && action.decision === 'allow' && !checkedItems.length)"
        @click="chooseAndSubmit(action)"
      >
        {{ action.label }}<span v-if="action.scope !== 'once'" class="approval-scope"> · {{ scopeLabel(action.scope) }}</span>
      </el-button>
    </div>
    <p v-if="request.requireTyped" class="approval-hint">高风险操作不会记住授权；每次都需要明确确认。</p>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  buildApprovalResponse,
  buildBatchItemDecisions,
  formatToolParams,
  maskSecretsForDisplay,
  normalizeControlRequestPayload,
} from '../views/aiChatEventUtils.js';

const props = defineProps({
  payload: { type: Object, default: null },
  submitting: { type: Boolean, default: false },
});
const emit = defineEmits(['submit', 'expired']);

const normalized = computed(() => normalizeControlRequestPayload(props.payload));
const request = computed(() => {
  const source = normalized.value.request || {};
  const input = source.input && typeof source.input === 'object' ? source.input : {};
  const fallbackActions = [
    { id: 'allow-once', label: '允许本次', decision: 'allow', scope: 'once', recommended: true },
    { id: 'deny', label: '拒绝', decision: 'deny', scope: 'once', dangerous: true },
  ];
  return {
    ...source,
    requestId: normalized.value.requestId,
    subject: source.subject || { tool: source.tool_name || input.tool_name || 'tool', target: input.target || input.command || '受控操作', risk: input.risk || 'unknown' },
    presentation: source.presentation || { title: input.title || '确认执行操作', summary: input.summary || input.reason || input.command || '请确认本次操作' },
    actions: Array.isArray(source.actions) && source.actions.length ? source.actions : (input.actions || fallbackActions),
    items: Array.isArray(source.items) && source.items.length ? source.items : (input.items || []),
    requireTyped: source.requireTyped === true || input.requireTyped === true,
    typedConfirmation: source.typedConfirmation || input.typedConfirmation || 'YES',
    expiresAt: normalized.value.expiresAt,
  };
});
const actions = computed(() => request.value.actions);
const items = computed(() => request.value.items);
const batch = computed(() => String(request.value.kind || '') === 'batch' || items.value.length > 1);
const title = computed(() => String(request.value.presentation?.title || '确认执行操作'));
const summary = computed(() => String(request.value.presentation?.summary || '请确认本次操作'));
const riskLabel = computed(() => String(request.value.subject?.risk || 'unknown'));
const riskTag = computed(() => riskLabel.value === 'critical' || riskLabel.value === 'high' ? 'danger' : (riskLabel.value === 'safe' ? 'success' : 'warning'));
const typedConfirmation = computed(() => String(request.value.typedConfirmation || 'YES'));
const typedId = computed(() => `approval-typed-${normalized.value.requestId || 'request'}`);
const selectedAction = ref(null);
const typed = ref('');
// 不能叫 submitting：与同名 prop 撞车，script setup 的绑定会遮蔽 props，
// 父组件传下来的加载态就再也进不了模板（按钮在外部提交中仍可再点）。
const localSubmitting = ref(false);
const expired = ref(false);
const secondsLeft = ref(0);
const checkedItems = ref([]);
let timer = null;

const expiryLabel = computed(() => {
  if (!request.value.expiresAt || expired.value) return expired.value ? '已过期' : '';
  return `${secondsLeft.value}s 后失效`;
});
const scopeLabel = (scope) => scope === 'always' ? '始终允许' : (scope === 'task' ? '本任务允许' : '仅本次');
const itemRiskTag = (risk) => risk === 'critical' || risk === 'high' ? 'danger' : (risk === 'safe' ? 'success' : 'warning');
const detailsText = computed(() => formatToolParams(maskSecretsForDisplay({
  subject: request.value.subject,
  details: request.value.presentation?.details,
  items: items.value,
}), { maxChars: 6000 }));
const diffPreviewText = computed(() => request.value.presentation?.diffPreview != null
  ? formatToolParams(maskSecretsForDisplay(request.value.presentation.diffPreview), { maxChars: 4000 })
  : '');

function reset() {
  selectedAction.value = actions.value.find((action) => action.recommended) || actions.value[0] || null;
  typed.value = '';
  expired.value = false;
  checkedItems.value = items.value.map((item) => item.itemId);
  tick();
}
watch(() => normalized.value.requestId, reset, { immediate: true });
watch(actions, reset);

function tick() {
  const raw = request.value.expiresAt;
  const expiry = typeof raw === 'number' ? raw : Date.parse(raw);
  if (!Number.isFinite(expiry)) {
    secondsLeft.value = 0;
    return;
  }
  secondsLeft.value = Math.max(0, Math.ceil((expiry - Date.now()) / 1000));
  if (secondsLeft.value === 0 && !expired.value) {
    expired.value = true;
    emit('expired', {
      requestId: normalized.value.requestId,
      response: buildApprovalResponse(request.value, 'deny', {}),
      expired: true,
    });
  }
}
onMounted(() => { timer = setInterval(tick, 1000); });
onBeforeUnmount(() => { if (timer) clearInterval(timer); });

function chooseAndSubmit(action) {
  selectedAction.value = action;
  if (action.decision === 'allow' && request.value.requireTyped && typed.value !== typedConfirmation.value) return;
  submit();
}
function submit() {
  if (localSubmitting.value || props.submitting || expired.value || !selectedAction.value) return;
  const action = selectedAction.value;
  if (action.decision === 'allow' && request.value.requireTyped && typed.value !== typedConfirmation.value) return;
  if (batch.value && action.decision === 'allow' && !checkedItems.value.length) return;
  const itemDecisions = batch.value && action.decision === 'allow'
    ? buildBatchItemDecisions(request.value, checkedItems.value)
    : undefined;
  const response = buildApprovalResponse(request.value, action.id, {
    typed: action.decision === 'allow' && request.value.requireTyped ? typed.value : undefined,
    itemDecisions,
  });
  if (!response) return;
  localSubmitting.value = true;
  emit('submit', { requestId: normalized.value.requestId, response });
}
watch(() => props.submitting, (value) => { if (!value) localSubmitting.value = false; });
</script>

<style scoped>
.approval-card {
  margin: 8px 0;
  padding: 12px 14px;
  border: 1px solid var(--el-border-color, #dcdfe6);
  border-left: 3px solid var(--el-color-warning, #e6a23c);
  border-radius: 10px;
  background: var(--el-fill-color-light, #f5f7fa);
}
.approval-header {
  display: flex;
  align-items: center;
  gap: 8px;
}
.approval-title {
  flex: 1;
  font-size: 14px;
  font-weight: 600;
}
.approval-expiry {
  font-size: 12px;
  color: var(--el-text-color-secondary, #909399);
}
.approval-expiry.urgent {
  color: var(--el-color-danger, #f56c6c);
}
.approval-summary {
  margin: 8px 0;
  font-size: 13px;
  color: var(--el-text-color-regular, #606266);
  overflow-wrap: anywhere;
}
.approval-items {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 8px 0;
}
.approval-item {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.approval-item-check {
  display: flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}
.approval-item-tool {
  font-weight: 600;
}
.approval-item-target {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-secondary, #909399);
}
.approval-details {
  margin: 8px 0;
  font-size: 12px;
}
.approval-details summary {
  cursor: pointer;
  color: var(--el-color-primary, #409eff);
}
.approval-json {
  max-height: 220px;
  overflow: auto;
  margin: 6px 0 0;
  padding: 8px;
  border-radius: 6px;
  background: var(--el-bg-color, #fff);
  color: var(--el-text-color-regular, #606266);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.approval-typed {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 0;
  font-size: 12px;
}
.approval-typed-input {
  width: 120px;
  padding: 5px 8px;
  border: 1px solid var(--el-border-color, #dcdfe6);
  border-radius: 6px;
  background: var(--el-bg-color, #fff);
  color: var(--el-text-color-primary, #303133);
}
.approval-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.approval-scope {
  font-size: 11px;
}
.approval-hint {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--el-text-color-secondary, #909399);
}
</style>
