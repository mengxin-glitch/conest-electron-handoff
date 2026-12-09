import {flushPromises, mount} from '@vue/test-utils';
import {createPinia} from 'pinia';
import {expect, it, vi} from 'vitest';
import LivingEcosystemCanvas from '@/components/spatial/LivingEcosystemCanvas.vue';
import {useFamilyStore} from '@/stores/family';
import {useStudioStore} from '@/stores/studio';
import {useThemeStore} from '@/stores/theme';

it('starts a persisted visit, follows new activity, and returns to the same companion', async () => {
  const member = {key: 'fish', id: 'fish-1', name: '大肥鱼'};
  const visit = {
    id: 'visit-1',
    roleId: member.id,
    roleName: member.name,
    startedAt: '2026-12-07T06:29:45.000Z',
    endedAt: null as string | null,
    days: 0,
    elapsedMinutes: 0,
    liveCount: 0,
    catchupCount: 0,
    truncated: false,
    hadClockIssue: false,
  };
  const activity = {
    id: 'reading-1',
    at: '2026-12-07T06:30:00.000Z',
    filledAt: '2026-12-07T06:30:15.000Z',
    source: 'live',
    title: '午后开始读《窗边小事》',
    room: '客厅',
    text: '从第 1 页读到第 6 页，夹好书签。',
  };
  const status = {
    revision: 0,
    active: null as typeof visit | null,
    recent: [] as (typeof visit)[],
    paused: false,
    clockIssue: false,
    canLeave: true,
    available: true,
    roleName: member.name,
    warning: null,
  };
  const second = {...visit, id: 'visit-2', startedAt: '2026-12-07T06:35:00.000Z'};
  const familyView = {
    sceneId: 'home',
    mode: 'model' as const,
    members: [member],
    posts: [],
    busy: false,
    isolated: false,
    limit: 1,
    roomStopped: false,
    speaker: null,
    speakerId: null,
    outcome: null,
    nextBefore: null,
    rootCap: null,
  };
  let safe = false;
  let denyReturn = false;
  const invoke = vi.fn(async (action: string, args: Record<string, unknown>) => {
    if (action === 'snapshot') {
      return {
        ok: true,
        value: {roles: [member], safe: {active: safe}, integration: {standalone: true, homeAway: {...status}}},
      };
    }
    if (action === 'family.view') return {ok: true, value: familyView};
    if (action === 'home.away.leave') {
      expect(args).toEqual({expectedRevision: 0});
      Object.assign(status, {revision: 1, active: visit, canLeave: false});
    }
    if (action === 'home.away.return') {
      expect(args).toEqual({visitId: status.active?.id});
      if (denyReturn) return {ok: false, error: '当前无法回家'};
      const current = status.active?.id === visit.id ? visit : second;
      current.endedAt = current.id === visit.id ? '2026-12-07T06:32:00.000Z' : '2026-12-07T06:37:00.000Z';
      Object.assign(status, {
        revision: status.revision + 1,
        active: null,
        recent: [current, ...status.recent],
        canLeave: true,
      });
    }
    if (action === 'home.away.read') {
      const current = args.visitId === visit.id ? visit : second;
      return {
        ok: true,
        value: {
          ...current,
          events: current.liveCount ? [activity] : [],
          bookmark: current.liveCount ? {title: '窗边小事', page: 6, text: '书签在第 6 页。'} : null,
        },
      };
    }
    return {ok: true, value: {...status}};
  });
  const previousScrollTo = HTMLElement.prototype.scrollTo;
  HTMLElement.prototype.scrollTo = vi.fn();
  (window as {studio?: unknown}).studio = {invoke};
  const pinia = createPinia();
  const studio = useStudioStore(pinia);
  const theme = useThemeStore(pinia);
  theme.stageMode = 'living';
  useFamilyStore(pinia).view = familyView;
  await studio.refresh();
  const screen = mount(LivingEcosystemCanvas, {props: {mode: 'living'}, global: {plugins: [pinia]}});
  const panel = () => screen.get('[aria-label="小屋日常"]');
  const toggle = () => panel().get('[data-home-away-toggle]');
  try {
    expect(toggle().text()).toBe('我出门了');
    await toggle().trigger('click');
    await flushPromises();
    expect(toggle().text()).toBe('我回来了');

    status.active = {...visit, liveCount: 1};
    visit.liveCount = 1;
    await studio.refresh(true);
    await flushPromises();
    expect(panel().text()).toContain(activity.title);

    safe = true;
    await studio.refresh(true);
    expect(toggle().attributes('disabled')).toBeDefined();
    safe = false;
    await studio.refresh(true);

    await toggle().trigger('click');
    await flushPromises();
    expect(toggle().text()).toBe('我出门了');
    expect(panel().text()).toContain('书签在第 6 页');
    expect(panel().text()).toContain('运行时记录');
    await panel().get('[data-home-away-chat]').trigger('click');
    expect(theme.stageMode).toBe('private');
    expect(studio.isSelectedConversation(member.id, 'desktop')).toBe(true);

    theme.stageMode = 'living';
    Object.assign(status, {revision: 3, active: second, canLeave: false});
    await studio.refresh(true);
    await flushPromises();
    const returnAndChat = () => panel().get('[data-home-away-return-chat]');
    denyReturn = true;
    await returnAndChat().trigger('click');
    await flushPromises();
    expect(theme.stageMode).toBe('living');
    expect(panel().text()).toContain('当前无法回家');
    denyReturn = false;
    await returnAndChat().trigger('click');
    await flushPromises();
    expect(theme.stageMode).toBe('private');
    expect(studio.isSelectedConversation(member.id, 'desktop')).toBe(true);
    expect(status.active).toBeNull();
    theme.stageMode = 'living';
    await flushPromises();
    expect(studio.snapshot.integration?.homeAway).toMatchObject({
      active: null,
      recent: [
        {id: second.id, roleId: member.id, endedAt: expect.any(String), liveCount: 0, catchupCount: 0},
        {id: visit.id, roleId: member.id, endedAt: expect.any(String), liveCount: 1, catchupCount: 0},
      ],
    });
    expect(panel().text()).toContain('这次离开时没有新的小屋活动');
    const earlier = () => panel().get('[data-home-away-earlier]');
    expect(earlier().text()).toBe('查看此前活动');
    await earlier().trigger('click');
    await flushPromises();
    expect(panel().text()).toContain('这次离开时没有新的小屋活动');
    expect(panel().get('[aria-label="此前小屋活动"]').text()).toContain(activity.title);
    await earlier().trigger('click');
    expect(panel().find('[aria-label="此前小屋活动"]').exists()).toBe(false);
    expect(invoke.mock.calls.some(([action]) => action.includes('send') || action.includes('submit'))).toBe(false);
  } finally {
    screen.unmount();
    HTMLElement.prototype.scrollTo = previousScrollTo;
    delete (window as {studio?: unknown}).studio;
  }
});
