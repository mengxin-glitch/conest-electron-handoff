<script setup lang="ts">
import {onBeforeUnmount, ref, shallowRef, useId, watch} from 'vue';
import {invokeStudio, subscribeStudioChange} from '@/api/studio';
import type {
  RecallBasisResult,
  RecallEvidenceState,
  RecallLookupArgs,
  RecallSourceReference,
} from '../../../../desktop/ipc/studio-api';

interface OpenSource {
  itemIndex: number;
  id: string;
  body?: string;
  error?: string;
}

const props = defineProps<RecallLookupArgs>();
const panelId = useId();
const expanded = ref(false);
const basis = shallowRef<RecallBasisResult>();
const basisError = ref('');
const source = shallowRef<OpenSource>();
let evidenceRevision = 0;
let unsubscribe: (() => void) | undefined;

const stateLabels: Record<RecallEvidenceState, string> = {
  current: '当前有效',
  superseded: '已更正',
  withdrawn: '已撤回',
  unavailable: '暂不可核对',
};

const scope = () => ({roleId: props.roleId, room: props.room, messageId: props.messageId});

function clearEvidence() {
  evidenceRevision++;
  basis.value = undefined;
  basisError.value = '';
  source.value = undefined;
}

async function loadBasis() {
  clearEvidence();
  const revision = evidenceRevision;
  try {
    const result = await invokeStudio('recall.basis', scope());
    if (revision === evidenceRevision) basis.value = result;
  } catch {
    if (revision === evidenceRevision) basisError.value = '本轮依据暂不可核对，收起后可重试。';
  }
}

function close() {
  expanded.value = false;
  unsubscribe?.();
  unsubscribe = undefined;
  clearEvidence();
}

function toggle() {
  if (expanded.value) {
    close();
    return;
  }
  expanded.value = true;
  unsubscribe = subscribeStudioChange(() => void loadBasis());
  void loadBasis();
}

function isOpen(itemIndex: number, id: string) {
  return source.value?.itemIndex === itemIndex && source.value.id === id;
}

function hideItem(itemIndex: number, state: Exclude<RecallEvidenceState, 'current'>) {
  const result = basis.value;
  if (!result) return;
  basis.value = {
    ...result,
    items: result.items.map((item, index) =>
      index === itemIndex ? {...item, state, content: undefined, sources: []} : item
    ),
  };
  source.value = undefined;
}

async function toggleSource(itemIndex: number, reference: RecallSourceReference) {
  if (isOpen(itemIndex, reference.id)) {
    source.value = undefined;
    return;
  }
  const selection: OpenSource = {itemIndex, id: reference.id};
  source.value = selection;
  try {
    const result = await invokeStudio('recall.source', {...scope(), sourceId: reference.id});
    if (source.value !== selection) return;
    if (result.state !== 'current' || result.version !== reference.version) {
      hideItem(itemIndex, result.state === 'current' ? 'unavailable' : result.state);
      return;
    }
    source.value = result.body
      ? {...selection, body: result.body}
      : {...selection, error: '这份来源没有可显示的原话。'};
  } catch {
    if (source.value !== selection) return;
    clearEvidence();
    basisError.value = '来源暂不可核对，收起后可重试。';
  }
}

watch(() => [props.roleId, props.room, props.messageId], close, {flush: 'sync'});
onBeforeUnmount(close);
</script>

<template>
  <div class="turn-recall" :data-message-id="messageId">
    <button
      type="button"
      class="recall-toggle"
      aria-label="本轮记忆依据"
      :aria-controls="panelId"
      :aria-expanded="expanded"
      @click="toggle"
    >
      本轮记忆依据
    </button>
    <div :id="panelId" v-show="expanded" class="recall-evidence">
      <p v-if="expanded && !basis" role="status">{{ basisError || '正在核对本轮记忆依据…' }}</p>
      <template v-if="basis">
        <p v-if="!basis.items.length">
          {{ basis.decision === 'clarify' ? '本轮需进一步确认，未带入记忆。' : '本轮未带入记忆。' }}
        </p>
        <ul v-else>
          <li v-for="(item, index) in basis.items" :key="index">
            <div class="recall-item-meta">
              <strong v-if="item.state === 'current'">{{ item.label }}</strong>
              <span>第 {{ item.version }} 版 · {{ stateLabels[item.state] }}</span>
            </div>
            <template v-if="item.state === 'current'">
              <p v-if="item.content" class="recall-text">{{ item.content }}</p>
              <div v-for="(reference, sourceIndex) in item.sources" :key="reference.id">
                <button
                  type="button"
                  class="recall-toggle"
                  aria-label="核对来源原话"
                  :aria-expanded="isOpen(index, reference.id)"
                  :aria-controls="`${panelId}-${index}-${sourceIndex}`"
                  @click="toggleSource(index, reference)"
                >
                  核对来源原话{{ item.sources.length > 1 ? ` ${sourceIndex + 1}` : '' }} · 第 {{ reference.version }} 版
                </button>
                <div :id="`${panelId}-${index}-${sourceIndex}`" v-show="isOpen(index, reference.id)">
                  <template v-if="source?.itemIndex === index && source.id === reference.id">
                    <blockquote v-if="source.body" class="recall-text">{{ source.body }}</blockquote>
                    <p v-else role="status">{{ source.error || '正在核对来源原话…' }}</p>
                  </template>
                </div>
              </div>
            </template>
          </li>
        </ul>
      </template>
    </div>
  </div>
</template>

<style scoped>
.turn-recall {
  min-width: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--ink-secondary);
}

.recall-toggle {
  min-height: 24px;
  border: 0;
  padding: 0 6px;
  color: inherit;
  background: transparent;
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 3px;
  cursor: pointer;
}

.recall-evidence {
  padding: 8px 10px;
  border: 1px solid var(--glass-border);
  border-radius: var(--radius-sm);
  background: var(--glass-pane-soft);
}

.recall-evidence ul {
  display: grid;
  gap: 7px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.recall-item-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0 8px;
}

.recall-evidence p,
.recall-evidence blockquote {
  margin: 0;
}

.recall-text {
  color: var(--ink-primary);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.recall-evidence blockquote {
  padding-inline-start: 8px;
  border-inline-start: 2px solid var(--glass-border);
}
</style>
