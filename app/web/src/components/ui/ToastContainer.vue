<script setup lang="ts">
import {AnimatePresence, motion} from 'motion-v';
import {AlertCircle, CheckCircle2, Info, X} from 'lucide-vue-next';
import {useStudioStore} from '@/stores/studio';

const studio = useStudioStore();
</script>

<template>
  <div class="toast-stack" aria-live="polite">
    <AnimatePresence>
      <motion.div
        v-for="toast in studio.toasts"
        :key="toast.id"
        layout
        class="toast-card"
        :class="`tone-${toast.tone}`"
        role="status"
        :initial="{opacity: 0, y: 18, scale: 0.94}"
        :animate="{opacity: 1, y: 0, scale: 1}"
        :exit="{opacity: 0, x: 24, scale: 0.94}"
        :transition="{type: 'spring', stiffness: 440, damping: 30}"
        :while-hover="{scale: 1.015}"
        :while-press="{scale: 0.98}"
        @click="studio.dismissToast(toast.id)"
      >
        <CheckCircle2 v-if="toast.tone === 'success'" :size="16" class="toast-icon" />
        <AlertCircle v-else-if="toast.tone === 'error'" :size="16" class="toast-icon" />
        <Info v-else :size="16" class="toast-icon" />
        <span class="toast-text">{{ toast.message }}</span>
        <X :size="14" class="toast-close" aria-hidden="true" />
      </motion.div>
    </AnimatePresence>
  </div>
</template>

<style scoped>
.toast-stack {
  position: fixed;
  right: 22px;
  bottom: 22px;
  display: flex;
  flex-direction: column;
  gap: 9px;
  z-index: 120;
  max-width: 380px;
}

.toast-card {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 14px;
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  border: 1px solid var(--border-default);
  color: var(--ink-primary);
  box-shadow: var(--shadow-lg);
  font-size: 13px;
  line-height: 1.45;
  cursor: pointer;
}

.toast-icon {
  flex: none;
}

.tone-success {
  border-color: var(--status-ok-border);
}

.tone-success .toast-icon {
  color: var(--status-ok);
}

.tone-error {
  border-color: var(--status-danger-border);
}

.tone-error .toast-icon {
  color: var(--status-danger);
}

.tone-info .toast-icon {
  color: var(--accent-primary);
}

.toast-text {
  flex: 1;
}

.toast-close {
  color: var(--ink-muted);
  flex: none;
}
</style>
