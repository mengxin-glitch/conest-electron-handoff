<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import {AnimatePresence, motion} from 'motion-v';
import {History, ShieldCheck, X} from 'lucide-vue-next';
import {hasStudioBridge, invokeStudio} from '@/api/studio';
import CompanionAvatar from '@/components/ui/CompanionAvatar.vue';
import type {PersonaRevisionDetail, RoleRecord} from '@/types/models';
import {useStudioStore} from '@/stores/studio';
import {errorMessage, formatDateTime} from '@/utils/format';

const props = defineProps<{
  open: boolean;
  role: RoleRecord | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'saved'): void;
}>();

const studio = useStudioStore();

const name = ref('');
const persona = ref('');
const saving = ref(false);
const error = ref('');
const selectedRevision = ref<PersonaRevisionDetail | null>(null);
const loadingRevision = ref(false);

const isEdit = computed(() => Boolean(props.role));
const approvalTicket = computed(() => props.role?.personaInfo?.desktopApproval ?? null);
const revisions = computed(() => props.role?.personaInfo?.revisions ?? []);

watch(
  () => [props.open, props.role] as const,
  ([isOpen, role]) => {
    if (!isOpen) return;
    name.value = role?.name ?? '';
    persona.value = role?.persona ?? '';
    error.value = '';
    selectedRevision.value = null;
  },
  {immediate: true}
);

async function viewRevision(version: number) {
  if (!props.role) return;
  if (!hasStudioBridge() && studio.previewDemo) {
    selectedRevision.value = {
      version,
      name: props.role.name,
      at: props.role.created ?? Date.now(),
      body: props.role.persona,
    };
    return;
  }
  loadingRevision.value = true;
  error.value = '';
  try {
    selectedRevision.value = (await invokeStudio('persona.revision', {
      roleId: props.role.id,
      version,
    })) as unknown as PersonaRevisionDetail;
  } catch (err) {
    error.value = errorMessage(err, '无法读取该历史设定版本');
  } finally {
    loadingRevision.value = false;
  }
}

