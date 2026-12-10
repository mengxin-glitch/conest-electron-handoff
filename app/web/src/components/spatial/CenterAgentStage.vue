<script setup lang="ts">
import {computed, nextTick, onMounted, onUnmounted, reactive, ref, watch} from 'vue';
import {AnimatePresence, motion} from 'motion-v';
import {vAutoAnimate} from '@formkit/auto-animate/vue';
import {
  ArrowUp,
  BookmarkPlus,
  Check,
  Copy,
  Feather,
  Fingerprint,
  FlaskConical,
  Globe,
  Heart,
  ImagePlus,
  Maximize2,
  Minimize2,
  PanelLeftOpen,
  PanelRight,
  Plus,
  Quote,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Tv,
  Volume2,
  X,
} from 'lucide-vue-next';
import CompanionAvatar from '@/components/ui/CompanionAvatar.vue';
import MagneticButton from '@/components/liquid/MagneticButton.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import ChatHistoryDialog from './ChatHistoryDialog.vue';
import CompanionLifePane from './CompanionLifePane.vue';
import FusedBiliModule from './FusedBiliModule.vue';
import FusedStudyStoryModule from './FusedStudyStoryModule.vue';
import LivingEcosystemCanvas from './LivingEcosystemCanvas.vue';
import TurnRecallEvidence from './TurnRecallEvidence.vue';
import {usePrivatePlayback} from './usePrivatePlayback';
import {useChatStore} from '@/stores/chat';
import {useMemoryStore} from '@/stores/memory';
import {useStudioStore} from '@/stores/studio';
import {useThemeStore, type StageMode} from '@/stores/theme';
import type {ChatMessage} from '@/types/models';
import {formatShortTime} from '@/utils/format';
import {describeHomeActivity} from '@/utils/homeActivity';

const emit = defineEmits<{
  (e: 'create-role'): void;
}>();

const studio = useStudioStore();
const chat = useChatStore();
const memory = useMemoryStore();
const theme = useThemeStore();

const streamEl = ref<HTMLElement | null>(null);
const composerEl = ref<HTMLTextAreaElement | null>(null);
const privateTitle = ref<HTMLElement | null>(null);
const copiedId = ref<string | null>(null);
const likedIds = ref<Record<string, boolean>>({});

const stageOptions = computed(() => {
  const opts: Array<{value: StageMode; label: string}> = [
    {value: 'private', label: '私聊主舞台'},
    {value: 'living', label: '家庭客厅'},
  ];
  if (studio.hasCapability('groups')) {
    opts.push({value: 'groups', label: '共同空间'});
  }
  if (studio.hasCapability('life-overview')) opts.push({value: 'today', label: '伙伴日常'});
  return opts;
});
const stageMode = computed<StageMode>({
  get: () => (stageOptions.value.some(option => option.value === theme.stageMode) ? theme.stageMode : 'private'),
  set: mode => {
    theme.stageMode = mode;
  },
});
const activeModule = computed(() => {
  const module = theme.activeModule;
  return stageMode.value !== 'today' && module && studio.hasCapability(module === 'study' ? 'web-study' : module)
    ? module
    : null;
});
const historyScope = computed(() =>
  stageMode.value === 'private' &&
  studio.hostConnected &&
  studio.snapshot.integration?.standalone &&
  !studio.isArchive &&
  !studio.isIsolated &&
  !studio.isOriginalTrial &&
  ['active', 'closed'].includes(chat.conversation?.state ?? '')
    ? chat.privateHistoryScope
    : null
);

const canWrite = computed(
  () =>
    (studio.hostConnected || studio.previewDemo) &&
    !studio.safeModeActive &&
    !studio.isArchive &&
    !studio.isIsolated &&
    !studio.externalBlocked &&
    !studio.snapshot.withdrawals?.blocked
);
const originalTrial = computed(() => !!studio.snapshot.integration?.originalTrial);
const chatPause = computed(() => {
  if (studio.isPaused) return '全家已暂停';
  const scopes = studio.snapshot.runtime?.pausedScopes ?? [];
  if (scopes.some(scope => scope.type === 'role' && scope.id === studio.selectedRole?.id)) return '这位伙伴已暂停';
  if (scopes.some(scope => scope.type === 'scene' && scope.id === chat.conversation?.scene_id)) return '本会话已暂停';
  return null;
});
const canCompose = computed(
  () =>
    canWrite.value &&
    (!originalTrial.value || !!chat.originalScope) &&
    (!studio.snapshot.integration?.review || chat.conversation?.state === 'active') &&
    !chatPause.value &&
    chat.conversation?.state !== 'closed' &&
    (studio.selectedRoom === 'desktop' || chat.conversation?.channel === 'desktop') &&
    !(studio.snapshot.offline?.profile && !studio.snapshot.offline.active)
);
const canSend = computed(() => canCompose.value && !chat.isBusy && (!!chat.draft.trim() || !!chat.attachments.length));
const voiceScope = computed(() => {
  const scope = chat.numberedScope;
  if (
    !studio.hasCapability('voice-playback') ||
    stageMode.value !== 'private' ||
    activeModule.value ||
    !canCompose.value ||
    !scope ||
    scope.room !== 'desktop'
  )
    return null;
  return {roleId: scope.roleId, conversationId: scope.conversationId};
});
const {
  playingId,
  stopping: stoppingVoice,
  toggle: toggleVoice,
  stop: stopVoice,
} = usePrivatePlayback(voiceScope, info => studio.pushToast(info, 'error'));

