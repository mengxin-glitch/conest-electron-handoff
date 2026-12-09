import {flushPromises, mount} from '@vue/test-utils';
import {createPinia} from 'pinia';
import {expect, it, vi} from 'vitest';
import RightStudioPanel from '@/components/spatial/RightStudioPanel.vue';
import {useStudioStore} from '@/stores/studio';
import {useThemeStore} from '@/stores/theme';

it('offers the registered copy after restore and opens it by ID', async () => {
  const latest = {restoreId: '4be6598a-3bd3-420d-84a2-c57f476a49b3', restoredAt: '2026-12-06T08:30:00Z'};
  const snapshot = {integration: {review: true, recoveryViewer: true}};
  let latestRestore: typeof latest | null = null;
  const invoke = vi.fn(async (action: string, _args: unknown) => {
    if (action === 'snapshot') return {ok: true, value: snapshot};
    if (action === 'maintenance.status')
      return {ok: true, value: {appVersion: '0.27.0', schemaVersion: 12, latestRestore}};
    if (action === 'maintenance.restore') {
      latestRestore = latest;
      return {ok: true, value: {isolated: true, verified: true}};
    }
    return {ok: true, value: {opened: true}};
  });
  (window as {studio?: unknown}).studio = {invoke};
  const pinia = createPinia();
  await useStudioStore(pinia).refresh();
  useThemeStore(pinia).studioSection = 'runtime';
  const panel = mount(RightStudioPanel, {global: {plugins: [pinia]}});
  const button = (label: string) => panel.findAll('button').find(item => item.text() === label);
  try {
    await flushPromises();
    expect(button('打开最近恢复')).toBeUndefined();
    await button('隔离恢复')!.trigger('click');
    await flushPromises();
    await button('打开最近恢复')!.trigger('click');
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith('review.backup.open', {restoreId: latest.restoreId});
    expect(button('打开隔离恢复副本')).toBeDefined();
  } finally {
    panel.unmount();
    delete (window as {studio?: unknown}).studio;
  }
});
