import {afterEach, describe, expect, it, vi} from 'vitest';
import {createPinia, setActivePinia} from 'pinia';
import {flushPromises, mount} from '@vue/test-utils';
import {createMemoryHistory, createRouter} from 'vue-router';
import {StudioClientError, hasStudioBridge, invokeStudio} from '@/api/studio';
import App from '@/App.vue';
import CompanionLifePane from '@/components/spatial/CompanionLifePane.vue';
import CenterAgentStage from '@/components/spatial/CenterAgentStage.vue';
import LeftGlassWing from '@/components/spatial/LeftGlassWing.vue';
import RightMemoryPanel from '@/components/spatial/RightMemoryPanel.vue';
import RightStudioPanel from '@/components/spatial/RightStudioPanel.vue';
import CommandPalette from '@/components/ui/CommandPalette.vue';
import {useChatStore} from '@/stores/chat';
import {useMemoryStore} from '@/stores/memory';
import {useStudioStore} from '@/stores/studio';
import {useThemeStore} from '@/stores/theme';

const ok = (value: unknown) => ({ok: true, value});

describe('studio IPC client & store', () => {
  afterEach(() => {
    delete (window as {studio?: unknown}).studio;
    window.localStorage.removeItem('conest.web.lastPrivateChat.v1');
    vi.restoreAllMocks();
  });

  it('rejects cleanly with NO_HOST_BRIDGE when running outside Electron', async () => {
    expect(hasStudioBridge()).toBe(false);
    await expect(invokeStudio('snapshot', {})).rejects.toMatchObject({
      name: 'StudioClientError',
      code: 'NO_HOST_BRIDGE',
    });
  });

  it('unwraps StudioResult ok/err payloads and propagates structured error codes', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ok: true, value: {active: false, reason: null, since: null}})
      .mockResolvedValueOnce({ok: false, code: 'SAFE_MODE', error: '安全模式已阻断写操作'});

    (window as {studio?: unknown}).studio = {
      invoke,
      onChange: () => () => {},
      onNavigate: () => () => {},
      onDraftClose: () => () => {},
    };

    const status = await invokeStudio('safe.status', {});
    expect(status.active).toBe(false);
    expect(invoke).toHaveBeenCalledWith('safe.status', {});

    try {
      await invokeStudio('role.save', {name: '测试'});
      expect.unreachable('expected StudioClientError');
    } catch (error) {
      expect(error).toBeInstanceOf(StudioClientError);
      expect((error as StudioClientError).code).toBe('SAFE_MODE');
      expect((error as StudioClientError).message).toContain('安全模式');
    }
  });

  it('loads snapshot capabilities and auto-selects first role in useStudioStore', async () => {
    setActivePinia(createPinia());
    const invoke = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        roles: [
          {id: 'role-fish', name: '小鲸鱼', persona: '温柔耐心'},
          {id: 'role-dragon', name: '阿龙', persona: '直爽可靠'},
        ],
        accounts: [],
        events: [],
        groups: [],
        plugins: [],
        busy: [],
        capabilities: {bili: false, groups: true, 'web-study': true},
        safe: {active: false, reason: null, since: null},
        runtime: {paused: false, automatic: false},
      },
    });
    (window as {studio?: unknown}).studio = {
      invoke,
      onChange: () => () => {},
      onNavigate: () => () => {},
      onDraftClose: () => () => {},
    };

    const store = useStudioStore();
    const loaded = await store.refresh();
    expect(loaded).toBe(true);
    expect(store.selectedRole?.id).toBe('role-fish');
    expect(store.hasCapability('groups')).toBe(true);
    expect(store.hasCapability('bili')).toBe(false);
    expect(store.hasCapability('missing-feature')).toBe(false);
  });

  it('opens the bound original conversation when a host update wins the startup race', async () => {
    const pinia = createPinia();
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {path: '/family', component: {template: '<main />'}},
        {path: '/chat', component: {template: '<main />'}},
      ],
    });
    await router.push('/family');
    const original = {
      roles: [
        {id: 'other-role', name: '合成伙伴', persona: ''},
        {id: 'bound-role', name: '绑定伙伴', persona: ''},
      ],
      integration: {originalTrial: {roleId: 'bound-role', conversationId: 'bound-conversation'}},
    };
    const reply = {ok: true, value: original};
    let finishInitial!: (response: unknown) => void;
    const initial = new Promise(resolve => {
      finishInitial = resolve;
    });
    const invoke = vi.fn().mockResolvedValue(reply).mockReturnValueOnce(initial);
    let notifyChange = () => {};
    (window as {studio?: unknown}).studio = {
      invoke,
      onChange(callback: () => void) {
        notifyChange = callback;
        return () => {};
      },
    };
    const shell = mount(App, {
      global: {
        plugins: [pinia, router],
        stubs: ['LiquidBackdrop', 'RoleEditorDialog', 'CommandPalette', 'ToastContainer'],
      },
    });
    try {
      const studio = useStudioStore(pinia);
      expect(studio.loading).toBe(true);
      notifyChange();
      await flushPromises();
      finishInitial({ok: true, value: {roles: []}});
      await flushPromises();

      expect(router.currentRoute.value.path).toBe('/chat');
      expect(studio.selectedRole?.id).toBe('bound-role');
      expect(studio.loading).toBe(false);

      await router.push('/family');
      notifyChange();
      await flushPromises();
      expect(router.currentRoute.value.path).toBe('/family');
    } finally {
      finishInitial(reply);
      shell.unmount();
    }
  });

  it.each([
    {state: 'active', editable: true, path: '/chat', roleId: 'fish', room: 'local:weekend'},
    {state: 'closed', editable: false, path: '/family', roleId: 'mom', room: 'desktop'},
  ])('restores a saved $state topic only when its scope is editable', async expected => {
    const pinia = createPinia();
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {path: '/family', component: {template: '<main />'}},
        {path: '/chat', component: {template: '<main />'}},
      ],
    });
    await router.push('/family');
    const saved = {roleId: 'fish', room: 'local:weekend', conversationId: 'weekend'};
    window.localStorage.setItem('conest.web.lastPrivateChat.v1', JSON.stringify(saved));
    const invoke = vi.fn(async (action: string) => {
      if (action === 'private.resume.get') return {ok: true, value: null};
      if (action === 'private.resume.put') return {ok: true, value: {scope: null}};
      if (action === 'private.draft.get') return {ok: true, value: {editable: expected.editable, text: ''}};
      return {
        ok: true,
        value: {
          roles: [
            {id: 'mom', name: '妈妈'},
            {id: 'fish', name: '大肥鱼'},
          ],
          integration: {standalone: true, review: true},
        },
      };
    });
    (window as {studio?: unknown}).studio = {invoke};
    const shell = mount(App, {
      global: {
        plugins: [pinia, router],
        stubs: ['LiquidBackdrop', 'RoleEditorDialog', 'CommandPalette', 'ToastContainer'],
      },
    });
    try {
      await flushPromises();
      const studio = useStudioStore(pinia);
      expect(router.currentRoute.value.path).toBe(expected.path);
      expect(studio.selectedRoleId).toBe(expected.roleId);
      expect(studio.selectedRoom).toBe(expected.room);
      expect(invoke).toHaveBeenCalledWith('private.draft.get', saved);
    } finally {
      shell.unmount();
    }
  });

  it.each([
    {
      state: 'a private topic',
      scope: {roleId: 'fish', room: 'local:weekend', conversationId: 'weekend'},
      path: '/chat',
    },
    {state: 'the living room', scope: null, path: '/family'},
  ])('restores $state from the desktop preference before an older browser preference', async ({scope, path}) => {
    const pinia = createPinia();
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {path: '/family', component: {template: '<main />'}},
        {path: '/chat', component: {template: '<main />'}},
      ],
    });
    await router.push('/family');
    window.localStorage.setItem(
      'conest.web.lastPrivateChat.v1',
      JSON.stringify({roleId: 'mom', room: 'local:legacy', conversationId: 'legacy'})
    );
    const invoke = vi.fn(async (action: string) => {
      if (action === 'private.resume.get') return {ok: true, value: {scope}};
      return {
        ok: true,
        value: {roles: [{id: 'mom'}, {id: 'fish'}], integration: {standalone: true, review: true}},
      };
    });
    (window as {studio?: unknown}).studio = {invoke};
    const shell = mount(App, {
      global: {
        plugins: [pinia, router],
        stubs: ['LiquidBackdrop', 'RoleEditorDialog', 'CommandPalette', 'ToastContainer'],
      },
    });
    try {
      await flushPromises();
      const studio = useStudioStore(pinia);
      expect(router.currentRoute.value.path).toBe(path);
      expect(studio.selectedRoleId).toBe(scope?.roleId ?? 'mom');
      expect(studio.selectedRoom).toBe(scope?.room ?? 'desktop');
      expect(invoke).not.toHaveBeenCalledWith('private.draft.get', expect.anything());
      expect(window.localStorage.getItem('conest.web.lastPrivateChat.v1')).toBeNull();
    } finally {
      shell.unmount();
    }
  });

  it('honors a desktop navigation while the last private chat is still being verified', async () => {
    const pinia = createPinia();
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {path: '/family', component: {template: '<main />'}},
        {path: '/chat', component: {template: '<main />'}},
      ],
    });
    await router.push('/family');
    window.localStorage.setItem(
      'conest.web.lastPrivateChat.v1',
      JSON.stringify({roleId: 'fish', room: 'desktop', conversationId: 'fish-chat'})
    );
    let resolveDraft!: (value: unknown) => void;
    const draft = new Promise(resolve => {
      resolveDraft = resolve;
    });
    let navigate = (_target: {kind: string; roleId: string; room: string}) => {};
    const invoke = vi.fn(async (action: string) => {
      if (action === 'private.resume.get') return {ok: true, value: null};
      if (action === 'private.draft.get') return draft;
      return {
        ok: true,
        value: {roles: [{id: 'mom'}, {id: 'fish'}], integration: {standalone: true, review: true}},
      };
    });
    (window as {studio?: unknown}).studio = {
      invoke,
      onNavigate(callback: typeof navigate) {
        navigate = callback;
        return () => {};
      },
    };
    const shell = mount(App, {
      global: {
        plugins: [pinia, router],
        stubs: ['LiquidBackdrop', 'RoleEditorDialog', 'CommandPalette', 'ToastContainer'],
      },
    });
    try {
      await flushPromises();
      expect(invoke).toHaveBeenCalledWith('private.draft.get', {
        roleId: 'fish',
        room: 'desktop',
        conversationId: 'fish-chat',
      });
      navigate({kind: 'private', roleId: 'mom', room: 'desktop'});
      resolveDraft({ok: true, value: {editable: true}});
      await flushPromises();
      const studio = useStudioStore(pinia);
      expect(router.currentRoute.value.path).toBe('/chat');
      expect(studio.selectedRoleId).toBe('mom');
    } finally {
      resolveDraft({ok: true, value: {editable: true}});
      shell.unmount();
    }
  });

  it('keeps unavailable memory in the archive view and out of the recallable list', async () => {
    const pinia = createPinia();
    const items = [
      {id: 'available', content: '仍可召回的原话', status: 'active', usable: true, label: '交流记录'},
      {id: 'source-retired', content: '出处已被撤回的原话', status: 'active', usable: false, label: '交流记录'},
      {id: 'retracted', content: '已撤回的记忆', status: 'retracted', usable: false, label: '交流记录'},
    ].map(item => ({...item, role_id: 'role-1', room: 'desktop', created: 1, sourceIds: [item.id]}));
    const invoke = vi.fn().mockResolvedValue({ok: true, value: {memories: items, rooms: []}});
    (window as {studio?: unknown}).studio = {invoke};
    const studio = useStudioStore(pinia);
    studio.snapshot.roles = [{id: 'role-1', name: '合成伙伴', persona: ''}];
    studio.selectRole('role-1');
    const panel = mount(RightMemoryPanel, {global: {plugins: [pinia]}});

    try {
      await flushPromises();
      const cards = () => panel.findAll('.mem-glass-card');
      expect(cards()).toHaveLength(3);
      expect(cards()[1].text()).toContain('仅查阅');
      expect(cards()[2].text()).toContain('已撤回');
      await panel.findAll('[role="tab"]')[1].trigger('click');
      expect(cards().map(card => card.get('.mem-copy').text())).toEqual(['仍可召回的原话']);
      await panel.findAll('[role="tab"]')[2].trigger('click');
      expect(cards().map(card => card.get('.mem-copy').text())).toEqual(['出处已被撤回的原话', '已撤回的记忆']);
      expect(cards()[0].find('.src-pill').exists()).toBe(true);
    } finally {
      panel.unmount();
    }
  });

  it('keeps an unsaved note and an in-flight save in their original conversations', async () => {
    const pinia = createPinia();
    const roles = [{id: 'role-1', name: '合成伙伴', persona: ''}];
    let finishSave!: (response: {ok: true; value: string}) => void;
    const saved = new Promise<{ok: true; value: string}>(resolve => {
      finishSave = resolve;
    });
    const invoke = vi.fn(async (action: string) => {
      if (action === 'memory.save') return saved;
      return {ok: true, value: {roles, memories: [], rooms: []}};
    });
    (window as {studio?: unknown}).studio = {invoke};
    const studio = useStudioStore(pinia);
    studio.snapshot.roles = roles;
    studio.selectRole('role-1');
    const panel = mount(RightMemoryPanel, {global: {plugins: [pinia]}});
    const note = () => panel.get('textarea');
    const button = (label: string) => panel.findAll('button').find(item => item.text() === label)!;

    try {
      await button('记一条').trigger('click');
      await note().setValue('第一段会话的便签');
      studio.selectRole('role-1', 'local:other');
      await flushPromises();
      expect(panel.find('textarea').exists()).toBe(false);
      await button('记一条').trigger('click');
      await note().setValue('第二段会话的便签');

      studio.selectRole('role-1');
      await flushPromises();
      expect(note().element.value).toBe('第一段会话的便签');
      await button('保存').trigger('click');
      expect(invoke).toHaveBeenCalledWith('memory.save', {
        roleId: 'role-1',
        room: 'desktop',
        content: '第一段会话的便签',
        kind: 'observation',
      });
      studio.selectRole('role-1', 'local:other');
      finishSave({ok: true, value: 'new-note'});
      await flushPromises();
      expect(note().element.value).toBe('第二段会话的便签');
    } finally {
      panel.unmount();
    }
  });

  it('keeps an unsaved note when the memory panel is reopened in the same session', async () => {
    const pinia = createPinia();
    (window as {studio?: unknown}).studio = {
      invoke: vi.fn().mockResolvedValue({ok: true, value: {memories: [], rooms: []}}),
    };
    const studio = useStudioStore(pinia);
    studio.snapshot.roles = [{id: 'role-1', name: '合成伙伴', persona: ''}];
    studio.selectRole('role-1');
    const options = {global: {plugins: [pinia]}};
    const first = mount(RightMemoryPanel, options);
    await first
      .findAll('button')
      .find(button => button.text() === '记一条')!
      .trigger('click');
    await first.get('textarea').setValue('收起面板前写下的原话');
    first.unmount();

    const reopened = mount(RightMemoryPanel, options);
    try {
      await flushPromises();
      expect(reopened.get('textarea').element.value).toBe('收起面板前写下的原话');
    } finally {
      reopened.unmount();
    }
  });

  it('keeps a correction tied to the version the user started editing', async () => {
    const pinia = createPinia();
    const versionOne = {
      id: 'stored-memory',
      role_id: 'role-1',
      room: 'desktop',
      status: 'active',
      usable: true,
      content: '第一版原话',
      version: 1,
      version_id: 'version-1',
      created: 1,
      sourceIds: [],
    };
    let stored = versionOne;
    const invoke = vi.fn(async (action: string) => ({
      ok: true,
      value: action === 'history' ? {memories: [stored], rooms: []} : true,
    }));
    (window as {studio?: unknown}).studio = {invoke};
    const studio = useStudioStore(pinia);
    studio.snapshot.roles = [{id: 'role-1', name: '合成伙伴', persona: ''}];
    studio.selectRole('role-1');
    const panel = mount(RightMemoryPanel, {global: {plugins: [pinia]}});
    const button = (label: string) => panel.findAll('button').find(item => item.text() === label)!;

    try {
      await flushPromises();
      await panel.get('[title="更正"]').trigger('click');
      await panel.get('textarea').setValue('基于第一版写的更正');
      stored = {...versionOne, version: 2, version_id: 'version-2', content: '另一处保存的第二版原话'};
      await useMemoryStore(pinia).load();
      await flushPromises();
      expect(panel.get('textarea').element.value).toBe('基于第一版写的更正');
      expect(button('保存更正').element.disabled).toBe(true);
      expect(panel.text()).toContain(stored.content);
      await button('保存更正').trigger('click');
      expect(invoke).not.toHaveBeenCalledWith('memory.revise', expect.anything());

      await button('取消').trigger('click');
      await panel.get('[title="更正"]').trigger('click');
      await panel.get('textarea').setValue('核对第二版后重写的更正');
      await button('保存更正').trigger('click');
      expect(invoke).toHaveBeenCalledWith('memory.revise', {
        roleId: 'role-1',
        room: 'desktop',
        id: stored.id,
        content: '核对第二版后重写的更正',
        expectedVersionId: 'version-2',
      });
    } finally {
      panel.unmount();
    }
  });

  it('only offers memory edits in the bound original conversation and keeps administrative writes hidden', async () => {
    const pinia = createPinia();
    const roles = [
      {id: 'other-role', name: '查阅伙伴', persona: ''},
      {id: 'bound-role', name: '绑定伙伴', persona: ''},
    ];
    const invoke = vi.fn(async (action: string, args: {roleId?: string}) => {
      if (action === 'history') {
        return {
          ok: true,
          value: {
            rooms: [],
            messages: [],
            memories: [
              {
                id: 'memory-example',
                role_id: args.roleId,
                room: 'desktop',
                created: 1,
                status: 'active',
                content: '合成原话',
                sourceIds: ['source-1'],
              },
            ],
            conversation: {
              id: args.roleId === 'bound-role' ? 'bound-conversation' : 'other-conversation',
              state: 'active',
            },
          },
        };
      }
      return {ok: true, value: []};
    });
    (window as {studio?: unknown}).studio = {invoke};
    const studio = useStudioStore(pinia);
    studio.snapshot.roles = roles;
    studio.snapshot.integration = {
      review: true,
      originalTrial: {roleId: 'bound-role', conversationId: 'bound-conversation'},
    };
    studio.selectRole('other-role');
    const chat = useChatStore(pinia);
    const theme = useThemeStore(pinia);
    theme.studioSection = 'runtime';
    const options = {global: {plugins: [pinia]}};
    const memory = mount(RightMemoryPanel, options);
    const sidebar = mount(LeftGlassWing, options);
    const controls = mount(RightStudioPanel, options);

    try {
      await chat.loadHistory();
      await flushPromises();
      expect(memory.find('.src-pill').exists()).toBe(true);
      expect(memory.find('[title="更正"]').exists()).toBe(false);
      expect(memory.text()).not.toContain('记一条');
      expect(sidebar.find('[title="迎来一位新伙伴"]').exists()).toBe(false);
      expect(sidebar.text()).not.toContain('新主题');
      expect(controls.findAll('button').map(button => button.text())).not.toContain('完整备份');
      expect(controls.findAll('button').map(button => button.text())).not.toContain('隔离恢复');
      expect(controls.findAll('button').map(button => button.text())).toContain('安全模式');

      studio.selectRole('bound-role');
      await chat.loadHistory();
      await flushPromises();
      expect(memory.find('[title="更正"]').exists()).toBe(true);
      expect(memory.text()).toContain('记一条');
      expect(memory.find('[title="导出当前会话可用记忆"]').exists()).toBe(false);
    } finally {
      controls.unmount();
      sidebar.unmount();
      memory.unmount();
    }
  });

  it('uses host workspace capabilities to hide inoperative tabs and enable the local model for one role', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const roleId = 'role-fish';
    let localDemo = false;
    const invoke = vi.fn(async (action: string) => {
      if (action === 'friend.demo.enable') {
        localDemo = true;
        return {ok: true, value: {}};
      }
      return {
        ok: true,
        value: {
          roles: [
            {
              id: roleId,
              name: '小鲸鱼',
              persona: '合成伙伴',
              modelConfig: {id: localDemo ? 'demo-model' : 'unconfigured', localDemo, settings: {authMode: 'none'}},
            },
          ],
          capabilities: {bili: true, 'proactive-contact': true, 'qq-onebot': true},
          integration: {
            workspaceCapabilities: {
              bili: false,
              'proactive-contact': false,
              'qq-onebot': false,
              'model-config': true,
              'local-model-demo': true,
            },
          },
        },
      };
    });
    (window as {studio?: unknown}).studio = {invoke};
    const studio = useStudioStore();
    await studio.refresh();
    useThemeStore().studioSection = 'contacts';
    const panel = mount(RightStudioPanel, {global: {plugins: [pinia]}});

    try {
      expect(studio.hasCapability('bili')).toBe(false);
      expect(panel.findAll('[role="tab"]').map(tab => tab.text())).toEqual(['模型', '安全']);
      expect(invoke.mock.calls.some(([action]) => action === 'contact.status')).toBe(false);
      const enable = panel.findAll('button').find(button => button.text() === '启用本机示例');
      expect(enable).toBeDefined();
      await enable!.trigger('click');
      await flushPromises();
      expect(invoke).toHaveBeenCalledWith('friend.demo.enable', {roleId});
      expect(panel.text()).toContain('本机示例');
      expect(panel.text()).not.toContain('启用本机示例');
      expect(studio.selectedRole?.id).toBe(roleId);
    } finally {
      panel.unmount();
    }
  });

  it('lists and saves a keyless local model while the selected role still uses the demo', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const roleId = 'role-fish';
    const localUrl = 'http://127.0.0.1:1234/v1';
    const modelIds = Array.from({length: 8}, (_, index) => `local-model-${index + 1}`);
    const snapshot = {
      roles: [{id: roleId, name: '小鲸鱼', persona: '合成伙伴', modelConfig: {id: 'demo-revision', localDemo: true}}],
      integration: {workspaceCapabilities: {'model-config': true, 'local-model-demo': true}},
    };
    const models = {ok: true, value: {models: modelIds}};
    let finishFirstRead!: (value: typeof models) => void;
    const firstRead = new Promise<typeof models>(resolve => {
      finishFirstRead = resolve;
    });
    const list = vi.fn().mockReturnValueOnce(firstRead).mockResolvedValue(models);
    const invoke = vi.fn(async (action: string, _args: unknown) =>
      action === 'model.list' ? list() : {ok: true, value: snapshot}
    );
    (window as {studio?: unknown}).studio = {invoke};
    await useStudioStore().refresh();
    const panel = mount(RightStudioPanel, {global: {plugins: [pinia]}});

    try {
      await panel.get('#rw-key').setValue('SYNTHETIC_OLD_ENDPOINT');
      await panel.get('[title="本机 LM Studio"]').trigger('click');
      expect(panel.find('#rw-key').exists()).toBe(false);
      expect((panel.get('#rw-url').element as HTMLInputElement).value).toBe(localUrl);
      const read = panel.findAll('button').find(button => button.text() === '读取模型');
      expect(read).toBeDefined();
      await read!.trigger('click');
      await panel.get('#rw-url').setValue('http://127.0.0.1:1235/v1');
      finishFirstRead(models);
      await flushPromises();
      expect(panel.find('[aria-label="可用模型"]').exists()).toBe(false);
      await panel.get('#rw-url').setValue(localUrl);
      await read!.trigger('click');
      await flushPromises();
      expect(invoke).toHaveBeenLastCalledWith('model.list', {roleId, baseUrl: localUrl, authMode: 'none'});
      const choices = panel.get('[aria-label="可用模型"]');
      expect(choices.findAll('option').map(option => option.element.value)).toContain(modelIds[7]);
      await choices.setValue(modelIds[7]);
      expect((panel.get('#rw-model').element as HTMLInputElement).value).toBe(modelIds[7]);
      await panel.get('form').trigger('submit');
      expect(invoke).toHaveBeenCalledWith('model.save', {
        roleId,
        provider: 'lmstudio',
        baseUrl: localUrl,
        model: modelIds[7],
        authMode: 'none',
      });
    } finally {
      panel.unmount();
    }
  });

  it('applies workspace capabilities to saved navigation and the command palette', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const invoke = vi.fn().mockResolvedValue({ok: true, value: {}});
    (window as {studio?: unknown}).studio = {invoke};
    const studio = useStudioStore();
    studio.snapshot.capabilities = {bili: true, 'web-study': true, groups: true};
    studio.snapshot.integration = {
      workspaceCapabilities: {bili: false, 'web-study': false, groups: false, 'life-overview': true},
    };
    const theme = useThemeStore();
    theme.activeModule = 'bili';
    theme.stageMode = 'groups';
    const stage = mount(CenterAgentStage, {global: {plugins: [pinia]}});
    const palette = mount(CommandPalette, {global: {plugins: [pinia]}});

    try {
      theme.openCommandPalette();
      await flushPromises();
      expect(stage.findComponent({name: 'FusedBiliModule'}).exists()).toBe(false);
      expect(stage.findComponent({name: 'LivingEcosystemCanvas'}).exists()).toBe(false);
      theme.stageMode = 'today';
      await flushPromises();
      expect(stage.findComponent(CompanionLifePane).exists()).toBe(true);
      await palette.get('.palette-input').setValue('看看伙伴的今天');
      expect(palette.findAll('.palette-item')).toHaveLength(1);

      studio.snapshot.integration = {
        workspaceCapabilities: {bili: false, 'web-study': false, groups: false, 'life-overview': false},
      };
      theme.stageMode = 'today';
      await flushPromises();
      expect(stage.findComponent(CompanionLifePane).exists()).toBe(false);

      theme.stageMode = 'private';
      await palette.get('.palette-input').setValue('bili');
      expect(palette.findAll('.palette-item')).toHaveLength(0);
      for (const action of ['bili.status', 'bili.feedback.list', 'group.view']) {
        expect(invoke).not.toHaveBeenCalledWith(action, expect.anything());
      }
    } finally {
      palette.unmount();
      stage.unmount();
    }
  });

  it('focuses the existing private composer from companion daily without changing its topic or draft', async () => {
    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    const chat = useChatStore(pinia);
    const theme = useThemeStore(pinia);
    const role = {id: 'fish', name: '大肥鱼', persona: ''};
    const room = 'local:walk';
    const invoke = vi.fn(async (action: string) => {
      if (action === 'history')
        return ok({
          messages: [],
          rooms: [],
          conversation: {id: 'walk', role_id: role.id, room, name: '散步闲聊', channel: 'desktop', state: 'active'},
        });
      if (action === 'life.today.view')
        return ok({
          roleId: role.id,
          date: '2026-12-10',
          period: {id: 'evening', label: '晚上', hour: 20},
          whereabouts: {place: null, placeName: null, room: null, roomName: null, inside: null, known: false},
          away: null,
          truncated: false,
          items: [],
          empty: true,
          reason: null,
        });
      return ok({});
    });
    (window as {studio?: unknown}).studio = {invoke};
    studio.hostConnected = true;
    studio.snapshot.roles = [role];
    studio.snapshot.integration = {review: true, workspaceCapabilities: {'life-overview': true}};
    studio.selectRole(role.id, room);
    chat.draft = '晚饭后去散步吗？';
    theme.stageMode = 'today';
    const stage = mount(CenterAgentStage, {attachTo: document.body, global: {plugins: [pinia]}});
    try {
      await flushPromises();
      await stage.getComponent(CompanionLifePane).get('.life-header button').trigger('click');
      await flushPromises();
      const input = stage.get<HTMLTextAreaElement>('textarea.omnibar-input').element;
      expect(studio.selectedRoom).toBe(room);
      expect(input.value).toBe('晚饭后去散步吗？');
      expect(document.activeElement).toBe(input);
      expect(invoke.mock.calls.some(([action]) => action === 'chat.send' || action === 'turn.submit')).toBe(false);
    } finally {
      stage.unmount();
    }
  });

  it('keeps the current scroll position on refresh and shows only the next partner’s messages after switching', async () => {
    const pinia = createPinia();
    const roles = [
      {id: 'fish', name: '大肥鱼', persona: ''},
      {id: 'dragon', name: '龙娘', persona: ''},
    ];
    let fishMessage = {id: 'fish-old', content: '还在看的旧消息'};
    const invoke = vi.fn(async (action: string, args: {roleId: string; room: string}) => {
      if (action !== 'history') return {ok: true, value: []};
      const message = args.roleId === 'fish' ? fishMessage : {id: 'dragon-1', content: '另一位伙伴的消息'};
      return {
        ok: true,
        value: {messages: [{...message, role_id: args.roleId, room: args.room, speaker: 'user', created: 1}]},
      };
    });
    (window as {studio?: unknown}).studio = {invoke};
    const studio = useStudioStore(pinia);
    const chat = useChatStore(pinia);
    studio.snapshot.roles = roles;
    studio.selectRole('fish');
    useThemeStore(pinia).stageMode = 'private';
    const stage = mount(CenterAgentStage, {global: {plugins: [pinia]}});
    try {
      await flushPromises();
      const viewport = stage.get('.bubble-ecosystem').element as HTMLElement;
      Object.defineProperties(viewport, {scrollHeight: {value: 1000}, clientHeight: {value: 300}});
      viewport.scrollTop = 180;
      studio.snapshot.roles = roles.map(role => ({...role}));
      await flushPromises();
      expect(stage.get('.spatial-text').text()).toBe(fishMessage.content);
      expect(viewport.scrollTop).toBe(180);

      viewport.scrollTop = 680;
      fishMessage = {id: 'fish-new', content: '新收到的消息'};
      await chat.loadHistory();
      await flushPromises();
      expect(stage.get('.spatial-text').text()).toBe(fishMessage.content);
      expect(viewport.scrollTop).toBe(1000);

      studio.selectRole('dragon');
      await flushPromises();
      expect(stage.get('.bubble-ecosystem').element).not.toBe(viewport);
      expect(stage.get('.spatial-text').text()).toBe('另一位伙伴的消息');
    } finally {
      stage.unmount();
    }
  });

  it('opens a consented contact proposal and records seen or ignored decisions', async () => {
    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    const role = {id: 'fish', name: '大肥鱼', persona: ''};
    let decision = 'pending';
    const event = {
      id: 'contact-event',
      state: 'ready',
      decision,
      usable: true,
      body: '今天想陪你聊聊窗外的树影。',
      created: 1,
      reason: null,
    };
    const invoke = vi.fn(async (action: string) => {
      if (action === 'contact.status') {
        return ok({
          roleId: role.id,
          policy: {
            enabled: true,
            version: 1,
            start: '10:00',
            end: '21:00',
            minIntervalMinutes: 30,
            dailyLimit: 1,
          },
          expectedConfigId: 'model-version',
          expectedBudgetId: 'budget-version',
          events: [{...event, decision}],
        });
      }
      if (action === 'contact.review') {
        decision = 'seen';
        return ok({...event, decision});
      }
      if (action === 'snapshot') return ok(studio.snapshot);
      return ok([]);
    });
    (window as {studio?: unknown}).studio = {invoke};
    studio.hostConnected = true;
    studio.snapshot.roles = [role];
    studio.snapshot.capabilities = {'proactive-contact': true};
    studio.snapshot.integration = {workspaceCapabilities: {'proactive-contact': true}};
    studio.selectRole(role.id);
    useThemeStore(pinia).studioSection = 'contacts';
    const panel = mount(RightStudioPanel, {global: {plugins: [pinia]}});
    try {
      await flushPromises();
      expect(panel.get('[data-contact-id="contact-event"]').text()).toContain(event.body);
      expect(panel.text()).toContain('问候会留在共栖');
      await panel.get('[data-contact-id="contact-event"] .btn-primary').trigger('click');
      await flushPromises();
      expect(invoke).toHaveBeenCalledWith('contact.review', {
        roleId: role.id,
        id: event.id,
        decision: 'seen',
      });
      expect(panel.get('[data-contact-id="contact-event"]').text()).toContain('已读');
      expect(invoke).toHaveBeenCalledWith('contact.status', {roleId: role.id});
    } finally {
      panel.unmount();
    }
  });

  it('reviews a consented contact proposal from the standard private-contact panel', async () => {
    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    const role = {id: 'fish', name: '大肥鱼', persona: ''};
    const event = {
      id: 'contact-event',
      state: 'ready',
      decision: 'pending',
      usable: true,
      body: '今天想陪你聊聊窗外的树影。',
      created: Date.now(),
      reason: null,
    };
    let decision = event.decision;
    const policy = {
      enabled: true,
      version: 1,
      start: '00:00',
      end: '23:59',
      minIntervalMinutes: 30,
      dailyLimit: 1,
      timeZone: 'Asia/Shanghai',
    };
    const invoke = vi.fn(async (action: string) => {
      if (action === 'contact.status') {
        return {
          ok: true,
          value: {
            roleId: role.id,
            policy,
            expectedConfigId: 'model-version',
            expectedBudgetId: 'budget-version',
            events: [{...event, decision}],
          },
        };
      }
      if (action === 'contact.review') {
        decision = 'seen';
        return {ok: true, value: {...event, decision}};
      }
      if (action === 'snapshot') return {ok: true, value: studio.snapshot};
      return {ok: true, value: []};
    });
    (window as {studio?: unknown}).studio = {invoke};
    studio.hostConnected = true;
    studio.snapshot.roles = [role];
    studio.snapshot.capabilities = {'proactive-contact': true};
    studio.snapshot.integration = {workspaceCapabilities: {'proactive-contact': true}};
    studio.selectRole(role.id);
    useThemeStore(pinia).studioSection = 'contacts';
    const panel = mount(RightStudioPanel, {global: {plugins: [pinia]}});
    try {
      await flushPromises();
      expect(invoke).toHaveBeenCalledWith('contact.status', {roleId: role.id});
      const proposal = panel.get('[data-contact-id="contact-event"]');
      expect(proposal.text()).toContain(event.body);
      expect(panel.text()).toContain('问候会留在共栖');
      await proposal.get('button').trigger('click');
      await flushPromises();
      expect(invoke).toHaveBeenCalledWith('contact.review', {
        roleId: role.id,
        id: event.id,
        decision: 'seen',
      });
      expect(panel.get('[data-contact-id="contact-event"]').text()).toContain('已读');
    } finally {
      panel.unmount();
    }
  });

  it('keeps the open contact inbox current when a new proposal arrives', async () => {
    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    const role = {id: 'fish', name: '大肥鱼', persona: ''};
    const event = {
      id: 'new-contact',
      state: 'ready',
      decision: 'pending',
      usable: true,
      body: '刚给窗边的薄荷添了水。',
      created: Date.now(),
      reason: null,
    };
    let proposal: typeof event | null = null;
    let notifyChange = () => {};
    const invoke = vi.fn(async (action: string) => {
      if (action === 'contact.status') {
        return ok({
          roleId: role.id,
          policy: {enabled: false, version: 1, start: '10:00', end: '21:00', dailyLimit: 1, minIntervalMinutes: 240},
          events: proposal ? [proposal] : [],
        });
      }
      if (action === 'snapshot') return ok({...studio.snapshot, roles: [role]});
      return ok([]);
    });
    (window as {studio?: unknown}).studio = {
      invoke,
      onChange(callback: () => void) {
        notifyChange = callback;
        return () => {
          notifyChange = () => {};
        };
      },
      onNavigate: () => () => {},
    };
    studio.hostConnected = true;
    studio.snapshot.roles = [role];
    studio.snapshot.capabilities = {'proactive-contact': true};
    studio.snapshot.integration = {workspaceCapabilities: {'proactive-contact': true}};
    studio.bindHostEvents();
    studio.selectRole(role.id);
    useThemeStore(pinia).studioSection = 'contacts';
    const panel = mount(RightStudioPanel, {global: {plugins: [pinia]}});
    try {
      await flushPromises();
      expect(panel.find('[data-contact-id="new-contact"]').exists()).toBe(false);
      const start = panel.get('input[placeholder="10:00"]');
      await start.setValue('11:15');
      proposal = event;
      notifyChange();
      await flushPromises();
      expect(panel.get('[data-contact-id="new-contact"]').text()).toContain(event.body);
      expect((start.element as HTMLInputElement).value).toBe('11:15');
    } finally {
      panel.unmount();
      studio.disposeHostEvents();
    }
  });

  it('ignores a late contact response after the same role has been selected again', async () => {
    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    const fish = {id: 'fish', name: '大肥鱼', persona: ''};
    const dragon = {id: 'dragon', name: '龙娘', persona: ''};
    const pending: Array<{roleId: string; resolve: (value: unknown) => void}> = [];
    const invoke = vi.fn((action: string, args?: {roleId?: string}) => {
      if (action === 'contact.status') {
        return new Promise(resolve => pending.push({roleId: args?.roleId ?? '', resolve}));
      }
      return Promise.resolve(ok([]));
    });
    (window as {studio?: unknown}).studio = {invoke};
    studio.hostConnected = true;
    studio.snapshot.roles = [fish, dragon];
    studio.snapshot.capabilities = {'proactive-contact': true};
    studio.snapshot.integration = {workspaceCapabilities: {'proactive-contact': true}};
    studio.selectRole(fish.id);
    useThemeStore(pinia).studioSection = 'contacts';
    const panel = mount(RightStudioPanel, {global: {plugins: [pinia]}});
    const resolveContact = (requestIndex: number, roleId: string, body: string) => {
      pending[requestIndex].resolve(
        ok({
          roleId,
          policy: {enabled: false, version: 1, start: '10:00', end: '21:00', dailyLimit: 1, minIntervalMinutes: 240},
          events: [
            {
              id: 'contact-event',
              state: 'ready',
              decision: 'pending',
              usable: true,
              body,
              created: Date.now(),
              reason: null,
            },
          ],
        })
      );
    };
    try {
      await flushPromises();
      expect(pending.map(request => request.roleId)).toEqual([fish.id]);
      studio.selectRole(dragon.id);
      await flushPromises();
      expect(pending.map(request => request.roleId)).toEqual([fish.id, dragon.id]);
      resolveContact(1, dragon.id, '龙娘的提议');
      await flushPromises();
      expect(panel.get('[data-contact-id="contact-event"]').text()).toContain('龙娘的提议');

      studio.selectRole(fish.id);
      await flushPromises();
      expect(pending.map(request => request.roleId)).toEqual([fish.id, dragon.id, fish.id]);
      resolveContact(2, fish.id, '重新读取的大肥鱼提议');
      await flushPromises();
      expect(panel.get('[data-contact-id="contact-event"]').text()).toContain('重新读取的大肥鱼提议');

      resolveContact(0, fish.id, '迟到的大肥鱼旧提议');
      await flushPromises();
      expect(panel.get('[data-contact-id="contact-event"]').text()).toContain('重新读取的大肥鱼提议');
      expect(panel.text()).not.toContain('迟到的大肥鱼旧提议');
    } finally {
      panel.unmount();
    }
  });

  it('stops the selected reply when the user types or switches partners', async () => {
    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    const fish = {id: 'fish', name: '大肥鱼', persona: ''};
    const dragon = {id: 'dragon', name: '龙娘', persona: ''};
    let finishSpeech: ((result: unknown) => void) | undefined;
    const invoke = vi.fn(async (action: string, args: {roleId?: string} = {}) => {
      if (action === 'history') {
        const roleId = args.roleId;
        return ok({
          messages: [
            {
              id: `reply-${roleId}`,
              role_id: roleId,
              room: 'desktop',
              speaker: 'assistant',
              content: '我在。',
              created: 1,
            },
          ],
          rooms: [],
          memories: [],
          conversation: {
            id: `conv-${roleId}`,
            scene_id: `scene-${roleId}`,
            role_id: roleId,
            room: 'desktop',
            channel: 'desktop',
            name: '私人桌面对话',
            state: 'active',
            kind: 'private',
            verifiedAudience: true,
          },
        });
      }
      if (action === 'private.voice.speak')
        return new Promise(resolve => {
          finishSpeech = resolve;
        });
      if (action === 'private.voice.stop') return ok({});
      return ok(action === 'turn.status' ? null : []);
    });
    (window as {studio?: unknown}).studio = {invoke};
    studio.hostConnected = true;
    studio.snapshot.roles = [fish, dragon];
    studio.snapshot.integration = {review: true, workspaceCapabilities: {'voice-playback': true}};
    studio.selectRole(fish.id);
    const stage = mount(CenterAgentStage, {global: {plugins: [pinia]}});
    const play = '[aria-label="播放本机语音"]';
    const stop = '[aria-label="停止本机语音"]';
    try {
      await flushPromises();
      await stage.get(play).trigger('click');
      expect(invoke).toHaveBeenCalledWith('private.voice.speak', {
        roleId: fish.id,
        conversationId: 'conv-fish',
        messageId: 'reply-fish',
      });
      expect(stage.find(stop).exists()).toBe(true);
      await stage.get('.omnibar-input').setValue('我先说一句');
      await flushPromises();
      expect(invoke).toHaveBeenCalledWith('private.voice.stop', {});
      const oldReply = finishSpeech;

      await stage.get(play).trigger('click');
      const latestReply = finishSpeech;
      oldReply?.({ok: false, code: 'VOICE_STOPPED', error: '旧语音结束'});
      await flushPromises();
      expect(stage.find(stop).exists()).toBe(true);
      studio.selectRole(dragon.id);
      await flushPromises();
      expect(invoke.mock.calls.filter(([action]) => action === 'private.voice.stop')).toHaveLength(2);
      latestReply?.({ok: false, code: 'VOICE_STOPPED', error: '旧声音结束'});
      expect(stage.find(stop).exists()).toBe(false);
      await stage.get(play).trigger('click');
      expect(invoke).toHaveBeenLastCalledWith('private.voice.speak', {
        roleId: dragon.id,
        conversationId: 'conv-dragon',
        messageId: 'reply-dragon',
      });
    } finally {
      stage.unmount();
      finishSpeech?.(ok({}));
    }
  });

  it('uses the selected private chat’s activity and prevents sending while its scope is paused', async () => {
    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    const chat = useChatStore(pinia);
    const role = {id: 'fish', name: '大肥鱼', persona: '', modelConfig: {status: 'configured'}};
    const other = {...role, id: 'dragon', name: '龙娘'};
    const activity = {
      roleId: role.id,
      title: '读了几页《窗边小事》',
      room: '客厅',
      at: '2026-12-08T03:10:00.000Z',
      source: 'live' as const,
    };
    const active = {
      id: 'visit',
      roleId: role.id,
      roleName: role.name,
      startedAt: '2026-12-08T03:00:00.000Z',
      endedAt: null,
      days: 0,
      elapsedMinutes: 10,
      liveCount: 1,
      catchupCount: 0,
      truncated: false,
      hadClockIssue: false,
    };
    (window as {studio?: unknown}).studio = {
      invoke: vi.fn(async (action, args) => {
        if (action === 'history') {
          return {
            ok: true,
            value: {
              messages: [],
              memories: [],
              rooms: [],
              conversation: {
                id: `conv-${args.roleId}`,
                scene_id: `scene-${args.roleId}`,
                role_id: args.roleId,
                room: 'desktop',
                channel: 'desktop',
                name: '私人桌面对话',
                state: 'active',
                kind: 'private',
                verifiedAudience: true,
                personaAllowed: true,
              },
            },
          };
        }
        return {ok: true, value: []};
      }),
    };
    studio.hostConnected = true;
    studio.snapshot.roles = [role, other];
    studio.snapshot.integration = {
      standalone: true,
      homeAway: {
        revision: 1,
        active,
        recent: [],
        paused: false,
        clockIssue: false,
        canLeave: false,
        available: true,
        roleName: role.name,
        warning: null,
      },
      homeActivity: activity,
    };
    studio.selectRole(role.id);
    const stage = mount(CenterAgentStage, {global: {plugins: [pinia], stubs: {ChatHistoryDialog: true}}});
    const status = () => stage.get('[data-companion-presence]');
    const composer = () => stage.get('.omnibar-input');
    try {
      await flushPromises();
      expect(status().text()).toBe(`最近 · ${activity.title}`);
      expect(status().attributes('title')).toContain('运行时记录');
      studio.snapshot.integration.homeActivity = {...activity, source: 'catchup'};
      await flushPromises();
      expect(status().text()).toBe(`补记 · ${activity.title}`);

      studio.selectRole(other.id);
      await flushPromises();
      expect(status().text()).toBe('可以聊天');
      studio.selectRole(role.id);
      await flushPromises();
      chat.draft = '保留这条草稿';
      studio.snapshot.runtime = {paused: false, automatic: false, pausedScopes: [{type: 'scene', id: 'scene-fish'}]};
      await flushPromises();
      expect(status().text()).toBe('本会话已暂停');
      expect(composer().attributes('disabled')).toBeDefined();
      expect(chat.draft).toBe('保留这条草稿');
      studio.snapshot.runtime.pausedScopes = [{type: 'role', id: role.id}];
      await flushPromises();
      expect(status().text()).toBe('这位伙伴已暂停');

      studio.snapshot.runtime.pausedScopes = [];
      studio.snapshot.busy = ['fish|desktop'];
      await flushPromises();
      expect(status().text()).toBe('正在接话');
      studio.snapshot.busy = [];
      studio.snapshot.integration.homeAway!.active = null;
      studio.snapshot.integration.homeActivity = null;
      await flushPromises();
      expect(status().text()).toBe('可以聊天');
      expect(composer().attributes('disabled')).toBeUndefined();
      expect(chat.draft).toBe('保留这条草稿');
    } finally {
      stage.unmount();
    }
  });
});
