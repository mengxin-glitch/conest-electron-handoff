import fs from 'node:fs';
import path from 'node:path';

const publicCommands = new Set([
  'snapshot',
  'family.view',
  'family.notes',
  'family.note.view',
  'family.note.source',
  'story.view',
  'story.homeResume',
  'story.draft',
  'history',
  'memory.source',
  'memory.candidates',
  'memory.candidate.source',
  'model.requests',
  'runtime.status',
  'maintenance.status',
  'maintenance.withdrawals.status',
]);
const rehearsalCommands = new Set([
  'chat.send',
  'chat.stop',
  'story.start',
  'story.control',
  'family.setup',
  'family.mode',
  'family.stop',
  'family.send',
  'runtime.stop',
  'runtime.resume',
  'memory.save',
  'memory.revise',
  'memory.source.retract',
  'memory.candidate.review',
]);

export function integrationProfile(appRoot, argv) {
  const parent = path.resolve(appRoot, '..', 'profiles');
  const options = argv.filter(arg => arg.startsWith('--conest-profile='));
  if (options.length > 1) throw Error('请只选择一份整合版资料。');
  const name = options[0]?.slice('--conest-profile='.length) || 'daily-copy';
  const smoke = /^(?:verify-ui|daily-candidate-verify)-[a-f\d]{12}$/.test(name);
  const candidate = /^daily-candidate(?:-verify-[a-f\d]{12})?$/.test(name);
  if (
    !['daily-copy', 'readonly-recovery', 'rehearsal', 'recall-lab', 'core-api-lab', 'core-share-lab', 'home'].includes(
      name
    ) &&
    !smoke &&
    !candidate
  )
    throw Error('整合版资料入口无效。');
  const directory = path.join(parent, name);
  fs.mkdirSync(directory, {recursive: true});
  const real = fs.realpathSync.native(directory);
  if (path.normalize(real).toLowerCase() !== path.normalize(directory).toLowerCase())
    throw Error('整合版资料须位于自身目录。');
  return {name, directory, archive: name === 'daily-copy' || name === 'readonly-recovery', smoke, candidate};
}

const candidateCommands = new Set([
  ...publicCommands,
  'role.save',
  'persona.revision',
  'conversation.persona',
  'chat.send',
  'chat.stop',
  'story.start',
  'story.control',
  'runtime.stop',
  'runtime.resume',
  'home.snapshot',
  'home.events',
  'home.memory',
  'home.digest',
  'memory.save',
  'memory.revise',
  'memory.source.retract',
  'memory.candidate.review',
  'safe.status',
  'safe.enter',
  'safe.exit',
  'diag.snapshot',
  'home.audit',
  'maintenance.backup',
  'maintenance.restore',
]);

export function allowsCommand(profile, action, args) {
  if (profile.candidate) {
    if (!candidateCommands.has(action)) return false;
    if (action === 'role.save' && !args.id) return false;
    if (action === 'chat.send' && args.attachments?.length) return false;
    if (['chat.send', 'chat.stop', 'history'].includes(action) && args.room && args.room !== 'desktop') return false;
    return true;
  }
  if (publicCommands.has(action)) return true;
  if (profile.archive || !rehearsalCommands.has(action)) return false;
  if (action === 'family.mode' || action === 'family.send') return args.mode === 'preview';
  if (action === 'chat.send') return !args.attachments?.length;
  return true;
}

const PLAN = {title: '窗边的纸鲸鱼', steps: ['把纸鲸鱼放在窗台', '让风路过', '留下一句未说完的话']};
const NOTE = '周日一起散步时带上蓝色保温杯。';
const OPENING = '小鲸鱼停在窗台边。风把纸尾掀起来，又轻轻放下。';
const FOLLOW = '她本来想合上窗，看到纸尾还在摆，就等了片刻。远处有人走过，手里提着蓝色杯子。';

function readState(system) {
  const heading = '你与用户正在同一私人会话里共创一段短故事。';
  const start = system.indexOf(heading);
  if (start < 0) return null;
  const line = system.slice(start).split('\n')[1];
  return JSON.parse(line);
}

export async function rehearsalModel({messages, signal, beforeSubmit}) {
  signal?.throwIfAborted();
  beforeSubmit?.();
  const system = String(messages[0]?.content || '');
  const input = String(messages.at(-1)?.content || '');
  const state = readState(system);
  const pause = /暂缓|先放|先不写/.test(input);
  const next = !state?.plan || /接着|继续|续写|下一稿|写下去/.test(input);
  let answer = '这是一句本机演练回应。';
  if (system.includes(NOTE) && /散步|保温杯/.test(input)) answer = '按原来保存的约定，' + NOTE;
  if (state) {
    const latest = (state.latestDraft?.text || '').replace(/^《[^\n]*》 · 第\d+稿（虚构作品）\n\n/u, '');
    const body = latest ? Array.from(latest).slice(-1300).join('') + '\n\n' + FOLLOW : OPENING;
    answer = JSON.stringify({
      format: 'conest-story-v1',
      reply: pause ? '这一段留到下次吧。' : next ? '我把这一段接下去了。' : answer,
      decision: pause ? 'pause' : next ? 'continue' : 'unchanged',
      reason: pause ? '先保留原稿，等下次再聊。' : '本机演练给出的固定选择。',
      plan: !pause && next && !state.plan ? PLAN : null,
      draft: !pause && next ? body : null,
      remember: false,
    });
  }
  return {answer, usage: {prompt_tokens: 0, completion_tokens: 0}, reportedModel: '本机合成演练'};
}

export async function prepareRehearsal(studio, {storyOnly = false} = {}) {
  if (studio.db.setting('desktop.integration.sample.version', 0) === 1) return;
  if (studio.db.roles().length) throw Error('演练档已有未完成的资料，请保留该档并使用另一份新演练档。');
  const fish = studio.saveRole({
    name: '小女儿',
    aliases: ['DS 娘'],
    persona: '独立合成示例，用来核对旧会话和故事的接续。',
  });
  studio.saveRole({name: '龙娘', persona: '合成演练角色。'});
  studio.saveRole({name: 'GPT 妈妈', persona: '合成演练角色。'});
  studio.family.ensure({fish: fish.id});
  await studio.saveModel({
    roleId: fish.id,
    baseUrl: 'https://conest-rehearsal.invalid/v1',
    model: 'conest-rehearsal',
    authMode: 'none',
  });
  if (!storyOnly) {
    await studio.chat({roleId: fish.id, content: NOTE});
    const user = studio.db.history(fish.id).find(row => row.speaker === 'user' && row.content === NOTE);
    studio.saveMemory({roleId: fish.id, room: 'desktop', sourceId: user.id, content: NOTE});
  }
  studio.story.start({roleId: fish.id, expectedStoryId: null, expectedVersion: 0, allowMemory: false});
  await studio.chat({roleId: fish.id, content: '从窗边的纸鲸鱼开个头吧。'});
  const saved = studio.story.view({roleId: fish.id});
  if (saved.work?.draftCount !== 1) throw Error('演练档没有实际保存第一稿。');
  studio.db.setSetting('desktop.integration.sample.version', 1);
}
