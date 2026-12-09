<script setup lang="ts">
import {watch} from 'vue';
import {useRoute} from 'vue-router';
import CenterAgentStage from '@/components/spatial/CenterAgentStage.vue';
import LeftGlassWing from '@/components/spatial/LeftGlassWing.vue';
import RightGlassWing from '@/components/spatial/RightGlassWing.vue';
import type {RoleRecord} from '@/types/models';
import {useThemeStore} from '@/stores/theme';

const emit = defineEmits<{
  (e: 'create-role'): void;
  (e: 'edit-role', role: RoleRecord): void;
}>();

const route = useRoute();
const theme = useThemeStore();

/* Map any legacy or Electron deep-link route cleanly into the unified 3-column Spatial Sanctuary */
watch(
  () => route.path,
  path => {
    if (path === '/family') {
      theme.stageMode = 'living';
    } else if (path === '/home') {
      theme.stageMode = 'private';
    } else if (path === '/chat') {
      theme.stageMode = 'private';
    } else if (path === '/groups') {
      theme.stageMode = 'groups';
    } else if (path === '/bili') {
      theme.stageMode = 'private';
      theme.activeModule = 'bili';
    } else if (path === '/study') {
      theme.stageMode = 'private';
      theme.activeModule = 'study';
    } else if (path === '/story') {
      theme.stageMode = 'private';
      theme.activeModule = 'story';
    } else if (path === '/memory') {
      theme.openRightTab('memory');
    } else if (path === '/roles') {
      theme.openRightTab('ecosystem');
    } else if (path === '/settings') {
      theme.openRightTab('studio', 'models');
    } else if (path === '/contacts') {
      theme.openRightTab('studio', 'contacts');
    } else if (path === '/accounts') {
      theme.openRightTab('studio', 'accounts');
    } else if (path === '/runtime') {
      theme.openRightTab('studio', 'runtime');
    }
  },
  {immediate: true}
);
</script>

<template>
  <main class="spatial-shell">
    <LeftGlassWing @create-role="emit('create-role')" @edit-role="emit('edit-role', $event)" />
    <CenterAgentStage @create-role="emit('create-role')" />
    <RightGlassWing @edit-role="emit('edit-role', $event)" />
  </main>
</template>

<style scoped>
.spatial-shell {
  position: relative;
  z-index: 1;
  width: 100%;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: stretch;
  gap: 12px;
  padding: 12px;
  overflow: hidden;
}

@media (max-width: 1100px) {
  .spatial-shell {
    --left-wing-width: 190px;
    --right-wing-width: 288px;
    gap: 10px;
  }
}

@media (max-width: 760px) {
  .spatial-shell {
    padding: 8px;
    gap: 8px;
  }
}
</style>
