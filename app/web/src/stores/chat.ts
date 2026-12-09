import {computed, reactive, ref, watch} from 'vue';
import {defineStore} from 'pinia';
import {hasStudioBridge, invokeStudio, StudioClientError, subscribeTurnEvent} from '@/api/studio';
import type {
  MemoryCandidateRecord,
  MemoryCandidateReviewArgs,
  PrivateScopeArgs,
  StudioTurnStreamEvent,
} from '../../../desktop/ipc/studio-api';
import type {ChatMessage, ConversationDetail, ConversationRoom, HistoryPayload, MemoryRecord} from '@/types/models';
import {errorMessage} from '@/utils/format';
import {
  acceptedReplyNotice,
  acceptNumberedTurn,
  checkNumberedTurn,
  confirmNumberedReply,
  forgetSubmission,
  isTurnInProgress,
  pendingSubmission,
  recoveredTurnNotice,
  rememberSubmission,
  sameTurnInput,
  UnconfirmedTurnError,
  type PendingTurn,
  type TurnInput,
} from './numberedTurn';
import {getOrCreatePreviewDemoChat} from './previewDemo';
import {createPrivateDraftWrites, type PrivateDraftBuffer} from './privateDraft';
import {useStudioStore} from './studio';

export interface PendingAttachment {
  id: string;
  name: string;
}

interface ActiveStream {
  turnId: string;
  roleId: string;
  room: string;
  text: string;
}

interface Composer extends PrivateDraftBuffer {
  quote: {id: string; text: string} | null;
  attachments: PendingAttachment[];
  requestMemoryCandidate: boolean;
  turnNotice: string;
  reselectAttachments: boolean;
  pending?: PendingTurn;
}

function unconfirmedChatReceipt(cause?: unknown) {
  return new Error('消息保存状态待核对，草稿已保留。请先核对聊天记录。', {cause});
}

function missingReceiptNotice(needsAttachment: boolean) {
  return (
    '暂未查到上一条消息的保存回执。' + (needsAttachment ? '请重新选择附图，或取消附图。' : '再次发送会先核对原编号。')
  );
}

