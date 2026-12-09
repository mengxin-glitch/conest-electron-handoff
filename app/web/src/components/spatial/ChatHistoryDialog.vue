<script setup lang="ts">
import {nextTick, onBeforeUnmount, ref, useId} from 'vue';
import {History, Search, X} from 'lucide-vue-next';
import {invokeStudio} from '@/api/studio';
import {errorMessage, formatDateTime} from '@/utils/format';
import type {PrivateHistoryMatch, PrivateHistoryMessage, PrivateScopeArgs} from '../../../../desktop/ipc/studio-api';

const props = defineProps<{scope: PrivateScopeArgs; partner: string; topic: string}>();
const titleId = useId();
const dialog = ref<HTMLDialogElement | null>(null);
const scroll = ref<HTMLElement | null>(null);
const mode = ref<'latest' | 'older' | 'matches' | 'located'>('latest');
const messages = ref<PrivateHistoryMessage[]>([]);
const matches = ref<PrivateHistoryMatch[]>([]);
const older = ref<string | null>(null);
const moreMatches = ref<string | null>(null);
const query = ref('');
const searched = ref('');
const locatedId = ref<string | null>(null);
const busy = ref(false);
const error = ref('');
let sequence = 0;

async function read<T>(action: () => Promise<T>, apply: (result: T) => void, position?: () => void) {
  const request = ++sequence;
  const current = () => request === sequence && dialog.value?.open;
  busy.value = true;
  error.value = '';
  try {
    const result = await action();
    if (!current()) return;
    apply(result);
    await nextTick();
    if (current()) position?.();
  } catch (cause) {
    if (current()) error.value = errorMessage(cause, '聊天记录暂时无法读取，请重试。');
  } finally {
    if (current()) busy.value = false;
  }
}

function scrollToEnd() {
  if (scroll.value) scroll.value.scrollTop = scroll.value.scrollHeight;
}

function loadPage(before: string | null = null) {
  void read(
    () => invokeStudio('private.history.page', {...props.scope, ...(before ? {before} : {})}),
    page => {
      messages.value = page.messages;
      older.value = page.older;
      mode.value = before ? 'older' : 'latest';
      locatedId.value = null;
    },
    scrollToEnd
  );
}

function open() {
  if (!dialog.value || dialog.value.open) return;
  reset();
  dialog.value.showModal();
  loadPage();
}

function search(before: string | null = null) {
  const phrase = before ? searched.value : query.value.trim();
  if (!phrase) return;
  void read(
    () => invokeStudio('private.history.search', {...props.scope, query: phrase, ...(before ? {before} : {})}),
    page => {
      matches.value = before ? [...matches.value, ...page.results] : page.results;
      moreMatches.value = page.older;
      searched.value = phrase;
      mode.value = 'matches';
    },
    () => {
      if (!before && scroll.value) scroll.value.scrollTop = 0;
    }
  );
}

function locate(messageId: string) {
  void read(
    () => invokeStudio('private.history.around', {...props.scope, messageId}),
    page => {
      if (!page.messages.some(row => row.id === messageId)) throw new Error('这条原话当前无法定位。');
      messages.value = page.messages;
      older.value = page.older;
      locatedId.value = messageId;
      mode.value = 'located';
    },
    () => {
      const target = scroll.value?.querySelector<HTMLElement>('[data-history-located]');
      target?.scrollIntoView({block: 'center'});
      target?.focus({preventScroll: true});
    }
  );
}

function showMatches() {
  error.value = '';
  mode.value = 'matches';
}

function reset() {
  if (dialog.value?.open) return;
  sequence++;
  busy.value = false;
  mode.value = 'latest';
  messages.value = [];
  matches.value = [];
  older.value = null;
  moreMatches.value = null;
  query.value = '';
  searched.value = '';
  locatedId.value = null;
  error.value = '';
}

onBeforeUnmount(() => {
  sequence++;
  dialog.value?.close();
});
</script>

