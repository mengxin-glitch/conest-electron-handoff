<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import {vAutoAnimate} from '@formkit/auto-animate/vue';
import {Camera, ExternalLink, MessageSquarePlus, Play, Sparkles, Tv, X, XCircle} from 'lucide-vue-next';
import CompanionAvatar from '@/components/ui/CompanionAvatar.vue';
import LiquidTiltCard from '@/components/liquid/LiquidTiltCard.vue';
import MagneticButton from '@/components/liquid/MagneticButton.vue';
import {hasStudioBridge, invokeStudio} from '@/api/studio';
import {useStudioStore} from '@/stores/studio';
import {errorMessage, formatShortTime} from '@/utils/format';

interface FeedbackItem {
  taskId?: string;
  id?: string;
  title?: string;
  answer?: string;
  created?: number;
}

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'discuss', text: string): void;
}>();

const studio = useStudioStore();
const biliStatus = ref<Record<string, unknown> | null>(null);
const feedbacks = ref<FeedbackItem[]>([]);
const busy = ref('');

const demoScenes = [
  {
    id: 'rain-train',
    title: '【4K 实拍】镰仓雨夜海滨电车 · 窗边爵士钢琴',
    time: '04:18 / 12:40',
    gradient: 'linear-gradient(135deg, #102a3c 0%, #1d4d61 48%, #47372d 100%)',
    reaction: '雨点斜着打在电车玻璃上的反光好温柔，像把整面海景窗都搬进了共栖空间！',
  },
  {
    id: 'pour-over',
    title: '【手冲日常】阳光书桌与浅烘埃塞俄比亚手冲实录',
    time: '02:51 / 08:15',
    gradient: 'linear-gradient(135deg, #3c2a1e 0%, #7d5336 52%, #c98f55 100%)',
    reaction: '这一帧水流细细注下去冒出的热气好治愈，周末我们散步完也去河边买杯浅烘吧。',
  },
  {
    id: 'liquid-design',
    title: '【设计拆解】Apple Liquid Glass 光学折射与高光层次',
    time: '06:09 / 15:22',
    gradient: 'linear-gradient(135deg, #12324d 0%, #2b6c8e 52%, #7bb9d8 100%)',
    reaction: '原来真正的液态玻璃靠的是背后缓缓流动的光影和边缘高光，而不是厚重糊成一片的灰底！',
  },
];

const activeSceneIdx = ref(0);
const activeScene = computed(() => demoScenes[activeSceneIdx.value]);

const canWrite = computed(
  () =>
    (studio.hostConnected || studio.previewDemo) &&
    !studio.safeModeActive &&
    !studio.isArchive &&
    !studio.isIsolated
);

async function load() {
  const role = studio.selectedRole;
  if (!role || !hasStudioBridge()) {
    if (role && studio.previewDemo) {
      biliStatus.value = {open: true, mode: '互动共看沙箱'};
      if (!feedbacks.value.length) {
        feedbacks.value = [
          {
            id: 'bili-demo-1',
            title: demoScenes[0].title,
            answer: demoScenes[0].reaction,
            created: Date.now() - 4 * 60_000,
          },
        ];
      }
      return;
    }
    biliStatus.value = null;
    feedbacks.value = [];
    return;
  }
  try {
    biliStatus.value = await invokeStudio('bili.status', {roleId: role.id});
  } catch {
    biliStatus.value = null;
  }
  try {
    const res = (await invokeStudio('bili.feedback.list', {roleId: role.id})) as {items?: FeedbackItem[]};
    feedbacks.value = Array.isArray(res?.items) ? res.items : [];
  } catch {
    feedbacks.value = [];
  }
}

watch(
  () => [studio.selectedRole?.id, studio.previewDemo] as const,
  () => void load(),
  {immediate: true}
);

