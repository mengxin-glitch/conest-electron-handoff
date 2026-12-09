<script setup lang="ts">
import {computed, onMounted, onUnmounted, ref, watch} from 'vue';
import {useRouter} from 'vue-router';
import {AnimatePresence, motion} from 'motion-v';
import {AlertTriangle, RotateCcw, ShieldAlert, ShieldCheck, X} from 'lucide-vue-next';
import LiquidBackdrop from '@/components/liquid/LiquidBackdrop.vue';
import RoleEditorDialog from '@/components/RoleEditorDialog.vue';
import CommandPalette from '@/components/ui/CommandPalette.vue';
import ToastContainer from '@/components/ui/ToastContainer.vue';
import type {RoleRecord} from '@/types/models';
import {useChatStore} from '@/stores/chat';
import {useFamilyStore} from '@/stores/family';
import {useMemoryStore} from '@/stores/memory';
import {invokeStudio, StudioClientError, subscribeStudioDraftClose} from '@/api/studio';
import {useStudioStore} from '@/stores/studio';
import {useThemeStore} from '@/stores/theme';
import {errorMessage} from '@/utils/format';
import type {PrivateScopeArgs} from '../../desktop/ipc/studio-api';

const router = useRouter();
const studio = useStudioStore();
const chat = useChatStore();
const family = useFamilyStore();
const memory = useMemoryStore();
const theme = useThemeStore();

const legacyPrivateChatKey = 'conest.web.lastPrivateChat.v1';

function readLegacyPrivateChat(): PrivateScopeArgs | null {
  try {
    const saved = JSON.parse(window.localStorage.getItem(legacyPrivateChatKey) ?? 'null');
    if (!saved) return null;
    const {roleId, room, conversationId} = saved;
    const isId = (value: unknown) =>
      typeof value === 'string' && value.length > 0 && value.length <= 160 && value.trim() === value;
    return isId(roleId) && isId(room) && isId(conversationId) ? {roleId, room, conversationId} : null;
  } catch {
    return null;
  }
}

function forgetLegacyPrivateChat() {
  try {
    window.localStorage.removeItem(legacyPrivateChatKey);
  } catch {
    // The desktop preference has already replaced this legacy value.
  }
}

const startupPending = ref(studio.hostConnected);
const canResumePrivateChat = computed(
  () =>
    studio.hostConnected &&
    studio.snapshot.integration?.standalone === true &&
    !studio.isArchive &&
    !studio.isIsolated &&
    !studio.isOriginalTrial &&
    !studio.safeModeActive
);

let requestedResume: string | undefined;
let resumeWrite = Promise.resolve();

function rememberPrivateChat(scope: PrivateScopeArgs | null) {
  const key = JSON.stringify(scope);
  if (key === requestedResume) return;
  requestedResume = key;
  resumeWrite = resumeWrite.then(async () => {
    if (key !== requestedResume) return;
    if (!canResumePrivateChat.value) {
      requestedResume = undefined;
      return;
    }
    try {
      await invokeStudio('private.resume.put', {scope});
      forgetLegacyPrivateChat();
    } catch (error) {
      if (key !== requestedResume) return;
      requestedResume = undefined;
      studio.pushToast(errorMessage(error, '暂时无法保存当前私聊位置'), 'info');
    }
  });
}

const editorOpen = ref(false);
const editingRole = ref<RoleRecord | null>(null);
let offDraftClose: (() => void) | undefined;

const alertBanner = computed(() => {
  if (studio.safeModeActive) {
    return {
      tone: 'danger',
      title: '安全模式已启用（写操作与外部联网已锁定）',
      detail: studio.snapshot.safe?.reason || '当前仅允许查阅、停止运行或创建备份。',
    };
  }
  if (studio.isIsolated) {
    return {
      tone: 'warn',
      title: '隔离恢复副本模式',
      detail: '当前资料为备份恢复生成的隔离副本，已自动关闭外部模型与渠道以防覆盖原档。',
    };
  }
  if (studio.externalBlocked) {
    return {
      tone: 'danger',
      title: '回合顺序完整性提醒',
      detail: '检测到需要核对的回合顺序记录，外部模型调用已暂停，请前往右侧「工作台 → 安全」查看。',
    };
  }
  return null;
});

