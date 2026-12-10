<script setup lang="ts">
import {ref} from 'vue';
import {AnimatePresence, LayoutGroup, motion} from 'motion-v';
import {vAutoAnimate} from '@formkit/auto-animate/vue';
import {
  BookOpen,
  FlaskConical,
  Lock,
  MessageCircle,
  PanelLeftClose,
  Pause,
  Pencil,
  Play,
  Plus,
  Search,
  ShieldCheck,
  Sofa,
  Sparkles,
  UsersRound,
} from 'lucide-vue-next';
import conestMark from '@/assets/conest-mark.png';
import CompanionAvatar from '@/components/ui/CompanionAvatar.vue';
import MagneticButton from '@/components/liquid/MagneticButton.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import type {RoleRecord} from '@/types/models';
import {useChatStore} from '@/stores/chat';
import {useStudioStore} from '@/stores/studio';
import {ATMOSPHERES, useThemeStore} from '@/stores/theme';

const emit = defineEmits<{
  (e: 'create-role'): void;
  (e: 'edit-role', role: RoleRecord): void;
}>();

const studio = useStudioStore();
const chat = useChatStore();
const theme = useThemeStore();

const creatingRoom = ref(false);
const newRoomName = ref('');
const newRoomKind = ref<'private' | 'fiction'>('private');

const roomKindOptions = [
  {value: 'private' as const, label: '私密'},
  {value: 'fiction' as const, label: '剧情'},
];

function selectCompanion(role: RoleRecord) {
  studio.selectRole(role.id, 'desktop');
  if (theme.stageMode !== 'today') theme.stageMode = 'private';
}

function selectRoom(room: string) {
  if (!studio.selectedRole) return;
  studio.selectRole(studio.selectedRole.id, room);
  theme.stageMode = 'private';
}

async function handleCreateRoom() {
  const created = await chat.createRoom(newRoomName.value, newRoomKind.value);
  if (created) {
    newRoomName.value = '';
    creatingRoom.value = false;
    theme.stageMode = 'private';
  }
}

function onGlassPointerMove(event: PointerEvent) {
  const el = event.currentTarget as HTMLElement | null;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  el.style.setProperty('--gx', `${event.clientX - rect.left}px`);
  el.style.setProperty('--gy', `${event.clientY - rect.top}px`);
}
</script>