function canPlayMessage(message: ChatMessage) {
  return (
    voiceScope.value?.roleId === message.role_id &&
    message.room === 'desktop' &&
    message.speaker === 'assistant' &&
    message.recallState !== 'unavailable' &&
    message.source !== 'memory-proposal' &&
    message.source !== 'story-draft'
  );
}

const activeMemories = computed(() => chat.memories.filter(m => m.status === 'active' && m.usable));
const chatBubbles = computed(() => chat.messages.filter(message => message.source !== 'story-draft'));
const savedMessages = computed(
  () =>
    new Set(
      chat.memories.filter(item => item.status === 'active' && !item.withdrawalRecorded).map(item => item.source_id)
    )
);
const savingMessages = reactive(new Set<string>());
const canSaveMessage = computed(() => canWrite.value && (!originalTrial.value || !!chat.originalScope));

const starterPills = [
  {label: '聊聊窗外的光影与天气', action: 'send' as const, text: '聊聊今天窗外的光线和天气吧'},
  {label: '🎬 一起看会儿 B 站', action: 'bili' as const, text: ''},
  {label: '把周末计划记进记忆书架', action: 'send' as const, text: '帮我把这周日去河边散步的计划记进记忆书架'},
];
const availableStarters = computed(() =>
  starterPills.filter(item => item.action !== 'bili' || studio.hasCapability('bili'))
);

const companionPresence = computed<{label: string; badge: 'none' | 'ready' | 'busy' | 'warn'; detail?: string}>(() => {
  const role = studio.selectedRole;
  const {integration, offline} = studio.snapshot;
  if (!role) return {label: '', badge: 'none'};
  if (!canWrite.value || (offline?.profile && !offline.active)) return {label: '当前仅可查看', badge: 'warn'};
  if (chat.conversation?.state === 'closed') return {label: '会话已关闭', badge: 'warn'};
  if (chatPause.value) return {label: chatPause.value, badge: 'warn'};
  const running = studio.snapshot.busy.includes(`${role.id}|${studio.selectedRoom}`);
  if (running || chat.streamingText !== null) return {label: '正在接话', badge: 'busy'};
  if (chat.isBusy) return {label: '正在处理本轮', badge: 'busy'};
  if (studio.previewDemo) return {label: '可本地试聊', badge: 'ready'};
  if (integration?.review && chat.conversation?.state !== 'active') {
    return chat.loading ? {label: '正在打开会话', badge: 'none'} : {label: '会话暂不可用', badge: 'warn'};
  }
  const {homeAway, homeActivity} = integration ?? {};
  if (chat.privateHistoryScope?.room === 'desktop' && homeAway?.active?.roleId === role.id) {
    if (homeAway.clockIssue || homeAway.warning) return {label: '小屋日常暂不可核对', badge: 'warn'};
    if (homeAway.paused) return {label: '小屋日常已暂停', badge: 'warn'};
    if (homeActivity?.roleId === role.id) return {badge: 'ready', ...describeHomeActivity(homeActivity)};
    return {label: '小屋日常进行中', badge: 'ready'};
  }
  if (role.modelConfig?.status !== 'configured') return {label: '等待配置模型', badge: 'warn'};
  return {label: role.modelConfig.localDemo ? '可本地试聊' : '可以聊天', badge: 'ready'};
});

async function scrollToBottom() {
  await nextTick();
  if (streamEl.value) {
    streamEl.value.scrollTop = streamEl.value.scrollHeight;
  }
}

onMounted(() => {
  chat.bindTurnEvents();
});

onUnmounted(() => {
  chat.disposeTurnEvents();
});

watch(
  () => [studio.selectedRole?.id, studio.selectedRoom, studio.previewDemo] as const,
  ([roleId, room]) => {
    if (roleId) void chat.loadHistory(roleId, room);
  },
  {immediate: true}
);

watch(
  streamEl,
  el => {
    if (el) el.scrollTop = el.scrollHeight;
  },
  {flush: 'post'}
);

watch([() => chatBubbles.value.at(-1)?.id, () => chat.streamingText], () => {
  const el = streamEl.value;
  if (el && el.scrollHeight - el.clientHeight - el.scrollTop <= 48) void scrollToBottom();
});

