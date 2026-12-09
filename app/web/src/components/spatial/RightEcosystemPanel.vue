<script setup lang="ts">
import {onMounted, ref} from 'vue';
import {vAutoAnimate} from '@formkit/auto-animate/vue';
import {
  Clock,
  Feather,
  Globe,
  Pencil,
  Plus,
  StickyNote,
  Trash2,
  Tv,
} from 'lucide-vue-next';
import CompanionAvatar from '@/components/ui/CompanionAvatar.vue';
import MagneticButton from '@/components/liquid/MagneticButton.vue';
import type {RoleRecord} from '@/types/models';
import {useFamilyStore} from '@/stores/family';
import {useStudioStore} from '@/stores/studio';
import {useThemeStore} from '@/stores/theme';
import {formatNumber, formatShortTime} from '@/utils/format';

const emit = defineEmits<{
  (e: 'edit-role', role: RoleRecord): void;
}>();

const studio = useStudioStore();
const family = useFamilyStore();
const theme = useThemeStore();

const addingNote = ref(false);
const noteText = ref('');
const noteTime = ref('');

async function saveNote() {
  const ok = await family.saveNote(noteText.value, noteTime.value);
  if (ok) {
    noteText.value = '';
    noteTime.value = '';
    addingNote.value = false;
  }
}

onMounted(() => {
  if ((studio.hostConnected || studio.previewDemo) && !family.view) {
    void family.load();
  }
});
</script>

<template>
  <div class="stack-md">
    <!-- Active Companion Dossier Snapshot -->
    <section v-if="studio.selectedRole" class="card stack-sm">
      <div class="row-between">
        <div class="row-nowrap">
          <CompanionAvatar
            :name="studio.selectedRole.name"
            :seed="studio.selectedRole.id"
            size="md"
            :status="studio.selectedRole.modelConfig?.status === 'configured' ? 'ready' : 'warn'"
          />
          <div>
            <strong class="role-title">{{ studio.selectedRole.name }}</strong>
            <div class="faint mono">
              v{{ studio.selectedRole.personaInfo?.version ?? 1 }} ·
              {{ formatNumber(studio.selectedRole.usage?.calls) }} 次 ·
              {{ formatNumber(studio.selectedRole.usage?.charged) }} tok
            </div>
          </div>
        </div>
        <button
          v-if="studio.canEditWorkspace"
          type="button"
          class="btn-quiet btn-icon"
          title="编辑角色设定"
          @click="emit('edit-role', studio.selectedRole)"
        >
          <Pencil :size="13" />
        </button>
      </div>
      <p class="persona-mini">{{ studio.selectedRole.persona || '尚未填写角色设定。' }}</p>
    </section>

    <!-- Spatial Stage Module Launchers -->
    <section class="card stack-sm">
      <span class="sub-head">主舞台融合模块</span>
      <div class="launcher-grid">
        <MagneticButton
          v-if="studio.hasCapability('bili')"
          size="sm"
          :active="theme.activeModule === 'bili'"
          @click="theme.toggleCenterModule('bili')"
        >
          <Tv :size="13" />
          <span>B站共看</span>
        </MagneticButton>
        <MagneticButton
          v-if="studio.hasCapability('web-study')"
          size="sm"
          :active="theme.activeModule === 'study'"
          @click="theme.toggleCenterModule('study')"
        >
          <Globe :size="13" />
          <span>网页共读</span>
        </MagneticButton>
        <MagneticButton
          v-if="studio.hasCapability('story')"
          size="sm"
          :active="theme.activeModule === 'story'"
          @click="theme.toggleCenterModule('story')"
        >
          <Feather :size="13" />
          <span>故事手稿</span>
        </MagneticButton>
      </div>
    </section>

    <!-- Household Pinboard -->
    <section class="card stack-sm">
      <div class="row-between">
        <span class="sub-head">
          <StickyNote :size="13" class="warm-ico" />
          <span>家庭共同记事本</span>
        </span>
        <button
          v-if="studio.canEditWorkspace && family.notesState"
          type="button"
          class="btn-soft btn-sm"
          @click="addingNote = !addingNote"
        >
          <Plus :size="12" />
          <span>{{ addingNote ? '收起' : '记一条' }}</span>
        </button>
      </div>

      <div v-if="studio.canEditWorkspace && addingNote" class="stack-xs note-box">
        <textarea v-model="noteText" rows="2" placeholder="记下一件家事或约定..." />
        <div class="row-nowrap">
          <input v-model="noteTime" type="text" placeholder="时间口语（可选）" />
          <button type="button" class="btn-primary btn-sm" :disabled="!noteText.trim()" @click="saveNote">
            保存
          </button>
        </div>
      </div>

      <div v-if="!family.notesState?.notes.length" class="faint empty-note">
        暂无家庭记事；开启家庭客厅后，记事会由全员受控共享引用。
      </div>

      <div v-else v-auto-animate="{duration: 200}" class="stack-xs">
        <article
          v-for="note in family.notesState.notes.slice(0, 8)"
          :key="note.id"
          class="note-glass"
          :class="{inactive: note.status !== 'active'}"
        >
          <div class="row-between">
            <span class="note-time">
              <Clock :size="10" />
              <span>{{ note.eventTime || formatShortTime(note.created) }}</span>
            </span>
            <button
              v-if="studio.canEditWorkspace && note.status === 'active'"
              type="button"
              class="btn-quiet btn-icon mini-trash"
              title="停用"
              @click="family.removeNote(note)"
            >
              <Trash2 :size="11" />
            </button>
          </div>
          <p class="note-text">{{ note.content }}</p>
        </article>
      </div>
    </section>
  </div>
</template>

<style scoped>
.sub-head {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 620;
  color: var(--ink-primary);
}

.warm-ico {
  color: var(--accent-warm);
}

.role-title {
  font-size: 14px;
}

.persona-mini {
  font-size: 12.5px;
  line-height: 1.58;
  color: var(--ink-secondary);
}

.launcher-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.note-box {
  padding: 8px;
  border-radius: var(--radius-sm);
  background: var(--glass-recessed);
}

.empty-note {
  font-size: 12px;
  line-height: 1.5;
}

.note-glass {
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  background: var(--glass-recessed);
  border-left: 2.5px solid var(--accent-warm);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.note-glass.inactive {
  opacity: 0.52;
  border-left-color: var(--border-strong);
}

.note-time {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--ink-muted);
}

.note-text {
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--ink-primary);
}

.mini-trash {
  width: 22px;
  height: 22px;
  min-height: 22px;
}
</style>
