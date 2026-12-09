import type {CompanionMember, CompanionState} from '@/types/companions';
import {describeHomeActivity} from '@/utils/homeActivity';

export interface MemberStatusView {
  key: 'paused' | 'unconfigured' | 'speaking' | 'busy' | 'activity' | 'idle';
  label: string;
  detail?: string;
}

export function resolveMemberStatus(state: CompanionState, member: CompanionMember): MemberStatusView {
  if (state.paused) return {key: 'paused', label: '全家已暂停'};
  if (state.restricted) return {key: 'paused', label: '当前仅可查看'};
  if (state.roomStopped) return {key: 'paused', label: '客厅已停止'};
  if (member.paused) return {key: 'paused', label: '本机已暂停'};
  const activity = state.homeActivity?.roleId === member.id ? state.homeActivity : null;
  if (state.mode === 'model' && !member.ready && !activity) return {key: 'unconfigured', label: '等待配置模型'};
  if (state.speakerId === member.id) {
    return {key: 'speaking', label: state.mode === 'preview' ? '合成试聊中' : '正在接话'};
  }
  if (member.busy) return {key: 'busy', label: '正在处理对话'};
  if (activity) return {key: 'activity', ...describeHomeActivity(activity)};
  return {key: 'idle', label: state.mode === 'preview' ? '可本地试聊' : '空闲'};
}

export function resolveModeBanner(state: CompanionState): string {
  if (state.needsSetup) return '先回小屋确认三位伙伴的身份';
  const base = state.mode === 'preview' ? '本地合成体验' : '角色模型模式';
  return state.mainVisible ? base : `${base} · 小屋已隐藏，程序仍在运行`;
}