<template>
  <button
    type="button"
    class="btn-quiet btn-icon history-trigger"
    title="聊天记录"
    aria-label="聊天记录"
    aria-haspopup="dialog"
    @click="open"
  >
    <History :size="16" aria-hidden="true" />
  </button>

  <dialog ref="dialog" class="dialog-panel chat-history" :aria-labelledby="titleId" @close="reset">
    <header class="row-between">
      <div>
        <h3 :id="titleId">聊天记录</h3>
        <small class="faint">{{ partner }} · {{ topic }}</small>
      </div>
      <button type="button" class="btn-quiet btn-icon" aria-label="关闭聊天记录" @click="dialog?.close()">
        <X :size="16" aria-hidden="true" />
      </button>
    </header>

    <form class="history-search" role="search" @submit.prevent="search()">
      <input v-model="query" type="search" maxlength="100" placeholder="输入原话中的几个字" aria-label="搜索本段聊天" />
      <button type="submit" class="btn-soft btn-sm" :disabled="busy || !query.trim()">
        <Search :size="14" aria-hidden="true" />
        搜索
      </button>
    </form>

    <div class="history-nav">
      <button v-if="mode !== 'latest'" type="button" class="btn-quiet btn-sm" :disabled="busy" @click="loadPage()">
        回到最新
      </button>
      <button v-if="mode === 'located'" type="button" class="btn-quiet btn-sm" :disabled="busy" @click="showMatches">
        返回搜索结果
      </button>
      <button
        v-if="mode !== 'matches' && older"
        type="button"
        class="btn-soft btn-sm"
        :disabled="busy"
        @click="loadPage(older)"
      >
        更早消息
      </button>
      <div v-if="busy || error" role="status" class="history-status">{{ error || '正在读取聊天记录…' }}</div>
      <button
        v-if="error && mode === 'latest' && !messages.length"
        type="button"
        class="btn-quiet btn-sm"
        :disabled="busy"
        @click="loadPage()"
      >
        重试
      </button>
    </div>

    <div ref="scroll" class="history-scroll">
      <template v-if="mode === 'matches'">
        <p v-if="!busy && !matches.length" class="history-empty">没有找到「{{ searched }}」。</p>
        <button
          v-for="match in matches"
          :key="match.id"
          type="button"
          class="history-match"
          :disabled="busy"
          @click="locate(match.id)"
        >
          <small class="faint">
            {{ match.speaker === 'assistant' ? partner : '我' }} · {{ formatDateTime(match.created) }}
          </small>
          <span>{{ match.snippet }}</span>
        </button>
        <button v-if="moreMatches" type="button" class="btn-soft btn-sm" :disabled="busy" @click="search(moreMatches)">
          更早的搜索结果
        </button>
      </template>
      <template v-else>
        <p v-if="!busy && !error && !messages.length" class="history-empty">这个主题还没有消息。</p>
        <article
          v-for="message in messages"
          :key="message.id"
          class="history-message"
          :data-history-located="locatedId === message.id ? '' : undefined"
          :tabindex="locatedId === message.id ? -1 : undefined"
        >
          <header class="history-meta">
            <strong>{{ message.speaker === 'assistant' ? partner : '我' }}</strong>
            <time class="faint">{{ formatDateTime(message.created) }}</time>
            <small v-if="message.recallState !== 'available'" class="faint">仅供查看</small>
          </header>
          <p>{{ message.content }}</p>
        </article>
      </template>
    </div>
  </dialog>
</template>

<style scoped>
.history-trigger {
  flex: 0 0 auto;
}

.chat-history {
  width: min(660px, calc(100vw - 32px));
  height: min(600px, calc(100vh - 48px));
  max-height: none;
  margin: auto;
  color: var(--ink-primary);
}

.chat-history[open] {
  display: grid;
  grid-template-rows: auto auto auto minmax(0, 1fr);
  gap: 12px;
}

.chat-history::backdrop {
  background: var(--glass-backdrop);
  backdrop-filter: blur(7px);
}

.history-search {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
}

.history-nav,
.history-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.history-nav:empty {
  display: none;
}

.history-status,
.history-empty,
.history-meta {
  font-size: 12px;
  color: var(--ink-secondary);
}

.history-scroll {
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  grid-row: 4;
  padding-right: 8px;
}

.history-message,
.history-match {
  width: 100%;
  padding: 10px 12px;
  border-bottom: 1px solid var(--glass-border);
  color: inherit;
  text-align: left;
  overflow-wrap: anywhere;
}

.history-match {
  display: block;
  background: transparent;
}

.history-message p,
.history-match span {
  display: block;
  margin: 4px 0 0;
  white-space: pre-wrap;
}

.history-match:hover,
.history-message[data-history-located] {
  background: var(--accent-primary-soft);
  border-radius: var(--radius-sm);
}
</style>
