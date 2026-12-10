import {computed, ref, watch} from 'vue';
import {defineStore} from 'pinia';

export type ThemeMode = 'light' | 'dark';
export type AtmosphereId = 'sunlit' | 'meadow' | 'abyss' | 'hearth';
export type StageMode = 'private' | 'living' | 'groups' | 'today';
export type CenterModule = null | 'bili' | 'story' | 'study';
export type RightWingTab = 'memory' | 'ecosystem' | 'studio';
export type StudioSection = 'models' | 'contacts' | 'accounts' | 'runtime';

export interface AtmosphereMeta {
  id: AtmosphereId;
  label: string;
  mode: ThemeMode;
  swatch: string;
}

export const ATMOSPHERES: AtmosphereMeta[] = [
  {
    id: 'sunlit',
    label: '晨雾日光',
    mode: 'light',
    swatch: 'linear-gradient(135deg, #d7ecff 0%, #f6e7d4 52%, #d8efe6 100%)',
  },
  {
    id: 'meadow',
    label: '山风青岚',
    mode: 'light',
    swatch: 'linear-gradient(135deg, #cceae6 0%, #e9f0df 55%, #f2e4cf 100%)',
  },
  {
    id: 'abyss',
    label: '深海暮色',
    mode: 'dark',
    swatch: 'linear-gradient(135deg, #0d2638 0%, #16485a 55%, #3d3228 100%)',
  },
  {
    id: 'hearth',
    label: '炉火夜雨',
    mode: 'dark',
    swatch: 'linear-gradient(135deg, #2b1d17 0%, #5c3422 52%, #1d2b36 100%)',
  },
];

const THEME_STORAGE_KEY = 'conest.web.theme.v1';
const ATMOSPHERE_STORAGE_KEY = 'conest.web.atmosphere.v1';
const SIDEBAR_STORAGE_KEY = 'conest.web.sidebarCollapsed.v1';
const RIGHT_WING_STORAGE_KEY = 'conest.web.rightWingOpen.v1';

function readInitialTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'light';
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
    if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) return 'dark';
  } catch {
    // Ignore restricted storage environments.
  }
  return 'light';
}

function readInitialAtmosphere(initialMode: ThemeMode): AtmosphereId {
  if (typeof window !== 'undefined') {
    try {
      const saved = window.localStorage.getItem(ATMOSPHERE_STORAGE_KEY) as AtmosphereId | null;
      if (saved && ATMOSPHERES.some(a => a.id === saved)) return saved;
    } catch {
      // Ignore storage read errors.
    }
  }
  return initialMode === 'dark' ? 'abyss' : 'sunlit';
}

function readInitialCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function readInitialRightOpen(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(RIGHT_WING_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function applyThemeToDocument(mode: ThemeMode, atmosphere: AtmosphereId) {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = mode;
    document.documentElement.dataset.atmosphere = atmosphere;
  }
}

export const useThemeStore = defineStore('theme', () => {
  const initialMode = readInitialTheme();
  const mode = ref<ThemeMode>(initialMode);
  const atmosphere = ref<AtmosphereId>(readInitialAtmosphere(initialMode));
  const sidebarCollapsed = ref<boolean>(readInitialCollapsed());
  const rightWingOpen = ref<boolean>(readInitialRightOpen());
  const commandPaletteOpen = ref(false);

  /* Unified 3-column spatial state */
  const stageMode = ref<StageMode>('private');
  const activeModule = ref<CenterModule>(null);
  const rightTab = ref<RightWingTab>('memory');
  const studioSection = ref<StudioSection>('models');

  applyThemeToDocument(mode.value, atmosphere.value);

  const currentAtmosphere = computed(() => ATMOSPHERES.find(a => a.id === atmosphere.value) ?? ATMOSPHERES[0]);

  watch(mode, next => {
    const match = ATMOSPHERES.find(a => a.id === atmosphere.value);
    if (!match || match.mode !== next) {
      atmosphere.value = next === 'dark' ? 'abyss' : 'sunlit';
    }
    applyThemeToDocument(next, atmosphere.value);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore storage write errors.
    }
  });

  watch(atmosphere, next => {
    const meta = ATMOSPHERES.find(a => a.id === next);
    if (meta && meta.mode !== mode.value) {
      mode.value = meta.mode;
    }
    applyThemeToDocument(mode.value, next);
    try {
      window.localStorage.setItem(ATMOSPHERE_STORAGE_KEY, next);
    } catch {
      // Ignore storage write errors.
    }
  });

  watch(sidebarCollapsed, next => {
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // Ignore storage write errors.
    }
  });

  watch(rightWingOpen, next => {
    try {
      window.localStorage.setItem(RIGHT_WING_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // Ignore storage write errors.
    }
  });

  function setTheme(next: ThemeMode) {
    mode.value = next;
  }

  function setAtmosphere(next: AtmosphereId) {
    atmosphere.value = next;
  }

  function toggleTheme() {
    mode.value = mode.value === 'dark' ? 'light' : 'dark';
  }

  function toggleSidebar() {
    sidebarCollapsed.value = !sidebarCollapsed.value;
  }

  function toggleRightWing() {
    rightWingOpen.value = !rightWingOpen.value;
  }

  function toggleFocusMode() {
    const bothHidden = sidebarCollapsed.value && !rightWingOpen.value;
    if (bothHidden) {
      sidebarCollapsed.value = false;
      rightWingOpen.value = true;
    } else {
      sidebarCollapsed.value = true;
      rightWingOpen.value = false;
    }
  }

  function openRightTab(tab: RightWingTab, section?: StudioSection) {
    rightTab.value = tab;
    if (section) studioSection.value = section;
    rightWingOpen.value = true;
  }

  function toggleCenterModule(mod: Exclude<CenterModule, null>) {
    if (stageMode.value === 'today') stageMode.value = 'private';
    activeModule.value = activeModule.value === mod ? null : mod;
  }

  function openCommandPalette() {
    commandPaletteOpen.value = true;
  }

  function closeCommandPalette() {
    commandPaletteOpen.value = false;
  }

  return {
    mode,
    atmosphere,
    currentAtmosphere,
    sidebarCollapsed,
    rightWingOpen,
    commandPaletteOpen,
    stageMode,
    activeModule,
    rightTab,
    studioSection,
    setTheme,
    setAtmosphere,
    toggleTheme,
    toggleSidebar,
    toggleRightWing,
    toggleFocusMode,
    openRightTab,
    toggleCenterModule,
    openCommandPalette,
    closeCommandPalette,
  };
});