<template>
  <AnimatePresence>
    <div v-if="!theme.sidebarCollapsed" key="left-wing-layer" class="left-wing-host">
      <div class="narrow-scrim" aria-hidden="true" @click="theme.toggleSidebar()" />

      <motion.aside
        class="left-wing liquid-panel"
        :initial="{opacity: 0, x: -28, scale: 0.98}"
        :animate="{opacity: 1, x: 0, scale: 1}"
        :exit="{opacity: 0, x: -28, scale: 0.98}"
        :transition="{type: 'spring', stiffness: 420, damping: 32}"
      >
        <!-- Brand & Quick Lens -->
        <div class="wing-head">
          <div class="brand-lockup">
            <img class="brand-mark" :src="conestMark" alt="" width="36" height="36" />
            <div class="brand-copy">
              <strong class="brand-name">共栖</strong>
              <small class="faint">Liquid Sanctuary</small>
            </div>
          </div>

          <MagneticButton
            variant="glass"
            size="icon"
            title="收起左边栏 (Ctrl + [)"
            aria-label="收起左边栏"
            @click="theme.toggleSidebar()"
          >
            <PanelLeftClose :size="15" />
          </MagneticButton>
        </div>

        <!-- Command Palette Lens -->
        <button
          type="button"
          class="lens-search glass-specular"
          :title="theme.sidebarCollapsed ? '快捷指令 (Ctrl+K)' : undefined"
          @pointermove="onGlassPointerMove"
          @click="theme.openCommandPalette()"
        >
          <Search :size="14" class="faint" />
          <template v-if="!theme.sidebarCollapsed">
            <span class="lens-placeholder">搜索、召唤或切换光影...</span>
            <span class="kbd">⌘K</span>
          </template>
        </button>

        <!-- Scrollable Wing Body -->
        <div class="wing-body">
          <!-- Companion Presence Orbs -->
          <section class="wing-section">
            <div v-if="!theme.sidebarCollapsed" class="section-row">
              <span class="section-label">在线伙伴</span>
              <button
                v-if="studio.canEditWorkspace"
                type="button"
                class="btn-quiet btn-sm mini-pill-btn"
                title="迎来一位新伙伴"
                @click="emit('create-role')"
              >
                <Plus :size="12" />
                <span>新伙伴</span>
              </button>
            </div>

            <div v-if="!studio.roles.length" class="empty-mini">
              <span v-if="!theme.sidebarCollapsed" class="faint">
                {{ studio.hostConnected ? '还没有常驻伙伴' : '开启互动示例即可体验' }}
              </span>
              <button
                v-if="!studio.hostConnected && !studio.previewDemo"
                type="button"
                class="btn-primary btn-sm"
                @click="studio.togglePreviewDemo()"
              >
                <FlaskConical :size="13" />
                <span v-if="!theme.sidebarCollapsed">开启示例</span>
              </button>
            </div>

            <LayoutGroup v-else id="left-companions">
              <div class="companion-stack">
                <div
                  v-for="role in studio.roles"
                  :key="role.id"
                  class="companion-orb-row glass-specular"
                  :class="{
                    active: studio.selectedRole?.id === role.id && ['private', 'today'].includes(theme.stageMode),
                  }"
                  role="button"
                  tabindex="0"
                  :title="role.name"
                  @pointermove="onGlassPointerMove"
                  @click="selectCompanion(role)"
                  @keydown.enter.prevent="selectCompanion(role)"
                >
                  <motion.span
                    v-if="studio.selectedRole?.id === role.id && ['private', 'today'].includes(theme.stageMode)"
                    layout-id="left-role-pill"
                    class="active-liquid-bg"
                    :transition="{type: 'spring', stiffness: 460, damping: 34}"
                    aria-hidden="true"
                  />
                  <span class="orb-fg">
                    <CompanionAvatar
                      :name="role.name"
                      :seed="role.id"
                      size="sm"
                      :status="role.modelConfig?.status === 'configured' ? 'ready' : 'warn'"
                    />
                    <span v-if="!theme.sidebarCollapsed" class="orb-meta">
                      <strong class="orb-name">{{ role.name }}</strong>
                      <small class="faint mono orb-model">{{
                        role.modelConfig?.settings?.model || '待配置模型'
                      }}</small>
                    </span>
                  </span>
                  <button
                    v-if="!theme.sidebarCollapsed && studio.canEditWorkspace"
                    type="button"
                    class="btn-quiet btn-icon edit-role-mini"
                    title="编辑设定"
                    aria-label="编辑设定"
                    @click.stop="emit('edit-role', role)"
                  >
                    <Pencil :size="12" />
                  </button>
                </div>
              </div>
            </LayoutGroup>
          </section>

          <!-- Spatial Scenes Switcher -->
          <section class="wing-section">
            <div v-if="!theme.sidebarCollapsed" class="section-row">
              <span class="section-label">共栖场景</span>
            </div>

            <LayoutGroup id="left-scenes">
              <div class="scene-stack">
                <button
                  type="button"
                  class="scene-row"
                  :class="{active: theme.stageMode === 'living'}"
                  :title="theme.sidebarCollapsed ? '家庭客厅生态' : undefined"
                  @click="theme.stageMode = 'living'"
                >
                  <motion.span
                    v-if="theme.stageMode === 'living'"
                    layout-id="left-scene-pill"
                    class="active-liquid-bg"
                    :transition="{type: 'spring', stiffness: 460, damping: 34}"
                    aria-hidden="true"
                  />
                  <Sofa :size="15" class="scene-fg" />
                  <span v-if="!theme.sidebarCollapsed" class="scene-fg scene-name">家庭客厅生态</span>
                  <span v-if="!theme.sidebarCollapsed" class="scene-fg pill-count mono">3</span>
                </button>

                <button
                  v-if="studio.hasCapability('groups')"
                  type="button"
                  class="scene-row"
                  :class="{active: theme.stageMode === 'groups'}"
                  :title="theme.sidebarCollapsed ? '共同空间' : undefined"
                  @click="theme.stageMode = 'groups'"
                >
                  <motion.span
                    v-if="theme.stageMode === 'groups'"
                    layout-id="left-scene-pill"
                    class="active-liquid-bg"
                    :transition="{type: 'spring', stiffness: 460, damping: 34}"
                    aria-hidden="true"
                  />
                  <UsersRound :size="15" class="scene-fg" />
                  <span v-if="!theme.sidebarCollapsed" class="scene-fg scene-name">共同空间</span>
                  <span v-if="!theme.sidebarCollapsed" class="scene-fg pill-count mono">{{
                    studio.snapshot.groups.length
                  }}</span>
                </button>
              </div>
            </LayoutGroup>
          </section>

          <!-- Active Companion Threads -->
          <section v-if="studio.selectedRole && !theme.sidebarCollapsed" class="wing-section">
            <div class="section-row">
              <span class="section-label">{{ studio.selectedRole.name }} 的主题线</span>
              <button
                v-if="studio.canEditWorkspace"
                type="button"
                class="btn-quiet btn-sm mini-pill-btn"
                @click="creatingRoom = !creatingRoom"
              >
                <Plus :size="12" />
                <span>{{ creatingRoom ? '收起' : '新主题' }}</span>
              </button>
            </div>

            <AnimatePresence>
              <motion.form
                v-if="creatingRoom && studio.canEditWorkspace"
                key="wing-new-room"
                class="room-creator stack-xs"
                :initial="{opacity: 0, y: -6, scale: 0.97}"
                :animate="{opacity: 1, y: 0, scale: 1}"
                :exit="{opacity: 0, y: -4, scale: 0.97}"
                :transition="{type: 'spring', stiffness: 440, damping: 32}"
                @submit.prevent="handleCreateRoom"
              >
                <input v-model="newRoomName" type="text" placeholder="主题名称..." maxlength="50" required />
                <div class="row-between">
                  <SegmentedControl v-model="newRoomKind" :options="roomKindOptions" />
                  <button type="submit" class="btn-primary btn-sm">创建</button>
                </div>
              </motion.form>
            </AnimatePresence>

            <div v-auto-animate="{duration: 180}" class="thread-stack">
              <button
                v-for="item in chat.rooms"
                :key="item.room"
                type="button"
                class="thread-row"
                :class="{active: theme.stageMode === 'private' && item.room === studio.selectedRoom}"
                @click="selectRoom(item.room)"
              >
                <MessageCircle v-if="item.room === 'desktop'" :size="13" class="thread-icon" />
                <BookOpen v-else-if="item.kind === 'fiction'" :size="13" class="thread-icon" />
                <Lock v-else :size="13" class="thread-icon" />
                <span class="thread-name">{{ item.name || item.room }}</span>
              </button>
            </div>
          </section>
        </div>

        <!-- Footer: 4 Living Atmosphere Orbs + Host Quick Controls -->
        <footer class="wing-footer">
          <div class="atmosphere-bar" :class="{vertical: theme.sidebarCollapsed}" role="group" aria-label="环境光场">
            <motion.button
              v-for="env in ATMOSPHERES"
              :key="env.id"
              type="button"
              class="env-orb"
              :class="{active: theme.atmosphere === env.id}"
              :style="{background: env.swatch}"
              :title="`环境光场：${env.label}`"
              :aria-label="`切换环境光场：${env.label}`"
              :while-hover="{scale: 1.15}"
              :while-press="{scale: 0.92}"
              :transition="{type: 'spring', stiffness: 460, damping: 24}"
              @click="theme.setAtmosphere(env.id)"
            />
            <span v-if="!theme.sidebarCollapsed" class="env-label faint">{{ theme.currentAtmosphere.label }}</span>
          </div>

          <div class="footer-actions" :class="{vertical: theme.sidebarCollapsed}">
            <MagneticButton
              v-if="!studio.hostConnected"
              size="sm"
              :variant="studio.previewDemo ? 'glass' : 'primary'"
              :title="studio.previewDemo ? '退出互动沙箱' : '开启互动示例沙箱'"
              @click="studio.togglePreviewDemo()"
            >
              <FlaskConical :size="13" />
              <span v-if="!theme.sidebarCollapsed">{{ studio.previewDemo ? '退出示例' : '互动示例' }}</span>
            </MagneticButton>

            <MagneticButton
              v-if="studio.hostConnected"
              size="sm"
              title="透明桌面伙伴"
              @click="studio.openDesktopPets()"
            >
              <Sparkles :size="13" />
              <span v-if="!theme.sidebarCollapsed">桌宠</span>
            </MagneticButton>

            <MagneticButton
              v-if="studio.hostConnected && !studio.isArchive && !studio.isOriginalTrial"
              size="sm"
              :variant="studio.isPaused ? 'primary' : 'danger'"
              :title="studio.isPaused ? '恢复运行' : '暂停全部'"
              @click="studio.toggleGlobalPause()"
            >
              <Play v-if="studio.isPaused" :size="13" />
              <Pause v-else :size="13" />
              <span v-if="!theme.sidebarCollapsed">{{ studio.isPaused ? '恢复' : '暂停' }}</span>
            </MagneticButton>

            <MagneticButton
              size="icon"
              variant="quiet"
              title="模型与安全控制台"
              aria-label="模型与安全控制台"
              @click="theme.openRightTab('studio', 'runtime')"
            >
              <ShieldCheck :size="15" />
            </MagneticButton>
          </div>
        </footer>
      </motion.aside>
    </div>
  </AnimatePresence>
