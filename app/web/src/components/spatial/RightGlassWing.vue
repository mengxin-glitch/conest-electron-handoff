<script setup lang="ts">
import {computed} from 'vue';
import {AnimatePresence, motion} from 'motion-v';
import {PanelRightClose} from 'lucide-vue-next';
import MagneticButton from '@/components/liquid/MagneticButton.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import RightEcosystemPanel from './RightEcosystemPanel.vue';
import RightMemoryPanel from './RightMemoryPanel.vue';
import RightStudioPanel from './RightStudioPanel.vue';
import type {RoleRecord} from '@/types/models';
import {useChatStore} from '@/stores/chat';
import {useThemeStore} from '@/stores/theme';

const emit = defineEmits<{
  (e: 'edit-role', role: RoleRecord): void;
}>();

const theme = useThemeStore();
const chat = useChatStore();

const tabOptions = computed(() => [
  {
    value: 'memory' as const,
    label: '记忆',
    count: chat.candidates.length ? chat.candidates.length : undefined,
  },
  {value: 'ecosystem' as const, label: '生态'},
  {value: 'studio' as const, label: '工作台'},
]);
</script>

<template>
  <div v-if="theme.rightWingOpen" class="right-wing-host">
    <!-- Tap-outside glass scrim on narrow viewports so overlay never traps the user -->
    <div class="narrow-scrim" aria-hidden="true" @click="theme.toggleRightWing()" />

    <motion.aside
      class="right-wing liquid-panel"
      :initial="{opacity: 0, x: 28, scale: 0.98}"
      :animate="{opacity: 1, x: 0, scale: 1}"
      :transition="{type: 'spring', stiffness: 420, damping: 32}"
    >
      <header class="wing-head">
        <SegmentedControl v-model="theme.rightTab" :options="tabOptions" />
        <MagneticButton
          variant="glass"
          size="icon"
          title="收起右边栏 (Ctrl + ])"
          aria-label="收起右边栏"
          @click="theme.toggleRightWing()"
        >
          <PanelRightClose :size="15" />
        </MagneticButton>
      </header>

      <div class="wing-scroll">
        <AnimatePresence mode="wait">
          <motion.div
            :key="theme.rightTab"
            :initial="{opacity: 0, y: 6}"
            :animate="{opacity: 1, y: 0}"
            :exit="{opacity: 0, y: -4}"
            :transition="{duration: 0.16}"
          >
            <RightMemoryPanel v-if="theme.rightTab === 'memory'" />
            <RightEcosystemPanel
              v-else-if="theme.rightTab === 'ecosystem'"
              @edit-role="emit('edit-role', $event)"
            />
            <RightStudioPanel v-else />
          </motion.div>
        </AnimatePresence>
      </div>
    </motion.aside>
  </div>
</template>

<style scoped>
.right-wing-host {
  display: flex;
  flex: 0 0 var(--right-wing-width, 326px);
  width: var(--right-wing-width, 326px);
  height: 100%;
}

.narrow-scrim {
  display: none;
}

.right-wing {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 13px 14px;
  overflow: hidden;
}

.wing-head,
.wing-scroll {
  position: relative;
  z-index: 1;
}

.wing-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.wing-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 2px;
}

@media (width < 860px) {
  .right-wing-host {
    position: fixed;
    inset: 0;
    width: auto;
    flex: none;
    z-index: 60;
    justify-content: flex-end;
    padding: 12px;
  }

  .narrow-scrim {
    display: block;
    position: fixed;
    inset: 0;
    background: var(--glass-backdrop);
    backdrop-filter: blur(4px);
    -webkit-backdrop-filter: blur(4px);
  }

  .right-wing {
    position: relative;
    z-index: 1;
    width: min(336px, calc(100vw - 24px));
    box-shadow: var(--glass-shadow-float);
  }
}
</style>
