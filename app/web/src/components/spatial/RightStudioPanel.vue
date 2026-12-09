<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import {
  CheckCircle2,
  Cpu,
  Database,
  Eye,
  EyeOff,
  FolderSync,
  Gamepad2,
  HardDriveDownload,
  Image,
  Moon,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Volume2,
} from 'lucide-vue-next';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import ToggleSwitch from '@/components/ui/ToggleSwitch.vue';
import {hasStudioBridge, invokeStudio} from '@/api/studio';
import {MODEL_PRESETS} from '@/constants/modelPresets';
import type {
  ContactEventSummary,
  ContactStatusResult,
  ContactTrigger,
  MaintenanceStatusResult,
} from '../../../../desktop/ipc/studio-api';
import type {ModelPreset} from '@/types/models';
import {useStudioStore} from '@/stores/studio';
import {useThemeStore, type StudioSection} from '@/stores/theme';
import {errorMessage, formatDateTime} from '@/utils/format';

const studio = useStudioStore();
const theme = useThemeStore();

const sections = [
  {value: 'models' as const, label: '模型'},
  {value: 'contacts' as const, label: '联系', capability: 'proactive-contact'},
  {value: 'accounts' as const, label: 'QQ', capability: 'qq-onebot'},
  {value: 'runtime' as const, label: '安全'},
];
const sectionOptions = computed(() =>
  sections.filter(section => !section.capability || studio.hasCapability(section.capability))
);
const activeSection = computed<StudioSection>(() =>
  sectionOptions.value.some(section => section.value === theme.studioSection) ? theme.studioSection : 'models'
);

/* Models state */
const provider = ref('openai');
const baseUrl = ref('https://api.openai.com/v1');
const model = ref('');
const authMode = ref<'bearer' | 'none'>('bearer');
const apiKey = ref('');
const showKey = ref(false);
const availableModels = ref<string[]>([]);
const credMsg = ref('');
const busy = ref('');
const confirmLocalDemo = ref(false);
let modelLookupRevision = 0;

/* Contact state */
const contactEnabled = ref(false);
const contactStart = ref('10:00');
const contactEnd = ref('21:00');
const contactLimit = ref(1);
const contactInterval = ref(240);
const contactTrigger = ref<ContactTrigger>('allowed_interval');
const supportsHomeActivity = ref(false);
const contactError = ref('');
const contactEnableReason = ref('');
const contactReason = ref('');
const contactDndUntil = ref(0);
const contactMeta = ref<{
  version: number;
  expectedConfigId: string | null;
  expectedBudgetId: string | null;
  saved: ContactStatusResult['policy'];
} | null>(null);
const contactEvents = ref<ContactEventSummary[]>([]);
const contactRole = computed(() => (activeSection.value === 'contacts' ? studio.selectedRole?.id : undefined));
let contactLoadRevision = 0;

/* QQ Account state */
const accName = ref('');
const accWs = ref('ws://127.0.0.1:3001');
const accSelf = ref('');
const accOwners = ref('');
const accToken = ref('');
const accReply = ref(false);

/* Runtime state */
const maintenance = ref<MaintenanceStatusResult | null>(null);
const latestRestore = computed(() => maintenance.value?.latestRestore ?? null);

const canWrite = computed(
  () => studio.hostConnected && !studio.safeModeActive && !studio.isArchive && !studio.isIsolated
);
const modelConfig = computed(() => studio.selectedRole?.modelConfig);
const localDemo = computed(() => modelConfig.value?.localDemo === true);
const modelSettingsAvailable = computed(() => studio.hasCapability('model-config'));
const canConfigureModel = computed(() => canWrite.value && modelSettingsAvailable.value);
const canCheckCredential = computed(
  () => canConfigureModel.value && !localDemo.value && Boolean(modelConfig.value?.settings?.model)
);
const canEnableLocalDemo = computed(
  () => canWrite.value && studio.hasCapability('local-model-demo') && !localDemo.value
);
const selectedPreset = computed(() => MODEL_PRESETS.find(p => p.id === provider.value) ?? MODEL_PRESETS[0]);
const adapterList = computed(() => Object.values(studio.snapshot.integration?.adapters?.adapters ?? {}));
const adapterLabel: Record<string, string> = {
  media: '媒体解码（sharp）',
  recall: '本地向量召回',
  voice: '桌面语音',
  world: 'Godot 小屋世界',
  qq: 'OneBot 11（QQ）',
};
const adapterStatusLabel: Record<string, string> = {
  available: '就绪',
  degraded: '降级',
  unavailable: '未启用',
  unchecked: '按需',
};
const adapterIcons: Record<string, typeof Image> = {
  media: Image,
  recall: Database,
  voice: Volume2,
  world: Gamepad2,
  qq: Radio,
};

