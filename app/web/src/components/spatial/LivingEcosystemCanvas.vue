<script setup lang="ts">
import {computed, nextTick, onMounted, ref, watch} from 'vue';
import {motion} from 'motion-v';
import {vAutoAnimate} from '@formkit/auto-animate/vue';
import {CornerDownRight, Plus, RotateCcw, Send, Sofa, Sparkles, Square, UsersRound} from 'lucide-vue-next';
import CompanionAvatar from '@/components/ui/CompanionAvatar.vue';
import MagneticButton from '@/components/liquid/MagneticButton.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import {hasStudioBridge, invokeStudio} from '@/api/studio';
import {useFamilyStore} from '@/stores/family';
import {useStudioStore} from '@/stores/studio';
import {errorMessage, formatShortTime} from '@/utils/format';
import HomeAwayPanel from './HomeAwayPanel.vue';

interface GroupPost {
  id: string;
  actor_label: string;
  body: string;
  status: string;
  created: number;
}

interface GroupDetail {
  space: {scene_id: string; name?: string; state?: string};
  participants: Array<{role_id: string; name?: string}>;
  posts: GroupPost[];
}

const props = defineProps<{
  mode: 'living' | 'groups';
}>();

const studio = useStudioStore();
const family = useFamilyStore();

const streamEl = ref<HTMLElement | null>(null);
const selectedGroupId = ref('');
const groupDetail = ref<GroupDetail | null>(null);
const groupDraft = ref('');
const groupTarget = ref('');
const groupSending = ref(false);
const showCreateGroup = ref(false);
const newGroupName = ref('');
const newGroupRoles = ref<string[]>([]);

const memberThoughts: Record<string, string> = {
  'demo-fish': '窗外的风很柔，适合聊天',
  'demo-dragon': '刚看完落日时刻表',
  'demo-mom': '晚饭随时喊一声就好',
};

const familyModeOptions = [
  {value: 'preview' as const, label: '本地试聊'},
  {value: 'model' as const, label: '真实模型'},
];
const roomLayout = computed(() => studio.snapshot.integration?.roomLayout);
const roomLocations = computed(
  () => new Map(roomLayout.value?.residents.map(({roleId, location}) => [roleId, location]))
);
const moving = ref(false);

const canWrite = computed(
  () =>
    (studio.hostConnected || studio.previewDemo) &&
    !studio.safeModeActive &&
    !studio.isArchive &&
    !studio.isIsolated &&
    !studio.externalBlocked &&
    !studio.snapshot.withdrawals?.blocked
);
const originalBinding = computed(() => studio.snapshot.integration?.originalTrial);
const canEditGroup = computed(() => canWrite.value && studio.hasCapability('group-edit'));
const canMove = computed(
  () => canWrite.value && (!originalBinding.value || originalBinding.value.roleId === family.targetRoleId)
);

async function moveResident(event: Event) {
  const select = event.target as HTMLSelectElement;
  const room = roomLayout.value;
  const roleId = family.targetRoleId;
  if (!room || !canMove.value || !roomLocations.value.has(roleId) || moving.value) return;
  moving.value = true;
  try {
    await invokeStudio('integration.move', {roleId, location: select.value, revision: room.revision});
  } catch (error) {
    studio.pushToast(errorMessage(error, '移动伙伴失败'), 'error');
  } finally {
    await studio.refresh(true);
    select.value = roomLocations.value.get(roleId) ?? '';
    moving.value = false;
  }
}

async function scrollBottom() {
  await nextTick();
  if (streamEl.value) {
    streamEl.value.scrollTo({top: streamEl.value.scrollHeight, behavior: 'smooth'});
  }
}