async function runBili(action: 'bili.open' | 'bili.close') {
  const role = studio.selectedRole;
  if (!role) return;
  if (!hasStudioBridge() && studio.previewDemo) {
    biliStatus.value = {open: action === 'bili.open', mode: '互动共看沙箱'};
    studio.pushToast(action === 'bili.open' ? '已展开主舞台 B 站共看影院' : '已收起 B 站画面', 'info');
    return;
  }
  busy.value = action;
  try {
    await invokeStudio(action, {roleId: role.id});
    studio.pushToast(action === 'bili.open' ? '已打开受控 B 站可视化窗口' : '已关闭 B 站窗口', 'success');
    await load();
  } catch (error) {
    studio.pushToast(errorMessage(error), 'error');
  } finally {
    busy.value = '';
  }
}

function captureDemoMoment() {
  const nextIdx = (activeSceneIdx.value + 1) % demoScenes.length;
  const scene = demoScenes[nextIdx];
  activeSceneIdx.value = nextIdx;
  feedbacks.value = [
    {
      id: `bili-cap-${Date.now()}`,
      title: scene.title,
      answer: scene.reaction,
      created: Date.now(),
    },
    ...feedbacks.value.slice(0, 4),
  ];
  studio.pushToast(`${studio.selectedRole?.name || '伙伴'} 看完新画面并冒出了一个想法`, 'success');
}

function cycleScene() {
  activeSceneIdx.value = (activeSceneIdx.value + 1) % demoScenes.length;
}
</script>

<template>
  <LiquidTiltCard :max-tilt="1.8" elevated class="bili-capsule">
    <div class="bili-inner">
      <header class="bili-head">
        <div class="row">
          <span class="bili-badge">
            <Tv :size="14" />
          </span>
          <div class="bili-title-group">
            <strong>B 站融合共看影院 · {{ studio.selectedRole?.name || '伙伴' }}</strong>
            <small class="faint">
              {{ studio.hostConnected ? '独立分区受控窗口 · 内置 sharp 截帧' : '互动共看沙箱 · 捕捉画面生成实时气泡感想' }}
            </small>
          </div>
          <span class="pill" :class="biliStatus?.open ? 'pill-ok' : ''">
            <span class="status-dot" :class="{pulse: Boolean(biliStatus?.open)}" />
            <span>{{ biliStatus?.open ? '共看中' : '未开启' }}</span>
          </span>
        </div>

        <div class="row">
          <MagneticButton
            v-if="canWrite && !biliStatus?.open"
            variant="primary"
            size="sm"
            :disabled="!!busy"
            @click="runBili('bili.open')"
          >
            <ExternalLink :size="12" />
            <span>打开 B 站窗口</span>
          </MagneticButton>
          <MagneticButton
            v-else-if="canWrite && studio.hostConnected"
            size="sm"
            :disabled="!!busy"
            @click="runBili('bili.close')"
          >
            <XCircle :size="12" />
            <span>关闭窗口</span>
          </MagneticButton>
          <button type="button" class="btn-quiet btn-icon" aria-label="收起 B 站共看" @click="emit('close')">
            <X :size="15" />
          </button>
        </div>
      </header>

      <div class="bili-stage-grid">
        <!-- Left: Cinema Frame / Controls -->
        <div class="cinema-viewport" :style="{background: activeScene.gradient}">
          <div class="cinema-overlay">
            <span class="pill cinema-tag">
              <Play :size="10" />
              <span>{{ activeScene.time }}</span>
            </span>
            <p class="cinema-title">{{ activeScene.title }}</p>
            <div class="row">
              <MagneticButton
                v-if="!studio.hostConnected"
                size="sm"
                class="cinema-btn"
                @click="captureDemoMoment"
              >
                <Camera :size="12" />
                <span>截帧给 {{ studio.selectedRole?.name || '伙伴' }} 看</span>
              </MagneticButton>
              <button
                v-if="!studio.hostConnected"
                type="button"
                class="btn-sm cinema-btn-ghost"
                @click="cycleScene"
              >
                换个片段
              </button>
              <MagneticButton
                v-if="studio.hostConnected"
                size="sm"
                class="cinema-btn"
                @click="runBili('bili.open')"
              >
                <ExternalLink :size="12" />
                <span>唤出独立 B 站窗口</span>
              </MagneticButton>
            </div>
          </div>
        </div>

        <!-- Right: Floating Visual Reaction Bubbles -->
        <div class="reaction-lane">
          <div class="row-between">
            <span class="reaction-heading">
              <Sparkles :size="12" />
              <span>实时画面感想气泡</span>
            </span>
            <small class="faint mono">{{ feedbacks.length }} 条</small>
          </div>

          <div v-auto-animate="{duration: 220}" class="reaction-list">
            <div v-if="!feedbacks.length" class="faint reaction-empty">
              在 B 站观看并触发截帧后，伙伴的感想气泡会直接浮现在这里。
            </div>
            <article
              v-for="(item, idx) in feedbacks.slice(0, 1)"
              :key="item.taskId || item.id || idx"
              class="reaction-bubble"
            >
              <div class="row-between">
                <span class="row-nowrap">
                  <CompanionAvatar
                    :name="studio.selectedRole?.name || '伙伴'"
                    :seed="studio.selectedRole?.id || 'bili'"
                    size="xs"
                  />
                  <strong class="react-author">{{ studio.selectedRole?.name || '伙伴' }}</strong>
                </span>
                <small class="faint mono">{{ formatShortTime(item.created) }}</small>
              </div>
              <p class="react-text">{{ item.answer || item.title }}</p>
              <button
                type="button"
                class="btn-quiet btn-sm pull-chat-btn"
                @click="emit('discuss', `刚刚 B 站画面里你提到：「${(item.answer || item.title || '').slice(0, 48)}」，顺着这个聊聊吧！`)"
              >
                <MessageSquarePlus :size="12" />
                <span>顺着这帧聊下去</span>
              </button>
            </article>
          </div>
        </div>
      </div>
    </div>
  </LiquidTiltCard>
