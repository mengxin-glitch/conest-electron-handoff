<script setup lang="ts">
import {computed, nextTick, onMounted, onUnmounted, ref, watch, type Component} from 'vue';
import {AnimatePresence, motion} from 'motion-v';
import {vAutoAnimate} from '@formkit/auto-animate/vue';
import {
  Activity,
  BookMarked,
  BookOpen,
  CalendarDays,
  Cpu,
  Feather,
  FlaskConical,
  MessageCircle,
  Moon,
  Search,
  Sofa,
  Sparkles,
  Sun,
  Tv,
  UserPlus,
  UsersRound,
} from 'lucide-vue-next';
import {useStudioStore} from '@/stores/studio';
import {ATMOSPHERES, useThemeStore} from '@/stores/theme';

interface PaletteAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: Component;
  keywords?: string;
  capability?: string;
  run: () => void;
}

const emit = defineEmits<{
  (e: 'create-role'): void;
}>();

const studio = useStudioStore();
const theme = useThemeStore();

const query = ref('');
const activeIndex = ref(0);
const inputEl = ref<HTMLInputElement | null>(null);

const allActions = computed<PaletteAction[]>(() => {
  const stages: PaletteAction[] = [
    {
      id: 'stage-today',
      capability: 'life-overview',
      group: '陪伴',
      label: '看看伙伴的今天',
      icon: CalendarDays,
      keywords: 'today 日常 回顾 今天',
      run: () => {
        theme.stageMode = 'today';
      },
    },
    {
      id: 'stage-private',
      group: '中心主舞台',
      label: '进入一对一私聊生态舞台',
      hint: 'Private',
      icon: MessageCircle,
      keywords: 'chat private 私聊 对话',
      run: () => {
        theme.stageMode = 'private';
      },
    },
    {
      id: 'stage-living',
      group: '中心主舞台',
      label: '切换到家庭客厅生态环绕',
      hint: 'Living',
      icon: Sofa,
      keywords: 'home family living 客厅 家庭',
      run: () => {
        theme.stageMode = 'living';
      },
    },
    {
      id: 'stage-groups',
      capability: 'groups',
      group: '中心主舞台',
      label: '切换到共同空间多伙伴协作',
      hint: 'Spaces',
      icon: UsersRound,
      keywords: 'groups spaces 共同空间 群聊',
      run: () => {
        theme.stageMode = 'groups';
      },
    },
    {
      id: 'mod-bili',
      capability: 'bili',
      group: '融合空间模块',
      label: theme.activeModule === 'bili' ? '收起主舞台 B 站共看影院' : '在主舞台展开 B 站共看影院',
      hint: 'Bilibili',
      icon: Tv,
      keywords: 'bili video watch 哔哩 观影 共看',
      run: () => theme.toggleCenterModule('bili'),
    },
    {
      id: 'mod-study',
      capability: 'web-study',
      group: '融合空间模块',
      label: theme.activeModule === 'study' ? '收起主舞台网页共读浮卡' : '在主舞台展开网页共读浮卡',
      hint: 'Study',
      icon: BookOpen,
      keywords: 'web study url 网页 阅读 摘录',
      run: () => theme.toggleCenterModule('study'),
    },
    {
      id: 'mod-story',
      capability: 'story',
      group: '融合空间模块',
      label: theme.activeModule === 'story' ? '收起主舞台故事共创浮台' : '在主舞台展开故事共创浮台',
      hint: 'Story',
      icon: Feather,
      keywords: 'story draft 故事 续写 手稿',
      run: () => theme.toggleCenterModule('story'),
    },
  ];

  const rightPanels: PaletteAction[] = [
    {
      id: 'wing-memory',
      group: '右侧玻璃翼栏',
      label: '打开记忆书架与原文溯源',
      hint: 'Memory',
      icon: BookMarked,
      keywords: 'memory source 记忆 书架 溯源',
      run: () => theme.openRightTab('memory'),
    },
    {
      id: 'wing-models',
      group: '右侧玻璃翼栏',
      label: '打开模型配置与本机适配器',
      hint: 'Models',
      icon: Cpu,
      keywords: 'settings model api key 模型 适配器',
      run: () => theme.openRightTab('studio', 'models'),
    },
    {
      id: 'wing-runtime',
      group: '右侧玻璃翼栏',
      label: '打开安全模式、备份与微内核',
      hint: 'Safety',
      icon: Activity,
      keywords: 'runtime safe backup 安全 备份 恢复',
      run: () => theme.openRightTab('studio', 'runtime'),
    },
  ];

  const roleSwitches: PaletteAction[] = studio.roles.map(role => ({
    id: `role-${role.id}`,
    group: '切换当前伙伴',
    label: `召唤「${role.name}」到主舞台`,
    hint: role.modelConfig?.status === 'configured' ? role.modelConfig.settings?.model || '就绪' : '待配置',
    icon: Sparkles,
    keywords: `${role.name} role companion 伙伴`,
    run: () => {
      studio.selectRole(role.id, 'desktop');
      theme.stageMode = 'private';
    },
  }));

  const envSwitches: PaletteAction[] = [
    {
      id: 'act-theme',
      group: '光影与液态玻璃',
      label: theme.mode === 'dark' ? '切换为晨雾浅色液态玻璃' : '切换为深海深色液态玻璃',
      hint: 'Theme',
      icon: theme.mode === 'dark' ? Sun : Moon,
      keywords: 'theme dark light 主题 深色 浅色',
      run: () => theme.toggleTheme(),
    },
    ...ATMOSPHERES.map(env => ({
      id: `env-${env.id}`,
      group: '光影与液态玻璃',
      label: `切换环境光场：${env.label}`,
      hint: env.mode === 'dark' ? '深色' : '浅色',
      icon: env.mode === 'dark' ? Moon : Sun,
      keywords: `atmosphere wallpaper 光影 ${env.label} ${env.id}`,
      run: () => theme.setAtmosphere(env.id),
    })),
  ];

  const quick: PaletteAction[] = [];
  if (studio.canEditWorkspace) {
    quick.push({
      id: 'act-new-role',
      group: '快捷操作',
      label: '新建一位伙伴',
      hint: 'New',
      icon: UserPlus,
      keywords: 'create new role 新建 伙伴',
      run: () => emit('create-role'),
    });
  }
  if (studio.hostConnected) {
    quick.push({
      id: 'act-pets',
      group: '快捷操作',
      label: '打开透明桌面伙伴浮窗',
      hint: 'Pet',
      icon: Sparkles,
      keywords: 'pet 桌宠 桌面伙伴',
      run: () => void studio.openDesktopPets(),
    });
  } else {
    quick.push({
      id: 'act-demo',
      group: '快捷操作',
      label: studio.previewDemo ? '退出互动示例沙箱' : '开启互动示例沙箱',
      hint: 'Sandbox',
      icon: FlaskConical,
      keywords: 'demo preview sandbox 示例 沙箱',
      run: () => studio.togglePreviewDemo(),
    });
  }

  return [...quick, ...roleSwitches, ...stages, ...rightPanels, ...envSwitches].filter(
    action => !action.capability || studio.hasCapability(action.capability)
  );
});

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return allActions.value;
  return allActions.value.filter(item =>
    `${item.label} ${item.group} ${item.hint ?? ''} ${item.keywords ?? ''}`.toLowerCase().includes(q)
  );
});