</template>

<style scoped>
.left-wing-host {
  display: flex;
  width: var(--left-wing-width, 254px);
  flex: 0 0 var(--left-wing-width, 254px);
  height: 100%;
}

.narrow-scrim {
  display: none;
}

.left-wing {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 12px;
  overflow: hidden;
}

@media (width < 860px) {
  .left-wing-host {
    position: fixed;
    inset: 0;
    width: auto;
    flex: none;
    z-index: 60;
    justify-content: flex-start;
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

  .left-wing {
    position: relative;
    z-index: 1;
    width: min(272px, calc(100vw - 24px));
    box-shadow: var(--glass-shadow-float);
  }
}

.wing-head,
.lens-search,
.wing-body,
.wing-footer {
  position: relative;
  z-index: 1;
}

.wing-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.collapsed .wing-head {
  flex-direction: column;
  gap: 8px;
}

.brand-lockup {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.brand-mark {
  object-fit: contain;
  flex: none;
}

.brand-copy {
  display: flex;
  flex-direction: column;
  line-height: 1.15;
}

.brand-name {
  font-size: 16px;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.lens-search {
  width: 100%;
  min-height: 36px;
  padding: 0 11px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--glass-border);
  background: var(--glass-pane-soft);
  justify-content: flex-start;
  color: var(--ink-muted);
  font-size: 12.5px;
  font-weight: 460;
  box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.35);
}

.collapsed .lens-search {
  justify-content: center;
  padding: 0;
}

.lens-placeholder {
  flex: 1;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
}

.wing-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding-right: 2px;
}

