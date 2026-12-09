import type {HomeAwayActivity} from '../../../desktop/ipc/studio-api';

const activityTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function describeHomeActivity({title, room, at, source}: HomeAwayActivity) {
  const live = source === 'live';
  return {
    label: `${live ? '最近' : '补记'} · ${title}`,
    detail: `${title} · ${room} · ${activityTime.format(new Date(at))} · ${live ? '运行时记录' : '按时间补记'}`,
  };
}
