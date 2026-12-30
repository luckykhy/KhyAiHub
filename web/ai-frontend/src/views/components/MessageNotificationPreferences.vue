<script setup>
import { reactive, watch } from 'vue';
const props = defineProps({ preferences: { type: Array, default: () => [] } });
const emit = defineEmits(['save']);
const form = reactive({ scopeType: 'global', scopeId: '*', channelMask: 255, enabled: true, minimumLevel: 'info' });

watch(() => props.preferences, (items) => {
  const global = items.find((item) => item.scope_type === 'global' && item.scope_id === '*');
  if (global) {
    form.enabled = Boolean(global.enabled);
    form.minimumLevel = global.minimum_level || 'info';
    form.channelMask = Number(global.channel_mask || 255);
  }
}, { immediate: true });

function save() { emit('save', { ...form }); }
</script>

<template>
  <form class="preference-form" @submit.prevent="save">
    <el-form label-width="120px">
      <el-form-item label="消息通知">
        <el-switch v-model="form.enabled" />
      </el-form-item>
      <el-form-item label="最低级别">
        <el-select v-model="form.minimumLevel">
          <el-option label="信息" value="info" />
          <el-option label="错误" value="error" />
        </el-select>
      </el-form-item>
      <el-form-item>
        <el-button type="primary" native-type="submit">保存偏好</el-button>
      </el-form-item>
    </el-form>
  </form>
</template>

<style scoped>
.preference-form { max-width: 520px; }
</style>