function clearModelLookup() {
  modelLookupRevision += 1;
  availableModels.value = [];
}

function resetModelConnection() {
  clearModelLookup();
  apiKey.value = '';
  showKey.value = false;
  credMsg.value = '';
}

function syncRoleModel() {
  const s = localDemo.value ? null : modelConfig.value?.settings;
  provider.value = s?.provider || 'openai';
  baseUrl.value = s?.baseUrl || selectedPreset.value.baseUrl;
  model.value = s?.model || '';
  authMode.value = s?.authMode === 'none' ? 'none' : 'bearer';
  resetModelConnection();
  confirmLocalDemo.value = false;
}

function applyPreset(preset: ModelPreset) {
  if (preset.id !== provider.value) model.value = preset.models[0] ?? '';
  provider.value = preset.id;
  if (preset.baseUrl) baseUrl.value = preset.baseUrl;
  authMode.value = preset.authMode;
}

async function fetchModels() {
  const role = studio.selectedRole;
  const address = baseUrl.value.trim();
  if (!role || !canConfigureModel.value || !address || busy.value) return;
  const key = authMode.value === 'bearer' ? apiKey.value.trim() : '';
  clearModelLookup();
  const revision = modelLookupRevision;
  busy.value = 'list';
  try {
    const res = await invokeStudio('model.list', {
      roleId: role.id,
      baseUrl: address,
      authMode: authMode.value,
      ...(key ? {key} : {}),
    });
    if (revision !== modelLookupRevision || !canConfigureModel.value) return;
    availableModels.value = res.models;
  } catch (e) {
    if (revision === modelLookupRevision) studio.pushToast(errorMessage(e, '读取模型列表失败'), 'error');
  } finally {
    busy.value = '';
  }
}

async function checkCred() {
  const role = studio.selectedRole;
  if (!role || !canCheckCredential.value || busy.value) return;
  const revision = modelLookupRevision;
  busy.value = 'cred';
  try {
    const res = await invokeStudio('model.checkCredential', {roleId: role.id});
    if (revision === modelLookupRevision) {
      credMsg.value = res.authMode === 'none' ? '无需密钥' : res.readable ? '系统加密凭证正常' : '无法读取凭证';
    }
  } catch (e) {
    if (revision === modelLookupRevision) credMsg.value = errorMessage(e, '校验失败');
  } finally {
    busy.value = '';
  }
}

async function saveModel() {
  const role = studio.selectedRole;
  if (!role || !canConfigureModel.value || busy.value) return;
  busy.value = 'save-model';
  try {
    await invokeStudio('model.save', {
      roleId: role.id,
      provider: provider.value,
      baseUrl: baseUrl.value.trim(),
      model: model.value.trim(),
      authMode: authMode.value,
      ...(authMode.value === 'bearer' && apiKey.value.trim() ? {key: apiKey.value.trim()} : {}),
    });
    if (studio.selectedRole?.id === role.id) apiKey.value = '';
    await studio.refresh(true);
    studio.pushToast(`已保存「${role.name}」的模型配置`, 'success');
  } catch (e) {
    studio.pushToast(errorMessage(e, '保存模型配置失败'), 'error');
  } finally {
    busy.value = '';
  }
}

async function enableLocalDemo() {
  const role = studio.selectedRole;
  if (!role || !canEnableLocalDemo.value || busy.value) return;
  const settings = modelConfig.value?.settings;
  if (settings?.model && !confirmLocalDemo.value) {
    confirmLocalDemo.value = true;
    return;
  }
  busy.value = 'demo';
  try {
    await invokeStudio('friend.demo.enable', {roleId: role.id});
    await studio.refresh(true);
    studio.pushToast(`${role.name}已启用本机示例`, 'success');
  } catch (error) {
    studio.pushToast(errorMessage(error, '启用本机示例失败'), 'error');
  } finally {
    busy.value = '';
  }
}

