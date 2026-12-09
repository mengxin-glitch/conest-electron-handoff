<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import {vAutoAnimate} from '@formkit/auto-animate/vue';
import {
  Feather,
  Globe,
  MessageSquarePlus,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-vue-next';
import LiquidTiltCard from '@/components/liquid/LiquidTiltCard.vue';
import MagneticButton from '@/components/liquid/MagneticButton.vue';
import ToggleSwitch from '@/components/ui/ToggleSwitch.vue';
import {hasStudioBridge, invokeStudio} from '@/api/studio';
import {useStudioStore} from '@/stores/studio';
import {useChatStore} from '@/stores/chat';
import {errorMessage, formatDateTime} from '@/utils/format';

interface WebReadItem {
  id: string;
  title?: string;
  url?: string;
  requestedUrl?: string;
  created?: number;
  textHash?: string;
  summary?: {text?: string} | null;
}

interface StoryViewData {
  work?: {
    id: string;
    version: number;
    title?: string;
    plan?: {title: string} | null;
    status?: string;
    userPaused?: boolean;
    allowMemory?: boolean;
  } | null;
  usable?: boolean;
  reason?: string | null;
  drafts?: Array<{taskId: string; number: number; title?: string; excerpt?: string}>;
}

interface SavedDraft {
  number: number;
  body: string;
  usable: boolean;
}
const props = defineProps<{
  mode: 'study' | 'story';
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'discuss', text: string): void;
}>();

const studio = useStudioStore();
const chat = useChatStore();
const urlInput = ref('');
const reads = ref<WebReadItem[]>([]);
const story = ref<StoryViewData | null>(null);
const storyInput = ref('');
const allowMemory = ref(false);
const busy = ref('');
const savedDraft = ref<SavedDraft | null>(null);
const original = computed(() => studio.snapshot.integration?.originalTrial);
const storyTitle = computed(() => story.value?.work?.plan?.title || story.value?.work?.title || '当前共创作品');
let loadSeq = 0;

const canWrite = computed(
  () =>
    (studio.hostConnected || studio.previewDemo) &&
    !studio.safeModeActive &&
    !studio.isArchive &&
    !studio.isIsolated &&
    !studio.externalBlocked &&
    !studio.snapshot.withdrawals?.blocked
);
const canControlStory = computed(
  () => canWrite.value && (!original.value || (
    story.value?.work?.id === original.value.storyId && studio.selectedRole?.id === original.value.roleId
  ))
);

async function load() {
  const seq = ++loadSeq;
  const role = studio.selectedRole;
  savedDraft.value = null;
  if (!role) return;

  if (!hasStudioBridge()) {
    if (studio.previewDemo) {
      const now = Date.now();
      if (!reads.value.length) {
        reads.value = [
          {
            id: 'web-demo-1',
            title: 'Spatial UI & Liquid Glass Design Notes',
            url: 'https://developer.apple.com/design/human-interface-guidelines',
            created: now - 25 * 60_000,
            summary: {
              text: '液态玻璃强调背后环境光影的折射层次、顶部边缘镜面高光，以及克制的空间景深与物理弹簧反馈。',
            },
          },
        ];
      }
      if (!story.value) {
        story.value = {
          work: {
            id: 'demo-story-1',
            version: 2,
            title: '《潮汐灯塔与蓝纸船》',
            status: '进行中',
            userPaused: false,
            allowMemory: true,
          },
          drafts: [
            {
              taskId: 'd-2',
              number: 2,
              excerpt:
                '傍晚的雾气顺着石阶爬上灯塔二层，小鲸鱼把折好的蓝纸船轻轻放在铜灯罩旁，借着微暖的光记录下三段潮声。',
            },
          ],
        };
      }
    }
    return;
  }

  try {
    if (props.mode === 'study') {
      const list = await invokeStudio('web.list', {roleId: role.id, room: studio.selectedRoom});
      if (seq === loadSeq) reads.value = Array.isArray(list) ? (list as unknown as WebReadItem[]) : [];
    } else {
      const current = await invokeStudio('story.view', {roleId: role.id, room: 'desktop'}) as unknown as StoryViewData;
      if (seq !== loadSeq) return;
      story.value = current;
      allowMemory.value = current.work?.allowMemory === true;
    }
  } catch (error) {
    if (seq === loadSeq) studio.pushToast(errorMessage(error, '读取资料失败'), 'error');
  }
}

