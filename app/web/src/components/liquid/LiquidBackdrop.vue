<script setup lang="ts">
import {onMounted, onUnmounted} from 'vue';
import {motion, useMotionValue, useSpring} from 'motion-v';
import {useThemeStore} from '@/stores/theme';

const theme = useThemeStore();

const rawX = useMotionValue(-300);
const rawY = useMotionValue(-300);
const glowX = useSpring(rawX, {stiffness: 90, damping: 24, mass: 0.6});
const glowY = useSpring(rawY, {stiffness: 90, damping: 24, mass: 0.6});

function onPointerMove(event: PointerEvent) {
  rawX.set(event.clientX - 240);
  rawY.set(event.clientY - 240);
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    rawX.set(window.innerWidth * 0.45 - 240);
    rawY.set(window.innerHeight * 0.35 - 240);
    window.addEventListener('pointermove', onPointerMove, {passive: true});
  }
});

onUnmounted(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('pointermove', onPointerMove);
  }
});
</script>

<template>
  <div class="ambient-stage" :class="`env-${theme.atmosphere}`" aria-hidden="true">
    <!-- Hidden SVG Optical Filter for subtle Liquid Glass edge refraction on floating pills -->
    <svg class="svg-defs" width="0" height="0" focusable="false">
      <defs>
        <filter id="liquid-glass-lens" x="-5%" y="-5%" width="110%" height="110%">
          <feTurbulence type="fractalNoise" baseFrequency="0.012" numOctaves="2" seed="7" result="noise" />
          <feDisplacementMap in="SourceGraphic" in2="noise" scale="5" xChannelSelector="R" yChannelSelector="G" />
        </filter>
      </defs>
    </svg>

    <!-- Drifting Organic Light Caustics (gives Liquid Glass living luminance to refract) -->
    <div class="orb orb-1" />
    <div class="orb orb-2" />
    <div class="orb orb-3" />

    <!-- 60fps Spring-Interpolated Cursor Illumination Pool -->
    <motion.div class="cursor-caustic" :style="{x: glowX, y: glowY}" />
  </div>
</template>

<style scoped>
.ambient-stage {
  position: fixed;
  inset: 0;
  z-index: 0;
  overflow: hidden;
  pointer-events: none;
  transition: background 0.55s ease;
}

.svg-defs {
  position: absolute;
  width: 0;
  height: 0;
  pointer-events: none;
}

/* 4 Curated Natural Non-Purple Atmospheres */
.env-sunlit {
  background: linear-gradient(140deg, #ddebf7 0%, #f5ece1 48%, #dceee7 100%);
}

.env-meadow {
  background: linear-gradient(145deg, #d3ece8 0%, #eaf0df 52%, #f4e6d2 100%);
}

.env-abyss {
  background: linear-gradient(145deg, #060e16 0%, #0b1c29 48%, #16181d 100%);
}

.env-hearth {
  background: linear-gradient(145deg, #120d0b 0%, #1c1410 48%, #0e161d 100%);
}

.orb {
  position: absolute;
  border-radius: 50%;
  filter: blur(78px);
  will-change: transform;
}

.orb-1 {
  width: 620px;
  height: 620px;
  top: -160px;
  left: -80px;
  animation: drift-a 24s ease-in-out infinite alternate;
}

.orb-2 {
  width: 560px;
  height: 560px;
  right: -120px;
  top: 12%;
  animation: drift-b 28s ease-in-out infinite alternate;
}

.orb-3 {
  width: 640px;
  height: 520px;
  left: 28%;
  bottom: -180px;
  animation: drift-c 22s ease-in-out infinite alternate;
}

/* Sunlit Morning Coastal Caustics */
.env-sunlit .orb-1 {
  background: radial-gradient(circle, rgba(124, 192, 245, 0.55), transparent 68%);
}
.env-sunlit .orb-2 {
  background: radial-gradient(circle, rgba(246, 189, 134, 0.52), transparent 68%);
}
.env-sunlit .orb-3 {
  background: radial-gradient(circle, rgba(122, 212, 184, 0.45), transparent 68%);
}

/* Alpine Meadow Breeze */
.env-meadow .orb-1 {
  background: radial-gradient(circle, rgba(96, 196, 174, 0.5), transparent 68%);
}
.env-meadow .orb-2 {
  background: radial-gradient(circle, rgba(235, 196, 126, 0.48), transparent 68%);
}
.env-meadow .orb-3 {
  background: radial-gradient(circle, rgba(140, 206, 224, 0.45), transparent 68%);
}

/* Deep Ocean Abyss */
.env-abyss .orb-1 {
  background: radial-gradient(circle, rgba(38, 148, 196, 0.34), transparent 68%);
}
.env-abyss .orb-2 {
  background: radial-gradient(circle, rgba(214, 134, 68, 0.24), transparent 68%);
}
.env-abyss .orb-3 {
  background: radial-gradient(circle, rgba(44, 166, 142, 0.28), transparent 68%);
}

/* Warm Cedar Hearth */
.env-hearth .orb-1 {
  background: radial-gradient(circle, rgba(216, 114, 58, 0.32), transparent 68%);
}
.env-hearth .orb-2 {
  background: radial-gradient(circle, rgba(78, 132, 166, 0.26), transparent 68%);
}
.env-hearth .orb-3 {
  background: radial-gradient(circle, rgba(196, 142, 68, 0.24), transparent 68%);
}

.cursor-caustic {
  position: absolute;
  top: 0;
  left: 0;
  width: 480px;
  height: 480px;
  border-radius: 50%;
  filter: blur(64px);
  will-change: transform;
}

.env-sunlit .cursor-caustic,
.env-meadow .cursor-caustic {
  background: radial-gradient(circle, rgba(255, 255, 255, 0.58) 0%, rgba(140, 205, 255, 0.16) 45%, transparent 72%);
}

.env-abyss .cursor-caustic {
  background: radial-gradient(circle, rgba(78, 186, 240, 0.18) 0%, rgba(230, 152, 84, 0.08) 46%, transparent 72%);
}

.env-hearth .cursor-caustic {
  background: radial-gradient(circle, rgba(238, 146, 82, 0.2) 0%, rgba(102, 158, 192, 0.08) 46%, transparent 72%);
}

@keyframes drift-a {
  0% {
    transform: translate3d(0, 0, 0) scale(1);
  }
  100% {
    transform: translate3d(90px, 65px, 0) scale(1.12);
  }
}

@keyframes drift-b {
  0% {
    transform: translate3d(0, 0, 0) scale(1.04);
  }
  100% {
    transform: translate3d(-85px, 80px, 0) scale(0.95);
  }
}

@keyframes drift-c {
  0% {
    transform: translate3d(0, 0, 0) scale(1);
  }
  100% {
    transform: translate3d(70px, -60px, 0) scale(1.1);
  }
}
</style>
