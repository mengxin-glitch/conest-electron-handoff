<script setup lang="ts">
import {computed, onMounted, onUnmounted, ref, shallowRef, watch} from 'vue';
import {ChevronLeft, ChevronRight, House, MessageCircle} from 'lucide-vue-next';
import {invokeStudio, subscribeStudioChange} from '@/api/studio';
import CompanionAvatar from '@/components/ui/CompanionAvatar.vue';
import {useMemoryStore} from '@/stores/memory';
import {useStudioStore} from '@/stores/studio';
import {errorMessage} from '@/utils/format';
import {describeHomeActivity} from '@/utils/homeActivity';
import type {StudioIpcArgs, StudioIpcValue} from '../../../../desktop/ipc/studio-api';

type Today = StudioIpcValue<'life.today.view'>;
type Journey = StudioIpcValue<'life.journey.view'>;
type Days = StudioIpcValue<'life.days.view'>;
type Period = StudioIpcArgs<'life.days.view'>['period'];
type Page = 'today' | 'journey' | Period;
type Query = {page: Page; offset: number};
type Result =
  | {roleId: string; query: Query; kind: 'today'; value: Today}
  | {roleId: string; query: Query; kind: 'journey'; value: Journey}
  | {roleId: string; query: Query; kind: 'days'; value: Days};

const emit = defineEmits<{(event: 'chat'): void}>();
const studio = useStudioStore();
const memory = useMemoryStore();
const selection = shallowRef<{page: Page; offset: number}>({page: 'today', offset: 0});
const revision = ref(0);
const result = shallowRef<Result | null>(null);
const loading = ref(false);
const failed = ref('');
const pane = ref<HTMLElement | null>(null);
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const dayMs = 86_400_000;
const shanghaiMs = 28_800_000;
// 今天页固定展示上限，与 core 的 life.today 上限一致；文案只用它，不跟随实际返回条数。
const todayShownLimit = 12;
const kindNames = {chat: '私聊', home: '小屋', memory: '记忆', simulation: '小屋模拟', story: '共创'};
const periods: Array<{value: Period; label: string}> = [
  {value: 'year', label: '按年'},
  {value: 'month', label: '按月'},
  {value: 'week', label: '按周'},
];
const roleId = computed(() => studio.selectedRole?.id);
const available = computed(() => studio.hostConnected && studio.hasCapability('life-overview'));
const currentResult = computed(() => {
  const current = result.value;
  if (!current) return null;
  return current.roleId === roleId.value &&
    current.query.page === selection.value.page &&
    current.query.offset === selection.value.offset
    ? current
    : null;
});
const today = computed(() => (currentResult.value?.kind === 'today' ? currentResult.value.value : null));
const journey = computed(() => (currentResult.value?.kind === 'journey' ? currentResult.value.value : null));
const days = computed(() => (currentResult.value?.kind === 'days' ? currentResult.value.value : null));
// 今天、回顾、年度总览共用同一处原因提示，避免把“读不到”渲染成“没有记录”。
const viewReason = computed(() => today.value?.reason ?? days.value?.reason ?? journey.value?.reason ?? null);
const whereabouts = computed(() => {
  const location = today.value?.whereabouts;
  if (!location) return '';
  return (location.place === 'home' ? location.roomName || location.placeName : location.placeName) ?? '';
});
const awayStatus = computed(() => {
  const view = today.value;
  const status = studio.snapshot.integration?.homeAway;
  if (!view?.away || !status?.active) return null;
  return status.active.id === view.away.id && status.active.roleId === view.roleId ? status : null;
});
const activityNotice = computed(() => {
  const status = awayStatus.value;
  if (status?.clockIssue || status?.warning) return '小屋活动暂时无法核对';
  return status?.paused ? '小屋活动已暂停' : '';
});
const latestActivity = computed(() => {
  const view = today.value;
  const activity = studio.snapshot.integration?.homeActivity;
  if (!view || view.reason || !awayStatus.value || activityNotice.value || activity?.roleId !== view.roleId)
    return null;
  const localAt = new Date(Date.parse(activity.at) + shanghaiMs);
  if (Number.isNaN(localAt.getTime()) || localAt.toISOString().slice(0, 10) !== view.date) return null;
  return describeHomeActivity(activity);
});
const items = computed(() => today.value?.items ?? days.value?.items ?? []);