function contactDraftChanged(saved: ContactStatusResult['policy']) {
  return (
    contactEnabled.value !== saved.enabled ||
    contactStart.value !== saved.start ||
    contactEnd.value !== saved.end ||
    contactLimit.value !== saved.dailyLimit ||
    contactInterval.value !== saved.minIntervalMinutes ||
    contactTrigger.value !== saved.trigger
  );
}

async function loadContact(replaceDraft = false) {
  const revision = ++contactLoadRevision;
  const roleId = contactRole.value;
  if (!roleId || !hasStudioBridge()) return;
  const stillCurrent = () => revision === contactLoadRevision && contactRole.value === roleId;
  try {
    const res = await invokeStudio('contact.status', {roleId});
    if (!stillCurrent()) return;
    if (!res.policy || res.roleId !== roleId) throw Error('未收到这位伙伴的联系设置。');
    const preferredTrigger = res.supportsHomeActivity && res.policy.version === 0 ? 'home_activity' : 'allowed_interval';
    const policy = {...res.policy, trigger: res.policy.trigger ?? preferredTrigger};
    supportsHomeActivity.value = res.supportsHomeActivity;
    if (replaceDraft || !contactMeta.value || !contactDraftChanged(contactMeta.value.saved)) {
      contactEnabled.value = policy.enabled;
      contactStart.value = policy.start;
      contactEnd.value = policy.end;
      contactLimit.value = policy.dailyLimit;
      contactInterval.value = policy.minIntervalMinutes;
      contactTrigger.value = policy.trigger;
      contactMeta.value = {
        version: policy.version,
        expectedConfigId: res.modelId ?? null,
        expectedBudgetId: res.budgetId ?? null,
        saved: policy,
      };
    }
    contactEvents.value = Array.isArray(res.events) ? res.events : [];
    contactEnableReason.value = res.enableReason || '';
    contactReason.value = res.reason || '';
    contactDndUntil.value = (policy.dndUntil ?? 0) > (res.now ?? Date.now()) ? (policy.dndUntil ?? 0) : 0;
    contactError.value = '';
  } catch (error) {
    if (!stillCurrent()) return;
    contactEvents.value = [];
    contactError.value = errorMessage(error, '读取联系记录失败');
  }
}

async function configureContactBudget() {
  const role = studio.selectedRole;
  const meta = contactMeta.value;
  if (!role || !meta || meta.expectedBudgetId !== null || !canWrite.value || busy.value) return;
  busy.value = 'contact-budget';
  try {
    const result = await invokeStudio('contact.budget', {roleId: role.id, expectedBudgetId: null});
    studio.pushToast('已设定工作区受限运行限额。', 'success');
    await studio.refresh(true);
    if (contactRole.value === role.id) {
      if (contactMeta.value === meta && typeof result.budgetId === 'string') meta.expectedBudgetId = result.budgetId;
      await loadContact();
    }
  } catch (error) {
    studio.pushToast(errorMessage(error, '设定受限运行限额失败'), 'error');
  } finally {
    busy.value = '';
  }
}

async function reviewContact(event: ContactEventSummary, decision: 'seen' | 'ignored' | 'abandoned') {
  const role = studio.selectedRole;
  if (!role || !canWrite.value || busy.value) return;
  busy.value = 'contact-review';
  try {
    await invokeStudio('contact.review', {roleId: role.id, id: event.id, decision});
    await studio.refresh(true);
    studio.pushToast(
      decision === 'seen' ? '已记录已读提议' : decision === 'ignored' ? '已忽略这条联系' : '已标记未采纳',
      'success'
    );
    await loadContact();
  } catch (error) {
    studio.pushToast(errorMessage(error, '更新联系记录失败'), 'error');
  } finally {
    busy.value = '';
  }
}

async function saveContact() {
  const role = studio.selectedRole;
  if (!role || !contactMeta.value || !canWrite.value || busy.value) return;
  busy.value = 'contact';
  try {
    await invokeStudio('contact.save', {
      roleId: role.id,
      expectedVersion: contactMeta.value.version,
      expectedConfigId: contactMeta.value.expectedConfigId ?? null,
      expectedBudgetId: contactMeta.value.expectedBudgetId ?? null,
      enabled: contactEnabled.value,
      rules: {
        timeZone: contactMeta.value.saved.timeZone || 'Asia/Shanghai',
        start: contactStart.value,
        end: contactEnd.value,
        dailyLimit: Number(contactLimit.value),
        minIntervalMinutes: Number(contactInterval.value),
        trigger: contactTrigger.value,
      },
    });
    studio.pushToast('已保存主动联系策略', 'success');
    if (contactRole.value === role.id) await loadContact(true);
  } catch (e) {
    studio.pushToast(errorMessage(e, '保存策略失败'), 'error');
  } finally {
    busy.value = '';
  }
}