watch(
  () => [props.mode, studio.selectedRole?.id, studio.selectedRoom, studio.previewDemo] as const,
  () => {
    reads.value = [];
    story.value = null;
    storyInput.value = '';
    void load();
  },
  {immediate: true}
);

watch(
  () => chat.isBusy,
  (busy, wasBusy) => {
    if (props.mode === 'story' && wasBusy && !busy && !savedDraft.value) void load();
  }
);

async function showDraft(taskId: string) {
  const roleId = studio.selectedRole?.id;
  const work = story.value?.work;
  if (!roleId || !work) return;
  const seq = loadSeq;
  busy.value = 'draft';
  try {
    const draft = await invokeStudio('story.draft', {roleId, storyId: work.id, taskId}) as unknown as SavedDraft;
    if (seq === loadSeq) savedDraft.value = draft;
  } catch (error) {
    if (seq === loadSeq) studio.pushToast(errorMessage(error, '查看稿件失败'), 'error');
  } finally {
    busy.value = '';
  }
}

async function readPage() {
  const role = studio.selectedRole;
  const url = urlInput.value.trim();
  if (!role || !url) return;
  if (!hasStudioBridge() && studio.previewDemo) {
    reads.value = [
      {
        id: `web-${Date.now()}`,
        title: `网页摘录 · ${url.replace(/^https?:\/\//, '').slice(0, 42)}`,
        url,
        created: Date.now(),
        summary: {text: '已建立原文 SHA 指纹（示例沙箱），点击下方即可直接拉入当前对话一起讨论。'},
      },
      ...reads.value,
    ];
    urlInput.value = '';
    studio.pushToast('已抓取网页原文并登记指纹（示例沙箱）', 'success');
    return;
  }
  busy.value = 'read';
  try {
    await invokeStudio('web.read', {roleId: role.id, room: studio.selectedRoom, url});
    urlInput.value = '';
    studio.pushToast('已抓取网页原文并登记溯源指纹', 'success');
    await load();
  } catch (error) {
    studio.pushToast(errorMessage(error, '读取网页失败'), 'error');
  } finally {
    busy.value = '';
  }
}

async function withdrawRead(item: WebReadItem) {
  const role = studio.selectedRole;
  if (!role) return;
  if (!hasStudioBridge() && studio.previewDemo) {
    reads.value = reads.value.filter(r => r.id !== item.id);
    studio.pushToast('已撤回该网页来源（示例沙箱）', 'info');
    return;
  }
  try {
    await invokeStudio('web.withdraw', {roleId: role.id, room: studio.selectedRoom, readId: item.id});
    studio.pushToast('已撤回该网页来源及关联学习记录', 'info');
    await load();
  } catch (error) {
    studio.pushToast(errorMessage(error, '撤回失败'), 'error');
  }
}

async function startOrToggleStory() {
  const role = studio.selectedRole;
  if (!role) return;
  const work = story.value?.work;
  if (!canControlStory.value) return;
  if (!hasStudioBridge() && studio.previewDemo) {
    if (work) {
      story.value = {
        ...story.value,
        work: {...work, userPaused: !work.userPaused},
      };
      studio.pushToast(work.userPaused ? '已恢复故事共创' : '已暂缓故事共创', 'info');
    }
    return;
  }
  busy.value = 'story';
  try {
    if (work) {
      await invokeStudio('story.control', {
        roleId: role.id,
        room: 'desktop',
        storyId: work.id,
        expectedVersion: work.version,
        userPaused: !work.userPaused,
      });
    } else {
      await invokeStudio('story.start', {
        roleId: role.id,
        room: 'desktop',
        expectedVersion: 0,
        allowMemory: allowMemory.value,
      });
    }
    await load();
  } catch (error) {
    studio.pushToast(errorMessage(error, '更新共创状态失败'), 'error');
  } finally {
    busy.value = '';
  }
}