export const useChatStore = defineStore('chat', () => {
  const studio = useStudioStore();
  const canAutosaveDraft = () =>
    studio.hostConnected && studio.snapshot.integration?.standalone === true && studio.canEditWorkspace;
  const draftWrites = createPrivateDraftWrites(canAutosaveDraft);

  const loading = ref(false);
  const messages = ref<ChatMessage[]>([]);
  const recallMessageIds = ref(new Set<string>());
  const rooms = ref<ConversationRoom[]>([]);
  const memories = ref<MemoryRecord[]>([]);
  const candidates = ref<MemoryCandidateRecord[]>([]);
  const conversation = ref<ConversationDetail | null>(null);
  const composers = new Map<string, Composer>();
  const streams = reactive(new Map<string, ActiveStream>());
  const scopeKey = (roleId: string, room: string) => JSON.stringify([roleId, room]);
  const selectedKey = computed(() => scopeKey(studio.selectedRole?.id ?? '', studio.selectedRoom));
  const composer = computed(() => {
    const key = selectedKey.value;
    let state = composers.get(key);
    if (!state) {
      state = reactive<Composer>({
        text: '',
        quote: null,
        attachments: [],
        requestMemoryCandidate: false,
        sending: false,
        turnNotice: '',
        reselectAttachments: false,
      });
      composers.set(key, state);
    }
    return state;
  });
  const draft = computed({
    get: () => composer.value.text,
    set: value => {
      const state = composer.value;
      state.text = value;
      state.draftEdited = true;
      state.draftError = '';
      draftWrites.schedule(state);
    },
  });
  const draftStatus = computed(() => {
    const state = composer.value;
    if (!canAutosaveDraft() || !state.draftEditable || state.sending) return '';
    if (state.pending?.text === state.text.trim()) return '';
    if (state.draftError) return `草稿未保存。${state.draftError}`;
    if (state.text === state.syncedDraft) return state.text ? '草稿已保存' : '';
    return '草稿待保存';
  });
  const quote = computed({
    get: () => composer.value.quote,
    set: value => {
      composer.value.quote = value;
    },
  });
  const attachments = computed(() => composer.value.attachments);
  const requestMemoryCandidate = computed({
    get: () => composer.value.requestMemoryCandidate,
    set: value => {
      composer.value.requestMemoryCandidate = value;
    },
  });
  const sending = computed(() => composer.value.sending);
  const turnNotice = computed(() => composer.value.turnNotice);
  const needsAttachmentReselection = computed(
    () => composer.value.reselectAttachments && composer.value.attachments.length === 0
  );
  const activeStream = computed(() => streams.get(selectedKey.value) ?? null);
  const originalScope = computed<PrivateScopeArgs | null>(() => {
    const binding = studio.snapshot.integration?.originalTrial;
    if (!binding || !studio.isSelectedConversation(binding.roleId, 'desktop')) return null;
    if (conversation.value?.id !== binding.conversationId || conversation.value.state !== 'active') return null;
    return {roleId: binding.roleId, room: 'desktop', conversationId: binding.conversationId};
  });
  const privateHistoryScope = computed<PrivateScopeArgs | null>(() => {
    const conv = conversation.value;
    if (
      conv?.channel !== 'desktop' ||
      conv.kind !== 'private' ||
      !conv.verifiedAudience ||
      conv.worldId ||
      !studio.isSelectedConversation(conv.role_id, conv.room)
    ) {
      return null;
    }
    return {roleId: conv.role_id, room: conv.room, conversationId: conv.id};
  });
  const numberedScope = computed<PrivateScopeArgs | null>(() => {
    const integration = studio.snapshot.integration;
    if (integration?.originalTrial) return originalScope.value;
    return integration?.review && conversation.value?.state === 'active' ? privateHistoryScope.value : null;
  });
  const draftScope = computed<PrivateScopeArgs | null>(() => {
    const integration = studio.snapshot.integration;
    if (integration?.originalTrial) return originalScope.value;
    if (!integration?.daily) return integration?.standalone ? numberedScope.value : null;
    const conv = conversation.value;
    return conv?.channel === 'desktop' ? {roleId: conv.role_id, room: conv.room, conversationId: conv.id} : null;
  });

  let loadSeq = 0;
  let unsubTurn: (() => void) | null = null;
  const demoStreamTimers = new Map<string, number>();

  watch(
    selectedKey,
    () => {
      loadSeq++;
      loading.value = false;
      messages.value = [];
      recallMessageIds.value.clear();
      rooms.value = [];
      candidates.value = [];
      memories.value = [];
      conversation.value = null;
    },
    {flush: 'sync'}
  );

  const isBusy = computed(() => {
    const roleId = studio.selectedRole?.id;
    if (!roleId) return sending.value;
    const key = `${roleId}|${studio.selectedRoom}`;
    return sending.value || !!activeStream.value || studio.snapshot.busy.includes(key);
  });

  const streamingText = computed(() => activeStream.value?.text ?? null);

  function handleTurnEvent(event: StudioTurnStreamEvent) {
    if (event.type === 'turn:start') {
      streams.set(scopeKey(event.roleId, event.room), {
        turnId: event.turnId,
        roleId: event.roleId,
        room: event.room,
        text: '',
      });
      return;
    }
    const stream = [...streams.values()].find(item => item.turnId === event.turnId);
    if (!stream) return;
    if (event.type === 'turn:delta') {
      stream.text += event.text;
      return;
    }
    if (event.type === 'turn:done' || event.type === 'turn:error') {
      const {roleId, room} = stream;
      streams.delete(scopeKey(roleId, room));
      void loadHistory(roleId, room);
    }
  }

  function bindTurnEvents() {
    disposeTurnEvents();
    unsubTurn = subscribeTurnEvent(handleTurnEvent);
  }

  function disposeTurnEvents() {
    unsubTurn?.();
    unsubTurn = null;
  }

  async function loadCandidates(roleId: string, room: string, seq: number) {
    if (!hasStudioBridge() || room !== 'desktop') {
      candidates.value = [];
      return;
    }
    try {
      const rows = await invokeStudio('memory.candidates', {roleId, room});
      if (seq === loadSeq) {
        candidates.value = Array.isArray(rows)
          ? rows.filter(item => item?.roleId === roleId && item.status === 'pending')
          : [];
      }
    } catch (error) {
      if (seq === loadSeq) {
        candidates.value = [];
        studio.pushToast(errorMessage(error, '加载记忆提案失败'), 'error');
      }
    }
  }

  async function reviewCandidate(candidateId: string, decision: MemoryCandidateReviewArgs['decision']) {
    const role = studio.selectedRole;
    const target = candidates.value.find(item => item.id === candidateId && item.roleId === role?.id);
    if (!role || !target) return;
    const room = studio.selectedRoom;
    if (!hasStudioBridge() && studio.previewDemo) {
      candidates.value = candidates.value.filter(c => c.id !== candidateId);
      if (decision === 'accepted' && target.content) {
        const added: MemoryRecord = {
          id: `mem-demo-${Date.now()}`,
          role_id: role.id,
          room,
          content: target.content,
          status: 'active',
          usable: true,
          label: '对话采纳',
          version: 1,
          sourceIds: [`src-acc-${Date.now().toString(16).slice(-6)}`],
          created: Date.now(),
        };
        const cache = getOrCreatePreviewDemoChat(role.id);
        cache.memories = [added, ...cache.memories];
        memories.value = cache.memories;
      }
      studio.pushToast(decision === 'accepted' ? '已采纳并写入本会话记忆书架' : '已婉拒这条记忆候选', 'success');
      return;
    }
    if (!target.reviewHash || (decision === 'accepted' && !target.usable)) return;
    try {
      await invokeStudio('memory.candidate.review', {
        roleId: role.id,
        room,
        id: target.id,
        expectedVersion: target.version,
        reviewHash: target.reviewHash,
        decision,
      });
      studio.pushToast(decision === 'accepted' ? '已采纳并写入记忆书架' : '已婉拒这条记忆候选', 'success');
    } catch (error) {
      studio.pushToast(errorMessage(error, '处理记忆候选失败'), 'error');
    }
    await loadHistory(role.id, room);
  }

  async function loadHistory(roleId?: string, room?: string) {
    const targetRole = roleId ?? studio.selectedRole?.id;
    const targetRoom = room ?? studio.selectedRoom;
    if (targetRole && !studio.isSelectedConversation(targetRole, targetRoom)) return;
    if (!targetRole || !hasStudioBridge()) {
      recallMessageIds.value.clear();
      if (targetRole && studio.previewDemo) {
        const demo = getOrCreatePreviewDemoChat(targetRole);
        rooms.value = demo.rooms;
        messages.value = demo.messages;
        memories.value = demo.memories;
        candidates.value = [
          {
            id: 'cand-demo-1',
            roleId: targetRole,
            content: '主人偏好高通透度的极简界面，并经常在晚间切到暗色模式工作。',
            status: 'pending',
            version: 1,
            reviewHash: null,
            usable: true,
          },
        ];
        conversation.value = {
          id: 'conv-main',
          role_id: targetRole,
          room: targetRoom,
          scene_id: `scene-${targetRole}-${targetRoom}`,
          name: targetRoom === 'desktop' ? '本机主私聊' : '潮汐灯塔 · 故事工坊',
          state: 'active',
          channel: targetRoom === 'desktop' ? 'desktop' : 'local',
          version: 1,
          personaAllowed: true,
          audience: ['human:local-owner', `role:${targetRole}`],
        };
        return;
      }
      messages.value = [];
      rooms.value = [];
      memories.value = [];
      candidates.value = [];
      conversation.value = null;
      return;
    }
    const seq = ++loadSeq;
    loading.value = true;
    try {
      const payload = (await invokeStudio('history', {
        roleId: targetRole,
        room: targetRoom,
      })) as unknown as HistoryPayload;
      if (seq !== loadSeq) return;
      messages.value = Array.isArray(payload.messages) ? payload.messages : [];
      recallMessageIds.value = new Set(Array.isArray(payload.recallMessageIds) ? payload.recallMessageIds : []);
      rooms.value = Array.isArray(payload.rooms) ? payload.rooms : [];
      memories.value = Array.isArray(payload.memories) ? payload.memories : [];
      conversation.value = payload.conversation ?? null;
      const state = composer.value;
      const scope = draftScope.value;
      if (scope) state.savedScope = scope;
      const turnScope = numberedScope.value;
      await Promise.all([
        loadCandidates(targetRole, targetRoom, seq),
        scope ? loadSavedDraft(scope, state, seq) : undefined,
        turnScope ? recoverOnOpen(turnScope, state, seq) : undefined,
      ]);
    } catch (error) {
      if (seq === loadSeq) {
        studio.pushToast(errorMessage(error, '加载会话历史失败'), 'error');
      }
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  function showRecoveredReceipt(scope: PrivateScopeArgs, state: Composer, submissionId: string, turnState: string) {
    if (!isTurnInProgress(turnState)) forgetSubmission(scope, submissionId);
    state.pending = undefined;
    state.reselectAttachments = false;
    state.turnNotice = recoveredTurnNotice(turnState);
  }

  async function recoverOnOpen(scope: PrivateScopeArgs, state: Composer, seq: number) {
    if (state.sending || state.pending) return;
    try {
      const previous = pendingSubmission(scope);
      if (!previous) return;
      const {submissionId, hasAttachments} = previous;
      const receipt = await checkNumberedTurn(scope, submissionId);
      if (seq !== loadSeq || state.sending) return;
      if (receipt) showRecoveredReceipt(scope, state, submissionId, receipt.state);
      else {
        state.reselectAttachments = hasAttachments;
        state.turnNotice = missingReceiptNotice(hasAttachments && !state.attachments.length);
      }
    } catch {
      if (seq === loadSeq && !state.sending) {
        state.turnNotice = '暂时无法核对上一条消息的保存状态。请查看聊天记录。';
      }
    }
  }

  async function loadSavedDraft(scope: PrivateScopeArgs, state: Composer, seq: number) {
    if (state.syncedDraft !== undefined || state.sending) return;
    const saved = await invokeStudio('private.draft.get', scope);
    if (seq !== loadSeq || state.syncedDraft !== undefined || state.sending) return;
    state.syncedDraft = typeof saved.text === 'string' ? saved.text : '';
    state.draftRevision = typeof saved.revision === 'string' ? saved.revision : undefined;
    state.draftEditable = saved.editable === true;
    if (!state.draftEdited) state.text = state.syncedDraft;
    draftWrites.schedule(state);
  }

  async function replyToDraftClose(nonce: string) {
    let ok = true;
    try {
      for (const state of composers.values()) {
        draftWrites.cancel(state);
        if (!state.savedScope) continue;
        await draftWrites.wait(state);
        if (state.text === (state.syncedDraft ?? '')) continue;
        if (state.sending) {
          ok = false;
          break;
        }
        await draftWrites.sync(state.savedScope, state, state.text);
      }
    } catch (error) {
      ok = false;
      studio.pushToast(errorMessage(error, '暂未保存私聊草稿'), 'error');
    }
    try {
      await invokeStudio('private.draft.closeReady', {nonce, ok});
    } catch (error) {
      studio.pushToast(errorMessage(error, '草稿回执发送失败'), 'error');
    }
  }

  async function prepareAttempt(scope: PrivateScopeArgs, state: Composer, input: TurnInput, saveDraft: boolean) {
    const matchingPending = state.pending && sameTurnInput(state.pending, input) ? state.pending : undefined;
    if (matchingPending) {
      await draftWrites.wait(state);
      if (!saveDraft || state.draftRevision === matchingPending.draftRevision) return matchingPending;
    }
    const previous = pendingSubmission(scope);
    const hasAttachments = Boolean(input.attachments?.length);
    if (previous) {
      const receipt = await checkNumberedTurn(scope, previous.submissionId);
      if (receipt) {
        showRecoveredReceipt(scope, state, previous.submissionId, receipt.state);
        return null;
      }
      if (previous.hasAttachments && !hasAttachments && !state.pending) {
        state.reselectAttachments = true;
        state.turnNotice = missingReceiptNotice(true);
        return null;
      }
      if (state.pending?.text === input.text && !matchingPending) {
        throw new Error('这段正文的受理结果待核对。请从原发送入口恢复发送选项，再按原编号发送。');
      }
    }
    const draftRevision = saveDraft ? await draftWrites.sync(scope, state, input.text) : undefined;
    if (saveDraft && state.text.trim() === input.text) state.syncedDraft = state.text;
    const submissionId = previous?.submissionId ?? crypto.randomUUID();
    rememberSubmission(scope, submissionId, hasAttachments);
    return {...input, submissionId, ...(draftRevision ? {draftRevision} : {})};
  }

  async function sendNumbered(scope: PrivateScopeArgs, state: Composer, input: TurnInput, saveDraft: boolean) {
    const attempt = await prepareAttempt(scope, state, input, saveDraft);
    if (!attempt) return false;
    let receipt;
    try {
      receipt = await acceptNumberedTurn(scope, attempt);
    } catch (error) {
      if (error instanceof UnconfirmedTurnError) {
        state.pending = attempt;
        throw error;
      }
      const code = error instanceof StudioClientError ? error.code : undefined;
      if (code === 'CHAT_ATTACHMENT') {
        state.pending = undefined;
        state.reselectAttachments = true;
        state.attachments = [];
        throw error;
      }
      const reset = code === 'DRAFT_CHANGED' || code === 'SUBMISSION_CONFLICT';
      if (state.pending !== attempt || reset) {
        forgetSubmission(scope, attempt.submissionId);
        state.pending = undefined;
        state.reselectAttachments = false;
      }
      const status =
        state.pending === attempt ? '原编号的受理结果待核对，草稿已保留。' : '本次消息未受理，草稿已保留。';
      throw new Error(status + errorMessage(error), {cause: error});
    }
    state.pending = undefined;
    state.reselectAttachments = false;
    if (input.storyId === null) clearChatDraft(state);
    if (isTurnInProgress(receipt.state)) void loadHistory(scope.roleId, scope.room);
    await confirmNumberedReply(scope, receipt);
    return true;
  }

  function clearChatDraft(state: Composer) {
    state.syncedDraft = '';
    state.draftRevision = undefined;
    state.text = '';
    state.quote = null;
    state.attachments = [];
  }

  async function sendWithReceipt(
    roleId: string,
    room: string,
    state: Composer,
    input: TurnInput,
    scope: PrivateScopeArgs | null
  ) {
    const {text: content, storyId, attachments, memoryCandidate} = input;
    const draftRevision = scope && content ? await draftWrites.sync(scope, state, content) : undefined;
    const receipt = await invokeStudio('chat.send', {
      roleId,
      room,
      content,
      attachments,
      memoryCandidate,
      storyId,
      ...(scope && draftRevision ? {draftRevision, draftConversationId: scope.conversationId} : {}),
      withReceipt: true,
    }).catch(error => {
      if (error instanceof StudioClientError && error.code !== 'INVALID_RESPONSE') {
        throw new Error('本次消息未受理，草稿已保留。' + error.message, {cause: error});
      }
      throw unconfirmedChatReceipt(error);
    });
    if (
      typeof receipt !== 'object' ||
      receipt?.accepted !== true ||
      !['completed', 'failed', 'unknown', 'cancelled'].includes(receipt.replyState)
    ) {
      throw unconfirmedChatReceipt();
    }

    if (storyId === null) clearChatDraft(state);
    if (receipt.replyState === 'completed') return true;
    state.turnNotice = acceptedReplyNotice(receipt.replyState) + (receipt.detail ?? '');
    return false;
  }

  function sendDemo(roleId: string, room: string, state: Composer, text: string) {
    const key = scopeKey(roleId, room);
    const cache = getOrCreatePreviewDemoChat(roleId);
    state.sending = true;
    state.text = '';
    state.quote = null;
    const userMsg: ChatMessage = {
      id: `demo-u-${Date.now()}`,
      role_id: roleId,
      room,
      speaker: 'user',
      content: text,
      created: Date.now(),
    };
    cache.messages = [...cache.messages, userMsg];
    messages.value = cache.messages;

    const replyFull =
      roleId === 'demo-dragon'
        ? `明白你的意思——关于「${text}」，我们可以先把核心边界拆清楚，再一步步验证。这套和纸与炭黑的新界面确实干净多了，看长段文字眼睛舒服不少。`
        : roleId === 'demo-mom'
          ? `听你这么说我就放心啦。关于「${text}」，别给自己太大压力，按自己的节奏来，忙完记得起来走动一下。`
          : `嗯嗯，我认真听完啦！关于「${text}」，这套新换的和纸墨韵界面让人安静下来很多——没有刺眼的霓虹光晕，像翻开一本摸得到纸纹的手账。需要我帮你把这件事记到记忆书架里吗？`;

    const turnId = `demo-turn-${Date.now()}`;
    const stream = reactive({turnId, roleId, room, text: ''});
    streams.set(key, stream);
    let cursor = 0;
    const step = () => {
      cursor = Math.min(replyFull.length, cursor + 3);
      stream.text = replyFull.slice(0, cursor);
      if (cursor < replyFull.length) {
        demoStreamTimers.set(key, window.setTimeout(step, 26));
      } else {
        demoStreamTimers.delete(key);
        streams.delete(key);
        state.sending = false;
        cache.messages = [
          ...cache.messages,
          {
            id: `demo-a-${Date.now()}`,
            role_id: roleId,
            room,
            speaker: 'assistant',
            content: replyFull,
            created: Date.now(),
          },
        ];
        if (!studio.isSelectedConversation(roleId, room)) return;
        messages.value = cache.messages;
        if (state.requestMemoryCandidate) {
          candidates.value = [
            {
              id: `cand-demo-${Date.now()}`,
              roleId,
              content: `对话提及：${text.slice(0, 64)}${text.length > 64 ? '…' : ''}`,
              status: 'pending',
              version: 1,
              reviewHash: null,
              usable: true,
            },
            ...candidates.value,
          ];
          studio.pushToast('伙伴提出了一条待确认记忆提案，可在右侧抽屉审核', 'info');
        }
      }
    };
    demoStreamTimers.set(key, window.setTimeout(step, 180));
    return true;
  }

  async function sendMessage(story?: {id: string; text: string}): Promise<boolean> {
    const role = studio.selectedRole;
    const room = studio.selectedRoom;
    const state = composer.value;
    const text = (story?.text ?? state.text).trim();
    const attachments = story ? [] : state.attachments.map(item => item.id);
    if (!role || state.sending || (!text && !attachments.length) || (story && room !== 'desktop')) return false;
    if (studio.snapshot.integration?.review && conversation.value?.state !== 'active') return false;
    const scope = story ? null : draftScope.value;
    const turnScope = numberedScope.value;
    if (studio.snapshot.integration?.originalTrial && (!originalScope.value || !text)) return false;
    const content = !story && studio.previewDemo && state.quote ? `> ${state.quote.text}\n\n${text}` : text;
    if (!hasStudioBridge() && studio.previewDemo) return sendDemo(role.id, room, state, content);
    const input: TurnInput = {
      text: content,
      storyId: story?.id ?? null,
      ...(attachments.length ? {attachments} : {}),
      ...(!story && state.requestMemoryCandidate ? {memoryCandidate: true} : {}),
    };

    if (state.pending?.text === content && !turnScope) {
      state.turnNotice = '这段正文的受理结果待核对。请回到原私聊核对发送状态。';
      return false;
    }

    state.turnNotice = '';
    state.sending = true;
    draftWrites.cancel(state);
    try {
      return turnScope
        ? await sendNumbered(turnScope, state, input, !!scope)
        : await sendWithReceipt(role.id, room, state, input, scope);
    } catch (error) {
      state.turnNotice = errorMessage(error, '发送失败');
      return false;
    } finally {
      await Promise.all([loadHistory(role.id, room), studio.refresh(true)]);
      state.sending = false;
      draftWrites.schedule(state);
    }
  }

  async function stopGeneration() {
    const role = studio.selectedRole;
    if (!role) return;
    const room = studio.selectedRoom;
    if (!hasStudioBridge() && studio.previewDemo) {
      const key = scopeKey(role.id, room);
      window.clearTimeout(demoStreamTimers.get(key));
      demoStreamTimers.delete(key);
      if (activeStream.value?.text) {
        const cache = getOrCreatePreviewDemoChat(role.id);
        messages.value = [
          ...messages.value,
          {
            id: `demo-stop-${Date.now()}`,
            role_id: role.id,
            room,
            speaker: 'assistant',
            content: `${activeStream.value.text}（已手动停止）`,
            created: Date.now(),
          },
        ];
        cache.messages = messages.value;
      }
      streams.delete(key);
      composer.value.sending = false;
      studio.pushToast('已停止流式生成', 'info');
      return;
    }
    try {
      await invokeStudio(originalScope.value ? 'turn.stop' : 'chat.stop', {roleId: role.id, room});
      studio.pushToast('已请求停止本轮生成', 'info');
      await studio.refresh(true);
    } catch (error) {
      studio.pushToast(errorMessage(error), 'error');
    }
  }

  async function chooseAttachment() {
    const role = studio.selectedRole;
    if (!role || studio.snapshot.integration?.originalTrial) return;
    const room = studio.selectedRoom;
    const state = composer.value;
    if (state.attachments.length >= 3) {
      studio.pushToast('单条消息最多附加 3 张图片', 'info');
      return;
    }
    try {
      const picked = await invokeStudio('image.choose', {
        roleId: role.id,
        room,
      });
      if (Array.isArray(picked) && picked.length) {
        const next = picked
          .filter(item => item && typeof item.id === 'string')
          .map(item => ({id: item.id, name: item.name || '附图'}));
        state.attachments = [...state.attachments, ...next].slice(0, 3);
        if (state.reselectAttachments && state.attachments.length) state.turnNotice = missingReceiptNotice(false);
      }
    } catch (error) {
      studio.pushToast(errorMessage(error, '未能选择附图'), 'error');
    }
  }

  function removeAttachment(id: string) {
    const state = composer.value;
    state.attachments = state.attachments.filter(item => item.id !== id);
    if (state.reselectAttachments && !state.attachments.length) state.turnNotice = missingReceiptNotice(true);
  }

  function discardExpiredAttachments() {
    const state = composer.value;
    const scope = numberedScope.value;
    if (!scope || state.sending || !needsAttachmentReselection.value) return;
    try {
      const previous = pendingSubmission(scope);
      if (!previous) return;
      rememberSubmission(scope, previous.submissionId, false);
      state.reselectAttachments = false;
      state.turnNotice = missingReceiptNotice(false);
    } catch (error) {
      state.turnNotice = errorMessage(error, '暂时无法取消过期附图。');
    }
  }

  async function createRoom(name: string, kind: 'private' | 'fiction' = 'private') {
    const role = studio.selectedRole;
    if (!role || !name.trim()) return null;
    if (!hasStudioBridge() && studio.previewDemo) {
      const created: ConversationRoom = {
        id: `conv-demo-${Date.now()}`,
        role_id: role.id,
        room: `local:${Date.now()}`,
        name: name.trim(),
        channel: 'local',
        kind,
        state: 'active',
      };
      rooms.value = [...rooms.value, created];
      studio.selectRole(role.id, created.room);
      studio.pushToast(`已创建新主题「${name.trim()}」（示例沙箱）`, 'success');
      return created;
    }
    try {
      const created = (await invokeStudio('conversation.create', {
        roleId: role.id,
        name: name.trim(),
        kind,
        includePersona: false,
      })) as unknown as ConversationRoom;
      studio.selectRole(role.id, created.room);
      await loadHistory(role.id, created.room);
      studio.pushToast(`已创建新会话「${name.trim()}」`, 'success');
      return created;
    } catch (error) {
      studio.pushToast(errorMessage(error, '创建会话失败'), 'error');
      return null;
    }
  }

  async function setPersonaPermission(enabled: boolean) {
    const role = studio.selectedRole;
    const conv = conversation.value;
    if (!role || !conv) return;
    const room = studio.selectedRoom;
    if (!hasStudioBridge() && studio.previewDemo) {
      conversation.value = {...conv, personaAllowed: enabled};
      studio.pushToast(enabled ? '已授权本会话使用角色设定' : '已撤销本会话的角色设定授权', 'success');
      return;
    }
    try {
      const approval =
        enabled && conv.personaInfo
          ? {
              sourceId: conv.personaInfo.id,
              sourceVersion: conv.personaInfo.version,
              sceneVersion: conv.version,
              body: conv.personaInfo.body,
            }
          : undefined;
      await invokeStudio('conversation.persona', {
        roleId: role.id,
        sceneId: conv.scene_id,
        enabled,
        approval,
      });
      await loadHistory(role.id, room);
      studio.pushToast(enabled ? '已授权本会话使用角色设定' : '已撤销本会话的角色设定授权', 'success');
    } catch (error) {
      studio.pushToast(errorMessage(error, '更新设定授权失败'), 'error');
    }
  }

  return {
    loading,
    sending,
    turnNotice,
    needsAttachmentReselection,
    isBusy,
    streamingText,
    activeStream,
    messages,
    recallMessageIds,
    rooms,
    memories,
    candidates,
    conversation,
    draft,
    draftStatus,
    quote,
    attachments,
    originalScope,
    numberedScope,
    privateHistoryScope,
    requestMemoryCandidate,
    handleTurnEvent,
    bindTurnEvents,
    disposeTurnEvents,
    loadHistory,
    reviewCandidate,
    sendMessage,
    replyToDraftClose,
    stopGeneration,
    chooseAttachment,
    discardExpiredAttachments,
    removeAttachment,
    createRoom,
    setPersonaPermission,
  };
});