watch(
  () => theme.commandPaletteOpen,
  async open => {
    if (open) {
      query.value = '';
      activeIndex.value = 0;
      await nextTick();
      inputEl.value?.focus();
    }
  }
);

watch(filtered, list => {
  if (activeIndex.value >= list.length) activeIndex.value = 0;
});

function execute(item: PaletteAction) {
  theme.closeCommandPalette();
  item.run();
}

function onGlobalKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (theme.commandPaletteOpen) theme.closeCommandPalette();
    else theme.openCommandPalette();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key === '[') {
    event.preventDefault();
    theme.toggleSidebar();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key === ']') {
    event.preventDefault();
    theme.toggleRightWing();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key === '\\') {
    event.preventDefault();
    theme.toggleFocusMode();
    return;
  }
  if (!theme.commandPaletteOpen) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    theme.closeCommandPalette();
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (filtered.value.length) activeIndex.value = (activeIndex.value + 1) % filtered.value.length;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (filtered.value.length) {
      activeIndex.value = (activeIndex.value - 1 + filtered.value.length) % filtered.value.length;
    }
  } else if (event.key === 'Enter') {
    const target = filtered.value[activeIndex.value];
    if (target) {
      event.preventDefault();
      execute(target);
    }
  }
}

onMounted(() => window.addEventListener('keydown', onGlobalKeydown));
onUnmounted(() => window.removeEventListener('keydown', onGlobalKeydown));
</script>

