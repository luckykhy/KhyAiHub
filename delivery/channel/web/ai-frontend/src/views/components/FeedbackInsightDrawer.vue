<template>
  <el-drawer v-model="visible" append-to-body direction="rtl" size="420px" title="反馈概览">
    <div class="fb-insight">
      <LoadErrorBanner :message="error">
        <template #action>
          <el-button size="small" @click="$emit('refresh')">重试</el-button>
        </template>
      </LoadErrorBanner>

      <div v-loading="loading" class="fb-insight-body">
        <section class="fb-block">
          <h4 class="fb-block-title">我的点评</h4>
          <div class="fb-stat-grid">
            <div class="fb-stat">
              <div class="fb-stat-value">{{ totals.up }}</div>
              <div class="fb-stat-label">有用</div>
            </div>
            <div class="fb-stat">
              <div class="fb-stat-value">{{ totals.down }}</div>
              <div class="fb-stat-label">没用</div>
            </div>
            <div class="fb-stat">
              <div class="fb-stat-value">{{ approvalText }}</div>
              <div class="fb-stat-label">好评率</div>
            </div>
          </div>
          <p v-if="!totals.total" class="fb-empty-hint">
            还没有点评。回复下方点「有用 / 没用」，系统会据此调整回答方式。
          </p>
        </section>

        <section v-if="models.length" class="fb-block">
          <h4 class="fb-block-title">按模型</h4>
          <el-table :data="models" size="small" stripe>
            <el-table-column label="模型" min-width="150" show-overflow-tooltip>
              <template #default="{ row }">{{ row.key }}</template>
            </el-table-column>
            <el-table-column label="有用" width="60">
              <template #default="{ row }">{{ row.up }}</template>
            </el-table-column>
            <el-table-column label="没用" width="60">
              <template #default="{ row }">{{ row.down }}</template>
            </el-table-column>
            <el-table-column label="好评率" width="80">
              <template #default="{ row }">{{ percent(row.approvalRate) }}</template>
            </el-table-column>
          </el-table>
        </section>

        <section class="fb-block">
          <h4 class="fb-block-title">
            系统学到的回答偏好
            <el-tag v-if="!learned.enabled" size="small" type="info">未启用</el-tag>
          </h4>
          <ul v-if="learned.rules.length" class="fb-rule-list">
            <li v-for="rule in learned.rules" :key="rule.code" class="fb-rule">
              <span class="fb-rule-text">{{ rule.text }}</span>
              <span class="fb-rule-meta">{{ rule.label }} · {{ rule.count }} 次</span>
            </li>
          </ul>
          <p v-else class="fb-empty-hint">
            同类负反馈累计到 {{ learned.minCount }} 次，才会归纳成一条偏好。当前还没有达到阈值的条目。
          </p>
          <div v-if="learned.rules.length" class="fb-rule-ops">
            <el-button :loading="resetting" size="small" @click="$emit('reset')">
              清空并重新学习
            </el-button>
            <span class="fb-rule-ops-note">
              清空后只统计此后的点评；已发生的点评不会被删除。
            </span>
          </div>
          <p class="fb-provenance">
            统计窗口 {{ learned.windowDays }} 天 · 上次归纳 {{ learned.generatedAt || '（尚未归纳）' }}
          </p>
        </section>

        <section v-if="mine.length" class="fb-block">
          <h4 class="fb-block-title">最近点评</h4>
          <ul class="fb-recent-list">
            <li v-for="item in mine" :key="item.messageId" class="fb-recent">
              <el-tag :type="item.rating === 'up' ? 'success' : 'danger'" size="small">
                {{ item.rating === 'up' ? '有用' : '没用' }}
              </el-tag>
              <span class="fb-recent-model">{{ item.model || '（未记录模型）' }}</span>
              <span class="fb-recent-reasons">{{ reasonLabels(item.reasons) }}</span>
            </li>
          </ul>
        </section>
      </div>
    </div>
  </el-drawer>
</template>

<script setup>
// 用户侧反馈概览：自己点过什么、系统因此学到了什么、怎么清空。
// 「学到的偏好」必须对用户可见 —— 一个会自动改写提示词的系统，如果用户看不到
// 它学到了什么、也清不掉，那就是不可审计的。这也是仓库 RUNTIME-002（状态透明）的要求。
import { computed } from 'vue';
import LoadErrorBanner from '@/components/LoadErrorBanner.vue';
import { FEEDBACK_REASONS } from '@/api/messageFeedback';

const visible = defineModel({ type: Boolean, default: false });

const props = defineProps({
  stats: { type: Object, default: null },
  loading: { type: Boolean, default: false },
  error: { type: String, default: '' },
  resetting: { type: Boolean, default: false },
});

defineEmits(['refresh', 'reset']);

const totals = computed(() => {
  const raw = props.stats?.totals || {};
  return {
    up: raw.up || 0,
    down: raw.down || 0,
    total: raw.total || 0,
    approvalRate: raw.approvalRate ?? null,
  };
});

const models = computed(() => (Array.isArray(props.stats?.models) ? props.stats.models : []));
const mine = computed(() => (Array.isArray(props.stats?.mine) ? props.stats.mine : []));
const learned = computed(() => ({
  enabled: props.stats?.learned?.enabled !== false,
  rules: Array.isArray(props.stats?.learned?.rules) ? props.stats.learned.rules : [],
  minCount: props.stats?.learned?.minCount ?? 3,
  windowDays: props.stats?.learned?.windowDays ?? 90,
  generatedAt: props.stats?.learned?.generatedAt || '',
}));

const approvalText = computed(() => percent(totals.value.approvalRate));

function percent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  return `${Math.round(num * 100)}%`;
}

const LABEL_BY_CODE = new Map(FEEDBACK_REASONS.map((item) => [item.code, item.label]));
function reasonLabels(codes) {
  const list = Array.isArray(codes) ? codes : [];
  return list.map((code) => LABEL_BY_CODE.get(code) || code).join('、') || '未选原因';
}
</script>

<style scoped>
.fb-insight-body {
  min-height: 120px;
}

.fb-block {
  margin-bottom: 22px;
}

.fb-block-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 10px;
  font-size: 14px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.fb-stat-grid {
  display: flex;
  gap: 10px;
}

.fb-stat {
  flex: 1;
  padding: 10px 8px;
  border-radius: var(--el-border-radius-base);
  background: var(--el-fill-color-light);
  text-align: center;
}

.fb-stat-value {
  font-size: 18px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.fb-stat-label {
  margin-top: 2px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.fb-empty-hint,
.fb-provenance {
  margin: 10px 0 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.fb-rule-list,
.fb-recent-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.fb-rule {
  padding: 8px 10px;
  margin-bottom: 8px;
  border-left: 3px solid var(--el-color-primary-light-5);
  border-radius: var(--el-border-radius-base);
  background: var(--el-fill-color-lighter);
}

.fb-rule-text {
  display: block;
  font-size: 13px;
  line-height: 1.6;
  color: var(--el-text-color-regular);
}

.fb-rule-meta {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.fb-rule-ops {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  flex-wrap: wrap;
}

.fb-rule-ops-note {
  flex: 1;
  min-width: 140px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.fb-recent {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
  font-size: 12px;
}

.fb-recent-model {
  color: var(--el-text-color-regular);
  max-width: 130px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fb-recent-reasons {
  color: var(--el-text-color-secondary);
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
