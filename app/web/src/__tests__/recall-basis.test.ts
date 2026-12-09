import {afterEach, describe, expect, it, vi} from 'vitest';
import {createPinia, setActivePinia} from 'pinia';
import {flushPromises, mount} from '@vue/test-utils';
import CenterAgentStage from '@/components/spatial/CenterAgentStage.vue';
import {useStudioStore} from '@/stores/studio';
import {useThemeStore} from '@/stores/theme';
import type {MemoryRecord} from '@/types/models';

const request = {roleId: 'fish', room: 'desktop', messageId: 'fish-reply'};
const original = '蓝色保温杯放在窗边。';
const readBasis = '[aria-label="本轮记忆依据"]';
const readSource = '.recall-evidence [aria-label="核对来源原话"]';
const ok = (value: unknown) => ({ok: true, value});

function conversation(roleId: string, memories: MemoryRecord[] = []) {
  return {
    messages: [
      {
        id: `${roleId}-input`,
        role_id: roleId,
        room: 'desktop',
        speaker: 'user',
        content: '保温杯放哪？',
        recallState: 'available',
        created: 1,
      },
      {id: `${roleId}-reply`, role_id: roleId, room: 'desktop', speaker: 'assistant', content: '我记得。', created: 2},
    ],
    rooms: [],
    memories: [...memories],
    conversation: {id: `${roleId}-desktop`, role_id: roleId, room: 'desktop'},
    recallMessageIds: roleId === 'fish' ? ['fish-input', request.messageId] : [],
  };
}

function basis(state: 'current' | 'superseded' | 'withdrawn' = 'current') {
  return {
    mode: 'hybrid',
    engine: 'concept',
    decision: 'matched',
    reason: 'matched',
    items: [
      {
        label: '交流观察',
        method: 'text',
        state,
        version: 1,
        ...(state === 'current'
          ? {content: '蓝色保温杯的位置', sources: [{id: 'original', version: 1}]}
          : {sources: []}),
      },
    ],
  };
}

function setup(invoke: (action: string, args: typeof request) => Promise<unknown>, history = conversation) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const changes = new Set<() => void>();
  const transport = vi.fn(async (action: string, args: typeof request) => {
    if (action === 'history') return ok(history(args.roleId));
    return invoke(action, args);
  });
  (window as {studio?: unknown}).studio = {
    invoke: transport,
    onChange(callback: () => void) {
      changes.add(callback);
      return () => changes.delete(callback);
    },
  };
  const studio = useStudioStore();
  studio.snapshot.roles = [
    {id: 'fish', name: '小鲸鱼', persona: ''},
    {id: 'dragon', name: '阿龙', persona: ''},
  ];
  studio.selectRole('fish');
  useThemeStore().stageMode = 'private';
  const view = mount(CenterAgentStage, {global: {plugins: [pinia]}});
  return {view, studio, transport, notify: () => changes.forEach(callback => callback())};
}

