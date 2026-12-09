import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {createPinia, setActivePinia} from 'pinia';
import {createMemoryHistory, createRouter} from 'vue-router';
import {flushPromises, mount} from '@vue/test-utils';
import LeftGlassWing from '@/components/spatial/LeftGlassWing.vue';
import CommandPalette from '@/components/ui/CommandPalette.vue';
import CompanionAvatar from '@/components/ui/CompanionAvatar.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import ToggleSwitch from '@/components/ui/ToggleSwitch.vue';
import {useChatStore} from '@/stores/chat';
import {useStudioStore} from '@/stores/studio';
import {useThemeStore} from '@/stores/theme';

describe('Sanctuary theme store, UI primitives, and command palette', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    setActivePinia(createPinia());
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it('persists light/dark theme toggle and sidebar collapse state', async () => {
    const theme = useThemeStore();
    expect(theme.mode).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');

    theme.toggleTheme();
    await flushPromises();
    expect(theme.mode).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(window.localStorage.getItem('conest.web.theme.v1')).toBe('dark');

    theme.toggleSidebar();
    await flushPromises();
    expect(theme.sidebarCollapsed).toBe(true);
    expect(window.localStorage.getItem('conest.web.sidebarCollapsed.v1')).toBe('1');
  });

  it('loads and clears read-only preview demo data outside Electron', () => {
    const studio = useStudioStore();
    expect(studio.hostConnected).toBe(false);
    expect(studio.roles).toHaveLength(0);

    studio.togglePreviewDemo();
    expect(studio.previewDemo).toBe(true);
    expect(studio.roles.length).toBeGreaterThanOrEqual(3);
    expect(studio.selectedRole?.name).toBe('小鲸鱼');
    expect(studio.snapshot.integration?.adapters?.available).toContain('media');

    studio.togglePreviewDemo();
    expect(studio.previewDemo).toBe(false);
    expect(studio.roles).toHaveLength(0);
  });

  it('shows the CoNest image beside the workspace name', () => {
    const sidebar = mount(LeftGlassWing);
    try {
      expect(sidebar.get('.brand-lockup strong').text()).toBe('共栖');
      expect(sidebar.get('.brand-lockup img').attributes('src')).toMatch(/conest-mark\.png$/u);
    } finally {
      sidebar.unmount();
    }
  });

  it('renders CompanionAvatar monogram and ToggleSwitch aria state', async () => {
    const avatar = mount(CompanionAvatar, {
      props: {name: '小鲸鱼', seed: 'demo-fish', size: 'md', status: 'ready'},
    });
    expect(avatar.text()).toContain('小');
    expect(avatar.find('.dot-ready').exists()).toBe(true);

    const toggle = mount(ToggleSwitch, {
      props: {modelValue: false, label: '启用记忆候选'},
    });
    const btn = toggle.find('button[role="switch"]');
    expect(btn.attributes('aria-checked')).toBe('false');
    await btn.trigger('click');
    expect(toggle.emitted('update:modelValue')?.[0]).toEqual([true]);
  });

  it('opens CommandPalette via Ctrl+K, filters actions, and switches theme', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {path: '/home', component: {template: '<div />'}},
        {path: '/settings', component: {template: '<div />'}},
      ],
    });
    await router.push('/home');
    await router.isReady();

    const wrapper = mount(CommandPalette, {
      global: {plugins: [pinia, router]},
      attachTo: document.body,
    });

    const theme = useThemeStore();
    expect(theme.commandPaletteOpen).toBe(false);

    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'k', ctrlKey: true}));
    await flushPromises();
    expect(theme.commandPaletteOpen).toBe(true);
    expect(wrapper.find('.palette-panel').exists()).toBe(true);

    const input = wrapper.find('.palette-input');
    await input.setValue('深色');
    await flushPromises();

    const items = wrapper.findAll('.palette-item');
    expect(items.length).toBeGreaterThanOrEqual(1);
    await items[0].trigger('click');
    await flushPromises();

    expect(theme.mode).toBe('dark');
    expect(theme.commandPaletteOpen).toBe(false);

    wrapper.unmount();
  });

  it('switches SegmentedControl tabs and supports interactive preview memory candidate approval', async () => {
    const seg = mount(SegmentedControl, {
      props: {
        modelValue: 'all',
        options: [
          {value: 'all', label: '全部', count: 3},
          {value: 'active', label: '生效中', count: 2},
        ],
      },
    });
    const tabs = seg.findAll('button[role="tab"]');
    expect(tabs).toHaveLength(2);
    await tabs[1].trigger('click');
    expect(seg.emitted('update:modelValue')?.[0]).toEqual(['active']);

    const studio = useStudioStore();
    const chat = useChatStore();
    studio.togglePreviewDemo();
    await chat.loadHistory('demo-fish', 'desktop');
    const initialMemCount = chat.memories.length;
    expect(chat.candidates.length).toBeGreaterThanOrEqual(1);

    await chat.reviewCandidate(chat.candidates[0].id, 'accepted');
    expect(chat.candidates).toHaveLength(0);
    expect(chat.memories.length).toBe(initialMemCount + 1);
  });

  it('switches Liquid Glass atmospheres and fused spatial modules cleanly', async () => {
    const theme = useThemeStore();
    expect(theme.atmosphere).toBe('sunlit');
    expect(theme.activeModule).toBeNull();

    theme.setAtmosphere('abyss');
    await flushPromises();
    expect(theme.mode).toBe('dark');
    expect(document.documentElement.dataset.atmosphere).toBe('abyss');

    theme.toggleCenterModule('bili');
    expect(theme.activeModule).toBe('bili');
    theme.toggleCenterModule('bili');
    expect(theme.activeModule).toBeNull();

    theme.openRightTab('studio', 'runtime');
    expect(theme.rightWingOpen).toBe(true);
    expect(theme.rightTab).toBe('studio');
    expect(theme.studioSection).toBe('runtime');

    theme.toggleFocusMode();
    expect(theme.sidebarCollapsed).toBe(true);
    expect(theme.rightWingOpen).toBe(false);

    theme.toggleFocusMode();
    expect(theme.sidebarCollapsed).toBe(false);
    expect(theme.rightWingOpen).toBe(true);
  });
});