async function loadGroup(sceneId: string) {
  selectedGroupId.value = sceneId;
  if (!sceneId) {
    groupDetail.value = null;
    return;
  }
  if (!hasStudioBridge()) {
    if (studio.previewDemo) {
      const now = Date.now();
      groupDetail.value = {
        space: {scene_id: sceneId, name: '周末咖啡与书单讨论', state: 'active'},
        participants: [
          {role_id: 'demo-fish', name: '小鲸鱼'},
          {role_id: 'demo-dragon', name: '阿龙'},
        ],
        posts: [
          {
            id: 'gp-1',
            actor_label: '小鲸鱼',
            body: '这周想推荐一本关于海洋建筑与风声的散文集，配手冲浅烘特别合适。',
            status: 'active',
            created: now - 38 * 60_000,
          },
          {
            id: 'gp-2',
            actor_label: '阿龙',
            body: '那我补一本系统设计随笔，周日下午我们可以各自安利二十分钟。',
            status: 'active',
            created: now - 31 * 60_000,
          },
        ],
      };
    }
    return;
  }
  try {
    groupDetail.value = (await invokeStudio('group.view', {sceneId})) as unknown as GroupDetail;
  } catch (error) {
    studio.pushToast(errorMessage(error, '读取共同空间失败'), 'error');
  }
}

async function sendGroupPost() {
  const text = groupDraft.value.trim();
  if (!selectedGroupId.value || !text || groupSending.value) return;
  if (!hasStudioBridge() && studio.previewDemo && groupDetail.value) {
    groupDraft.value = '';
    const replyMember =
      groupDetail.value.participants.find(p => p.role_id === groupTarget.value) ??
      groupDetail.value.participants[0];
    groupDetail.value = {
      ...groupDetail.value,
      posts: [
        ...groupDetail.value.posts,
        {id: `gp-u-${Date.now()}`, actor_label: '我', body: text, status: 'active', created: Date.now()},
      ],
    };
    window.setTimeout(() => {
      if (!groupDetail.value) return;
      groupDetail.value = {
        ...groupDetail.value,
        posts: [
          ...groupDetail.value.posts,
          {
            id: `gp-r-${Date.now()}`,
            actor_label: replyMember?.name || '小鲸鱼',
            body: `赞同！围绕「${text.slice(0, 24)}」，等会儿我也补两条灵感放进共同空间里。`,
            status: 'active',
            created: Date.now(),
          },
        ],
      };
    }, 520);
    return;
  }
  groupSending.value = true;
  try {
    await invokeStudio('group.send', {
      sceneId: selectedGroupId.value,
      content: text,
      targetRoleId: groupTarget.value || null,
    });
    groupDraft.value = '';
    await loadGroup(selectedGroupId.value);
  } catch (error) {
    studio.pushToast(errorMessage(error, '发言失败'), 'error');
  } finally {
    groupSending.value = false;
  }
}

async function withdrawGroupPost(postId: string) {
  if (!selectedGroupId.value || !hasStudioBridge()) return;
  try {
    await invokeStudio('group.post.withdraw', {sceneId: selectedGroupId.value, id: postId});
    await loadGroup(selectedGroupId.value);
  } catch (error) {
    studio.pushToast(errorMessage(error, '撤回失败'), 'error');
  }
}

async function createGroup() {
  if (!newGroupName.value.trim() || !newGroupRoles.value.length || !hasStudioBridge()) return;
  try {
    const res = (await invokeStudio('group.create', {
      name: newGroupName.value.trim(),
      roleIds: [...newGroupRoles.value],
    })) as {scene_id?: string};
    newGroupName.value = '';
    newGroupRoles.value = [];
    showCreateGroup.value = false;
    await studio.refresh(true);
    if (res?.scene_id) await loadGroup(res.scene_id);
  } catch (error) {
    studio.pushToast(errorMessage(error, '创建失败'), 'error');
  }
}

function toggleGroupRole(roleId: string) {
  newGroupRoles.value = newGroupRoles.value.includes(roleId)
    ? newGroupRoles.value.filter(id => id !== roleId)
    : [...newGroupRoles.value, roleId];
}

