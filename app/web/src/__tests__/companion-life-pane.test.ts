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
    studio.selectRole(first.id, 'local:walk');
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
      expect(studio.selectedRoom).toBe('local:walk');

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
    studio.snapshot = {
      ...studio.snapshot,
      roles: [first],
      integration: {workspaceCapabilities: {'life-overview': false}},
    };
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

  it('年度总览渲染核对原因而不是“没有可核对的记录”，并可以重新核对', async () => {
    const invoke = vi.fn(async (action, args) => {
      if (action === 'life.journey.view')
        return {
          ok: true,
          value: {
            roleId: args.roleId,
            name: '甲',
            bornAt: Date.UTC(2026, 0, 1),
            bornOn: '2026-01-01',
            daysTogether: 12,
            countLimit: 6,
            years: [
              {
                year: 2026,
                label: '2026 年',
                counts: {chat: 0, memory: 0, home: 0, story: 0, simulation: 0},
                highlights: [],
                empty: true,
              },
            ],
            hasEarlier: false,
            reason: {code: 'LIFE_VIEW_SCOPE', message: '原私聊的范围尚未确认，请回到原私聊核对。'},
          },
        };
      return {ok: true, value: {}};
    });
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
      const overview = screen.findAll('nav.life-controls button').find(button => button.text() === '年度总览');
      expect(overview).toBeTruthy();
      await overview?.trigger('click');
      await flushPromises();
      expect(invoke).toHaveBeenCalledWith('life.journey.view', {roleId: first.id});
      expect(screen.text()).toContain('原私聊的范围尚未确认');
      expect(screen.text()).not.toContain('没有可核对的记录');
      const retry = screen.findAll('button').find(button => button.text() === '重新核对');
      expect(retry).toBeTruthy();
      await retry?.trigger('click');
      await flushPromises();
      expect(invoke.mock.calls.filter(([action]) => action === 'life.journey.view')).toHaveLength(2);
    } finally {
      screen.unmount();
    }
  });

  it('今天只留下共创记录时展示共创标题，不冒充没有日常', async () => {
    const invoke = vi.fn(async action => ({
      ok: true,
      value:
        action === 'life.today.view'
          ? {
              roleId: first.id,
              date: '2026-12-10',
              period: {id: 'evening' as const, label: '晚上', hour: 20},
              whereabouts: where,
              away: null,
              truncated: false,
              empty: false,
              reason: null,
              items: [
                {
                  roleId: first.id,
                  room: 'desktop',
                  conversationId: `conversation-${first.id}`,
                  id: 'story-1',
                  kind: 'story' as const,
                  at: Date.UTC(2026, 11, 10),
                  title: '虚构共创《纸鲸与灯》保存了第 2 稿',
                  text: '不该出现在今天页的稿件正文。',
                },
              ],
            }
          : {},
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
      expect(screen.text()).toContain('虚构共创《纸鲸与灯》保存了第 2 稿');
      expect(screen.text()).toContain('共创');
      expect(screen.text()).not.toContain('今天还没有可核对的日常片段');
      expect(screen.findAll('.life-list > li')).toHaveLength(1);
      expect(screen.find('.life-list > li p').exists()).toBe(false);
      expect(screen.text()).not.toContain('不该出现在今天页的稿件正文');
    } finally {
      screen.unmount();
    }
  });

  it('离家时说明离家天数，并按截断标记提示只显示最近 12 条', async () => {
    const invoke = vi.fn(async (action, args) => ({
      ok: true,
      value:
        action === 'life.today.view'
          ? {
              ...today(args.roleId, '2026-12-10', Date.UTC(2026, 11, 10)),
              away: {id: 'visit-1', startedAt: '2026-12-08T01:00:00.000Z', days: 2},
              whereabouts: {place: null, placeName: null, room: null, roomName: null, inside: null, known: false},
              truncated: true,
            }
          : {},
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
      expect(screen.text()).toContain('离家第 3 天');
      expect(screen.text()).not.toContain('小屋日常进行中');
      // 该 mock 只返回 8 条，截断文案仍应是固定的上限，不跟随 items.length。
      expect(screen.text()).toContain('只显示最近 12 条');
      expect(screen.text()).not.toContain('只显示最近 8 条');
    } finally {
      screen.unmount();
    }
  });

  it('用户出门时只显示这位伙伴当天的小屋活动，并在暂停时收起活动', async () => {
    const date = '2026-12-10';
    const startedAt = '2026-12-08T01:00:00.000Z';
    const at = '2026-12-09T16:10:00.000Z';
    const away = {id: 'visit-1', startedAt, days: 2};
    const homeAway = {
      revision: 1,
      active: {
        ...away,
        roleId: first.id,
        roleName: first.name,
        endedAt: null,
        elapsedMinutes: 2880,
        liveCount: 1,
        catchupCount: 0,
        truncated: false,
        hadClockIssue: false,
      },
      recent: [],
      paused: false,
      clockIssue: false,
      canLeave: false,
      roleName: first.name,
      warning: null,
    };
    const activity = {roleId: first.id, title: '在窗边翻了几页书', room: '书房', at, source: 'live' as const};
    const invoke = vi.fn(async (_action, {roleId}) => ({
      ok: true,
      value: {
        ...today(roleId, date, Date.parse(at)),
        away: roleId === first.id ? away : null,
        whereabouts: {place: null, placeName: null, room: null, roomName: null, inside: null, known: false},
        items: [],
        empty: true,
      },
    }));
    (window as {studio?: unknown}).studio = {invoke, onChange: () => () => {}};
    const pinia = createPinia();
    const studio = useStudioStore(pinia);
    const integration = {workspaceCapabilities: {'life-overview': true}, homeAway, homeActivity: activity};
    studio.snapshot = {...studio.snapshot, roles: [first, second], integration};
    const screen = mount(CompanionLifePane, {global: {plugins: [pinia]}});
    try {
      await flushPromises();
      expect(screen.text()).toContain('你离家第 3 天');
      expect(screen.text()).toContain('小屋模拟 · 最近 · 在窗边翻了几页书');
      expect(screen.text()).not.toContain('今天还没有可核对的日常片段');

      studio.snapshot.integration = {...integration, homeAway: {...homeAway, paused: true}};
      await flushPromises();
      expect(screen.text()).toContain('小屋活动已暂停');
      expect(screen.text()).not.toContain(activity.title);

      studio.snapshot.integration = {...integration, homeActivity: {...activity, at: '2026-12-09T15:59:00.000Z'}};
      await flushPromises();
      expect(screen.text()).not.toContain(activity.title);

      studio.snapshot.integration = integration;
      studio.selectRole(second.id);
      await flushPromises();
      expect(screen.get('h2').text()).toBe('乙的今天');
      expect(screen.text()).not.toContain(activity.title);
    } finally {
      screen.unmount();
    }
  });
});