function openCreateRole() {
  if (!studio.canEditWorkspace) return;
  editingRole.value = null;
  editorOpen.value = true;
}

function openEditRole(role: RoleRecord) {
  if (!studio.canEditWorkspace) return;
  editingRole.value = role;
  editorOpen.value = true;
}

async function withdrawInspectedSource(id: string) {
  const roleId = studio.selectedRole?.id;
  const room = studio.selectedRoom;
  if (roleId && (await memory.retractSource(id, room))) await chat.loadHistory(roleId, room);
}

watch(
  () => studio.snapshot.integration?.originalTrial?.conversationId,
  conversationId => {
    if (!conversationId) return;
    theme.stageMode = 'private';
    void router.replace('/chat');
  },
  {immediate: true}
);

watch(
  [() => studio.initialized, () => router.currentRoute.value.path],
  async ([initialized, routePath]) => {
    if (!startupPending.value || !initialized || routePath === '/') return;
    const stillAtStartup = () => startupPending.value && router.currentRoute.value.path === '/family';
    try {
      if (routePath !== '/family' || !canResumePrivateChat.value) return;
      const durable = await invokeStudio('private.resume.get', {});
      if (!stillAtStartup()) return;
      if (durable) {
        requestedResume = JSON.stringify(durable.scope);
        forgetLegacyPrivateChat();
      }
      const saved = durable ? durable.scope : readLegacyPrivateChat();
      if (!saved) return;
      if (!durable && (await invokeStudio('private.draft.get', saved)).editable !== true) return;
      if (!stillAtStartup() || !canResumePrivateChat.value || !studio.roles.some(role => role.id === saved.roleId)) {
        return;
      }
      studio.selectRole(saved.roleId, saved.room);
      theme.stageMode = 'private';
      await router.replace('/chat');
    } catch (error) {
      if (stillAtStartup() && !(error instanceof StudioClientError && error.code === 'PRIVATE_SCOPE')) {
        studio.pushToast(errorMessage(error, '暂时无法打开上次的私聊'), 'info');
      }
    } finally {
      startupPending.value = false;
    }
  },
  {immediate: true}
);

watch(
  [
    canResumePrivateChat,
    startupPending,
    () => theme.stageMode,
    () => theme.activeModule,
    () => chat.numberedScope,
    () => chat.conversation,
  ],
  ([supported, startup, mode, module, scope, conversation]) => {
    if (!supported || startup) return;
    if (mode === 'private' && !module && !conversation) return;
    rememberPrivateChat(mode === 'private' && !module ? scope : null);
  }
);

onMounted(() => {
  studio.bindHostEvents(target => {
    startupPending.value = false;
    if (target.kind === 'private' || target.page === 'chat') {
      theme.stageMode = 'private';
      void router.push('/chat');
    } else if (target.page === 'contacts' && studio.hasCapability('proactive-contact')) {
      theme.openRightTab('studio', 'contacts');
    } else if (target.page === 'roles') {
      theme.openRightTab('ecosystem');
      void router.push('/roles');
    } else if (target.page === 'memory') {
      theme.openRightTab('memory');
      void router.push('/memory');
    } else if (target.page === 'settings') {
      theme.openRightTab('studio', 'models');
      void router.push('/settings');
    } else if (target.kind === 'select' || target.page === 'family') {
      if (target.kind === 'select' && target.roleId) family.targetRoleId = target.roleId;
      theme.stageMode = 'living';
      void router.push('/family');
    } else if (target.page === 'home') {
      void router.push('/home');
    }
  });
  offDraftClose = subscribeStudioDraftClose(nonce => {
    void resumeWrite.then(() => chat.replyToDraftClose(nonce));
  });
  void studio.refresh();
});

onUnmounted(() => {
  startupPending.value = false;
  studio.disposeHostEvents();
  offDraftClose?.();
});
</script>