watch(
  () => [props.mode, studio.snapshot.groups.length] as const,
  ([mode]) => {
    if (mode === 'groups') {
      const first = studio.snapshot.groups[0]?.scene_id;
      if (first) void loadGroup(first);
    }
  },
  {immediate: true}
);

watch(
  () => [props.mode, studio.snapshot] as const,
  ([mode]) => {
    if (mode === 'living' && (studio.hostConnected || studio.previewDemo)) void family.load();
  },
  {immediate: true}
);

watch(
  () => [family.view?.posts.length ?? 0, groupDetail.value?.posts.length ?? 0],
  () => void scrollBottom()
);

onMounted(() => void scrollBottom());
</script>

<template>
  <div class="eco-wrap">
    <!-- LIVING ROOM ECOSYSTEM -->
    <template v-if="mode === 'living'">
      <div v-if="!family.view?.sceneId" class="eco-empty">
        <Sofa :size="28" class="faint" />
        <h3>家庭客厅尚未布置</h3>
        <p class="muted">布置后，「妈妈 / 阿龙 / 小鲸鱼」会以环绕气泡生态入座客厅，随时自然接话。</p>
        <MagneticButton
          v-if="canWrite && studio.hostConnected && !originalBinding"
          variant="primary"
          @click="family.setupFamily()"
        >
          <Sparkles :size="14" />
          <span>布置家庭客厅</span>
        </MagneticButton>
      </div>

      <template v-else>
        <!-- Floating Companion Constellation -->
        <div class="constellation-bar">
          <div class="constellation-orbs">
            <motion.button
              v-for="member in family.view.members"
              :key="member.id"
              type="button"
              class="constellation-node"
              :class="{
                targeted: family.targetRoleId === member.id,
                speaking: family.view.speakerId === member.id,
              }"
              :while-hover="{y: -3, scale: 1.03}"
              :while-press="{scale: 0.96}"
              :transition="{type: 'spring', stiffness: 420, damping: 24}"
              @click="family.targetRoleId = family.targetRoleId === member.id ? '' : member.id"
            >
              <CompanionAvatar
                :name="member.name"
                :seed="member.id"
                size="md"
                :status="family.view.speakerId === member.id ? 'busy' : member.ready ? 'ready' : 'warn'"
              />
              <div class="node-copy">
                <strong>{{ member.name }}</strong>
                <small v-if="roomLocations.has(member.id)">{{ roomLocations.get(member.id) }}</small>
                <span class="thought-pill">{{
                  family.targetRoleId === member.id
                    ? '已指定优先接话'
                    : memberThoughts[member.id] || '安静听着客厅动静'
                }}</span>
              </div>
            </motion.button>
          </div>

          <SegmentedControl
            v-if="!studio.snapshot.integration?.review"
            :model-value="family.view.mode"
            :options="familyModeOptions"
            :disabled="!canWrite"
            @update:model-value="m => canWrite && family.switchMode(m)"
          />
        </div>
        <label v-if="roomLayout && roomLocations.has(family.targetRoleId)" class="row">
          <span>移动 {{ family.view.members.find(member => member.id === family.targetRoleId)?.name }}</span>
          <select
            :value="roomLocations.get(family.targetRoleId)"
            :disabled="!canMove || moving"
            @change="moveResident"
          >
            <option v-for="room in roomLayout.rooms" :key="room" :value="room">{{ room }}</option>
          </select>
        </label>

        <HomeAwayPanel
          v-if="studio.hostConnected && studio.snapshot.integration?.standalone"
          :can-write="canWrite"
        />

        <!-- Organic Floating Speech Bubbles -->
        <div ref="streamEl" v-auto-animate="{duration: 240}" class="eco-stream">
          <article
            v-for="post in family.view.posts"
            :key="post.id"
            class="eco-bubble-row"
            :class="{'is-owner': post.actor === 'owner' || post.actor_label === '我'}"
          >
            <CompanionAvatar
              v-if="post.actor !== 'owner' && post.actor_label !== '我'"
              :name="post.actor_label"
              :seed="post.actor || post.actor_label"
              size="sm"
            />
            <div class="eco-bubble">
              <div class="eco-meta">
                <strong>{{ post.actor_label }}</strong>
                <span v-if="post.replyTo" class="reply-chip">
                  <CornerDownRight :size="10" />
                  <span>{{ post.replyTo }}</span>
                </span>
                <small class="mono">{{ formatShortTime(post.created) }}</small>
              </div>
              <p class="eco-text">{{ post.body }}</p>
            </div>
          </article>
        </div>

        <!-- Floating Living Room Omnibar -->
        <footer v-if="studio.hasCapability('family-chat')" class="eco-omnibar liquid-pill">
          <span class="pill" :class="family.targetRoleId ? 'pill-accent' : ''">
            {{
              family.targetRoleId
                ? `@${family.view.members.find(m => m.id === family.targetRoleId)?.name}`
                : '全员自然接话'
            }}
          </span>
          <input
            v-model="family.draft"
            type="text"
            class="eco-input"
            :disabled="!canWrite || family.sending"
            placeholder="在客厅抛个话头，点上方伙伴头像可指定谁先接话..."
            @keydown.enter.prevent="family.sendTopic()"
          />
          <MagneticButton v-if="family.view.busy" variant="danger" size="sm" @click="family.stopRound()">
            <Square :size="12" />
            <span>停止</span>
          </MagneticButton>
          <MagneticButton
            variant="primary"
            size="sm"
            :disabled="!canWrite || family.sending || !family.draft.trim()"
            @click="family.sendTopic()"
          >
            <Send :size="13" />
            <span>{{ family.sending ? '接话中' : '发话' }}</span>
          </MagneticButton>
        </footer>
      </template>
    </template>

    <!-- SHARED SPACES ECOSYSTEM -->
    <template v-else>
      <div class="constellation-bar">
        <div class="row">
          <button
            v-for="g in studio.snapshot.groups"
            :key="g.scene_id"
            type="button"
            class="btn-sm"
            :class="{ 'btn-soft': g.scene_id === selectedGroupId }"
            @click="loadGroup(g.scene_id)"
          >
            <UsersRound :size="12" />
            <span>{{ g.name || g.scene_id }}</span>
          </button>
          <button v-if="canEditGroup && studio.hostConnected" type="button" class="btn-quiet btn-sm" @click="showCreateGroup = !showCreateGroup">
            <Plus :size="12" />
            <span>新建空间</span>
          </button>
        </div>
      </div>

      <form v-if="canEditGroup && showCreateGroup" class="card stack-sm" @submit.prevent="createGroup">
        <input v-model="newGroupName" type="text" placeholder="共同空间名称..." required />
        <div class="row">
          <button
            v-for="r in studio.roles"
            :key="r.id"
            type="button"
            class="btn-sm"
            :class="{'btn-soft': newGroupRoles.includes(r.id)}"
            @click="toggleGroupRole(r.id)"
          >
            {{ r.name }}
          </button>
          <button type="submit" class="btn-primary btn-sm" :disabled="!newGroupRoles.length">创建</button>
        </div>
      </form>

      <div v-if="!groupDetail" class="eco-empty">
        <UsersRound :size="28" class="faint" />
        <p class="muted">暂无共同空间。</p>
      </div>

      <template v-else>
        <div ref="streamEl" v-auto-animate="{duration: 240}" class="eco-stream">
          <article
            v-for="post in groupDetail.posts"
            :key="post.id"
            class="eco-bubble-row"
            :class="{'is-owner': post.actor_label === '我'}"
          >
            <CompanionAvatar v-if="post.actor_label !== '我'" :name="post.actor_label" :seed="post.actor_label" size="sm" />
            <div class="eco-bubble">
              <div class="eco-meta">
                <strong>{{ post.actor_label }}</strong>
                <small class="mono">{{ formatShortTime(post.created) }}</small>
                <button
                  v-if="canEditGroup && studio.hostConnected && post.status === 'active'"
                  type="button"
                  class="btn-quiet btn-sm mini-wd"
                  @click="withdrawGroupPost(post.id)"
                >
                  <RotateCcw :size="11" />
                </button>
              </div>
              <p class="eco-text">{{ post.status === 'active' ? post.body : '（已撤回）' }}</p>
            </div>
          </article>
        </div>

        <footer v-if="studio.hasCapability('group-edit')" class="eco-omnibar liquid-pill">
          <div class="row">
            <button
              v-for="p in groupDetail.participants"
              :key="p.role_id"
              type="button"
              class="btn-sm"
              :class="{'btn-soft': groupTarget === p.role_id}"
              @click="groupTarget = groupTarget === p.role_id ? '' : p.role_id"
            >
              @{{ p.name || p.role_id }}
            </button>
          </div>
          <input
            v-model="groupDraft"
            type="text"
            class="eco-input"
            :disabled="!canEditGroup || groupSending"
            placeholder="在共同空间发起讨论..."
            @keydown.enter.prevent="sendGroupPost()"
          />
          <MagneticButton
            variant="primary"
            size="sm"
            :disabled="!canEditGroup || groupSending || !groupDraft.trim()"
            @click="sendGroupPost"
          >
            <Send :size="13" />
            <span>发送</span>
          </MagneticButton>
        </footer>
      </template>
    </template>
  </div>
