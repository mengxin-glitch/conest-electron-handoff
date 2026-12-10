import {computed, reactive, ref, shallowRef, watch} from 'vue';
import {defineStore} from 'pinia';
import {hasStudioBridge, invokeStudio} from '@/api/studio';
import type {ChatMessage, HistoryPayload, MemoryRecord, SourceInspection} from '@/types/models';
import {errorMessage} from '@/utils/format';
import {buildPreviewDemoSource, getOrCreatePreviewDemoChat} from './previewDemo';
import {useStudioStore} from './studio';

interface MemoryEditor {
  addingOpen: boolean;
  content: string;
  kind: 'observation' | 'fiction';
  saving: boolean;
  correction: {id: string; text: string; versionId?: string; version?: number} | null;
}

export const useMemoryStore = defineStore('memory', () => {
  const studio = useStudioStore();

  const loading = ref(false);
  const items = ref<MemoryRecord[]>([]);
  const rooms = ref<Array<{room: string; name: string}>>([]);
  const inspection = shallowRef<{roleId: string; room: string; source: SourceInspection} | null>(null);
  const inspectedSource = computed(() => inspection.value?.source ?? null);
  const inspectedRoom = computed(() => inspection.value?.room);
  const inspecting = ref(false);

  const editors = new Map<string, MemoryEditor>();
  const editorKey = computed(() =>
    JSON.stringify([studio.previewDemo, studio.selectedRole?.id ?? '', studio.selectedRoom])
  );
  const editor = computed(() => {
    const key = editorKey.value;
    let state = editors.get(key);
    if (!state) {
      state = reactive<MemoryEditor>({
        addingOpen: false,
        content: '',
        kind: 'observation',
        saving: false,
        correction: null,
      });
      editors.set(key, state);
    }
    return state;
  });
  watch(
    () => studio.previewDemo,
    () => editors.clear(),
    {flush: 'sync'}
  );

  let loadSeq = 0;
  let inspectSeq = 0;

  function closeInspection() {
    inspectSeq++;
    inspection.value = null;
    inspecting.value = false;
  }

  watch(
    [() => studio.selectedRole?.id, () => studio.selectedRoom],
    () => {
      loadSeq++;
      items.value = [];
      rooms.value = [];
      loading.value = false;
      closeInspection();
    },
    {flush: 'sync'}
  );

  async function load(roleId?: string, room?: string) {
    const targetRole = roleId ?? studio.selectedRole?.id;
    const targetRoom = room ?? studio.selectedRoom;
    if (targetRole && !studio.isSelectedConversation(targetRole, targetRoom)) return;
    if (!targetRole || !hasStudioBridge()) {
      if (targetRole && studio.previewDemo) {
        const demo = getOrCreatePreviewDemoChat(targetRole);
        items.value = demo.memories;
        rooms.value = demo.rooms.map(r => ({room: r.room, name: r.name || r.room}));
        return;
      }
      items.value = [];
      rooms.value = [];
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
      items.value = Array.isArray(payload.memories) ? payload.memories : [];
      rooms.value = (payload.rooms ?? []).map(r => ({room: r.room, name: r.name || r.room}));
    } catch (error) {
      if (seq === loadSeq) studio.pushToast(errorMessage(error, '读取记忆书架失败'), 'error');
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  async function saveManual(
    content: string,
    kind: 'observation' | 'fiction' = 'observation',
    sourceId?: string
  ): Promise<boolean> {
    const role = studio.selectedRole;
    if (!role || !content.trim()) return false;
    const room = studio.selectedRoom;
    if (!hasStudioBridge() && studio.previewDemo) {
      const next: MemoryRecord = {
        id: `mem-${Date.now()}`,
        role_id: role.id,
        room,
        content: content.trim(),
        source_id: sourceId,
        status: 'active',
        usable: true,
        label: kind === 'fiction' ? '剧情设定' : '现实观察',
        version: 1,
        version_id: `ver-${Date.now()}`,
        sourceIds: [sourceId ?? `src-${Date.now().toString(16).slice(-8)}`],
        created: Date.now(),
      };
      const cache = getOrCreatePreviewDemoChat(role.id);
      cache.memories = [next, ...cache.memories];
      items.value = cache.memories;
      studio.pushToast('已保存新记忆并建立来源记录（示例沙箱）', 'success');
      return true;
    }
    try {
      await invokeStudio('memory.save', {
        roleId: role.id,
        room,
        content: content.trim(),
        kind,
        ...(sourceId ? {sourceId} : {}),
      });
      studio.pushToast('已保存新记忆并建立来源记录', 'success');
      await load(role.id, room);
      return true;
    } catch (error) {
      studio.pushToast(errorMessage(error, '保存记忆失败'), 'error');
      return false;
    }
  }

  function canSaveFromMessage(message: ChatMessage) {
    return (
      studio.isSelectedConversation(message.role_id, message.room) &&
      (studio.previewDemo || message.recallState === 'available' || message.recallState === 'needs_review')
    );
  }

  function saveFromMessage(message: ChatMessage): Promise<boolean> {
    if (!canSaveFromMessage(message)) return Promise.resolve(false);
    // Store a verbatim excerpt when the message exceeds the memory length limit.
    const excerpt = message.content.trim().slice(0, 1600).replace(/[\uD800-\uDBFF]$/u, '');
    return saveManual(excerpt, 'observation', message.id);
  }

  async function revise(memory: MemoryRecord, nextContent: string): Promise<boolean> {
    const role = studio.selectedRole;
    if (!role || !studio.isSelectedConversation(memory.role_id, memory.room) || !nextContent.trim()) return false;
    if (!hasStudioBridge() && studio.previewDemo) {
      const cache = getOrCreatePreviewDemoChat(role.id);
      cache.memories = cache.memories.map(item =>
        item.id === memory.id
          ? {...item, content: nextContent.trim(), version: (item.version ?? 1) + 1}
          : item
      );
      items.value = cache.memories;
      studio.pushToast('记忆已更正并生成新版本（示例沙箱）', 'success');
      return true;
    }
    try {
      await invokeStudio('memory.revise', {
        roleId: role.id,
        room: memory.room,
        id: memory.id,
        content: nextContent.trim(),
        expectedVersionId: memory.version_id,
      });
      studio.pushToast('记忆已更正并生成新版本', 'success');
      await load(role.id, memory.room);
      return true;
    } catch (error) {
      studio.pushToast(errorMessage(error, '更正记忆失败'), 'error');
      return false;
    }
  }

  async function retract(memory: MemoryRecord): Promise<boolean> {
    const role = studio.selectedRole;
    if (!role || !studio.isSelectedConversation(memory.role_id, memory.room)) return false;
    if (!hasStudioBridge() && studio.previewDemo) {
      const cache = getOrCreatePreviewDemoChat(role.id);
      cache.memories = cache.memories.map(item =>
        item.id === memory.id
          ? {...item, status: 'retracted', usable: false, withdrawalRecorded: true}
          : item
      );
      items.value = cache.memories;
      studio.pushToast('已撤回该记忆，相关上下文已失效（示例沙箱）', 'info');
      return true;
    }
    try {
      await invokeStudio('memory.revise', {
        roleId: role.id,
        room: memory.room,
        id: memory.id,
        status: 'retracted',
        expectedVersionId: memory.version_id,
      });
      studio.pushToast('已撤回该记忆，相关上下文已失效', 'info');
      await Promise.all([load(role.id, memory.room), studio.refresh(true)]);
      return true;
    } catch (error) {
      studio.pushToast(errorMessage(error, '撤回记忆失败'), 'error');
      return false;
    }
  }

  async function inspectSource(sourceId: string, room = studio.selectedRoom) {
    const roleId = studio.selectedRole?.id;
    if (!roleId) return;
    const seq = ++inspectSeq;
    const scope = {roleId, room};
    if (!hasStudioBridge()) {
      if (studio.previewDemo) {
        inspection.value = {...scope, source: buildPreviewDemoSource(sourceId)};
      }
      return;
    }
    inspecting.value = true;
    try {
      const source = (await invokeStudio('memory.source', {...scope, id: sourceId})) as unknown as SourceInspection;
      if (seq === inspectSeq) inspection.value = {...scope, source};
    } catch (error) {
      if (seq === inspectSeq) studio.pushToast(errorMessage(error, '查看来源原文失败'), 'error');
    } finally {
      if (seq === inspectSeq) inspecting.value = false;
    }
  }

  async function retractInspectedSource() {
    const current = inspection.value;
    if (!current) return null;
    const {roleId, room, source} = current;
    const seq = inspectSeq;
    try {
      await invokeStudio('memory.source.retract', {roleId, room, id: source.id});
      if (seq === inspectSeq && inspection.value === current) closeInspection();
      studio.pushToast('已撤回来源，所有衍生上下文已同步失效', 'info');
      await Promise.all([load(roleId, room), studio.refresh(true)]);
      return {roleId, room};
    } catch (error) {
      studio.pushToast(errorMessage(error, '撤回来源失败'), 'error');
      return null;
    }
  }

  async function exportCurrentRoom() {
    const role = studio.selectedRole;
    if (!role) return;
    try {
      const result = await invokeStudio('memory.export', {
        roleId: role.id,
        room: studio.selectedRoom,
      });
      if (result.cancelled) return;
      studio.pushToast(`已导出 ${result.count ?? 0} 条可用记忆（跳过 ${result.excluded ?? 0} 条不可用）`, 'success');
    } catch (error) {
      studio.pushToast(errorMessage(error, '导出记忆失败'), 'error');
    }
  }

  return {
    loading,
    items,
    rooms,
    inspectedSource,
    inspectedRoom,
    inspecting,
    editorKey,
    editor,
    load,
    saveManual,
    canSaveFromMessage,
    saveFromMessage,
    revise,
    retract,
    inspectSource,
    closeInspection,
    retractInspectedSource,
    exportCurrentRoom,
  };
});
