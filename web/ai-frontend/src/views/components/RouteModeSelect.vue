<template>
  <div class="transport-selector">
    <el-select :model-value="routeMode" placeholder="路由档位" size="default" @update:model-value="onPick">
      <el-option v-for="m in ROUTE_MODE_OPTIONS" :key="m.value" :label="m.label" :value="m.value" />
    </el-select>
  </div>
</template>

<script setup>
// 路由档位下拉：白名单/恢复/持久化都在 ../aiRouteMode.js，本组件只做选择态
// 双向绑定。拆出子组件是 2026-11-28 棘轮裁决：AIChat.vue 的 lines 基线装不下
// 这段模板与逻辑（来由见 aiRouteMode.js 模块头）。
import { onMounted } from 'vue';
import { ROUTE_MODE_OPTIONS, parseStoredRouteMode, persistRouteMode, restoreRouteMode } from '../aiRouteMode';

const routeMode = defineModel({ type: String, default: '' });

// 挂载恢复：子组件先于父 onMounted，恢复早于任何用户交互（与 ctx 上限恢复同语义）。
onMounted(() => {
  routeMode.value = restoreRouteMode();
});

function onPick(v) {
  const mode = parseStoredRouteMode(v);
  routeMode.value = mode;
  persistRouteMode(mode);
}
</script>