</template>

<style scoped>
.eco-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.eco-empty {
  margin: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  text-align: center;
  max-width: 380px;
}

.constellation-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.constellation-orbs {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.constellation-node {
  min-height: 52px;
  padding: 6px 13px 6px 8px;
  border-radius: 26px;
  background: var(--glass-pane-strong);
  border: 1px solid var(--glass-border);
  box-shadow: var(--glass-shadow);
  gap: 10px;
  text-align: left;
}

.constellation-node.targeted {
  background: var(--accent-primary-soft);
  border-color: var(--accent-primary-border);
}

.constellation-node.targeted .thought-pill {
  color: var(--ink-primary);
  opacity: 0.9;
}

.constellation-node.speaking {
  box-shadow: 0 0 0 3px var(--accent-primary-ring), var(--glass-shadow);
}

.node-copy {
  display: flex;
  flex-direction: column;
  line-height: 1.25;
}

.node-copy strong {
  font-size: 13px;
}

.thought-pill {
  font-size: 11px;
  color: var(--ink-muted);
}

.eco-stream {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 6px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.eco-bubble-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.eco-bubble-row.is-owner {
  justify-content: flex-end;
}

.eco-bubble {
  max-width: 76%;
  padding: 12px 16px;
  border-radius: 6px 20px 20px 20px;
  background: var(--bubble-assistant-bg);
  backdrop-filter: blur(18px) saturate(180%);
  -webkit-backdrop-filter: blur(18px) saturate(180%);
  border: 1px solid var(--glass-border);
  box-shadow: var(--shadow-xs);
  color: var(--ink-primary);
}

.eco-bubble-row.is-owner .eco-bubble {
  border-radius: 20px 20px 6px 20px;
  background: var(--bubble-user-bg);
  color: var(--bubble-user-ink);
  border-color: transparent;
}

.eco-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11.5px;
  margin-bottom: 4px;
  opacity: 0.78;
}

.reply-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  background: var(--glass-recessed);
}

.eco-text {
  white-space: pre-wrap;
  font-size: 13.5px;
  line-height: 1.64;
  color: inherit;
}

.mini-wd {
  min-height: 20px;
  padding: 0 4px;
}

.eco-omnibar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 12px;
}

.eco-input {
  flex: 1;
  border: none !important;
  background: transparent !important;
  box-shadow: none !important;
  padding: 6px 4px;
}
</style>
