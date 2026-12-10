import {afterEach, describe, expect, it, vi} from 'vitest';
import {flushPromises, mount} from '@vue/test-utils';
import {createPinia} from 'pinia';
import CompanionLifePane from '@/components/spatial/CompanionLifePane.vue';
import {useMemoryStore} from '@/stores/memory';
import {useStudioStore} from '@/stores/studio';

const first = {id: 'life-a', name: '甲', persona: '', created: Date.UTC(2024, 0, 1)};
const second = {id: 'life-b', name: '乙', persona: '', created: Date.UTC(2025, 0, 1)};
const where = {
  place: 'park',
  placeName: '小屋旁的公园',
  room: null,
  roomName: null,
  inside: false,
  known: true,
};

function today(roleId: string, date: string, at: number) {
  return {
    roleId,
    date,
    period: {id: 'evening' as const, label: '晚上', hour: 20},
    whereabouts: where,
    away: null,
    empty: false,
    reason: null,
    items: Array.from({length: 8}, (_, index) => ({
      roleId,
      room: 'desktop',
      conversationId: `conversation-${roleId}`,
      id: `chat-${index}`,
      kind: 'chat' as const,
      at: at + index * 60_000,
      title: `刚才说的话 ${index + 1}`,
      text: `今天真实发生的第 ${index + 1} 条私聊`,
      sourceId: `source-${roleId}-${index}`,
      messageId: `message-${index}`,
    })),
  };
}

describe('伙伴日常工作台', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (window as {studio?: unknown}).studio;
  });

  it('显示当天核对记录和实际室外地点，并按原私聊来源打开核对', async () => {
    const invoke = vi.fn();
    let changed = () => {};
    const date = '2026-12-10';
    invoke.mockImplementation(async (action, args) => {
      if (action === 'life.today.view' && args.roleId === second.id)
        return {ok: false, code: 'REVIEW_COMMAND', error: '当前档位未开放'};
      if (action === 'life.today.view') return {ok: true, value: today(args.roleId, date, Date.UTC(2026, 11, 10))};
      if (action === 'memory.source') return {ok: true, value: {id: args.id, body: '已核对的原话'}};
      return {ok: true, value: {}};
    });
    (window as {studio?: unknown}).studio = {
      invoke,
      onChange: (callback: () => void) => {
        changed = callback;
        return () => {};
      },
    };

    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    studio.snapshot = {
      ...studio.snapshot,
      roles: [first, second],
      integration: {workspaceCapabilities: {'life-overview': true}},
    };
    const screen = mount(CompanionLifePane, {global: {plugins: [pinia]}});
    try {
      await flushPromises();
      expect(screen.find('h2').text()).toBe('甲的今天');
      expect(screen.text()).toContain('在小屋旁的公园');
      expect(screen.text()).toContain('今天真实发生的第 8 条私聊');
      expect(screen.findAll('.life-list > li')).toHaveLength(8);
      expect(invoke).toHaveBeenCalledWith('life.today.view', {roleId: first.id});

      await screen.get('.life-list > li button').trigger('click');
      await flushPromises();
      expect(invoke).toHaveBeenCalledWith('memory.source', {roleId: first.id, room: 'desktop', id: 'source-life-a-0'});
      expect(useMemoryStore(pinia).inspectedSource?.body).toBe('已核对的原话');

      changed();
      await flushPromises();
      expect(invoke.mock.calls.filter(([action]) => action === 'life.today.view')).toHaveLength(2);
      studio.selectRole(second.id);
      expect(studio.selectedRole?.id).toBe(second.id);
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('life.today.view', {roleId: second.id}));
      await vi.waitFor(() => expect(screen.text()).toContain('当前档位未开放'));
      expect(screen.find('.life-list').exists()).toBe(false);
      expect(screen.find('[role="alert"]').text()).toContain('当前档位未开放');
    } finally {
      screen.unmount();
    }
  });

  it('隐藏未开放档位入口，并在请求失败时清掉上一位伙伴的数据', async () => {
    const invoke = vi.fn(async (action, args) => {
      if (action === 'life.today.view' && args.roleId === first.id)
        return {ok: true, value: today(first.id, '2026-12-10', Date.now())};
      return {ok: false, code: 'REVIEW_COMMAND', error: '当前档位未开放'};
    });
    (window as {studio?: unknown}).studio = {invoke, onChange: () => () => {}};
    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    studio.snapshot = {...studio.snapshot, roles: [first], integration: {workspaceCapabilities: {'life-overview': false}}};
    const screen = mount(CompanionLifePane, {global: {plugins: [pinia]}});
    try {
      expect(screen.find('.life-header').exists()).toBe(true);
      await flushPromises();
      expect(screen.find('.life-list').exists()).toBe(false);
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      screen.unmount();
    }
  });

  it('在北京时间过午夜时重读当天内容', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T15:59:59.970Z'));
    let requestedDate = '2026-12-10';
    const invoke = vi.fn(async (action, args) => ({
      ok: true,
      value: action === 'life.today.view' ? today(args.roleId, requestedDate, Date.now()) : {},
    }));
    (window as {studio?: unknown}).studio = {invoke, onChange: () => () => {}};
    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    studio.snapshot = {
      ...studio.snapshot,
      roles: [first],
      integration: {workspaceCapabilities: {'life-overview': true}},
    };
    const screen = mount(CompanionLifePane, {global: {plugins: [pinia]}});
    try {
      await flushPromises();
      expect(screen.text()).toContain('2026-12-10');
      requestedDate = '2026-12-11';
      await vi.advanceTimersByTimeAsync(60);
      await flushPromises();
      expect(screen.text()).toContain('2026-12-11');
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      screen.unmount();
    }
  });
});