describe('the private reply shows its checked memory evidence', () => {
  afterEach(() => {
    delete (window as {studio?: unknown}).studio;
    window.localStorage.clear();
  });

  it('shows a direct save action and marks a saved source without sending duplicate writes', async () => {
    let finish!: (value: ReturnType<typeof ok>) => void;
    const pending = new Promise<ReturnType<typeof ok>>(resolve => {
      finish = resolve;
    });
    const saved: MemoryRecord[] = [];
    const {view, transport} = setup(
      async action => (action === 'memory.save' ? pending : ok([])),
      roleId => conversation(roleId, roleId === 'fish' ? saved : [])
    );
    try {
      await flushPromises();
      const button = view.get('.spatial-meta button[title="收入记忆书架"]');
      expect(button.text()).toBe('记住');
      await button.trigger('click');
      expect(button.attributes('disabled')).toBeDefined();
      await button.trigger('click');
      const saves = transport.mock.calls.filter(([action]) => action === 'memory.save');
      expect(saves).toHaveLength(1);
      expect(saves[0][1]).toMatchObject({
        roleId: 'fish',
        room: 'desktop',
        sourceId: 'fish-input',
        content: '保温杯放哪？',
      });
      saved.push({
        id: 'memory',
        role_id: 'fish',
        room: 'desktop',
        source_id: 'fish-input',
        status: 'active',
        content: '保温杯放哪？',
        created: 3,
      });
      finish(ok('memory'));
      await flushPromises();
      expect(view.get('.remembered-state').text()).toBe('已记住');
      expect(view.find('.spatial-meta button[title="收入记忆书架"]').exists()).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it('queries one eligible reply on demand and clears the open source on correction or withdrawal', async () => {
    let state: Parameters<typeof basis>[0] = 'current';
    const {view, transport, notify} = setup(async action => {
      if (action === 'recall.basis') return ok(basis(state));
      if (action === 'recall.source') return ok({state, version: 1, kind: 'message', body: original});
      return ok([]);
    });
    try {
      await flushPromises();
      expect(view.findAll(readBasis)).toHaveLength(1);
      expect(transport).not.toHaveBeenCalledWith('recall.basis', expect.anything());
      await view.get(readBasis).trigger('click');
      await flushPromises();
      expect(transport).toHaveBeenCalledWith('recall.basis', request);
      expect(view.get('.recall-evidence').text()).toContain('第 1 版');
      expect(view.get('.recall-evidence').text()).not.toContain(original);

      await view.get(readSource).trigger('click');
      await flushPromises();
      expect(transport).toHaveBeenCalledWith('recall.source', {...request, sourceId: 'original'});
      expect(view.get('.recall-evidence').text()).toContain(original);
      state = 'superseded';
      notify();
      await flushPromises();
      expect(view.get('.recall-evidence').text()).toContain('已更正');
      expect(view.get('.recall-evidence').text()).not.toMatch(/蓝色保温杯/u);
      expect(view.find(readSource).exists()).toBe(false);

      state = 'withdrawn';
      notify();
      await flushPromises();
      expect(view.get('.recall-evidence').text()).toContain('已撤回');
      expect(view.get('.recall-evidence').text()).not.toMatch(/蓝色保温杯/u);
    } finally {
      view.unmount();
    }
  });

  it('drops a late source when the host changes or the original conversation closes', async () => {
    let finishSource!: (response: unknown) => void;
    const pending = new Promise(resolve => {
      finishSource = resolve;
    });
    let withdrawn = false;
    const {view, studio, notify} = setup(async action => {
      if (action === 'recall.basis') return ok(basis(withdrawn ? 'withdrawn' : 'current'));
      if (action === 'recall.source') return pending;
      return ok([]);
    });
    try {
      await flushPromises();
      await view.get(readBasis).trigger('click');
      await flushPromises();
      await view.get(readSource).trigger('click');
      withdrawn = true;
      notify();
      await flushPromises();
      finishSource(ok({state: 'current', version: 1, kind: 'message', body: original}));
      await flushPromises();
      expect(view.get('.recall-evidence').text()).toContain('已撤回');
      expect(view.get('.recall-evidence').text()).not.toContain(original);

      studio.selectRole('dragon');
      await flushPromises();
      expect(view.find(readBasis).exists()).toBe(false);
      studio.selectRole('fish');
      await flushPromises();
      expect(view.get(readBasis).attributes('aria-expanded')).toBe('false');
    } finally {
      view.unmount();
    }
  });

  it('hides previously loaded evidence when a fresh check of the source fails', async () => {
    let canReadSource = false;
    const {view} = setup(async action => {
      if (action === 'recall.basis') return ok(basis());
      if (action === 'recall.source')
        return canReadSource
          ? ok({state: 'current', version: 1, kind: 'message', body: original})
          : {ok: false, code: 'WITHDRAWAL_BLOCKED', error: '当前无法核对撤回记录。'};
      return ok([]);
    });
    try {
      await flushPromises();
      await view.get(readBasis).trigger('click');
      await flushPromises();
      expect(view.get('.recall-evidence').text()).toContain('蓝色保温杯的位置');
      await view.get(readSource).trigger('click');
      await flushPromises();
      expect(view.get('.recall-evidence').text()).toContain('暂不可核对');
      expect(view.get('.recall-evidence').text()).not.toMatch(/蓝色保温杯/u);
      expect(view.find(readSource).exists()).toBe(false);

      canReadSource = true;
      await view.get(readBasis).trigger('click');
      await view.get(readBasis).trigger('click');
      await flushPromises();
      await view.get(readSource).trigger('click');
      await flushPromises();
      expect(view.get('.recall-evidence').text()).toContain(original);
    } finally {
      view.unmount();
    }
  });
});