async function submit() {
  if (!name.value.trim()) {
    error.value = '请填写伙伴名称。';
    return;
  }
  const trimmedName = name.value.trim();
  const trimmedPersona = persona.value.trim();

  if (!hasStudioBridge() && studio.previewDemo) {
    if (props.role) {
      props.role.name = trimmedName;
      props.role.persona = trimmedPersona;
      if (props.role.personaInfo) {
        props.role.personaInfo.version += 1;
        props.role.personaInfo.body = trimmedPersona;
      }
      studio.pushToast(`已在示例沙箱中更新「${trimmedName}」设定`, 'success');
    } else {
      const id = `demo-${Date.now()}`;
      studio.snapshot.roles.push({
        id,
        name: trimmedName,
        persona: trimmedPersona,
        created: Date.now(),
        personaInfo: {id: `persona-${id}`, version: 1, body: trimmedPersona},
        modelConfig: {status: 'unconfigured'},
        usage: {calls: 0, charged: 0},
      });
      studio.selectRole(id, 'desktop');
      studio.pushToast(`已在示例沙箱迎来新伙伴「${trimmedName}」`, 'success');
    }
    emit('saved');
    emit('close');
    return;
  }

  saving.value = true;
  error.value = '';
  try {
    const personaApproval =
      props.role && approvalTicket.value
        ? {
            ...approvalTicket.value,
            name: trimmedName,
            body: trimmedPersona,
          }
        : undefined;
    await invokeStudio('role.save', {
      ...(props.role ? {id: props.role.id} : {}),
      name: trimmedName,
      persona: trimmedPersona,
      ...(personaApproval ? {personaApproval} : {}),
    });
    await studio.refresh(true);
    studio.pushToast(isEdit.value ? `已更新「${trimmedName}」设定` : `已迎来新伙伴「${trimmedName}」`, 'success');
    emit('saved');
    emit('close');
  } catch (err) {
    error.value = errorMessage(err, '保存伙伴设定失败');
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <AnimatePresence>
    <motion.div
      v-if="open"
      key="role-editor-backdrop"
      class="dialog-backdrop"
      :initial="{opacity: 0}"
      :animate="{opacity: 1}"
      :exit="{opacity: 0}"
      :transition="{duration: 0.16}"
      @click.self="emit('close')"
    >
      <motion.div
        class="dialog-panel stack-md"
        role="dialog"
        aria-modal="true"
        :aria-label="isEdit ? '编辑伙伴设定' : '新建伙伴'"
        :initial="{opacity: 0, y: 14, scale: 0.96}"
        :animate="{opacity: 1, y: 0, scale: 1}"
        :exit="{opacity: 0, y: 8, scale: 0.97}"
        :transition="{type: 'spring', stiffness: 440, damping: 32}"
      >
        <header class="row-between">
          <div class="row-nowrap">
            <CompanionAvatar :name="name || '新伙伴'" :seed="role?.id || name" size="md" />
            <div>
              <h2 class="modal-title display-serif">{{ isEdit ? `编辑伙伴 · ${role?.name}` : '迎来一位新伙伴' }}</h2>
              <small class="faint">{{ isEdit ? '修改前自动归档旧版设定' : '拥有独立记忆作用域与模型配置' }}</small>
            </div>
          </div>
          <button type="button" class="btn-quiet btn-icon" aria-label="关闭" @click="emit('close')">
            <X :size="17" />
          </button>
        </header>

        <form class="stack-md" @submit.prevent="submit">
          <div class="field">
            <label for="role-name">伙伴称呼</label>
            <input id="role-name" v-model="name" type="text" maxlength="60" placeholder="例如：小鲸鱼、阿龙、妈妈" required />
          </div>

          <div class="field">
            <div class="row-between">
              <label for="role-persona">角色设定（私聊中仅在获准授权后可见）</label>
              <small class="faint mono">{{ persona.length }} 字</small>
            </div>
            <textarea
              id="role-persona"
              v-model="persona"
              rows="6"
              placeholder="描述她的性格、说话风格、生活习惯与和你的相处方式..."
            />
          </div>

          <div v-if="isEdit && approvalTicket" class="approval-note">
            <ShieldCheck :size="16" class="note-icon" />
            <span>
              当前主私聊已授权此设定（v{{ approvalTicket.sourceVersion }}），保存后将自动随审批票据续期并归档旧版，旧回复证明链自动退役。
            </span>
          </div>

          <section v-if="isEdit && revisions.length > 1" class="revisions-box stack-sm">
            <div class="row-between">
              <span class="row-nowrap rev-title">
                <History :size="14" />
                <span>设定历史归档</span>
              </span>
              <span class="pill">共 {{ revisions.length }} 版</span>
            </div>
            <div class="row">
              <button
                v-for="rev in revisions.slice(0, 6)"
                :key="rev.version"
                type="button"
                class="btn-sm rev-chip"
                :disabled="loadingRevision"
                @click="viewRevision(rev.version)"
              >
                v{{ rev.version }} · {{ rev.name }}
              </button>
            </div>
            <div v-if="selectedRevision" class="rev-preview">
              <div class="row-between">
                <strong>v{{ selectedRevision.version }} · {{ selectedRevision.name }}</strong>
                <small class="faint">{{ formatDateTime(selectedRevision.at) }}</small>
              </div>
              <p class="rev-body">{{ selectedRevision.body || '（空白设定）' }}</p>
            </div>
          </section>

          <p v-if="error" class="error-text">{{ error }}</p>

          <footer class="row-between modal-footer">
            <small class="faint">{{ isEdit ? '所有历史版本保留在本地 SQLite' : '创建后即可配置独立模型' }}</small>
            <div class="row">
              <button type="button" @click="emit('close')">取消</button>
              <button type="submit" class="btn-primary" :disabled="saving">
                {{ saving ? '保存中...' : '保存设定' }}
              </button>
            </div>
          </footer>
        </form>
      </motion.div>
    </motion.div>
  </AnimatePresence>
</template>

<style scoped>
.modal-title {
  font-size: 18px;
  font-weight: 700;
}

.approval-note {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 11px 13px;
  border-radius: var(--radius-sm);
  background: var(--status-ok-soft);
  border: 1px solid var(--status-ok-border);
  color: var(--status-ok);
  font-size: 12.5px;
  line-height: 1.5;
}

.note-icon {
  flex: none;
  margin-top: 2px;
}

.revisions-box {
  padding: 13px 14px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
}

.rev-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-secondary);
}

.rev-chip {
  background: var(--bg-surface);
}

.rev-preview {
  padding: 11px 13px;
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
}

.rev-body {
  margin-top: 6px;
  white-space: pre-wrap;
  font-size: 13px;
  color: var(--ink-secondary);
}

.error-text {
  color: var(--status-danger);
  font-size: 13px;
}

.modal-footer {
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}
</style>
