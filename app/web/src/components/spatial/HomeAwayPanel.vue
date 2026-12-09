<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import MagneticButton from '@/components/liquid/MagneticButton.vue';
import {invokeStudio} from '@/api/studio';
import {useStudioStore} from '@/stores/studio';
import {useThemeStore} from '@/stores/theme';
import {errorMessage} from '@/utils/format';
import type {HomeAwayStatus, HomeAwayVisit, HomeAwayVisitSummary} from '../../../../desktop/ipc/studio-api';

const props = defineProps<{canWrite: boolean}>();
const studio = useStudioStore();
const theme = useThemeStore();
const confirmed = ref<HomeAwayStatus | null>(null);
const busy = ref(false);
const expanded = ref(false);
const earlierExpanded = ref(false);
const actionError = ref('');

const status = computed(() => {
  const snapshot = studio.snapshot.integration?.homeAway;
  return snapshot && confirmed.value && confirmed.value.revision > snapshot.revision ? confirmed.value : snapshot;
});
const visit = computed(() => status.value?.active ?? status.value?.recent[0]);
const earlierVisit = computed(() => {
  const current = status.value;
  if (!current || current.active) return undefined;
  const [last, ...older] = current.recent;
  if (!last || last.liveCount || last.catchupCount) return undefined;
  return older.find(entry => entry.roleId === last.roleId && entry.liveCount + entry.catchupCount > 0);
});
const {detail: currentDetail, error: readError} = observeVisit(() => visit.value);
const {detail: earlierDetail, error: earlierError} = observeVisit(() =>
  earlierExpanded.value ? earlierVisit.value : undefined
);
const latest = computed(() => currentDetail.value?.events.at(-1));
const visibleDetail = computed(() =>
  earlierExpanded.value ? earlierDetail.value : expanded.value ? currentDetail.value : null
);
const activityList = computed(() => [...(visibleDetail.value?.events ?? [])].reverse());
const role = computed(() => studio.roles.find(role => role.id === visit.value?.roleId));
const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

watch(
  () => visit.value?.id,
  () => {
    earlierExpanded.value = false;
  },
  {flush: 'sync'}
);

function observeVisit(selected: () => HomeAwayVisitSummary | undefined) {
  const detail = ref<HomeAwayVisit | null>(null);
  const error = ref('');
  watch(
    [() => selected()?.id, () => selected()?.endedAt, () => selected()?.liveCount, () => selected()?.catchupCount],
    async ([id, endedAt], _previous, onCleanup) => {
      error.value = '';
      if (!id) {
        detail.value = null;
        return;
      }
      let active = true;
      onCleanup(() => {
        active = false;
      });
      try {
        const next = await invokeStudio('home.away.read', {visitId: id});
        if (!active) return;
        if (next && next.id === id && next.endedAt === endedAt) detail.value = next;
        else if (!next) error.value = '这段小屋活动暂时读不到。';
      } catch (failure) {
        if (active) error.value = errorMessage(failure, '暂时读不到小屋活动');
      }
    },
    {immediate: true}
  );
  return {detail: computed(() => (detail.value?.id === selected()?.id ? detail.value : null)), error};
}

async function toggleVisit(event: MouseEvent, chatAfterReturn = false) {
  const current = status.value;
  if (!current || !props.canWrite || busy.value || event.detail > 1 || (!current.active && !current.canLeave)) return;
  const visitId = current.active?.id;
  busy.value = true;
  actionError.value = '';
  try {
    const next = visitId
      ? await invokeStudio('home.away.return', {visitId})
      : await invokeStudio('home.away.leave', {expectedRevision: current.revision});
    confirmed.value = next;
    const returned = next.active ? undefined : next.recent.find(entry => entry.id === visitId);
    expanded.value = Boolean(returned && !chatAfterReturn);
    if (returned && chatAfterReturn && theme.stageMode === 'living') openPrivateChat(returned.roleId);
  } catch (error) {
    actionError.value = errorMessage(error, visitId ? '暂时无法确认回家' : '暂时无法确认出门');
  } finally {
    await studio.refresh(true);
    busy.value = false;
  }
}

function openPrivateChat(roleId = role.value?.id) {
  if (!roleId || !studio.roles.some(role => role.id === roleId)) return;
  studio.selectRole(roleId);
  theme.activeModule = null;
  theme.stageMode = 'private';
}
</script>