<template>
  <div class="liquid-app-root">
    <!-- Living Refractive Natural Backdrop + Spring Cursor Caustics -->
    <LiquidBackdrop />

    <!-- Critical Safety Floating Ribbon (only when safeMode/isolated/integrity alert active) -->
    <div v-if="alertBanner" class="safety-float-wrap">
      <div class="safety-banner liquid-pill" :class="`tone-${alertBanner.tone}`" role="status">
        <ShieldAlert v-if="alertBanner.tone === 'danger'" :size="15" />
        <AlertTriangle v-else :size="15" />
        <strong>{{ alertBanner.title }}</strong>
        <span>{{ alertBanner.detail }}</span>
      </div>
    </div>

    <!-- Unified 3-Column Spatial Liquid-Glass Sanctuary -->
    <RouterView v-if="!startupPending" v-slot="{Component}">
      <component :is="Component" @create-role="openCreateRole" @edit-role="openEditRole" />
    </RouterView>

    <!-- Global Floating Provenance Verification Lens -->
    <AnimatePresence>
      <motion.div
        v-if="memory.inspectedSource"
        key="global-provenance-backdrop"
        class="dialog-backdrop"
        :initial="{opacity: 0}"
        :animate="{opacity: 1}"
        :exit="{opacity: 0}"
        :transition="{duration: 0.16}"
        @click.self="memory.inspectedSource = null"
      >
        <motion.div
          class="dialog-panel stack-md"
          role="dialog"
          aria-modal="true"
          aria-label="原文来源核对"
          :initial="{opacity: 0, y: 14, scale: 0.95}"
          :animate="{opacity: 1, y: 0, scale: 1}"
          :exit="{opacity: 0, y: 8, scale: 0.96}"
          :transition="{type: 'spring', stiffness: 450, damping: 32}"
        >
          <div class="row-between">
            <div class="row">
              <span class="prov-badge">
                <ShieldCheck :size="18" />
              </span>
              <div>
                <h3>原文来源核对</h3>
                <small class="faint">按原文 + 哈希 + 受众 + 版本实时验证</small>
              </div>
            </div>
            <button type="button" class="btn-quiet btn-icon" aria-label="关闭" @click="memory.inspectedSource = null">
              <X :size="16" />
            </button>
          </div>

          <div class="row">
            <span class="pill pill-accent">类型：{{ memory.inspectedSource.kind }}</span>
            <span class="pill" :class="memory.inspectedSource.status === 'active' ? 'pill-ok' : 'pill-danger'">
              状态：{{ memory.inspectedSource.status }}
            </span>
            <span class="pill mono">v{{ memory.inspectedSource.version }}</span>
          </div>

          <pre class="prov-body">{{ memory.inspectedSource.body }}</pre>

          <div class="row-between">
            <small class="faint mono">{{ memory.inspectedSource.id }}</small>
            <button
              v-if="
                studio.hostConnected &&
                !studio.safeModeActive &&
                !studio.isArchive &&
                !studio.isIsolated &&
                (!studio.isOriginalTrial || chat.originalScope) &&
                memory.inspectedSource.status === 'active' &&
                memory.inspectedSource.kind !== 'persona'
              "
              type="button"
              class="btn-danger btn-sm"
              @click="withdrawInspectedSource(memory.inspectedSource.id)"
            >
              <RotateCcw :size="13" />
              <span>撤回该原文来源</span>
            </button>
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>

    <ToastContainer />
    <CommandPalette @create-role="openCreateRole" />
    <RoleEditorDialog :open="editorOpen && studio.canEditWorkspace" :role="editingRole" @close="editorOpen = false" />
  </div>
</template>

<style scoped>
.liquid-app-root {
  position: relative;
  height: 100vh;
  width: 100vw;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.safety-float-wrap {
  position: relative;
  z-index: 20;
  padding: 10px 16px 0;
  display: flex;
  justify-content: center;
}

.safety-banner {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  font-size: 12.5px;
}

.tone-danger {
  border-color: var(--status-danger-border);
  color: var(--status-danger);
}

.tone-warn {
  border-color: var(--status-warn-border);
  color: var(--status-warn);
}

.prov-badge {
  width: 36px;
  height: 36px;
  border-radius: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--status-ok-soft);
  color: var(--status-ok);
}

.prov-body {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  padding: 14px 16px;
  border-radius: var(--radius-md);
  background: var(--glass-recessed);
  border: 1px solid var(--border-subtle);
  max-height: 300px;
  overflow: auto;
  font-family: var(--font-sans);
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--ink-primary);
}
</style>