</template>

<style scoped>
.bili-capsule {
  margin-bottom: 12px;
}

.bili-inner {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.bili-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.bili-badge {
  width: 30px;
  height: 30px;
  border-radius: 10px;
  background: var(--accent-warm-soft);
  color: var(--accent-warm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.bili-title-group {
  display: flex;
  flex-direction: column;
  line-height: 1.25;
}

.bili-title-group strong {
  font-size: 13.5px;
}

.bili-stage-grid {
  display: grid;
  grid-template-columns: minmax(220px, 1.05fr) minmax(240px, 1fr);
  gap: 12px;
}

.cinema-viewport {
  position: relative;
  min-height: 158px;
  border-radius: var(--radius-md);
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.24);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.35), 0 8px 20px rgba(0, 0, 0, 0.16);
}

.cinema-overlay {
  position: absolute;
  inset: 0;
  padding: 12px 14px;
  background: linear-gradient(180deg, rgba(6, 12, 20, 0.12) 0%, rgba(6, 12, 20, 0.72) 100%);
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  gap: 8px;
  color: #f4f8fc;
}

.cinema-tag {
  align-self: flex-start;
  background: rgba(255, 255, 255, 0.16);
  border-color: rgba(255, 255, 255, 0.28);
  color: #ffffff;
  backdrop-filter: blur(10px);
}

.cinema-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
}

.cinema-btn {
  background: rgba(255, 255, 255, 0.9);
  color: #101720;
  border-color: transparent;
}

.cinema-btn-ghost {
  background: rgba(255, 255, 255, 0.16);
  border-color: rgba(255, 255, 255, 0.28);
  color: #ffffff;
}

.reaction-lane {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.reaction-heading {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent-primary);
}

.reaction-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 165px;
  overflow-y: auto;
}

.reaction-empty {
  font-size: 12px;
  padding: 14px 6px;
}

.reaction-bubble {
  padding: 9px 11px;
  border-radius: 14px;
  background: var(--glass-pane-soft);
  border: 1px solid var(--glass-border);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.react-author {
  font-size: 12px;
}

.react-text {
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--ink-primary);
}

.pull-chat-btn {
  align-self: flex-start;
  min-height: 24px;
  padding: 0 8px;
  font-size: 11.5px;
  color: var(--accent-primary);
}

@media (max-width: 900px) {
  .bili-stage-grid {
    grid-template-columns: 1fr;
  }
}
</style>
