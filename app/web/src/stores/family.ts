import {ref} from 'vue';
import {defineStore} from 'pinia';
import {hasStudioBridge, invokeStudio} from '@/api/studio';
import type {FamilyNoteItem, FamilyNotesState, FamilyPostItem, FamilyViewState} from '@/types/family';
import {errorMessage} from '@/utils/format';
import {buildPreviewDemoFamily} from './previewDemo';
import {useStudioStore} from './studio';

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000000';
}

export const useFamilyStore = defineStore('family', () => {
  const studio = useStudioStore();

  const loading = ref(false);
  const sending = ref(false);
  const view = ref<FamilyViewState | null>(null);
  const notesState = ref<FamilyNotesState | null>(null);
  const draft = ref('');
  const targetRoleId = ref<string>('');
  let viewSeq = 0;

  async function load(mode?: 'preview' | 'model') {
    if (!hasStudioBridge()) {
      if (studio.previewDemo) {
        const demo = buildPreviewDemoFamily();
        view.value = demo.view;
        notesState.value = demo.notesState;
        return;
      }
      view.value = null;
      notesState.value = null;
      return;
    }
    const seq = ++viewSeq;
    loading.value = true;
    try {
      const next = (await invokeStudio('family.view', mode ? {mode} : {})) as unknown as FamilyViewState;
      if (seq !== viewSeq) return;
      view.value = next;
      if (next.sceneId) {
        await loadNotes();
      } else {
        notesState.value = null;
      }
    } catch (error) {
      if (seq === viewSeq) studio.pushToast(errorMessage(error, '读取家庭客厅失败'), 'error');
    } finally {
      if (seq === viewSeq) loading.value = false;
    }
  }

  async function loadNotes() {
    if (!hasStudioBridge()) return;
    try {
      notesState.value = (await invokeStudio('family.notes', {})) as unknown as FamilyNotesState;
    } catch {
      notesState.value = null;
    }
  }

  async function setupFamily() {
    try {
      view.value = (await invokeStudio('family.setup', {
        mode: view.value?.mode ?? 'preview',
        choices: {},
      })) as unknown as FamilyViewState;
      await Promise.all([studio.refresh(true), loadNotes()]);
      studio.pushToast('已布置家庭客厅，三位伙伴已入座', 'success');
    } catch (error) {
      studio.pushToast(errorMessage(error, '布置家庭客厅失败'), 'error');
    }
  }

  async function switchMode(mode: 'preview' | 'model') {
    if (!hasStudioBridge() && studio.previewDemo && view.value) {
      view.value = {...view.value, mode};
      studio.pushToast(mode === 'preview' ? '已切换至本地合成试聊模式' : '已切换至角色真实模型模式（示例）', 'info');
      return;
    }
    try {
      view.value = (await invokeStudio('family.mode', {mode})) as unknown as FamilyViewState;
      studio.pushToast(mode === 'preview' ? '已切换至本地合成试聊模式' : '已切换至角色真实模型模式', 'info');
    } catch (error) {
      studio.pushToast(errorMessage(error, '切换客厅模式失败'), 'error');
    }
  }

  async function sendTopic() {
    const content = draft.value.trim();
    const current = view.value;
    if (!content || !current || sending.value) return;

    if (!hasStudioBridge() && studio.previewDemo) {
      sending.value = true;
      draft.value = '';
      const nextNum = (current.posts[current.posts.length - 1]?.number ?? 0) + 1;
      const ownerPost: FamilyPostItem = {
        id: `fp-user-${Date.now()}`,
        number: nextNum,
        actor: 'owner',
        actor_label: '我',
        body: content,
        status: 'active',
        created: Date.now(),
      };
      const picked =
        current.members.find(m => m.id === targetRoleId.value) ??
        current.members[nextNum % current.members.length];
      view.value = {
        ...current,
        busy: true,
        speaker: picked?.name ?? '伙伴',
        speakerId: picked?.id ?? null,
        posts: [...current.posts, ownerPost],
      };

      const replyMap: Record<string, string> = {
        'demo-fish': `收到啦！关于「${content.slice(0, 18)}${content.length > 18 ? '…' : ''}」，我已经顺手记在手账本里，等会儿阳光好一点我们继续细聊。`,
        'demo-dragon': `这个思路挺靠谱，围绕「${content.slice(0, 18)}${content.length > 18 ? '…' : ''}」我可以先帮你把步骤和备选方案理一遍。`,
        'demo-mom': `行，听你的安排就好；忙活「${content.slice(0, 16)}${content.length > 16 ? '…' : ''}」的时候记得喝口温水，别太赶。`,
      };

      window.setTimeout(() => {
        if (!view.value || !studio.previewDemo) return;
        const reply: FamilyPostItem = {
          id: `fp-reply-${Date.now()}`,
          number: nextNum + 1,
          actor: picked?.id ?? 'demo-fish',
          actor_label: picked?.name ?? '小鲸鱼',
          body: replyMap[picked?.id ?? ''] ?? `好呀，我接上你的话头——「${content}」听起来很有意思。`,
          status: 'active',
          created: Date.now(),
          replyTo: '我',
        };
        view.value = {
          ...view.value,
          busy: false,
          speaker: null,
          speakerId: null,
          outcome: `${reply.actor_label} 刚接了话`,
          posts: [...view.value.posts, reply],
        };
        sending.value = false;
      }, 620);
      return;
    }

    sending.value = true;
    try {
      const expectedModels = Object.fromEntries(
        current.members.map(m => [m.id, m.configId ?? null])
      );
      await invokeStudio('family.send', {
        mode: current.mode,
        content,
        targetRoleId: targetRoleId.value || null,
        limit: current.limit || 3,
        requestId: makeUuid(),
        expectedModels,
      });
      draft.value = '';
      await load(current.mode);
    } catch (error) {
      studio.pushToast(errorMessage(error, '客厅发言失败'), 'error');
    } finally {
      sending.value = false;
    }
  }

  async function stopRound() {
    if (!hasStudioBridge() && studio.previewDemo && view.value) {
      view.value = {...view.value, busy: false, speaker: null, speakerId: null};
      sending.value = false;
      studio.pushToast('已停止本轮示例接话', 'info');
      return;
    }
    try {
      await invokeStudio('family.stop', {});
      studio.pushToast('已停止本轮客厅接话', 'info');
      await load(view.value?.mode);
    } catch (error) {
      studio.pushToast(errorMessage(error, '停止接话失败'), 'error');
    }
  }

  async function saveNote(content: string, eventTime = ''): Promise<boolean> {
    if (!notesState.value || !content.trim()) return false;
    if (!hasStudioBridge() && studio.previewDemo) {
      const nextNote: FamilyNoteItem = {
        id: `fn-${Date.now()}`,
        content: content.trim(),
        versionId: `fv-${Date.now()}`,
        version: 1,
        created: Date.now(),
        eventTime: eventTime.trim() || '刚刚',
        status: 'active',
        usable: true,
      };
      notesState.value = {
        ...notesState.value,
        notes: [nextNote, ...notesState.value.notes],
      };
      studio.pushToast('已记入家庭记事本（示例沙箱）', 'success');
      return true;
    }
    try {
      await invokeStudio('family.note.save', {
        content: content.trim(),
        eventTime: eventTime.trim(),
        binding: notesState.value.binding,
        requestId: makeUuid(),
      });
      studio.pushToast('已记入家庭共同记事本', 'success');
      await loadNotes();
      return true;
    } catch (error) {
      studio.pushToast(errorMessage(error, '保存家庭记事失败'), 'error');
      return false;
    }
  }

  async function removeNote(note: FamilyNoteItem) {
    if (!hasStudioBridge() && studio.previewDemo && notesState.value) {
      notesState.value = {
        ...notesState.value,
        notes: notesState.value.notes.map(item =>
          item.id === note.id ? {...item, status: 'retracted', usable: false} : item
        ),
      };
      studio.pushToast('已停用该条家庭记事（示例沙箱）', 'info');
      return;
    }
    try {
      await invokeStudio('family.note.remove', {
        id: note.id,
        expectedVersionId: note.versionId,
      });
      studio.pushToast('已停用该条家庭记事', 'info');
      await loadNotes();
    } catch (error) {
      studio.pushToast(errorMessage(error, '停用记事失败'), 'error');
    }
  }

  return {
    loading,
    sending,
    view,
    notesState,
    draft,
    targetRoleId,
    load,
    loadNotes,
    setupFamily,
    switchMode,
    sendTopic,
    stopRound,
    saveNote,
    removeNote,
  };
});
