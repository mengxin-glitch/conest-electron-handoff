import {afterEach, describe, expect, it, vi} from 'vitest';
import {flushPromises, mount} from '@vue/test-utils';
import PetApp from '@/pet/PetApp.vue';
import {resolveMemberStatus, resolveModeBanner} from '@/pet/petStatus';
import type {CompanionState} from '@/types/companions';

function sampleState(overrides: Partial<CompanionState> = {}): CompanionState {
  return {
    mode: 'model',
    members: [
      {id: 'r1', key: 'fish', name: '小鲸鱼', ready: true, paused: false, busy: false},
      {id: 'r2', key: 'dragon', name: '阿龙', ready: false, paused: false, busy: false},
      {id: 'r3', key: 'mom', name: '妈妈', ready: true, paused: false, busy: true},
    ],
    needsSetup: false,
    speakerId: 'r1',
    paused: false,
    roomStopped: false,
    restricted: false,
    open: true,
    visible: true,
    mainVisible: true,
    companyRoleId: null,
    version: '0.27.0',
    ...overrides,
  };
}

describe('Vue 3 transparent pet entry', () => {
  afterEach(() => {
    delete window.companions;
    vi.restoreAllMocks();
  });

  it('derives accurate member status and banner labels', () => {
    const state = sampleState();
    expect(resolveMemberStatus(state, state.members[0])).toEqual({key: 'speaking', label: '正在接话'});
    expect(resolveMemberStatus(state, state.members[1])).toEqual({key: 'unconfigured', label: '等待配置模型'});
    expect(resolveMemberStatus(state, state.members[2])).toEqual({key: 'busy', label: '正在处理对话'});
    expect(resolveModeBanner(sampleState({mainVisible: false}))).toContain('小屋已隐藏');
  });

  it('only shows the bound companion’s last home activity and gives a pause or live chat priority', () => {
    const activity = {
      roleId: 'r2',
      title: '午后开始读《窗边小事》',
      at: '2026-12-08T06:30:00.000Z',
      room: '客厅',
      source: 'live' as const,
    };
    const state = sampleState({homeActivity: activity});
    const member = state.members[1];
    expect(member.ready).toBe(false);
    expect(resolveMemberStatus(state, member)).toMatchObject({key: 'activity', label: `最近 · ${activity.title}`});
    expect(resolveMemberStatus(state, state.members[0]).key).toBe('speaking');
    const supplemented = {...state, homeActivity: {...activity, source: 'catchup' as const}};
    expect(resolveMemberStatus(supplemented, member)).toMatchObject({
      key: 'activity',
      label: `补记 · ${activity.title}`,
    });
    expect(resolveMemberStatus({...state, paused: true}, member).label).toBe('全家已暂停');
    expect(resolveMemberStatus({...state, restricted: true}, member).label).toBe('当前仅可查看');
    expect(resolveMemberStatus({...state, speakerId: member.id}, member).key).toBe('speaking');
  });

  it('renders companions, enables selection actions, and sends IPC commands', async () => {
    const select = vi.fn().mockResolvedValue({ok: true, value: true});
    const privateChat = vi.fn().mockResolvedValue({ok: true, value: true});
    const pause = vi.fn().mockResolvedValue({ok: true, value: true});

    window.companions = {
      read: vi.fn().mockResolvedValue({ok: true, value: sampleState()}),
      select,
      privateChat,
      company: vi.fn().mockResolvedValue({ok: true, value: sampleState()}),
      home: vi.fn().mockResolvedValue({ok: true, value: true}),
      pause,
      hide: vi.fn().mockResolvedValue({ok: true, value: true}),
      close: vi.fn().mockResolvedValue({ok: true, value: true}),
      drag: vi.fn().mockResolvedValue({ok: true, value: {token: 'tok-1'}}),
      quit: vi.fn().mockResolvedValue({ok: true, value: true}),
      onChange: () => () => {},
    };

    const wrapper = mount(PetApp);
    await flushPromises();

    const cards = wrapper.findAll('.pet-card');
    expect(cards).toHaveLength(3);
    expect(cards[0].text()).toContain('小鲸鱼');

    const speakBtn = wrapper.find('.action-primary');
    expect((speakBtn.element as HTMLButtonElement).disabled).toBe(true);

    await cards[0].trigger('click');
    expect((speakBtn.element as HTMLButtonElement).disabled).toBe(false);

    await speakBtn.trigger('click');
    await flushPromises();
    expect(select).toHaveBeenCalledWith('r1');

    const privateBtn = wrapper.findAll('.pet-actions button')[1];
    await privateBtn.trigger('click');
    await flushPromises();
    expect(privateChat).toHaveBeenCalledWith('r1');
    wrapper.unmount();
  });

  it('applies room and appearance updates by role id and reflects a global pause', async () => {
    let onChange = () => {};
    const first = sampleState({
      integration: {whale: true, residents: [{roleId: 'r1', location: '客厅'}]},
    });
    const paused = sampleState({
      paused: true,
      integration: {
        whale: false,
        residents: [
          {roleId: 'r2', location: '客厅'},
          {roleId: 'r1', location: '厨房'},
        ],
      },
    });
    const read = vi.fn().mockResolvedValueOnce({ok: true, value: first}).mockResolvedValue({ok: true, value: paused});
    const command = vi.fn().mockResolvedValue({ok: true, value: true});
    const stopListening = vi.fn();
    window.companions = {
      read,
      select: command,
      privateChat: command,
      company: vi.fn().mockResolvedValue({ok: true, value: first}),
      home: command,
      pause: command,
      hide: command,
      close: command,
      drag: command,
      quit: command,
      onChange: callback => {
        onChange = callback;
        return stopListening;
      },
    };

    const wrapper = mount(PetApp);
    await flushPromises();
    expect(wrapper.findAll('.pet-card')[0].text()).toContain('客厅');
    expect(wrapper.findAll('.pet-card img')).toHaveLength(1);
    await wrapper.get('.action-warn').trigger('click');
    expect(command).toHaveBeenCalledOnce();
    onChange();
    await flushPromises();
    expect(wrapper.findAll('.pet-card')[0].text()).toContain('厨房');
    expect(wrapper.findAll('.pet-card')[1].text()).toContain('客厅');
    expect(wrapper.findAll('.pet-card img')).toHaveLength(0);
    expect((wrapper.get('.action-warn').element as HTMLButtonElement).disabled).toBe(true);
    wrapper.unmount();
    expect(stopListening).toHaveBeenCalledOnce();
  });

  it('keeps the chosen partner beside the user, responds to a tap locally, and opens the same private chat', async () => {
    const homeActivity = {
      roleId: 'r2',
      title: '午后开始读《窗边小事》',
      at: '2026-12-09T06:30:00.000Z',
      room: '客厅',
      source: 'live' as const,
    };
    let current = sampleState({homeActivity});
    let onChange = () => {};
    const company = vi.fn(async (roleId: string | null) => {
      current = {...current, companyRoleId: roleId};
      return {ok: true as const, value: current};
    });
    const command = vi.fn().mockResolvedValue({ok: true, value: true});
    const privateChat = vi.fn().mockResolvedValue({ok: true, value: true});
    window.companions = {
      read: async () => ({ok: true, value: current}),
      select: command,
      privateChat,
      company,
      home: command,
      pause: command,
      hide: command,
      close: command,
      drag: command,
      quit: command,
      onChange: callback => {
        onChange = callback;
        return () => {};
      },
    };

    const wrapper = mount(PetApp);
    try {
      await flushPromises();
      expect((wrapper.get('.action-company').element as HTMLButtonElement).disabled).toBe(true);
      await wrapper.findAll('.pet-card')[1].trigger('click');
      await wrapper.get('.action-company').trigger('click');
      await flushPromises();
      expect(company).toHaveBeenCalledWith('r2');
      expect(wrapper.find('.members-grid').exists()).toBe(false);
      expect(wrapper.get('.drag-handle').text()).toContain('阿龙');
      const status = wrapper.get('.company-status[data-state="activity"]');
      expect(status.text()).toBe(`最近 · ${homeActivity.title}`);
      expect(status.attributes('title')).toContain('客厅 · 12/9 14:30 · 运行时记录');

      await wrapper.get('.company-figure').trigger('click');
      expect(wrapper.find('.figure-response').exists()).toBe(true);
      expect(command).not.toHaveBeenCalled();
      expect(privateChat).not.toHaveBeenCalled();
      expect(company).toHaveBeenCalledTimes(1);

      await wrapper.get('.company-chat').trigger('click');
      expect(privateChat).toHaveBeenCalledWith('r2');

      current = {...current, paused: true, homeActivity: undefined};
      onChange();
      await flushPromises();
      expect(wrapper.get('.company-status').text()).toBe('全家已暂停');
      expect(wrapper.find('.company-status[data-state="activity"]').exists()).toBe(false);

      current = {...current, paused: false, homeActivity: {...homeActivity, source: 'catchup'}};
      onChange();
      await flushPromises();
      expect(wrapper.get('.company-status[data-state="activity"]').text()).toBe(`补记 · ${homeActivity.title}`);

      await wrapper.get('.company-expand').trigger('click');
      await flushPromises();
      expect(company).toHaveBeenLastCalledWith(null);
      expect(wrapper.findAll('.pet-card')[1].attributes('aria-pressed')).toBe('true');
      await wrapper.findAll('.pet-card')[0].trigger('click');
      await wrapper.get('.action-company').trigger('click');
      await flushPromises();
      expect(wrapper.find('.company-status[data-state="activity"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
});
