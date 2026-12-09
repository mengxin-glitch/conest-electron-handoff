import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {seedContinuity} from './continuity-fixture.mjs';

export const teaName = '窗边茶话';
export const teaTurns = [
  ['雨停了，窗边还留着几滴水。我们就在这儿喝一杯茶吧。', '我把窗户留一条缝，茶香和雨后的风可以一起进来。'],
  ['桌上有三个杯垫，蓝色的这枚给谁留着呢？', '蓝色的留给我吧。我刚画完一张小鱼书签，正好放在旁边。'],
  ['我把薄荷叶放在小碟里了，要不要给茶里加一片？', '先加一片尝尝吧，剩下的留着。等新叶长出来，我再给薄荷换盆。'],
  ['天快暗了，我去开灯。今天的茶话就先记在这里。', '灯开了，先不忙着收杯子。我们再坐一会儿，等最后一口茶慢慢凉下来。'],
];
export const teaSend = ['小窗验收：这句话只送到窗边茶话。', '收到了。这句话只留在窗边茶话的记录里。'];

// Fixture setup runs in its own process so Windows can unload the native
// image library before the verifier removes the temporary application tree.
async function main() {
  const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const [fixture, baseUrl, note, mode] = process.argv.slice(2);
  assert(fixture && note && /^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/u.test(baseUrl));
  assert(mode === undefined || mode === '--lamplight' || mode === '--continuity');
  const temporary = fs.realpathSync.native(fixture);
  const parent = fs.realpathSync.native(path.join(workspace, 'preview', 'daily-ux'));
  assert.equal(path.dirname(temporary).toLowerCase(), parent.toLowerCase());
  assert(path.basename(temporary).startsWith('.fixture-'));
  const load = name => import(pathToFileURL(path.join(temporary, 'app', 'core', name)).href);
  const {Studio} = await load('service.mjs');
  const {acquireExecutionLock} = await load('executor-lock.mjs');
  const library = path.join(temporary, 'profile', 'library');
  fs.mkdirSync(library, {recursive: true});
  const executionLock = acquireExecutionLock(library);
  const actualNow = Date.now;
  const yesterday = Date.parse(new Date(actualNow() - 86_400_000).toISOString().slice(0,10) + 'T12:00:00Z');
  const synthetic = mode === '--continuity';
  let clock = yesterday - 4 * 86_400_000;
  if (synthetic) Date.now = () => clock;
  let studio;
  try {
    studio = new Studio({directory: library, vault: {get() { throw new Error('测试档无密钥'); }}, executionLock, autoEnrollNewWithdrawals: true,
      ...(synthetic ? {now:() => clock} : {})});
    const family = studio.family.ensure();
    const roleId = family.members.find(member => member.key === 'fish').id;
    const alternate = studio.db.memory.createLocal(roleId, {name: '另一段测试私聊'});
    if (synthetic) {
      const marker = await seedContinuity({studio, family, roleId, alternate, baseUrl, temporary, yesterday,
        advance: value => { clock = value; }});
      console.log(JSON.stringify(marker));
      return;
    }
    const configure = id => studio.saveModel({roleId: id, baseUrl, model: 'conest-daily-ux-fixture', authMode: 'none'});
    await configure(roleId);
    const id = studio.db.addMessage(roleId, 'desktop', 'user', note, 'desktop');
    studio.saveMemory({roleId, room: 'desktop', sourceId: id, content: note, kind: 'observation'});
    const marker = {roleId, conversationId: studio.db.memory.conversation(roleId).id, alternativeRoom: alternate.room, originalMessageId: id};
    if (mode === '--lamplight') {
      const groups = studio.db.groups;
      const memberByKey = Object.fromEntries(family.members.map(member => [member.key, member.id]));
      for (const {id} of family.members) if (id !== roleId) await configure(id);
      // The first room uses the app's own local trial. No model call is needed.
      for (const [content, targetKey, limit] of [
        ['雨还没停，要不要先在窗边坐坐？', 'mom', 3],
        ['阳台那盆薄荷刚冒了两片新叶。', 'dragon', 1],
        ['我看完那本书了，最喜欢大家一起找回书签的那一幕。', 'fish', 1],
      ]) {
        const send = studio.family.start({mode:'preview', content, targetKey, limit, requestId:randomUUID()});
        assert(send.postId);
        await studio.family.active?.done;
        await delay(90);
      }
      const ordinary = groups.create({name:teaName, roleIds:family.members.map(member => member.id), cooldownMs:0});
      for (const [[content, expected], speaker] of teaTurns.map((turn, i) => [turn, ['mom', 'fish', 'dragon', 'mom'][i]])) {
        // groupChat uses the normal GroupStore.accept and model task paths.
        const result = await studio.groupChat({sceneId:ordinary.scene_id, content, targetRoleId:memberByKey[speaker]});
        assert.equal(result.answer, expected);
        await delay(90);
      }
      const snapshot = sceneId => {
        const space = groups.space(sceneId);
        const posts = groups.publicHistory(sceneId);
        assert.equal(posts.length, 8, `合成历史：${space.name}`);
        assert.equal(new Set(posts.filter(post => post.kind === 'role').map(post => post.actor)).size, 3);
        assert(posts.every((post, i) => i === 0 || post.created > posts[i - 1].created));
        return {id:sceneId, name:space.name, posts:posts.map(({id, body, kind}) => ({id, body, kind}))};
      };
      marker.groups = {
        preview:snapshot(family.preview),
        ordinary:snapshot(ordinary.scene_id),
        model:{id:family.model, name:groups.space(family.model).name, posts:[]},
        members:family.members.map(({id}) => ({id, name:studio.db.role(id).name})),
      };
    }
    console.log(JSON.stringify(marker));
  } finally {
    try { studio?.shutdown(); studio?.db.close(); }
    finally { Date.now = actualNow; executionLock.close(); }
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) await main();
