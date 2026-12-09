<script setup lang="ts">
import {motion, useMotionValue, useSpring} from 'motion-v';

const props = withDefaults(
  defineProps<{
    maxTilt?: number;
    elevated?: boolean;
  }>(),
  {
    maxTilt: 2.6,
    elevated: false,
  }
);

const rawRx = useMotionValue(0);
const rawRy = useMotionValue(0);
const spring = {stiffness: 220, damping: 24, mass: 0.35};
const rotateX = useSpring(rawRx, spring);
const rotateY = useSpring(rawRy, spring);

function onPointerMove(event: PointerEvent) {
  const el = event.currentTarget as HTMLElement | null;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const px = (event.clientX - rect.left) / rect.width - 0.5;
  const py = (event.clientY - rect.top) / rect.height - 0.5;
  rawRx.set(-py * props.maxTilt * 2);
  rawRy.set(px * props.maxTilt * 2);
  el.style.setProperty('--gx', `${event.clientX - rect.left}px`);
  el.style.setProperty('--gy', `${event.clientY - rect.top}px`);
}

function onPointerLeave() {
  rawRx.set(0);
  rawRy.set(0);
}
</script>

<template>
  <motion.div
    class="tilt-card glass-specular"
    :class="{elevated}"
    :style="{rotateX, rotateY, transformPerspective: 920}"
    @pointermove="onPointerMove"
    @pointerleave="onPointerLeave"
  >
    <div class="tilt-content">
      <slot />
    </div>
  </motion.div>
</template>

<style scoped>
.tilt-card {
  position: relative;
  border-radius: var(--radius-lg);
  background: var(--glass-pane-strong);
  backdrop-filter: blur(26px) saturate(200%);
  -webkit-backdrop-filter: blur(26px) saturate(200%);
  border: 1px solid var(--glass-border);
  box-shadow: var(--glass-shadow);
  transform-style: preserve-3d;
  will-change: transform;
}

.tilt-card.elevated {
  box-shadow: var(--glass-shadow-float);
}

.tilt-content {
  position: relative;
  z-index: 1;
}
</style>