function refresh() {
  revision.value++;
}

function pick(page: Page, offset = 0) {
  selection.value = {page, offset};
  if (pane.value) pane.value.scrollTop = 0;
}

let midnight: number | undefined;
let unsubscribe: (() => void) | undefined;
function refreshAtMidnight() {
  window.clearTimeout(midnight);
  const remaining = dayMs - ((Date.now() + shanghaiMs) % dayMs);
  midnight = window.setTimeout(() => {
    refresh();
    refreshAtMidnight();
  }, remaining + 25);
}

function resumeFromSleep() {
  refresh();
  refreshAtMidnight();
}

onMounted(() => {
  unsubscribe = subscribeStudioChange(refresh);
  window.addEventListener('focus', resumeFromSleep);
  refreshAtMidnight();
});
onUnmounted(() => {
  unsubscribe?.();
  window.removeEventListener('focus', resumeFromSleep);
  window.clearTimeout(midnight);
});

async function load(roleId: string, query: Query): Promise<Result> {
  const {page, offset} = query;
  if (page === 'today') return {kind: 'today', roleId, query, value: await invokeStudio('life.today.view', {roleId})};
  if (page === 'journey')
    return {kind: 'journey', roleId, query, value: await invokeStudio('life.journey.view', {roleId})};
  return {kind: 'days', roleId, query, value: await invokeStudio('life.days.view', {roleId, period: page, offset})};
}

watch(
  [roleId, available, selection, revision],
  async ([id, enabled, page, stamp], _previous, onCleanup) => {
    result.value = null;
    failed.value = '';
    loading.value = Boolean(id && enabled);
    if (!id || !enabled) return;
    let active = true;
    onCleanup(() => {
      active = false;
    });
    const isCurrent = () => active && available.value && roleId.value === id && revision.value === stamp;
    try {
      const next = await load(id, page);
      if (isCurrent() && (next.kind === 'days' || next.value.roleId === id)) result.value = next;
    } catch (error) {
      if (isCurrent()) failed.value = errorMessage(error, '暂时无法读取伙伴记录。');
    } finally {
      if (isCurrent()) loading.value = false;
    }
  },
  {immediate: true, flush: 'sync'}
);

function showYear(year: number) {
  const latest = journey.value?.years[0]?.year;
  if (latest !== undefined) pick('year', latest - year);
}

async function inspectSource(item: Today['items'][number]) {
  const id = roleId.value;
  if (!id || item.roleId !== id || item.room !== 'desktop' || !item.sourceId) return;
  await memory.inspectSource(item.sourceId, item.room);
}
</script>

