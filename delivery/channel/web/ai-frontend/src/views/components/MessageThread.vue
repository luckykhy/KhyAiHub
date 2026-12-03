<script setup>
import { ref } from 'vue';
const props = defineProps({
  messages: { type: Array, default: () => [] },
  sending: { type: Boolean, default: false },
});
const emit = defineEmits(['send']);
const draft = ref('');

function send() {
  const body = draft.value.trim();
  if (!body || props.sending) return;
  emit('send', body);
  draft.value = '';
}
</script>

<template>
  <div class="message-thread">
    <div class="thread-scroll">
      <div v-if="!messages.length" class="muted">暂无消息</div>
      <article v-for="message in messages" :key="message.message_id" class="message-item" :class="message.kind">
        <header>
          <strong>{{ message.sender_name || message.sender_id || 'Khy' }}</strong>
          <time>{{ new Date(message.created_at).toLocaleString() }}</time>
        </header>
        <pre>{{ message.body_text }}</pre>
      </article>
    </div>
    <form class="composer" @submit.prevent="send">
      <el-input v-model="draft" type="textarea" :rows="3" placeholder="输入消息…" @keydown.ctrl.enter.prevent="send" />
      <el-button type="primary" native-type="submit" :loading="sending">发送</el-button>
    </form>
  </div>
</template>

<style scoped>
.message-thread { display: flex; flex-direction: column; gap: 12px; min-height: 420px; }
.thread-scroll { flex: 1; max-height: 55vh; overflow: auto; display: flex; flex-direction: column; gap: 10px; padding-right: 6px; }
.message-item { padding: 10px 12px; border: 1px solid var(--el-border-color); border-radius: 8px; }
.message-item.error { border-color: var(--el-color-danger); }
.message-item header { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; color: var(--el-text-color-secondary); }
.message-item pre { margin: 8px 0 0; white-space: pre-wrap; word-break: break-word; font-family: inherit; }
.composer { display: flex; gap: 8px; align-items: flex-end; }
.composer :deep(.el-textarea) { flex: 1; }
.muted { color: var(--el-text-color-secondary); padding: 24px 0; text-align: center; }
</style>