.wing-section {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.section-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 6px;
}

.section-label {
  font-size: 10.5px;
  font-weight: 640;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-muted);
}

.mini-pill-btn {
  min-height: 22px;
  padding: 0 7px;
  font-size: 11px;
}

.empty-mini {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 12px 6px;
  text-align: center;
  font-size: 12px;
}

.companion-stack,
.scene-stack,
.thread-stack {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.companion-orb-row {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 8px;
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: background-color 0.16s ease;
}

.collapsed .companion-orb-row {
  justify-content: center;
  padding: 6px;
}

.companion-orb-row:hover {
  background: var(--glass-recessed);
}

.orb-fg {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.orb-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.orb-name {
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.orb-model {
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.edit-role-mini {
  position: relative;
  z-index: 1;
  width: 24px;
  height: 24px;
  min-height: 24px;
  opacity: 0;
  transition: opacity 0.15s ease;
}

.companion-orb-row:hover .edit-role-mini {
  opacity: 1;
}

.active-liquid-bg {
  position: absolute;
  inset: 0;
  border-radius: var(--radius-md);
  background: var(--glass-elevated);
  border: 1px solid var(--glass-border);
  box-shadow:
    0 4px 14px rgba(15, 28, 44, 0.08),
    inset 0 1px 0 rgba(255, 255, 255, 0.55);
  z-index: 0;
}

.scene-row {
  position: relative;
  width: 100%;
  justify-content: flex-start;
  min-height: 36px;
  padding: 0 10px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  box-shadow: none;
  color: var(--ink-secondary);
}

.collapsed .scene-row {
  justify-content: center;
  padding: 0;
}

.scene-row:hover {
  background: var(--glass-recessed);
  color: var(--ink-primary);
}

.scene-row.active {
  color: var(--accent-primary);
  font-weight: 600;
}

.scene-fg {
  position: relative;
  z-index: 1;
}

.scene-name {
  flex: 1;
  text-align: left;
  font-size: 13px;
}

.pill-count {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--glass-recessed);
  color: var(--ink-muted);
}

.room-creator {
  padding: 8px;
  border-radius: var(--radius-sm);
  background: var(--glass-recessed);
  border: 1px solid var(--border-subtle);
}

.thread-row {
  width: 100%;
  min-height: 32px;
  padding: 0 10px;
  justify-content: flex-start;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  box-shadow: none;
  color: var(--ink-secondary);
  font-size: 12.5px;
}

.thread-row:hover {
  background: var(--glass-recessed);
  color: var(--ink-primary);
}

.thread-row.active {
  background: var(--accent-primary-soft);
  border-color: var(--accent-primary-border);
  color: var(--accent-primary);
  font-weight: 580;
}

.thread-icon {
  flex: none;
  opacity: 0.78;
}

.thread-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Footer: Atmosphere Swatch Orbs + Actions */
.wing-footer {
  border-top: 1px solid var(--border-subtle);
  padding-top: 11px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.atmosphere-bar {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px;
  border-radius: var(--radius-pill);
  background: var(--glass-recessed);
  border: 1px solid var(--border-subtle);
}

.atmosphere-bar.vertical {
  flex-direction: column;
  border-radius: var(--radius-md);
  padding: 7px 4px;
}

.env-orb {
  width: 20px;
  height: 20px;
  min-height: 20px;
  padding: 0;
  border-radius: 50%;
  border: 1.5px solid rgba(255, 255, 255, 0.75);
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.16);
}

.env-orb.active {
  border-color: var(--accent-primary);
  box-shadow: 0 0 0 2.5px var(--accent-primary-ring);
}

.env-label {
  margin-left: auto;
  font-size: 11px;
  font-weight: 540;
}

.footer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.footer-actions.vertical {
  flex-direction: column;
}
</style>