async function sendToStory() {
  const work = story.value?.work;
  const text = storyInput.value;
  if (!work || work.userPaused || story.value?.usable === false || !canControlStory.value || chat.isBusy) return;
  const roleId = studio.selectedRole?.id;
  if (await chat.sendMessage({id: work.id, text}) && studio.selectedRole?.id === roleId && storyInput.value === text) {
    storyInput.value = '';
  }
}
</script>

<template>
  <LiquidTiltCard :max-tilt="1.5" elevated class="fused-capsule">
    <div class="capsule-body">
      <header class="row-between">
        <div class="row">
          <span class="mod-badge" :class="mode === 'story' ? 'warm' : 'blue'">
            <Globe v-if="mode === 'study'" :size="14" />
            <Feather v-else :size="14" />
          </span>
          <div>
            <strong>{{ mode === 'study' ? '网页共读摘录浮台' : '故事共创手稿浮台' }}</strong>
            <small class="faint block-sub">
              {{
                mode === 'study'
                  ? '零脚本安全抓取原文哈希，可直接带入对话共读'
                  : '从这里给当前作品发消息'
              }}
            </small>
          </div>
        </div>
        <button type="button" class="btn-quiet btn-icon" aria-label="收起浮台" @click="emit('close')">
          <X :size="15" />
        </button>
      </header>

      <!-- Web Study Inline Module -->
      <template v-if="mode === 'study'">
        <form v-if="canWrite" class="inline-bar" @submit.prevent="readPage">
          <input
            v-model="urlInput"
            type="url"
            required
            placeholder="粘贴公开 HTTPS 文章地址，直接拉入当前共读生态..."
          />
          <MagneticButton variant="primary" size="sm" :disabled="busy === 'read'" @click="readPage">
            <Globe :size="12" />
            <span>{{ busy === 'read' ? '抓取中' : '共读网页' }}</span>
          </MagneticButton>
        </form>

        <div v-auto-animate="{duration: 200}" class="items-scroll">
          <div v-if="!reads.length" class="faint empty-inline">粘贴一个公开网址，即可和伙伴一起精读并生成溯源摘要。</div>
          <article v-for="item in reads.slice(0, 3)" :key="item.id" class="inline-item">
            <div class="row-between">
              <strong class="item-title">{{ item.title || item.url }}</strong>
              <small class="faint mono">{{ formatDateTime(item.created) }}</small>
            </div>
            <p v-if="item.summary?.text" class="item-excerpt">{{ item.summary.text }}</p>
            <div class="row">
              <button
                type="button"
                class="btn-quiet btn-sm accent-link"
                @click="emit('discuss', `我们一起聊聊这篇网页里提到的内容吧：「${item.title || item.url}」`)"
              >
                <MessageSquarePlus :size="12" />
                <span>带入对话讨论</span>
              </button>
              <button v-if="canWrite" type="button" class="btn-quiet btn-sm" @click="withdrawRead(item)">
                <RotateCcw :size="12" />
                <span>撤回</span>
              </button>
            </div>
          </article>
        </div>
      </template>

      <!-- Story Co-Creation Inline Module -->
      <template v-else>
        <div v-if="story?.work" class="story-strip">
          <div class="row-between">
            <div class="row">
              <strong class="story-name">{{ storyTitle }}</strong>
              <span class="pill" :class="story.work.userPaused ? 'pill-warn' : 'pill-ok'">
                {{ story.work.userPaused ? '已暂缓' : story.work.status || '进行中' }}
              </span>
              <span class="pill mono">v{{ story.work.version }}</span>
            </div>
            <div class="row">
              <button
                v-if="canControlStory"
                type="button"
                class="btn-sm"
                :disabled="!!busy"
                @click="startOrToggleStory"
              >
                <Play v-if="story.work.userPaused" :size="12" />
                <Pause v-else :size="12" />
                <span>{{ story.work.userPaused ? '恢复' : '暂缓' }}</span>
              </button>
            </div>
          </div>

          <form
            v-if="studio.hostConnected && canControlStory && studio.selectedRoom === 'desktop' && !story.work.userPaused"
            class="inline-bar"
            aria-label="故事共创"
            @submit.prevent="sendToStory"
          >
            <input
              v-model="storyInput"
              type="text"
              aria-label="共创留言"
              placeholder="这一幕想写什么？"
              maxlength="10000"
              :disabled="chat.isBusy || story.usable === false"
            />
            <button type="submit" class="btn-primary btn-sm" :disabled="chat.isBusy || !storyInput.trim() || story.usable === false">
              发送到共创
            </button>
          </form>

          <p v-if="story.drafts?.[0]?.excerpt" class="story-excerpt">
            「第 {{ story.drafts[0].number ?? 1 }} 稿」{{ story.drafts[0].excerpt }}
          </p>
          <p v-if="story.reason" class="muted">{{ story.reason }}</p>
          <div v-if="studio.hostConnected && story.drafts?.length" class="row">
            <button
              v-for="draft in story.drafts"
              :key="draft.taskId"
              type="button"
              class="btn-quiet btn-sm"
              :disabled="!!busy"
              @click="showDraft(draft.taskId)"
            >
              查看第 {{ draft.number }} 稿
            </button>
          </div>
          <section v-if="savedDraft" class="stack-xs">
            <div class="row-between">
              <strong>第 {{ savedDraft.number }} 稿</strong>
              <button type="button" class="btn-quiet btn-sm" @click="savedDraft = null">收起原稿</button>
            </div>
            <small v-if="!savedDraft.usable" class="muted">依据已变化 · 仅供查阅</small>
            <p class="story-excerpt">{{ savedDraft.body }}</p>
          </section>
        </div>

        <div v-else-if="!original" class="row-between">
          <ToggleSwitch v-model="allowMemory" label="允许记录共创观测记忆" />
          <MagneticButton v-if="canWrite" variant="primary" size="sm" :disabled="!!busy" @click="startOrToggleStory">
            <Sparkles :size="12" />
            <span>开启共创</span>
          </MagneticButton>
        </div>
        <p v-else class="muted">请选择与旧资料绑定的伙伴，查看这次试接的原作品。</p>
      </template>
    </div>
  </LiquidTiltCard>
</template>

<style scoped>
.fused-capsule {
  margin-bottom: 12px;
}

.capsule-body {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.mod-badge {
  width: 30px;
  height: 30px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.mod-badge.blue {
  background: var(--accent-primary-soft);
  color: var(--accent-primary);
}

.mod-badge.warm {
  background: var(--accent-warm-soft);
  color: var(--accent-warm);
}

.block-sub {
  display: block;
}

.inline-bar {
  display: flex;
  align-items: center;
  gap: 8px;
}

.items-scroll {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 155px;
  overflow-y: auto;
}

.empty-inline {
  font-size: 12px;
  padding: 8px 2px;
}

.inline-item,
.story-strip {
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--glass-pane-soft);
  border: 1px solid var(--glass-border);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.item-title {
  font-size: 13px;
}

.item-excerpt {
  font-size: 12.5px;
  color: var(--ink-secondary);
  line-height: 1.5;
}

.accent-link {
  color: var(--accent-primary);
  padding: 0 6px;
}

.story-name {
  font-family: var(--font-serif);
  font-size: 15px;
}

.story-excerpt {
  font-family: var(--font-serif);
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--ink-secondary);
}
</style>
