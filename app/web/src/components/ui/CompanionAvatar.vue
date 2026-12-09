<script setup lang="ts">
import {computed} from 'vue';

const props = withDefaults(
  defineProps<{
    name: string;
    seed?: string;
    size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
    status?: 'none' | 'ready' | 'busy' | 'warn';
  }>(),
  {
    seed: '',
    size: 'md',
    status: 'none',
  }
);

/* Curated earthy ceramic & mineral pigments — zero neon purple/pink gradients */
const PALETTES = [
  'linear-gradient(165deg, #c86041 0%, #9f4024 100%)', // Kiln Terracotta
  'linear-gradient(165deg, #3c5466 0%, #273947 100%)', // Prussian Slate
  'linear-gradient(165deg, #3f755f 0%, #2c5746 100%)', // Celadon Moss
  'linear-gradient(165deg, #b88035 0%, #8e5f21 100%)', // Antique Ochre
  'linear-gradient(165deg, #74513f 0%, #523729 100%)', // Warm Espresso Umber
  'linear-gradient(165deg, #4b4741 0%, #302d29 100%)', // Sumi Graphite
];

const background = computed(() => {
  const key = props.seed || props.name || 'conest';
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return PALETTES[hash % PALETTES.length];
});

const glyph = computed(() => {
  const trimmed = (props.name || '?').trim();
  return [...trimmed][0] ?? '?';
});
</script>

<template>
  <span class="avatar-wrap" :class="[`sz-${size}`]" :title="name">
    <span class="avatar-disc" :style="{background}" aria-hidden="true">{{ glyph }}</span>
    <span v-if="status !== 'none'" class="avatar-dot" :class="`dot-${status}`" aria-hidden="true" />
  </span>
</template>

<style scoped>
.avatar-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.avatar-disc {
  width: 100%;
  height: 100%;
  border-radius: 28%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #faf8f4;
  font-family: var(--font-display);
  font-weight: 700;
  letter-spacing: 0.01em;
  box-shadow:
    inset 0 1px 0.5px rgba(255, 250, 240, 0.28),
    inset 0 -1px 1px rgba(0, 0, 0, 0.16),
    0 1px 4px rgba(26, 25, 23, 0.14);
}

.sz-xs {
  width: 24px;
  height: 24px;
  font-size: 11px;
}

.sz-sm {
  width: 32px;
  height: 32px;
  font-size: 13.5px;
}

.sz-md {
  width: 40px;
  height: 40px;
  font-size: 16.5px;
}

.sz-lg {
  width: 48px;
  height: 48px;
  font-size: 20px;
}

.sz-xl {
  width: 58px;
  height: 58px;
  font-size: 24px;
}

.avatar-dot {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 9.5px;
  height: 9.5px;
  border-radius: 50%;
  border: 2px solid var(--bg-surface);
}

.dot-ready {
  background: var(--status-ok);
}

.dot-warn {
  background: var(--status-warn);
}

.dot-busy {
  background: var(--accent-primary);
  animation: pulse-ring 1.6s ease-out infinite;
}
</style>