watch(activeModule, () => {
  window.setTimeout(() => void scrollToBottom(), 260);
});

function onGlassMove(event: PointerEvent) {
  const el = event.currentTarget as HTMLElement | null;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  el.style.setProperty('--gx', `${event.clientX - rect.left}px`);
  el.style.setProperty('--gy', `${event.clientY - rect.top}px`);
}

function toggleLike(id: string) {
  likedIds.value = {...likedIds.value, [id]: !likedIds.value[id]};
}

async function copyBubble(id: string, content: string) {
  try {
    await navigator.clipboard?.writeText(content);
    copiedId.value = id;
    window.setTimeout(() => {
      if (copiedId.value === id) copiedId.value = null;
    }, 1500);
  } catch {
    studio.pushToast('未能写入剪贴板', 'error');
  }
}

function quoteBubble(message: ChatMessage) {
  const {id, content} = message;
  chat.quote = {id, text: content.slice(0, 72) + (content.length > 72 ? '…' : '')};
}

async function pinToMemory(message: ChatMessage) {
  if (!canSaveMessage.value || savedMessages.value.has(message.id) || savingMessages.has(message.id)) return;
  savingMessages.add(message.id);
  try {
    if (await memory.saveFromMessage(message)) await chat.loadHistory(message.role_id, message.room);
  } finally {
    savingMessages.delete(message.id);
  }
}

async function sendCurrent() {
  if (!canSend.value) return;
  void scrollToBottom();
  await chat.sendMessage();
}

async function openDailyChat() {
  theme.activeModule = null;
  theme.stageMode = 'private';
  await nextTick();
  const composer = composerEl.value;
  if (composer && !composer.disabled) composer.focus();
  else privateTitle.value?.focus();
}

async function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    await sendCurrent();
  }
}

async function handleStarter(item: (typeof starterPills)[number]) {
  if (item.action === 'bili') {
    theme.toggleCenterModule('bili');
    return;
  }
  if (!canCompose.value || chat.isBusy) return;
  chat.draft = item.text;
  await sendCurrent();
}

async function handleModuleDiscuss(text: string) {
  theme.stageMode = 'private';
  if (!canCompose.value || chat.isBusy) {
    chat.draft = text;
    return;
  }
  chat.draft = text;
  await sendCurrent();
}
</script>