async function dndToday() {
  const role = studio.selectedRole;
  const meta = contactMeta.value;
  if (!role || !meta || !canWrite.value || busy.value) return;
  busy.value = 'contact-dnd';
  try {
    await invokeStudio('contact.dnd', {roleId: role.id, expectedVersion: meta.version, today: true});
    studio.pushToast('已开启今日勿扰', 'info');
    if (contactRole.value === role.id) {
      if (contactMeta.value === meta) meta.version++;
      await loadContact();
    }
  } catch (e) {
    studio.pushToast(errorMessage(e, '设置勿扰失败'), 'error');
  } finally {
    busy.value = '';
  }
}

async function saveAccount() {
  const role = studio.selectedRole;
  if (!role || !hasStudioBridge()) return;
  busy.value = 'acc';
  try {
    await invokeStudio('account.save', {
      roleId: role.id,
      name: accName.value.trim() || '本机 OneBot',
      wsUrl: accWs.value.trim(),
      selfId: accSelf.value.trim(),
      owners: accOwners.value.trim(),
      token: accToken.value.trim(),
      replyEnabled: accReply.value,
    });
    accToken.value = '';
    await studio.refresh(true);
    studio.pushToast('已保存 OneBot 11 接入配置', 'success');
  } catch (e) {
    studio.pushToast(errorMessage(e, '保存接入失败'), 'error');
  } finally {
    busy.value = '';
  }
}

async function loadMaintenance() {
  if (!hasStudioBridge()) return;
  try {
    maintenance.value = await invokeStudio('maintenance.status', {});
  } catch {
    maintenance.value = null;
  }
}