<template>
  <section v-if="status" class="home-away" aria-label="小屋日常">
    <div class="home-away-row">
      <div class="home-away-copy">
        <strong>小屋日常</strong>
        <p v-if="status.active" role="status">{{ role?.name ?? status.active.roleName }} · 在小屋度过自己的时间</p>
        <p v-else-if="visit">{{ role?.name ?? visit.roleName }} · 最近一次离家</p>
        <p v-else-if="status.roleName">出门后，{{ status.roleName }}会按小屋的作息活动。</p>
      </div>
      <div class="home-away-actions">
        <MagneticButton
          v-if="status.active || status.available"
          data-home-away-toggle
          size="sm"
          :variant="status.active && !role ? 'primary' : 'glass'"
          :disabled="busy || !canWrite || (!status.active && !status.canLeave)"
          :aria-busy="busy"
          @click="toggleVisit"
        >
          {{ status.active ? '我回来了' : '我出门了' }}
        </MagneticButton>
        <MagneticButton
          v-if="status.active && role"
          data-home-away-return-chat
          size="sm"
          variant="primary"
          :disabled="busy || !canWrite"
          :aria-busy="busy"
          @click="toggleVisit($event, true)"
        >
          回家聊聊
        </MagneticButton>
      </div>
    </div>
    <p v-if="status.warning || status.clockIssue || status.paused" class="home-away-notice">
      {{ status.warning || (status.clockIssue ? '本机时间有变动，活动记录可能不完整。' : '小屋日常已暂停。') }}
    </p>
    <p v-if="actionError || readError" class="home-away-notice" role="alert">{{ actionError || readError }}</p>
    <div v-if="currentDetail" class="home-away-detail">
      <div class="home-away-row">
        <p class="home-away-copy" role="status">
          <template v-if="latest && expanded">{{ currentDetail.events.length }} 条小屋活动</template>
          <template v-else-if="latest">
            {{ latest.title }} · {{ latest.room }} · {{ time.format(new Date(latest.at)) }}
            <span class="home-away-source">（{{ latest.source === 'live' ? '运行时记录' : '按时间补记' }}）</span>
          </template>
          <template v-else>{{ status.active ? '这段时间还没有小屋活动。' : '这次离开时没有新的小屋活动。' }}</template>
        </p>
        <div class="home-away-actions">
          <MagneticButton
            v-if="latest"
            size="sm"
            variant="quiet"
            :aria-expanded="expanded"
            @click="expanded = !expanded"
          >
            {{ expanded ? '收起活动' : '查看活动' }}
          </MagneticButton>
          <MagneticButton
            v-if="earlierVisit"
            data-home-away-earlier
            size="sm"
            variant="quiet"
            :aria-expanded="earlierExpanded"
            @click="earlierExpanded = !earlierExpanded"
          >
            {{ earlierExpanded ? '收起此前活动' : '查看此前活动' }}
          </MagneticButton>
          <MagneticButton v-if="role && !status.active" data-home-away-chat size="sm" @click="openPrivateChat()">
            和她聊聊
          </MagneticButton>
        </div>
      </div>
      <p v-if="currentDetail.bookmark" class="home-away-bookmark">{{ currentDetail.bookmark.text }}</p>
      <p v-if="currentDetail.truncated || currentDetail.hadClockIssue" class="home-away-notice">
        {{ currentDetail.truncated ? '这里保留最初 14 天的活动。' : '这段遇到本机时间回拨，记录可能不完整。' }}
      </p>
      <p v-if="earlierExpanded && !earlierDetail" class="home-away-notice" role="status">
        {{ earlierError || '正在读取此前活动…' }}
      </p>
      <p v-if="earlierDetail?.endedAt" class="home-away-notice">
        此前一段 · {{ time.format(new Date(earlierDetail.startedAt)) }} 至
        {{ time.format(new Date(earlierDetail.endedAt)) }}
      </p>
      <ol
        v-if="activityList.length"
        class="home-away-events"
        :aria-label="earlierExpanded ? '此前小屋活动' : '这段时间的活动'"
        tabindex="0"
      >
        <li v-for="event in activityList" :key="event.id">
          <strong>{{ event.title }}</strong>
          <small
            >{{ time.format(new Date(event.at)) }} · {{ event.room }} ·
            {{ event.source === 'live' ? '运行时记录' : '按时间补记' }}</small
          >
          <p>{{ event.text }}</p>
        </li>
      </ol>
    </div>
  </section>
</template>

<style scoped>
.home-away {
  flex: 0 0 auto;
  padding: 10px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  background: var(--glass-pane-soft);
  min-width: 0;
  font-size: 13px;
}

.home-away-row,
.home-away-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
}

.home-away-row {
  justify-content: space-between;
}

.home-away-copy {
  flex: 1 1 220px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.home-away p {
  margin: 0;
}

.home-away-copy strong + p,
.home-away-source,
.home-away-events small {
  color: var(--text-secondary);
}

.home-away .home-away-notice,
.home-away .home-away-bookmark {
  margin-top: 6px;
}

.home-away-detail {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--border-subtle);
}

.home-away-events {
  max-height: 132px;
  overflow: auto;
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
}

.home-away-events li {
  padding: 6px 0;
  border-top: 1px solid var(--border-subtle);
}

.home-away-events small {
  display: block;
}
</style>