<template>
  <section class="center-stage liquid-panel">
    <!-- Floating Liquid-Glass Stage Header -->
    <header class="stage-topbar">
      <div class="stage-presence">
        <MagneticButton
          v-if="theme.sidebarCollapsed"
          variant="glass"
          size="icon"
          title="展开左边栏 (Ctrl + [)"
          aria-label="展开左边栏"
          @click="theme.toggleSidebar()"
        >
          <PanelLeftOpen :size="15" />
        </MagneticButton>

        <template v-if="stageMode === 'private' && studio.selectedRole">
          <div class="presence-avatar-ring" :class="{busy: companionPresence.badge === 'busy'}">
            <CompanionAvatar
              :name="studio.selectedRole.name"
              :seed="studio.selectedRole.id"
              size="sm"
              :status="companionPresence.badge"
            />
          </div>
          <div class="presence-copy">
            <div class="row">
              <strong ref="privateTitle" class="stage-name" tabindex="-1">{{ studio.selectedRole.name }}</strong>
              <span class="pill" :class="chat.conversation?.personaAllowed ? 'pill-ok' : 'pill-warn'">
                <button
                  v-if="canWrite && chat.conversation && !originalTrial"
                  type="button"
                  class="inline-shield-btn"
                  :title="chat.conversation.personaAllowed ? '点击撤销本会话设定授权' : '点击授权带入角色设定'"
                  @click="chat.setPersonaPermission(!chat.conversation.personaAllowed)"
                >
                  <ShieldCheck v-if="chat.conversation.personaAllowed" :size="11" />
                  <ShieldAlert v-else :size="11" />
                  <span>{{ chat.conversation.personaAllowed ? '设定已授权' : '未带入设定' }}</span>
                </button>
                <span v-else>{{ chat.conversation?.name || '本机主私聊' }}</span>
              </span>
            </div>
            <small
              class="faint presence-mood"
              data-companion-presence
              :title="companionPresence.detail || companionPresence.label"
              role="status"
            >
              {{ companionPresence.label }}
            </small>
          </div>
        </template>

        <template v-else-if="stageMode === 'living'">
          <div class="presence-copy">
            <strong class="stage-name">家庭客厅生态</strong>
            <small class="faint presence-mood">全员在场 · 点头像轻唤</small>
          </div>
        </template>

        <template v-else-if="stageMode === 'groups'">
          <div class="presence-copy">
            <strong class="stage-name">共同空间</strong>
            <small class="faint presence-mood">多伙伴公开讨论与共享</small>
          </div>
        </template>

        <template v-else-if="stageMode === 'today'">
          <div class="presence-copy">
            <strong class="stage-name">伙伴日常</strong>
          </div>
        </template>

        <template v-else>
          <div class="presence-copy">
            <strong class="stage-name">共栖生态主舞台</strong>
            <small class="faint">液态玻璃沉浸式共处空间</small>
          </div>
        </template>
      </div>

      <div class="stage-tabs">
        <SegmentedControl v-model="stageMode" :options="stageOptions" />
      </div>

      <!-- Fused Inline Module Triggers + Right Wing Toggle -->
      <div class="module-dock">
        <ChatHistoryDialog
          v-if="historyScope && studio.selectedRole && chat.conversation"
          :key="historyScope.conversationId"
          :scope="historyScope"
          :partner="studio.selectedRole.name"
          :topic="chat.conversation.name"
        />
        <MagneticButton
          v-if="studio.hasCapability('bili')"
          size="sm"
          :active="theme.activeModule === 'bili'"
          title="在主舞台融合展开 B 站共看影院"
          @click="theme.toggleCenterModule('bili')"
        >
          <Tv :size="13" />
          <span class="dock-label">B站共看</span>
        </MagneticButton>

        <MagneticButton
          v-if="studio.hasCapability('web-study')"
          size="sm"
          :active="theme.activeModule === 'study'"
          title="在主舞台展开网页共读浮台"
          @click="theme.toggleCenterModule('study')"
        >
          <Globe :size="13" />
          <span class="dock-label">网页共读</span>
        </MagneticButton>

        <MagneticButton
          v-if="studio.hasCapability('story')"
          size="sm"
          :active="theme.activeModule === 'story'"
          title="在主舞台展开故事手稿浮台"
          @click="theme.toggleCenterModule('story')"
        >
          <Feather :size="13" />
          <span class="dock-label">故事</span>
        </MagneticButton>

        <MagneticButton
          variant="quiet"
          size="icon"
          :title="
            theme.sidebarCollapsed && !theme.rightWingOpen ? '退出全屏沉浸 (Ctrl + \\)' : '全屏沉浸模式 (Ctrl + \\)'
          "
          aria-label="切换全屏沉浸模式"
          @click="theme.toggleFocusMode()"
        >
          <Minimize2 v-if="theme.sidebarCollapsed && !theme.rightWingOpen" :size="14" />
          <Maximize2 v-else :size="14" />
        </MagneticButton>

        <MagneticButton
          v-if="!theme.rightWingOpen"
          variant="glass"
          size="sm"
          title="展开右边栏 (Ctrl + ])"
          @click="theme.toggleRightWing()"
        >
          <PanelRight :size="14" />
          <span>{{ theme.rightTab === 'memory' ? '记忆' : '侧栏' }}</span>
        </MagneticButton>
      </div>
    </header>

    <!-- Main Living Stage Canvas -->
    <div class="stage-body">
      <!-- Fused Spatial Modules Slot (Springs open RIGHT inside the main canvas!) -->
      <AnimatePresence mode="wait">
        <motion.div
          v-if="activeModule === 'bili'"
          key="mod-bili"
          :initial="{opacity: 0, y: -14, scale: 0.97}"
          :animate="{opacity: 1, y: 0, scale: 1}"
          :exit="{opacity: 0, y: -10, scale: 0.97}"
          :transition="{type: 'spring', stiffness: 400, damping: 30}"
        >
          <FusedBiliModule @close="theme.activeModule = null" @discuss="handleModuleDiscuss" />
        </motion.div>

        <motion.div
          v-else-if="activeModule === 'study' || activeModule === 'story'"
          :key="`mod-${activeModule}`"
          :initial="{opacity: 0, y: -14, scale: 0.97}"
          :animate="{opacity: 1, y: 0, scale: 1}"
          :exit="{opacity: 0, y: -10, scale: 0.97}"
          :transition="{type: 'spring', stiffness: 400, damping: 30}"
        >
          <FusedStudyStoryModule
            :mode="activeModule"
            @close="theme.activeModule = null"
            @discuss="handleModuleDiscuss"
          />
        </motion.div>
      </AnimatePresence>

      <!-- LIVING ROOM / SHARED SPACES MODE -->
      <CompanionLifePane v-if="stageMode === 'today'" @chat="openDailyChat" />
      <LivingEcosystemCanvas v-else-if="stageMode === 'living' || stageMode === 'groups'" :mode="stageMode" />

      <!-- PRIVATE AGENT LIVING STAGE -->
      <template v-else>
        <!-- Empty Onboarding Sanctuary when no companion selected -->
        <div v-if="!studio.selectedRole" class="stage-onboarding">
          <div class="onboard-orb">
            <Sparkles :size="26" />
          </div>
          <h2>欢迎进入共栖液态玻璃空间</h2>
          <p class="muted">
            这里不是冰冷的对话框，而是你与伙伴共处的透明生态空间——可在同一画面里融合私聊、客厅接话、B
            站共看与可溯源记忆。
          </p>
          <div class="row">
            <MagneticButton
              v-if="!studio.hostConnected && !studio.previewDemo"
              variant="primary"
              @click="studio.togglePreviewDemo()"
            >
              <FlaskConical :size="15" />
              <span>开启互动示例体验</span>
            </MagneticButton>
            <MagneticButton
              v-if="studio.hostConnected && studio.canEditWorkspace"
              variant="primary"
              @click="emit('create-role')"
            >
              <Plus :size="15" />
              <span>迎来第一位伙伴</span>
            </MagneticButton>
          </div>
        </div>

        <template v-else>
          <!-- Organic Floating Bubbles Stream -->
          <div :key="`${studio.selectedRole.id}|${studio.selectedRoom}`" ref="streamEl" class="bubble-ecosystem">
            <div v-auto-animate="{duration: 240}" class="ecosystem-inner">
              <!-- Ambient Living Status Ribbon inside canvas -->
              <div class="ambient-pill-bar">
                <span class="pill">
                  <Sparkles :size="11" />
                  <span>{{ chat.conversation?.name || '本机主私聊' }}</span>
                </span>
                <button
                  v-if="activeMemories.length"
                  type="button"
                  class="pill pill-ok citation-ribbon-btn"
                  @click="theme.openRightTab('memory')"
                >
                  <Fingerprint :size="11" />
                  <span>本会话有 {{ activeMemories.length }} 条可用记忆</span>
                </button>
                <button
                  v-if="chat.candidates.length"
                  type="button"
                  class="pill pill-warm citation-ribbon-btn"
                  @click="theme.openRightTab('memory')"
                >
                  <span>{{ chat.candidates.length }} 条待确认记忆提案</span>
                </button>
              </div>

              <article
                v-for="msg in chatBubbles"
                :key="msg.id"
                class="spatial-turn"
                :class="msg.speaker === 'assistant' ? 'is-agent' : 'is-owner'"
              >
                <CompanionAvatar
                  v-if="msg.speaker === 'assistant'"
                  :name="studio.selectedRole.name"
                  :seed="studio.selectedRole.id"
                  size="sm"
                  class="spatial-avatar"
                />

                <div class="spatial-bubble-col">
                  <div class="spatial-meta">
                    <strong>{{ msg.speaker === 'assistant' ? studio.selectedRole.name : '我' }}</strong>
                    <small class="mono">{{ formatShortTime(msg.created) }}</small>
                    <template v-if="canSaveMessage && memory.canSaveFromMessage(msg)">
                      <span v-if="savedMessages.has(msg.id)" class="remembered-state">已记住</span>
                      <button
                        v-else
                        type="button"
                        class="btn-quiet remember-message"
                        title="收入记忆书架"
                        :disabled="savingMessages.has(msg.id)"
                        @click="pinToMemory(msg)"
                      >
                        <BookmarkPlus :size="12" aria-hidden="true" />
                        {{ savingMessages.has(msg.id) ? '保存中' : '记住' }}
                      </button>
                    </template>
                    <button
                      v-if="canPlayMessage(msg)"
                      type="button"
                      class="btn-quiet remember-message"
                      :aria-label="playingId === msg.id ? '停止本机语音' : '播放本机语音'"
                      :disabled="stoppingVoice || (!!playingId && playingId !== msg.id)"
                      @click="toggleVoice(msg.id)"
                    >
                      <Square v-if="playingId === msg.id" :size="12" aria-hidden="true" />
                      <Volume2 v-else :size="12" aria-hidden="true" />
                      {{ playingId === msg.id ? '停止' : '朗读' }}
                    </button>
                  </div>

                  <div class="bubble-shell">
                    <div class="spatial-bubble glass-specular" @pointermove="onGlassMove">
                      <details v-if="msg.source === 'story-reply'">
                        <summary>查看共创回复</summary>
                        <p class="spatial-text">{{ msg.content }}</p>
                      </details>
                      <p v-else class="spatial-text">{{ msg.content }}</p>
                      <small v-if="msg.recallState === 'unavailable'" class="faint">
                        {{ msg.recallReason === 'persona_changed' ? '旧设定下的回复' : '来源或授权已变化' }} · 仅供查看
                      </small>
                    </div>

                    <!-- Blooming Hover Action Bar (outside overflow-hidden bubble so never clipped) -->
                    <div class="bubble-hover-dock">
                      <button
                        type="button"
                        class="dock-mini-btn"
                        :class="{liked: likedIds[msg.id]}"
                        title="心意共鸣"
                        @click="toggleLike(msg.id)"
                      >
                        <Heart :size="12" />
                      </button>
                      <button
                        v-if="canCompose && studio.previewDemo"
                        type="button"
                        class="dock-mini-btn"
                        title="引用回复"
                        @click="quoteBubble(msg)"
                      >
                        <Quote :size="12" />
                      </button>
                      <button type="button" class="dock-mini-btn" title="复制" @click="copyBubble(msg.id, msg.content)">
                        <Check v-if="copiedId === msg.id" :size="12" class="ok-icon" />
                        <Copy v-else :size="12" />
                      </button>
                    </div>
                  </div>

                  <TurnRecallEvidence
                    v-if="msg.speaker === 'assistant' && chat.recallMessageIds.has(msg.id)"
                    :role-id="msg.role_id"
                    :room="msg.room"
                    :message-id="msg.id"
                  />

                  <span v-if="likedIds[msg.id]" class="resonance-tag">
                    <Heart :size="10" />
                    <span>已共鸣</span>
                  </span>
                </div>
              </article>

              <!-- Live Streaming Spatial Bubble -->
              <article v-if="chat.streamingText !== null" class="spatial-turn is-agent">
                <CompanionAvatar
                  :name="studio.selectedRole.name"
                  :seed="studio.selectedRole.id"
                  size="sm"
                  status="busy"
                  class="spatial-avatar"
                />
                <div class="spatial-bubble-col">
                  <div class="spatial-meta">
                    <strong>{{ studio.selectedRole.name }}</strong>
                    <small class="streaming-label">流式回应中 · 落盘核对后固定</small>
                  </div>
                  <div class="spatial-bubble streaming-bubble">
                    <p class="spatial-text">
                      {{ chat.streamingText }}<span class="stream-cursor" aria-hidden="true" />
                    </p>
                  </div>
                </div>
              </article>
            </div>
          </div>

          <!-- Floating Liquid-Glass Omnibar -->
          <footer class="omnibar-zone">
            <!-- Floating Quick Starter Bubbles -->
            <div
              v-if="canCompose && !chat.isBusy && !chat.draft && !chat.quote && !chat.turnNotice"
              class="starter-pills"
            >
              <motion.button
                v-for="item in availableStarters"
                :key="item.label"
                type="button"
                class="starter-bubble"
                :while-hover="{y: -2, scale: 1.02}"
                :while-press="{scale: 0.96}"
                :transition="{type: 'spring', stiffness: 440, damping: 24}"
                @click="handleStarter(item)"
              >
                {{ item.label }}
              </motion.button>
            </div>

            <div class="omnibar-shell liquid-panel">
              <p v-if="chat.draftStatus" id="composer-draft-status" class="draft-status" role="status">
                {{ chat.draftStatus }}
              </p>
              <div v-if="chat.turnNotice" class="turn-notice">
                <p id="composer-turn-notice" role="status">{{ chat.turnNotice }}</p>
                <button
                  v-if="chat.needsAttachmentReselection && canCompose"
                  type="button"
                  class="btn-quiet btn-sm"
                  :disabled="chat.isBusy"
                  @click="chat.discardExpiredAttachments()"
                >
                  取消附图
                </button>
              </div>

              <div v-if="chat.quote" class="quote-preview">
                <Quote :size="12" class="faint" />
                <span class="quote-text">{{ chat.quote.text }}</span>
                <button type="button" class="btn-quiet btn-icon quote-x" @click="chat.quote = null">
                  <X :size="12" />
                </button>
              </div>

              <div v-if="chat.attachments.length" class="attach-row">
                <span v-for="att in chat.attachments" :key="att.id" class="pill pill-accent">
                  <span>附图：{{ att.name }}</span>
                  <button type="button" class="chip-x" @click="chat.removeAttachment(att.id)">
                    <X :size="11" />
                  </button>
                </span>
              </div>

              <div class="omnibar-main">
                <div class="omnibar-left-orbs">
                  <MagneticButton
                    v-if="!originalTrial"
                    variant="quiet"
                    size="icon"
                    :disabled="!studio.hostConnected || !canCompose || chat.isBusy"
                    title="附加图片"
                    aria-label="附加图片"
                    @click="chat.chooseAttachment()"
                  >
                    <ImagePlus :size="15" />
                  </MagneticButton>

                  <MagneticButton
                    v-if="studio.hasCapability('bili')"
                    variant="quiet"
                    size="icon"
                    :active="theme.activeModule === 'bili'"
                    title="融合展开 B 站共看"
                    aria-label="融合展开 B 站共看"
                    @click="theme.toggleCenterModule('bili')"
                  >
                    <Tv :size="15" />
                  </MagneticButton>

                  <MagneticButton
                    v-if="!originalTrial && studio.selectedRoom === 'desktop'"
                    size="sm"
                    variant="quiet"
                    :active="chat.requestMemoryCandidate"
                    :disabled="!canCompose || chat.isBusy"
                    title="开启后伙伴可在回应中提出记忆候选"
                    @click="chat.requestMemoryCandidate = !chat.requestMemoryCandidate"
                  >
                    <Sparkles :size="13" />
                    <span class="mem-toggle-text">记忆提案</span>
                  </MagneticButton>
                </div>

                <textarea
                  ref="composerEl"
                  v-model="chat.draft"
                  rows="1"
                  class="omnibar-input"
                  :disabled="!canCompose || chat.isBusy"
                  :aria-describedby="
                    [chat.turnNotice && 'composer-turn-notice', chat.draftStatus && 'composer-draft-status']
                      .filter(Boolean)
                      .join(' ') || undefined
                  "
                  :placeholder="`和 ${studio.selectedRole.name} 聊点什么，回车发送（Shift+Enter 换行）…`"
                  @keydown="handleKeydown"
                  @input="stopVoice()"
                />

                <div class="omnibar-right-orbs">
                  <MagneticButton v-if="chat.isBusy" variant="danger" size="sm" @click="chat.stopGeneration()">
                    <Square :size="12" />
                    <span>停止</span>
                  </MagneticButton>

                  <MagneticButton
                    variant="primary"
                    size="icon"
                    :disabled="!canSend"
                    title="发送消息"
                    aria-label="发送消息"
                    @click="sendCurrent"
                  >
                    <ArrowUp :size="16" />
                  </MagneticButton>
                </div>
              </div>
            </div>
          </footer>
        </template>
      </template>
    </div>
  </section>
