import {computed, ref} from 'vue';
import {defineStore} from 'pinia';
import {hasStudioBridge, invokeStudio, subscribeStudioChange, subscribeStudioNavigate} from '@/api/studio';
import type {RoleRecord, StudioSnapshot, ToastNotice} from '@/types/models';
import {errorMessage} from '@/utils/format';
import {buildPreviewDemoSnapshot, clearPreviewDemoCache} from './previewDemo';

const EMPTY_SNAPSHOT: StudioSnapshot = {
  roles: [],
  accounts: [],
  events: [],
  groups: [],
  plugins: [],
  busy: [],
  capabilities: {},
  safe: {active: false, reason: null, since: null},
  runtime: {paused: false, automatic: false},
};

export const useStudioStore = defineStore('studio', () => {
  const hostConnected = ref(hasStudioBridge());
  const previewDemo = ref(false);
  const loading = ref(false);
  const initialized = ref(false);
  const snapshot = ref<StudioSnapshot>(EMPTY_SNAPSHOT);
  const selectedRoleId = ref<string>('');
  const selectedRoom = ref<string>('desktop');
  const toasts = ref<ToastNotice[]>([]);

  let toastSeq = 0;
  let refreshSeq = 0;
  let unsubs: Array<() => void> = [];

  const roles = computed<RoleRecord[]>(() => snapshot.value.roles ?? []);
  const selectedRole = computed<RoleRecord | null>(
    () => roles.value.find(r => r.id === selectedRoleId.value) ?? roles.value[0] ?? null
  );
  const capabilities = computed<Record<string, boolean>>(() => snapshot.value.capabilities ?? {});
  const safeModeActive = computed(() => snapshot.value.safe?.active === true);
  const isPaused = computed(() => snapshot.value.runtime?.paused === true);
  const isIsolated = computed(() => snapshot.value.recovery?.isolated === true);
  const isArchive = computed(() => snapshot.value.integration?.archive === true);
  const isOriginalTrial = computed(() => Boolean(snapshot.value.integration?.originalTrial));
  const externalBlocked = computed(() => snapshot.value.integrity?.externalBlocked === true);
  const canEditWorkspace = computed(
    () =>
      (hostConnected.value || previewDemo.value) &&
      !safeModeActive.value &&
      !isArchive.value &&
      !isIsolated.value &&
      !isOriginalTrial.value
  );

  function hasCapability(id: string): boolean {
    return (snapshot.value.integration?.workspaceCapabilities?.[id] ?? capabilities.value[id]) === true;
  }

  function pushToast(message: string, tone: ToastNotice['tone'] = 'info', durationMs = 3800) {
    const id = ++toastSeq;
    toasts.value = [...toasts.value.slice(-3), {id, tone, message}];
    if (durationMs > 0 && typeof window !== 'undefined') {
      window.setTimeout(() => dismissToast(id), durationMs);
    }
  }

  function dismissToast(id: number) {
    toasts.value = toasts.value.filter(t => t.id !== id);
  }

  function selectRole(roleId: string, room = 'desktop') {
    selectedRoleId.value = roleId;
    selectedRoom.value = room;
  }

  function isSelectedConversation(roleId: string, room: string) {
    return selectedRole.value?.id === roleId && selectedRoom.value === room;
  }

  async function refresh(silent = false): Promise<boolean> {
    const seq = ++refreshSeq;
    hostConnected.value = hasStudioBridge();
    if (!hostConnected.value) {
      loading.value = false;
      initialized.value = true;
      return false;
    }
    if (!silent) loading.value = true;
    try {
      const next = (await invokeStudio('snapshot', {})) as unknown as StudioSnapshot;
      if (seq !== refreshSeq) return false;
      snapshot.value = {
        ...EMPTY_SNAPSHOT,
        ...next,
        roles: Array.isArray(next.roles) ? next.roles : [],
        accounts: Array.isArray(next.accounts) ? next.accounts : [],
        events: Array.isArray(next.events) ? next.events : [],
        groups: Array.isArray(next.groups) ? next.groups : [],
        plugins: Array.isArray(next.plugins) ? next.plugins : [],
        busy: Array.isArray(next.busy) ? next.busy : [],
      };
      const stillExists = snapshot.value.roles.some(r => r.id === selectedRoleId.value);
      if (!stillExists) {
        const originalId = snapshot.value.integration?.originalTrial?.roleId;
        selectedRoleId.value =
          snapshot.value.roles.find(role => role.id === originalId)?.id ?? snapshot.value.roles[0]?.id ?? '';
        selectedRoom.value = 'desktop';
      }
      return true;
    } catch (error) {
      if (seq === refreshSeq && (!silent || loading.value)) {
        pushToast(errorMessage(error, '读取工作台快照失败'), 'error');
      }
      return false;
    } finally {
      if (seq === refreshSeq) {
        loading.value = false;
        initialized.value = true;
      }
    }
  }

  async function toggleGlobalPause() {
    try {
      if (isPaused.value) {
        await invokeStudio('runtime.resume', {scope: {type: 'platform', id: 'all'}});
        pushToast('已恢复全局运行', 'success');
      } else {
        await invokeStudio('runtime.stop', {scope: {type: 'platform', id: 'all'}});
        pushToast('已暂停全部接话与后台运行', 'info');
      }
      await refresh(true);
    } catch (error) {
      pushToast(errorMessage(error), 'error');
    }
  }

  async function openDesktopPets() {
    try {
      await invokeStudio('pets.open', {});
      pushToast('已打开透明桌面伙伴窗口', 'success');
    } catch (error) {
      pushToast(errorMessage(error), 'error');
    }
  }

  function bindHostEvents(
    onNavigate?: (target: {
      kind?: string;
      page?: string;
      roleId?: string;
      room?: string;
      contactEventId?: string;
    }) => void
  ) {
    disposeHostEvents();
    const offChange = subscribeStudioChange(() => {
      void refresh(true);
    });
    const offNav = subscribeStudioNavigate(target => {
      if (typeof target.roleId === 'string' && target.roleId) {
        selectedRoleId.value = target.roleId;
      }
      if (typeof target.room === 'string' && target.room) {
        selectedRoom.value = target.room;
      }
      onNavigate?.(
        target as {
          kind?: string;
          page?: string;
          roleId?: string;
          room?: string;
          contactEventId?: string;
        }
      );
    });
    unsubs = [offChange, offNav];
  }

  function disposeHostEvents() {
    for (const off of unsubs) off();
    unsubs = [];
  }

  function togglePreviewDemo() {
    if (hostConnected.value) return;
    if (previewDemo.value) {
      previewDemo.value = false;
      clearPreviewDemoCache();
      snapshot.value = EMPTY_SNAPSHOT;
      selectedRoleId.value = '';
      selectedRoom.value = 'desktop';
      pushToast('已退出示例预览', 'info');
      return;
    }
    clearPreviewDemoCache();
    const demo = buildPreviewDemoSnapshot();
    previewDemo.value = true;
    snapshot.value = demo;
    selectedRoleId.value = demo.roles[0]?.id ?? '';
    selectedRoom.value = 'desktop';
    pushToast('已开启互动示例沙箱（仅内存演示，不写本机库）', 'success');
  }

  return {
    hostConnected,
    previewDemo,
    loading,
    initialized,
    snapshot,
    selectedRoleId,
    selectedRoom,
    toasts,
    roles,
    selectedRole,
    capabilities,
    safeModeActive,
    isPaused,
    isIsolated,
    isArchive,
    isOriginalTrial,
    externalBlocked,
    canEditWorkspace,
    hasCapability,
    pushToast,
    dismissToast,
    selectRole,
    isSelectedConversation,
    refresh,
    togglePreviewDemo,
    toggleGlobalPause,
    openDesktopPets,
    bindHostEvents,
    disposeHostEvents,
  };
});