<template>
  <section ref="pane" class="life-pane" aria-label="伙伴日常">
    <header v-if="studio.selectedRole" class="life-header">
      <CompanionAvatar :name="studio.selectedRole.name" :seed="studio.selectedRole.id" size="lg" />
      <div class="life-heading">
        <h2>{{ studio.selectedRole.name }}{{ selection.page === 'today' ? '的今天' : '的回顾' }}</h2>
        <small v-if="today" class="faint">{{ today.date }} · 北京时间</small>
      </div>
      <button type="button" class="btn-soft" @click="emit('chat')">
        <MessageCircle :size="15" aria-hidden="true" /> 聊两句
      </button>
    </header>
    <nav v-if="studio.selectedRole" class="life-controls" aria-label="查看时段">
      <button type="button" class="btn-quiet" :aria-pressed="selection.page === 'today'" @click="pick('today')">
        今天
      </button>
      <button type="button" class="btn-quiet" :aria-pressed="selection.page === 'journey'" @click="pick('journey')">
        年度总览
      </button>
      <button
        v-for="{value, label} in periods"
        :key="value"
        type="button"
        class="btn-quiet"
        :aria-pressed="selection.page === value"
        @click="pick(value)"
      >
        {{ label }}
      </button>
    </nav>
    <p v-if="!studio.selectedRole" class="muted">选择一位伙伴，就能查看你们留下的记录。</p>
    <p v-else-if="loading" class="muted" role="status">正在核对记录…</p>
    <p v-else-if="failed" role="alert">
      {{ failed }}
      <button type="button" class="btn-quiet" @click="refresh">重试</button>
    </p>
    <template v-else-if="journey || today || days">
      <p v-if="viewReason" class="life-notice" role="status">
        {{ viewReason.message }}
        <button type="button" class="btn-quiet" @click="refresh">重新核对</button>
      </p>
      <template v-if="journey">
        <p class="muted">从 {{ journey.bornOn }} 认识至今 · {{ journey.daysTogether }} 天</p>
        <ul class="life-list">
          <li v-for="year in journey.years" :key="year.year">
            <h3>{{ year.label }}</h3>
            <p v-if="year.empty && !viewReason" class="faint">没有可核对的记录。</p>
            <ul v-else-if="year.highlights.length" class="life-highlights">
              <li v-for="highlight in year.highlights" :key="highlight">{{ highlight }}</li>
            </ul>
            <button type="button" class="btn-quiet" @click="showYear(year.year)">打开 {{ year.year }} 年</button>
          </li>
        </ul>
        <p v-if="journey.hasEarlier" class="faint">更早的年份未在本次展开，这里按北京时间逐年最多显示 30 年。</p>
      </template>
      <template v-else>
        <div v-if="today && (whereabouts || today.away || today.period.label)" class="life-status">
          <House :size="16" aria-hidden="true" />
          <span v-if="today.away">你离家第 {{ today.away.days + 1 }} 天</span>
          <span v-else-if="whereabouts">在{{ whereabouts }}</span>
          <span v-if="today.period.label">{{ today.period.label }}</span>
        </div>
        <p v-if="activityNotice" class="life-status" role="status">{{ activityNotice }}</p>
        <p v-else-if="latestActivity" class="life-status" :title="latestActivity.detail">
          小屋模拟 · {{ latestActivity.label }}
        </p>
        <div v-if="days" class="life-controls">
          <button
            type="button"
            class="btn-quiet"
            :disabled="!days.hasOlder"
            aria-label="更早"
            @click="pick(selection.page, selection.offset + 1)"
          >
            <ChevronLeft :size="16" aria-hidden="true" />
          </button>
          <strong>{{ days.label }}</strong>
          <button
            type="button"
            class="btn-quiet"
            :disabled="selection.offset === 0"
            aria-label="更近"
            @click="pick(selection.page, selection.offset - 1)"
          >
            <ChevronRight :size="16" aria-hidden="true" />
          </button>
        </div>
        <p v-if="today?.truncated" class="faint">今天记录较多，只显示最近 {{ todayShownLimit }} 条。</p>
        <p v-if="!items.length && !viewReason && !latestActivity" class="muted">
          {{ days?.chronicle[0] ?? '今天还没有可核对的日常片段。' }}
        </p>
        <ul v-else-if="items.length" class="life-list">
          <li v-for="item in items" :key="item.id">
            <div class="life-item-label">
              <time :datetime="new Date(item.at).toISOString()">{{ clock.format(item.at) }}</time>
              <span>{{ kindNames[item.kind] }}</span>
            </div>
            <strong>{{ item.title }}</strong>
            <!-- 共创只保留标题级摘要：即使载荷带了正文也不在这里展开。 -->
            <p v-if="item.text && item.kind !== 'story'">{{ item.text }}</p>
            <button
              v-if="item.sourceId && item.roleId === roleId && item.room === 'desktop'"
              type="button"
              class="btn-quiet"
              @click="inspectSource(item)"
            >
              核对原文
            </button>
          </li>
        </ul>
      </template>
    </template>
  </section>
</template>

<style scoped>
.life-pane {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 8px 18px;
  scrollbar-gutter: stable;
}

.life-header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  padding: 12px 4px;
}

.life-heading {
  flex: 1;
  min-width: 120px;
}

.life-heading h2,
.life-list h3 {
  margin: 0;
}

.life-controls,
.life-status,
.life-item-label {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}

.life-controls [aria-pressed='true'] {
  background: var(--accent-primary-soft);
  color: var(--accent-primary);
}

.life-status,
.life-item-label {
  color: var(--ink-secondary);
}

.life-item-label {
  gap: 12px;
  margin-bottom: 4px;
  font-size: 12px;
}

.life-list {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.life-list > li {
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--glass-border);
  background: var(--glass-pane-soft);
  overflow-wrap: anywhere;
}

.life-list p {
  margin: 4px 0;
  white-space: pre-wrap;
}

.life-highlights {
  margin: 6px 0;
  padding-inline-start: 18px;
}
</style>
