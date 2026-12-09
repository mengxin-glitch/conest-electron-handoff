<script setup lang="ts">
import {motion, useMotionValue, useSpring, useTransform} from 'motion-v';

const props = withDefaults(
  defineProps<{
    strength?: number;
    disabled?: boolean;
    variant?: 'glass' | 'primary' | 'soft' | 'danger' | 'quiet';
    size?: 'sm' | 'md' | 'icon';
    active?: boolean;
    title?: string;
    ariaLabel?: string;
  }>(),
  {
    strength: 0.22,
    disabled: false,
    variant: 'glass',
    size: 'md',
    active: false,
    title: undefined,
    ariaLabel: undefined,
  }
);

const emit = defineEmits<{
  (e: 'click', event: MouseEvent): void;
}>();

const rawX = useMotionValue(0);
const rawY = useMotionValue(0);
const spring = {stiffness: 240, damping: 18, mass: 0.2};
const x = useSpring(rawX, spring);
const y = useSpring(rawY, spring);
const innerX = useTransform(() => x.get() * 0.32);
const innerY = useTransform(() => y.get() * 0.32);

function onPointerMove(event: PointerEvent) {
  if (props.disabled) return;
  const el = event.currentTarget as HTMLElement | null;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const dx = event.clientX - (rect.left + rect.width / 2);
  const dy = event.clientY - (rect.top + rect.height / 2);
  rawX.set(Math.max(-6, Math.min(6, dx * props.strength)));
  rawY.set(Math.max(-5, Math.min(5, dy * props.strength)));
  el.style.setProperty('--gx', `${event.clientX - rect.left}px`);
  el.style.setProperty('--gy', `${event.clientY - rect.top}px`);
}

function onPointerLeave() {
  rawX.set(0);
  rawY.set(0);
}
</script>

<template>
  <motion.button
    type="button"
    class="mag-btn glass-specular"
    :class="[
      variant === 'primary' ? 'btn-primary' : '',
      variant === 'soft' ? 'btn-soft' : '',
      variant === 'danger' ? 'btn-danger' : '',
      variant === 'quiet' ? 'btn-quiet' : '',
      size === 'sm' ? 'btn-sm' : '',
      size === 'icon' ? 'btn-icon' : '',
      {isActive: active},
    ]"
    :disabled="disabled"
    :title="title"
    :aria-label="ariaLabel"
    :style="{x, y}"
    :while-press="disabled ? undefined : {scale: 0.94}"
    @pointermove="onPointerMove"
    @pointerleave="onPointerLeave"
    @click="emit('click', $event)"
  >
    <motion.span class="mag-inner" :style="{x: innerX, y: innerY}">
      <slot />
    </motion.span>
  </motion.button>
</template>

<style scoped>
.mag-btn {
  position: relative;
  will-change: transform;
}

.mag-btn.isActive {
  background: var(--accent-primary-soft);
  border-color: var(--accent-primary-border);
  color: var(--accent-primary);
}

.mag-inner {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
</style>
