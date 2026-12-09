import {complete, modelBase} from '../core/model.mjs';
import {ModelCallError} from '../core/model-outcome.mjs';
import {activityContactFormat, intervalContactFormat} from '../core/contact-answer.mjs';

export const FRIEND_DEMO_ID = 'conest-local-demo';
export const FRIEND_DEMO_BASE = 'http://127.0.0.1:9/v1';
const demoSettings = Object.freeze({
  provider: FRIEND_DEMO_ID,
  baseUrl: FRIEND_DEMO_BASE,
  model: FRIEND_DEMO_ID,
  authMode: 'none',
});
const storyHeader = '你与用户正在同一私人会话里共创一段短故事。';
const storyPlan = {title: '窗边的纸鲸鱼', steps: ['折好一只纸鲸鱼', '把它放在窗边']};
const openings = [
  '小鲸鱼把纸折好，轻轻放在窗沿。楼下刚下过雨，水洼里倒映着一盏亮起来的路灯。',
  '风把纸鲸鱼推歪了半寸。大肥鱼拿来一枚小石子压住纸尾，给它留了一条可以看见雨的缝。',
  '天快黑时，窗外传来一声车铃。大肥鱼把纸鲸鱼挪到灯旁，决定明天再给它折一艘小船。',
];

export function friendDemoSettings(roleId) {
  return {roleId, ...demoSettings};
}

export function isFriendDemoAddress(baseUrl) {
  try {
    return modelBase(baseUrl) === FRIEND_DEMO_BASE;
  } catch {
    return false;
  }
}

export function isFriendDemo(config) {
  return (
    config.provider === FRIEND_DEMO_ID &&
    config.model === FRIEND_DEMO_ID &&
    config.authMode === 'none' &&
    isFriendDemoAddress(config.baseUrl)
  );
}

function exampleDraft(state, input) {
  const paused = /暂缓|先不写|先暂停|先放一放/.test(input);
  const moving = !paused && (!state.plan || /继续|续写|接着|下一稿|写下去|再写/.test(input));
  const count = state.latestDraft?.number ?? 0;
  const last = String(state.latestDraft?.text ?? '').replace(/^《[^\n]*》 · 第\d+稿（虚构作品）\n\n/u, '');
  const newPart = openings[count % openings.length];
  const draft = last ? `${Array.from(last).slice(-1700).join('')}\n\n${newPart}` : newPart;
  return JSON.stringify({
    format: 'conest-story-v1',
    reply: paused
      ? '（本机示例）我们先把这页留在这儿，下次再接。'
      : moving
        ? '（本机示例）我在同一篇故事里留了新的一稿。'
        : '（本机示例）我先听你说，稿件还留在原处。',
    decision: paused ? 'pause' : moving ? 'continue' : 'unchanged',
    reason: '这是内置的离线共创示例。',
    plan: moving && !state.plan ? storyPlan : null,
    draft: moving ? draft : null,
    remember: false,
  });
}

function exampleText(messages) {
  const system = String(messages[0]?.content ?? '');
  const last = messages.at(-1)?.content;
  const input =
    typeof last === 'string'
      ? last
      : (last || [])
          .filter(part => part.type === 'text')
          .map(part => part.text)
          .join('');
  const storyLine = system.split('\n').findIndex(line => line.startsWith(storyHeader));
  if (storyLine >= 0) return exampleDraft(JSON.parse(system.split('\n')[storyLine + 1]), input);
  const memory = /记得|约定|上次|记住了什么|回忆/.test(input)
    ? system
        .split('\n')
        .filter(line => line.startsWith('{"性质":'))
        .map(line => {
          try {
            return JSON.parse(line).内容;
          } catch {
            return '';
          }
        })
        .find(item => typeof item === 'string' && item)
    : '';
  const answer = memory
    ? `（本机示例）我在这段对话的记忆里找到：「${String(memory).slice(0, 220)}」`
    : !input || (Array.isArray(last) && last.some(part => part.type === 'image_url'))
      ? '（本机示例）我收到了这条消息。本机示例只演示文字回复，接入支持看图的模型后可以试附图。'
      : '（本机示例）我在呢。你可以把今天的一件小事告诉我，也可以留一条记忆，明天再打开看看。';
  const candidateFormat = system.includes('只返回JSON：{"format":"conest-memory-chat-v2"')
    ? 'conest-memory-chat-v2'
    : system.includes('只返回JSON：{"format":"conest-memory-chat-v1"')
      ? 'conest-memory-chat-v1'
      : '';
  if (candidateFormat) {
    const candidate =
      candidateFormat.endsWith('v1') &&
      input &&
      [...input].length <= 600 &&
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(input)
        ? {content: input, reason: '这条示例提议会保留你刚才的原话，由你决定是否采纳。'}
        : null;
    return JSON.stringify({format: candidateFormat, answer, candidate});
  }
  return answer;
}

export async function localDemoComplete(request) {
  if (!isFriendDemo(request.config)) {
    throw new ModelCallError('LOCAL_NOT_SUBMITTED', '原档试接使用固定的本机示例。');
  }
  request.signal?.throwIfAborted();
  if (request.beforeSubmit && request.beforeSubmit() !== true)
    throw new ModelCallError('LOCAL_NOT_SUBMITTED', '本轮状态已变化。');
  return {
    answer: exampleReply(request),
    usage: {prompt_tokens: 0, completion_tokens: 0},
    reportedModel: '本机示例',
  };
}

function exampleReply({messages, responseFormat}) {
  if (responseFormat === activityContactFormat) return JSON.stringify({decision: 'offer'});
  if (responseFormat === intervalContactFormat)
    return JSON.stringify({decision: 'offer', text: '有空的话，来小屋坐坐？'});
  return exampleText(messages);
}

// Only the exact internal model tuple routes locally. The reserved address can
// never fall through to HTTP, even if a stale configuration references it.
export async function friendComplete(request) {
  if (isFriendDemo(request.config)) return localDemoComplete(request);
  if (
    isFriendDemoAddress(request.config.baseUrl) ||
    request.config.provider === FRIEND_DEMO_ID ||
    request.config.model === FRIEND_DEMO_ID
  ) {
    throw new ModelCallError('LOCAL_NOT_SUBMITTED', '请在模型设置重新选择本机示例或保存自用服务地址。');
  }
  return complete(request);
}