<template>
  <AnimatePresence>
    <motion.div
      v-if="theme.commandPaletteOpen"
      key="palette-backdrop"
      class="palette-backdrop"
      :initial="{opacity: 0}"
      :animate="{opacity: 1}"
      :exit="{opacity: 0}"
      :transition="{duration: 0.16}"
      @click.self="theme.closeCommandPalette()"
    >
      <motion.div
        class="palette-panel"
        role="dialog"
        aria-modal="true"
        aria-label="快速命令面板"
        :initial="{opacity: 0, y: -16, scale: 0.95}"
        :animate="{opacity: 1, y: 0, scale: 1}"
        :exit="{opacity: 0, y: -10, scale: 0.96}"
        :transition="{type: 'spring', stiffness: 460, damping: 32}"
      >
        <div class="palette-input-row">
          <Search :size="17" class="faint" />
          <input
            ref="inputEl"
            v-model="query"
            type="text"
            class="palette-input"
            placeholder="召唤伙伴、展开 B 站共看、切换环境光影或检索记忆..."
          />
          <span class="kbd">ESC</span>
        </div>

        <div v-auto-animate="{duration: 150}" class="palette-list">
          <div v-if="!filtered.length" class="palette-empty">未找到匹配指令</div>
          <button
            v-for="(item, idx) in filtered"
            :key="item.id"
            type="button"
            class="palette-item"
            :class="{active: idx === activeIndex}"
            @mouseenter="activeIndex = idx"
            @click="execute(item)"
          >
            <motion.span
              v-if="idx === activeIndex"
              layout-id="palette-active-bg"
              class="palette-active-bg"
              :transition="{type: 'spring', stiffness: 520, damping: 36}"
              aria-hidden="true"
            />
            <span class="palette-item-left">
              <component :is="item.icon" :size="16" :stroke-width="1.8" class="palette-icon" />
              <span>{{ item.label }}</span>
            </span>
            <span class="palette-item-right">
              <span class="palette-group">{{ item.group }}</span>
              <span v-if="item.hint" class="kbd">{{ item.hint }}</span>
            </span>
          </button>
        </div>

        <div class="palette-footer">
          <span class="faint"><span class="kbd">↑</span> <span class="kbd">↓</span> 移动</span>
          <span class="faint"><span class="kbd">↵</span> 执行</span>
        </div>
      </motion.div>
    </motion.div>
  </AnimatePresence>
</template>

<style scoped>
.palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: var(--glass-backdrop);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 12vh 20px 20px;
}

.palette-panel {
  width: min(580px, 100%);
  background: var(--glass-elevated);
  backdrop-filter: blur(36px) saturate(210%);
  -webkit-backdrop-filter: blur(36px) saturate(210%);
  border: 1px solid var(--glass-border);
  border-radius: var(--radius-xl);
  box-shadow: var(--glass-shadow-float);
  overflow: hidden;
}

.palette-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 15px 18px;
  border-bottom: 1px solid var(--border-subtle);
}

.palette-input {
  border: none !important;
  box-shadow: none !important;
  background: transparent !important;
  padding: 0 !important;
  font-size: 14.5px;
}

.palette-list {
  max-height: 360px;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.palette-empty {
  padding: 28px 12px;
  text-align: center;
  color: var(--ink-muted);
  font-size: 13px;
}

.palette-item {
  position: relative;
  width: 100%;
  justify-content: space-between;
  border: none;
  box-shadow: none;
  background: transparent;
  padding: 8px 12px;
  min-height: 40px;
  border-radius: var(--radius-sm);
  color: var(--ink-primary);
  font-weight: 490;
}

.palette-item:hover:not(:disabled) {
  background: transparent;
  border-color: transparent;
}

.palette-item.active {
  color: var(--accent-primary);
}

.palette-active-bg {
  position: absolute;
  inset: 0;
  border-radius: var(--radius-sm);
  background: var(--accent-primary-soft);
  border: 1px solid var(--accent-primary-border);
  z-index: 0;
}

.palette-item-left,
.palette-item-right {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 9px;
}

.palette-icon {
  opacity: 0.88;
  flex: none;
}

.palette-group {
  font-size: 11px;
  color: var(--ink-muted);
}

.palette-footer {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 8px 18px;
  border-top: 1px solid var(--border-subtle);
  background: var(--glass-recessed);
  font-size: 11px;
}
</style>
