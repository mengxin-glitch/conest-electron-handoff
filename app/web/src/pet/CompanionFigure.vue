<script setup lang="ts">
import whaleImage from '../../../ui/integration-pet-art/blue-whale-pet.png';

defineProps<{
  memberKey: string;
  whale?: boolean;
}>();
</script>

<template>
  <img v-if="memberKey === 'fish' && whale" class="figure" :src="whaleImage" alt="" />
  <svg v-else-if="memberKey === 'fish'" class="figure" viewBox="0 0 64 64" fill="none" aria-hidden="true">
    <ellipse cx="32" cy="36" rx="22" ry="15" fill="#4f829c" />
    <ellipse cx="30" cy="41" rx="15" ry="8" fill="#dcebf2" />
    <path d="M51 35 C58 29, 61 24, 59 21 C54 25, 52 29, 49 32 Z" fill="#4f829c" />
    <path d="M51 37 C57 42, 60 46, 58 49 C53 46, 51 42, 49 39 Z" fill="#3e6d85" />
    <circle cx="22" cy="33" r="2.6" fill="#1d2f3a" />
    <circle cx="21.3" cy="32.3" r="0.9" fill="#ffffff" />
    <path d="M18 39 Q23 42 28 39" stroke="#2d5366" stroke-width="1.8" stroke-linecap="round" />
    <path
      d="M31 19 C31 15, 28 13, 25 14 M33 19 C33 14, 37 13, 40 15"
      stroke="#85bfd6"
      stroke-width="2"
      stroke-linecap="round"
    />
  </svg>

  <svg v-else-if="memberKey === 'dragon'" class="figure" viewBox="0 0 64 64" fill="none" aria-hidden="true">
    <circle cx="32" cy="35" r="19" fill="#5e8c68" />
    <ellipse cx="32" cy="41" rx="12" ry="9" fill="#e6eed9" />
    <path d="M20 21 L16 11 L26 17 Z" fill="#d9a65b" />
    <path d="M44 21 L48 11 L38 17 Z" fill="#d9a65b" />
    <circle cx="25" cy="32" r="2.6" fill="#1e3124" />
    <circle cx="39" cy="32" r="2.6" fill="#1e3124" />
    <circle cx="24.2" cy="31.2" r="0.9" fill="#ffffff" />
    <circle cx="38.2" cy="31.2" r="0.9" fill="#ffffff" />
    <path d="M27 39 Q32 43 37 39" stroke="#2c4f37" stroke-width="1.8" stroke-linecap="round" />
  </svg>

  <svg v-else-if="memberKey === 'mom'" class="figure" viewBox="0 0 64 64" fill="none" aria-hidden="true">
    <circle cx="32" cy="34" r="19" fill="#e5c8a8" />
    <path d="M13 31 C14 16, 50 16, 51 31 C45 24, 19 24, 13 31 Z" fill="#5c4638" />
    <circle cx="48" cy="21" r="6" fill="#5c4638" />
    <circle cx="25" cy="34" r="2.3" fill="#2f241d" />
    <circle cx="39" cy="34" r="2.3" fill="#2f241d" />
    <path d="M27 41 Q32 45 37 41" stroke="#8f5c47" stroke-width="1.8" stroke-linecap="round" />
    <circle cx="20" cy="38" r="2.6" fill="#e4a497" opacity="0.55" />
    <circle cx="44" cy="38" r="2.6" fill="#e4a497" opacity="0.55" />
  </svg>

  <svg v-else class="figure" viewBox="0 0 64 64" fill="none" aria-hidden="true">
    <circle cx="32" cy="34" r="19" fill="#3d6b5c" />
    <circle cx="25" cy="32" r="2.5" fill="#fffdf8" />
    <circle cx="39" cy="32" r="2.5" fill="#fffdf8" />
    <path d="M26 40 Q32 44 38 40" stroke="#fffdf8" stroke-width="2" stroke-linecap="round" />
  </svg>
</template>

<style scoped>
.figure {
  width: var(--companion-size, 44px);
  height: var(--companion-size, 44px);
  object-fit: contain;
  display: block;
  margin: 0 auto 4px;
}
</style>