</template>

<style scoped>
.center-stage {
  container-type: inline-size;
  flex: 1;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 12px 16px 14px;
  gap: 10px;
}

.stage-topbar,
.stage-body {
  position: relative;
  z-index: 1;
}

.stage-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: nowrap;
  padding: 7px 12px;
  border-radius: var(--radius-pill);
  background: var(--glass-pane-soft);
  border: 1px solid var(--glass-border);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.4);
}

.stage-presence {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  flex: 1;
}

.presence-avatar-ring {
  padding: 2px;
  border-radius: 13px;
  border: 1.5px solid var(--glass-border);
}

.presence-avatar-ring.busy {
  border-color: var(--accent-primary);
  box-shadow: 0 0 0 3px var(--accent-primary-ring);
}

.presence-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.25;
}

.stage-name {
  font-size: 14.5px;
  font-weight: 660;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.presence-mood {
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.inline-shield-btn {
  min-height: 18px;
  padding: 0;
  border: none;
  background: transparent;
  box-shadow: none;
  color: inherit;
  font-size: 11px;
  gap: 4px;
}

.module-dock {
  display: flex;
  align-items: center;
  gap: 6px;
}

.stage-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.stage-onboarding {
  margin: auto;
  max-width: 440px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 12px;
  padding: 24px;
}

.onboard-orb {
  width: 60px;
  height: 60px;
  border-radius: 20px;
  background: var(--accent-primary-soft);
  border: 1px solid var(--accent-primary-border);
  color: var(--accent-primary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: var(--glass-shadow);
}

.bubble-ecosystem {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 8px 26px;
}

.ecosystem-inner {
  max-width: 820px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.ambient-pill-bar {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 4px 0 6px;
}

.citation-ribbon-btn {
  min-height: 24px;
  cursor: pointer;
}

.spatial-turn {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.spatial-turn.is-owner {
  justify-content: flex-end;
}

.spatial-avatar {
  margin-top: 22px;
}

.spatial-bubble-col {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 78%;
}

.spatial-turn.is-owner .spatial-bubble-col {
  align-items: flex-end;
}

.spatial-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: var(--ink-muted);
  padding: 0 6px;
}

.spatial-meta strong {
  color: var(--ink-secondary);
  font-weight: 580;
}

.remember-message {
  min-height: 24px;
  padding: 2px 6px;
  gap: 4px;
  color: var(--ink-secondary);
  font-size: 11.5px;
  white-space: nowrap;
}

.remembered-state {
  color: var(--status-ok);
  white-space: nowrap;
}

.spatial-bubble {
  position: relative;
  padding: 13px 17px;
  border-radius: 6px 22px 22px 22px;
  background: var(--bubble-assistant-bg);
  backdrop-filter: blur(22px) saturate(190%);
  -webkit-backdrop-filter: blur(22px) saturate(190%);
  border: 1px solid var(--glass-border);
  box-shadow:
    var(--shadow-xs),
    inset 0 1px 0 rgba(255, 255, 255, 0.45);
  color: var(--ink-primary);
}

.spatial-turn.is-owner .spatial-bubble {
  border-radius: 22px 22px 6px 22px;
  background: var(--bubble-user-bg);
  color: var(--bubble-user-ink);
  border-color: rgba(255, 255, 255, 0.22);
  box-shadow:
    0 8px 24px rgba(12, 22, 36, 0.18),
    inset 0 1px 0 rgba(255, 255, 255, 0.24);
}

.spatial-text {
  position: relative;
  z-index: 1;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 14px;
  line-height: 1.68;
  color: inherit;
}

.bubble-hover-dock {
  position: absolute;
  top: -15px;
  right: 12px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px 5px;
  border-radius: var(--radius-pill);
  background: var(--glass-elevated);
  backdrop-filter: blur(18px) saturate(190%);
  -webkit-backdrop-filter: blur(18px) saturate(190%);
  border: 1px solid var(--glass-border);
  box-shadow: var(--glass-shadow);
  opacity: 0;
  transform: translateY(4px) scale(0.95);
  pointer-events: none;
  transition:
    opacity 0.16s ease,
    transform 0.2s var(--ease-spring);
  z-index: 4;
}

.bubble-shell {
  position: relative;
}

.bubble-shell:hover .bubble-hover-dock,
.bubble-hover-dock:focus-within {
  opacity: 1;
  transform: translateY(0) scale(1);
  pointer-events: auto;
}

.dock-mini-btn {
  width: 24px;
  height: 24px;
  min-height: 24px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  box-shadow: none;
  color: var(--ink-secondary);
}

.dock-mini-btn:hover {
  background: var(--glass-recessed);
  color: var(--ink-primary);
}

.dock-mini-btn.liked {
  color: var(--status-danger);
}

.ok-icon {
  color: var(--status-ok);
}

.resonance-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--status-danger);
  padding: 0 6px;
}

.streaming-label {
  color: var(--accent-primary);
  font-weight: 550;
}

.streaming-bubble {
  border-color: var(--accent-primary-border);
  box-shadow:
    0 0 0 3px var(--accent-primary-soft),
    var(--glass-shadow);
}

.stream-cursor {
  display: inline-block;
  width: 7px;
  height: 15px;
  margin-left: 3px;
  vertical-align: text-bottom;
  border-radius: 2px;
  background: var(--accent-primary);
  animation: blink-cursor 0.85s steps(2, start) infinite;
}

@keyframes blink-cursor {
  to {
    opacity: 0;
  }
}

/* Floating Liquid-Glass Omnibar */
.omnibar-zone {
  max-width: 820px;
  width: 100%;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.starter-pills {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
}

.starter-bubble {
  min-height: 28px;
  padding: 0 13px;
  border-radius: var(--radius-pill);
  background: var(--glass-pane-strong);
  border: 1px solid var(--glass-border);
  color: var(--ink-secondary);
  font-size: 12px;
  box-shadow: var(--shadow-xs);
}

.starter-bubble:hover {
  color: var(--accent-primary);
  border-color: var(--accent-primary-border);
}

.omnibar-shell {
  padding: 8px 10px;
  border-radius: 24px;
  background: var(--glass-elevated);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.omnibar-shell:focus-within {
  border-color: var(--accent-primary-border);
  box-shadow:
    0 0 0 3px var(--accent-primary-ring),
    var(--glass-shadow-float);
}

.draft-status {
  margin: 0;
  padding: 0 8px;
  color: var(--ink-secondary);
  font-size: 11px;
  overflow-wrap: anywhere;
}

.turn-notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  margin: 0;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  background: var(--glass-recessed);
  color: var(--ink-secondary);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.turn-notice p {
  margin: 0;
}

.quote-preview {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  background: var(--glass-recessed);
  font-size: 12px;
  color: var(--ink-secondary);
}

.quote-text {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.quote-x {
  width: 22px;
  height: 22px;
  min-height: 22px;
}

.attach-row {
  position: relative;
  z-index: 1;
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  padding: 0 4px;
}

.chip-x {
  width: 16px;
  height: 16px;
  min-height: 16px;
  padding: 0;
  border: none;
  background: transparent;
  box-shadow: none;
  color: inherit;
}

.omnibar-main {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 8px;
}

.omnibar-left-orbs,
.omnibar-right-orbs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.omnibar-input {
  flex: 1;
  min-height: 36px;
  max-height: 130px;
  border: none !important;
  background: transparent !important;
  box-shadow: none !important;
  padding: 6px 4px;
  resize: none;
  font-size: 14px;
}

@media (max-width: 1120px) {
  .dock-label,
  .mem-toggle-text {
    display: none;
  }
}

@container (max-width: 740px) {
  .stage-topbar {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 6px 8px;
    border-radius: var(--radius-md);
  }

  .stage-tabs {
    grid-column: 1 / -1;
    grid-row: 2;
    justify-self: start;
    min-width: 0;
    max-width: 100%;
  }

  .stage-tabs :deep(.segmented) {
    flex-wrap: wrap;
    max-width: 100%;
  }

  .module-dock {
    grid-column: 2;
    grid-row: 1;
  }
}

@container (max-width: 500px) {
  .spatial-meta {
    flex-wrap: wrap;
  }
}
</style>