async function runMaintenance(action: 'safe' | 'backup' | 'restore' | 'open-restore', restoreId?: string) {
  if (!hasStudioBridge() || busy.value) return;
  busy.value = action;
  try {
    if (action === 'safe') {
      if (studio.safeModeActive) {
        await invokeStudio('safe.exit', {});
        studio.pushToast('已退出安全模式', 'success');
      } else {
        await invokeStudio('safe.enter', {reason: '用户手动开启安全模式'});
        studio.pushToast('已进入安全模式（只读保护）', 'info');
      }
    } else if (action === 'backup') {
      const res = await invokeStudio('maintenance.backup', {});
      if (!res.cancelled) studio.pushToast(`备份完成：${res.directory ?? ''}`, 'success');
    } else if (action === 'restore') {
      const res = await invokeStudio('maintenance.restore', {});
      if (!res.cancelled) studio.pushToast(`隔离恢复副本已建：${res.directory ?? ''}`, 'success');
    } else {
      await invokeStudio('review.backup.open', restoreId ? {restoreId} : {});
    }
    await Promise.all([studio.refresh(true), loadMaintenance()]);
  } catch (e) {
    studio.pushToast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

watch([() => studio.selectedRole?.id, () => modelConfig.value?.id], syncRoleModel, {immediate: true});
watch([() => baseUrl.value.trim(), authMode], resetModelConnection, {flush: 'sync'});
watch(apiKey, clearModelLookup, {flush: 'sync'});

watch(contactRole, () => {
  contactMeta.value = null;
  contactEvents.value = [];
  contactError.value = '';
  contactEnableReason.value = '';
  contactReason.value = '';
  supportsHomeActivity.value = false;
  contactDndUntil.value = 0;
  void loadContact();
}, {immediate: true});
watch(() => studio.snapshot, () => {
  if (contactRole.value && !busy.value) void loadContact();
});
watch([activeSection, () => studio.selectedRole?.id], ([section]) => {
  if (section === 'runtime') void loadMaintenance();
}, {immediate: true});
</script>

<template>
  <div class="stack-md">
    <SegmentedControl
      :model-value="activeSection"
      :options="sectionOptions"
      @update:model-value="theme.studioSection = $event"
    />

    <!-- MODELS & LOCAL ADAPTERS -->
    <template v-if="activeSection === 'models'">
      <section v-if="studio.selectedRole" class="card stack-sm">
        <div class="row-between">
          <strong class="sec-title">{{ studio.selectedRole.name }} · 模型配置</strong>
          <span
            class="pill"
            :class="studio.selectedRole.modelConfig?.status === 'configured' ? 'pill-ok' : 'pill-warn'"
          >
            {{ localDemo ? '本机示例' : modelConfig?.status === 'configured' ? '已配置' : '待配置' }}
          </span>
        </div>

        <div v-if="canEnableLocalDemo" class="stack-xs">
          <template v-if="confirmLocalDemo">
            <p class="muted">切换后，这位伙伴会使用本机示例生成回复。</p>
            <div class="row">
              <button type="button" class="btn-primary btn-sm" :disabled="!!busy" @click="enableLocalDemo">
                确认切换
              </button>
              <button type="button" class="btn-quiet btn-sm" :disabled="!!busy" @click="confirmLocalDemo = false">
                取消
              </button>
            </div>
          </template>
          <button v-else type="button" class="btn-sm" :disabled="!!busy" @click="enableLocalDemo">
            {{ modelConfig?.settings?.model ? '切回本机示例' : '启用本机示例' }}
          </button>
        </div>

        <div v-if="modelSettingsAvailable" class="preset-chips">
          <button
            v-for="p in MODEL_PRESETS"
            :key="p.id"
            type="button"
            class="preset-mini"
            :class="{active: provider === p.id}"
            :title="p.label"
            :disabled="!canConfigureModel"
            @click="applyPreset(p)"
          >
            {{ p.label.replace(/（.*?）/, '') }}
          </button>
        </div>

        <form v-if="modelSettingsAvailable" class="stack-sm" @submit.prevent="saveModel">
          <div class="field">
            <label for="rw-url">接口地址</label>
            <input
              id="rw-url"
              v-model="baseUrl"
              type="url"
              required
              placeholder="https://api.openai.com/v1"
              :disabled="!canConfigureModel"
            />
          </div>

          <div class="field">
            <label for="rw-auth">身份验证</label>
            <select id="rw-auth" v-model="authMode" :disabled="!canConfigureModel">
              <option value="bearer">API 密钥</option>
              <option value="none">无需密钥</option>
            </select>
          </div>

          <div v-if="authMode === 'bearer'" class="field">
            <label for="rw-key">API 密钥（由系统加密保存）</label>
            <div class="key-box">
              <input
                id="rw-key"
                v-model="apiKey"
                :type="showKey ? 'text' : 'password'"
                placeholder="留空沿用同一地址的已保存密钥"
                :disabled="!canConfigureModel"
              />
              <button
                type="button"
                class="btn-quiet btn-icon eye-ico"
                :disabled="!canConfigureModel"
                :aria-label="showKey ? '隐藏密钥' : '显示密钥'"
                @click="showKey = !showKey"
              >
                <EyeOff v-if="showKey" :size="13" />
                <Eye v-else :size="13" />
              </button>
            </div>
          </div>

          <div class="field">
            <div class="row-between">
              <label for="rw-model">模型名称</label>
              <button
                type="button"
                class="btn-quiet btn-sm mini-btn"
                :disabled="!canConfigureModel || !baseUrl.trim() || !!busy"
                @click="fetchModels"
              >
                <RefreshCw :size="11" />
                <span>{{ busy === 'list' ? '正在读取' : '读取模型' }}</span>
              </button>
            </div>
            <input
              id="rw-model"
              v-model="model"
              type="text"
              required
              :placeholder="selectedPreset.placeholder || '填写模型名称'"
              :disabled="!canConfigureModel"
            />
            <select
              v-if="availableModels.length"
              :value="availableModels.includes(model) ? model : ''"
              aria-label="可用模型"
              :disabled="!canConfigureModel"
              @change="model = ($event.target as HTMLSelectElement).value"
            >
              <option disabled value="">选择可用模型</option>
              <option v-for="name in availableModels" :key="name" :value="name">{{ name }}</option>
            </select>
            <div v-else-if="selectedPreset.models.length" class="preset-chips">
              <button
                v-for="m in selectedPreset.models"
                :key="m"
                type="button"
                class="preset-mini mono"
                :class="{active: model === m}"
                :disabled="!canConfigureModel"
                @click="model = m"
              >
                {{ m }}
              </button>
            </div>
          </div>

          <div class="row-between">
            <button type="button" class="btn-sm" :disabled="!canCheckCredential || !!busy" @click="checkCred">
              <CheckCircle2 :size="12" />
              <span>检查已保存凭证</span>
            </button>
            <button type="submit" class="btn-primary btn-sm" :disabled="!canConfigureModel || !!busy">
              <Save :size="12" />
              <span>保存配置</span>
            </button>
          </div>
          <small v-if="credMsg" class="ok-copy">{{ credMsg }}</small>
        </form>
      </section>

      <!-- Local Adapters Health Matrix -->
      <section class="card stack-sm">
        <div class="row-between">
          <strong class="sec-title">本机可选适配器</strong>
          <span class="pill mono">{{ adapterList.length }}</span>
        </div>
        <div class="stack-xs">
          <div v-for="item in adapterList" :key="item.id" class="adapter-mini">
            <component :is="adapterIcons[item.id] ?? Cpu" :size="13" class="faint" />
            <span class="adapter-lbl">{{ adapterLabel[item.id] ?? item.id }}</span>
            <span
              class="pill"
              :class="item.status === 'available' ? 'pill-ok' : item.status === 'degraded' ? 'pill-warn' : ''"
            >
              {{ adapterStatusLabel[item.status] ?? item.status }}
            </span>
          </div>
        </div>
      </section>
    </template>

    <!-- PROACTIVE CONTACTS -->
    <template v-else-if="activeSection === 'contacts'">
      <section class="card stack-sm">
        <strong class="sec-title">{{ studio.selectedRole?.name ? `${studio.selectedRole.name}的问候` : '伙伴的问候' }}</strong>
        <p class="faint mini-note">问候会留在共栖。系统通知只提醒你回来查看。</p>
        <p v-if="contactError" class="faint mini-note" role="status">{{ contactError }}</p>
        <p
          v-if="!contactError && contactMeta?.expectedBudgetId === null && contactEnableReason.includes('运行限额')"
          class="faint mini-note"
        >
          问候与日常聊天共用工作区额度。默认限额为每次最多 130,000 tokens，整间小屋每天最多 300 次、6,000,000 tokens。
        </p>
        <button
          v-if="!contactError && contactMeta?.expectedBudgetId === null && contactEnableReason.includes('运行限额')"
          type="button"
          class="btn-sm"
          :disabled="!canWrite || !!busy"
          @click="configureContactBudget"
        >
          设定受限运行限额
        </button>
        <p v-if="contactEnabled && contactEnableReason" class="faint mini-note" role="status">
          {{ contactEnableReason }}
        </p>
        <p v-else-if="contactDndUntil" class="faint mini-note" role="status">勿扰中，直到 {{ formatDateTime(contactDndUntil) }}。</p>
        <p v-else-if="contactMeta?.saved.enabled && contactReason" class="faint mini-note" role="status">{{ contactReason }}</p>
        <p v-else-if="contactMeta?.saved.enabled && contactMeta.saved.trigger === 'home_activity'" class="faint mini-note" role="status">
          等你回家，再分享新的小屋活动。
        </p>
        <ToggleSwitch v-model="contactEnabled" :disabled="!contactMeta || !canWrite || !!busy" label="允许主动问候" />
        <div v-if="supportsHomeActivity" class="field">
          <label for="contact-trigger">什么时候问候</label>
          <select id="contact-trigger" v-model="contactTrigger" :disabled="!contactMeta || !canWrite || !!busy">
            <option value="home_activity">回家后，有新活动时</option>
            <option value="allowed_interval">在允许时段内</option>
          </select>
        </div>
        <fieldset class="mini-2col contact-rules" :disabled="!contactMeta || !canWrite || !!busy">
          <div class="field">
            <label for="contact-start">从</label>
            <input id="contact-start" v-model="contactStart" type="text" placeholder="10:00" />
          </div>
          <div class="field">
            <label for="contact-end">到</label>
            <input id="contact-end" v-model="contactEnd" type="text" placeholder="21:00" />
          </div>
          <div class="field">
            <label for="contact-interval">最小间隔（分）</label>
            <input id="contact-interval" v-model.number="contactInterval" type="number" min="30" max="10080" />
          </div>
          <div class="field">
            <label for="contact-limit">每日上限</label>
            <input id="contact-limit" v-model.number="contactLimit" type="number" min="1" max="6" />
          </div>
        </fieldset>
        <div class="row-between">
          <button type="button" class="btn-sm" :disabled="!contactMeta?.saved.enabled || !canWrite || !!busy || !!contactDndUntil" @click="dndToday">
            <Moon :size="12" />
            <span>今日勿扰</span>
          </button>
          <button type="button" class="btn-primary btn-sm" :disabled="!contactMeta || !canWrite || !!busy" @click="saveContact">
            保存策略
          </button>
        </div>
      </section>
      <section v-if="contactEvents.length" class="card stack-sm">
        <strong class="sec-title">最近的联系记录</strong>
        <article v-for="event in contactEvents" :key="event.id" class="stack-xs" :data-contact-id="event.id">
          <div class="row-between">
            <strong class="mini-note">{{
              event.state === 'unknown'
                ? '结果待核对'
                : event.decision === 'pending'
                  ? '待你查看'
                  : event.decision === 'seen'
                    ? '已读'
                    : event.decision === 'ignored'
                      ? '已忽略'
                      : '未采纳'
            }}</strong>
            <small class="mono faint">{{ formatDateTime(event.created) }}</small>
          </div>
          <p v-if="event.body && event.usable" class="mini-note">{{ event.body }}</p>
          <p v-else-if="event.reason" class="faint mini-note">{{ event.reason }}</p>
          <p v-else-if="!event.usable" class="faint mini-note">提议的依据已变化，当前不能查看。</p>
          <details v-if="event.activity && event.usable" class="mini-note contact-activity">
            <summary>核对小屋活动</summary>
            <strong>{{ event.activity.title }}</strong>
            <small class="faint">{{ event.activity.room }} · {{ formatDateTime(event.activity.at) }} · 运行时记录</small>
            <p>{{ event.activity.text }}</p>
          </details>
          <div v-if="event.state === 'ready' && event.decision === 'pending'" class="row">
            <button
              type="button"
              class="btn-primary btn-sm"
              :disabled="!canWrite || !!busy || !event.usable"
              @click="reviewContact(event, 'seen')"
            >
              查看
            </button>
            <button
              type="button"
              class="btn-sm"
              :disabled="!canWrite || !!busy"
              @click="reviewContact(event, 'ignored')"
            >
              忽略
            </button>
          </div>
          <button
            v-else-if="event.state === 'unknown' && event.decision === 'pending'"
            type="button"
            class="btn-sm"
            :disabled="!canWrite || !!busy"
            @click="reviewContact(event, 'abandoned')"
          >
            核对并标记未采纳
          </button>
        </article>
      </section>
    </template>

    <!-- QQ / ONEBOT -->
    <template v-else-if="activeSection === 'accounts'">
      <section class="card stack-sm">
        <strong class="sec-title">QQ / OneBot 11 渠道</strong>
        <p v-if="!studio.snapshot.accounts.length" class="faint mini-note">
          尚未配置外部 QQ 渠道；未配置时主应用完全正常运行。
        </p>
        <div v-for="acc in studio.snapshot.accounts" :key="acc.id" class="adapter-mini">
          <span class="adapter-lbl">{{ acc.name }}</span>
          <span class="pill" :class="acc.status === 'connected' ? 'pill-ok' : ''">{{ acc.status || '离线' }}</span>
        </div>

        <form v-if="canWrite" class="stack-xs" @submit.prevent="saveAccount">
          <input v-model="accName" type="text" placeholder="接入名称（如：本机 OneBot）" />
          <input v-model="accWs" type="text" required placeholder="ws://127.0.0.1:3001" />
          <input v-model="accSelf" type="text" placeholder="机器人 QQ 号" />
          <input v-model="accOwners" type="text" placeholder="主人白名单 QQ（逗号分隔）" />
          <input v-model="accToken" type="password" placeholder="Access Token（系统加密）" />
          <ToggleSwitch v-model="accReply" label="允许自动回复白名单主人" />
          <button type="submit" class="btn-primary btn-sm" :disabled="!!busy">保存接入</button>
        </form>
      </section>
    </template>

    <!-- RUNTIME & SAFETY -->
    <template v-else>
      <section class="card stack-sm">
        <div class="row-between">
          <strong class="sec-title">{{ studio.isOriginalTrial ? '运行保护' : '运行保护与隔离恢复' }}</strong>
          <span class="pill" :class="studio.safeModeActive ? 'pill-danger' : studio.isPaused ? 'pill-warn' : 'pill-ok'">
            {{ studio.safeModeActive ? '安全模式' : studio.isPaused ? '已暂停' : '运行正常' }}
          </span>
        </div>
        <div class="row">
          <button
            v-if="!studio.isOriginalTrial"
            type="button"
            class="btn-sm"
            :class="studio.isPaused ? 'btn-primary' : 'btn-danger'"
            :disabled="!studio.hostConnected || !!busy"
            @click="studio.toggleGlobalPause()"
          >
            <Play v-if="studio.isPaused" :size="12" />
            <Pause v-else :size="12" />
            <span>{{ studio.isPaused ? '恢复运行' : '暂停全部' }}</span>
          </button>
          <button
            type="button"
            class="btn-sm"
            :disabled="!studio.hostConnected || !!busy"
            @click="runMaintenance('safe')"
          >
            <ShieldAlert :size="12" />
            <span>{{ studio.safeModeActive ? '退出安全模式' : '安全模式' }}</span>
          </button>
        </div>
        <div v-if="!studio.isOriginalTrial" class="row">
          <button
            type="button"
            class="btn-primary btn-sm"
            :disabled="!studio.hostConnected || !!busy"
            @click="runMaintenance('backup')"
          >
            <HardDriveDownload :size="12" />
            <span>完整备份</span>
          </button>
          <button
            type="button"
            class="btn-sm"
            :disabled="!studio.hostConnected || !!busy"
            @click="runMaintenance('restore')"
          >
            <FolderSync :size="12" />
            <span>隔离恢复</span>
          </button>
          <button
            v-if="studio.snapshot.integration?.recoveryViewer"
            type="button"
            class="btn-sm"
            :disabled="!!busy"
            @click="runMaintenance('open-restore')"
          >
            <span>打开隔离恢复副本</span>
          </button>
        </div>
        <div v-if="!studio.isOriginalTrial && studio.snapshot.integration?.recoveryViewer && latestRestore" class="row">
          <button
            type="button"
            class="btn-sm"
            :disabled="!!busy"
            @click="runMaintenance('open-restore', latestRestore.restoreId)"
          >
            打开最近恢复
          </button>
          <small class="faint">{{ formatDateTime(Date.parse(latestRestore.restoredAt)) }}</small>
        </div>
        <small v-if="maintenance" class="faint mono">
          v{{ maintenance.appVersion }} · Schema V{{ maintenance.schemaVersion }}
        </small>
      </section>

      <section class="card stack-xs">
        <div class="row-between">
          <strong class="sec-title">微内核切片与活动日志</strong>
          <ShieldCheck :size="13" class="ok-copy" />
        </div>
        <div class="preset-chips">
          <span
            v-for="(enabled, id) in studio.capabilities"
            :key="id"
            class="pill mono"
            :class="enabled ? 'pill-ok' : ''"
          >
            {{ id }}
          </span>
        </div>
        <div v-for="(ev, idx) in studio.snapshot.events.slice(0, 5)" :key="ev.id ?? idx" class="log-line">
          <span class="log-msg">{{ ev.message }}</span>
          <small class="faint mono">{{ formatDateTime(ev.created) }}</small>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.sec-title {
  font-size: 12.5px;
  font-weight: 630;
}

.preset-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.preset-mini {
  min-height: 24px;
  padding: 0 8px;
  font-size: 11px;
  background: var(--glass-recessed);
  border-color: var(--border-subtle);
  box-shadow: none;
}

.preset-mini.active {
  background: var(--accent-primary-soft);
  border-color: var(--accent-primary-border);
  color: var(--accent-primary);
}

.key-box {
  position: relative;
  display: flex;
  align-items: center;
}

.eye-ico {
  position: absolute;
  right: 3px;
  width: 26px;
  height: 26px;
  min-height: 26px;
}

.mini-btn {
  min-height: 22px;
  padding: 0 6px;
  font-size: 11px;
}

.ok-copy {
  color: var(--status-ok);
}

.adapter-mini {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: var(--glass-recessed);
  font-size: 12px;
}

.adapter-lbl {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.contact-rules {
  min-inline-size: 0;
  margin: 0;
  padding: 0;
  border: 0;
}

.contact-activity {
  padding: 6px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
}

.contact-activity summary {
  cursor: pointer;
}

.contact-activity strong,
.contact-activity small {
  display: block;
  margin-top: 5px;
}

.mini-2col {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 8px;
}

.mini-note {
  font-size: 12px;
  line-height: 1.5;
}

.log-line {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 6px 0;
  border-top: 1px solid var(--border-subtle);
  font-size: 11.5px;
}

.log-msg {
  color: var(--ink-secondary);
}
</style>
