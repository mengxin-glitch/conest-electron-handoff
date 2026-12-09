import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import sharp from '../app/node_modules/sharp/dist/index.mjs';

const runFile = promisify(execFile);
const workspace = fileURLToPath(new URL('../', import.meta.url));
const query = part => `[data-review-${part}]`;
const away = part => `[data-home-away-${part}]`;
const input = 'textarea[data-daily-chat-input]';
const oldQuote = '合成原话：月白纸鲸要放在窗边。';
const recallQuote = '周六早上一起散步，带上蓝色保温杯。';
const firstTurn = '合成共创：请写第一稿。';
const secondTurn = '合成共创：接着写第二稿。';
const closeDraft = '合成草稿：今天先不发，明天续写。';
const backupDraft = '合成草稿：仍未提交的第三稿提纲。';
const fieldKey = conversationId => 'conest.draft.v1:' + conversationId;
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', {flag:'wx'});

export async function verifyDailyWindow({window, studio, getRecovery, homeAway, awayClock, native, root, ui, makeDriver, coreEdition = false}) {
  const phase = process.env.CONEST_REVIEW_FIXTURE_PHASE;
  assert(['first','reopen'].includes(phase));
  assert.equal(path.relative(path.join(root,coreEdition ? 'CoNestCoreInitial' : 'CoNestDailyCandidate','profile','library'), studio.db.directory),'');
  const {db: store} = studio;
  const sql = store.db;
  const checks = [];
  const counter = table => sql.prepare('SELECT count(*) AS n FROM '+table).get().n;
  const check = async (id, operation) => { report.lastCheck = id; await operation(); checks.push(id); };
  const report = {phase, ok:false, checks, isolatedFixture:true, simulatedElapsed:true};
  const fish = studio.family.record().members.find(member => member.key === 'fish').id;
  const conversationId = store.memory.conversation(fish, 'desktop').id;
  const scope = {roleId:fish,room:'desktop',conversationId};
  const libraryId = store.withdrawals.libraryId;
  const identity = {libraryId,fish,conversationId};
  const openChat = async () => {
    await ui.click(query('nav')+'[data-review-nav="family"]');
    await ui.click('[data-home-landing-talk]');
    await ui.wait(() => ui.visible(input),'合流私聊');
    assert.equal(await ui.run(()=>document.querySelector('.page-content')?.dataset.dailyConversation), conversationId);
  };
  const workView = () => ui.call('story.view',{roleId:fish});
  const verifySavedStory = number => ui.wait(async () => {
    const value = await workView();
    return value.work?.draftCount === number && value.drafts[0]?.number === number ? value : null;
  },`第 ${number} 稿`,24000);
  const submit = async text => {
    await ui.fill(input,text);
    await ui.click(query('chat-send'));
    return ui.wait(() => sql.prepare(`SELECT id,state FROM runtime_tasks WHERE role_id=? AND conversation_id=?
      AND json_extract(input_json,'$.text')=? ORDER BY created DESC LIMIT 1`).get(fish,conversationId,text),'原会话受理');
  };
  const terminal = async id => {
    const row = await ui.wait(() => {
      const found = sql.prepare('SELECT state,reason FROM runtime_tasks WHERE id=?').get(id);
      return found && ['completed','failed','unknown','cancelled','expired'].includes(found.state) ? found : null;
    }, '保存回合', 28000);
    assert.equal(row.state, 'completed', row.reason ?? '');
  };
  const noAdditionalModel = async (expected, operation) => {
    await operation();
    assert.equal(counter('model_requests'),expected);
  };
  const revealNav = async name => {
    await ui.run(s => {const nav = document.querySelector(s); if(nav?.closest('details')) nav.closest('details').open=true;}, `[data-review-nav="${name}"]`);
    if (await ui.run(() => document.body.dataset.page) !== name) await ui.click(`[data-review-nav="${name}"]`);
  };
  const changeVisit = async leaving => {
    const label = leaving ? '离家状态' : '回家完成';
    await ui.wait(async () => {
      const current = homeAway.status();
      if (Boolean(current?.active) === leaving) return true;
      if (leaving && !current?.canLeave) throw Error(`无法开启离家：${JSON.stringify(current)}`);
      await ui.run(selector => {
        const control = document.querySelector(selector);
        if (control?.isConnected && !control.disabled) control.click();
      }, away(leaving ? 'leave' : 'return'));
      return false;
    }, label);
  };
  window.show();
  try {
    const snapshot = await ui.call('snapshot');
    assert.equal(snapshot.integration.daily,true);
    assert.equal(snapshot.integration.friend,true);
    if (coreEdition) assert.equal(snapshot.integration.coreEdition,true);
    assert.equal(counter('accounts'),0);
    if (phase === 'first') {
      await check('候选使用独立资料与本机示例', async () => {
        assert.equal(counter('messages'),0);
        assert.equal(counter('model_requests'),0);
        assert(snapshot.roles.every(row => row.modelConfig?.settings.provider === 'conest-local-demo' && !row.modelConfig.hasCredential));
        await ui.wait(() => ui.visible(query('home')),'候选客厅');
      });
      await check('暖色小屋随窗口切换宽屏并保留身份', async () => {
        await ui.wait(() => ui.visible('body[data-daily="true"][data-daily-layout="classic"]'),'常规小屋');
        window.maximize();
        await ui.wait(() => ui.visible('body[data-daily-layout="wide"]'),'宽屏小屋');
        const info = await ui.call('family.view');
        assert.equal(info.members.find(member => member.key==='fish').id,fish);
        window.unmaximize();
        await ui.wait(() => ui.visible('body[data-daily-layout="classic"]'),'恢复常规小屋');
      });
      let chosenRoom;
      await check('换房进核心并同步原生小鲸鱼', async () => {
        const rooms = await ui.call('integration.view');
        const current = rooms.residents.find(entry=>entry.roleId===fish)?.location;
        chosenRoom = rooms.rooms.find(room=>room!==current && room!=='公园');
        assert(chosenRoom);
        await ui.call('integration.move',{roleId:fish,location:chosenRoom,revision:rooms.revision});
        const projection = await ui.call('home.snapshot',{roleId:fish});
        assert.equal(projection.actor.roleId,fish);
        assert.equal((await ui.call('integration.view')).residents.find(entry=>entry.roleId===fish)?.location,chosenRoom);
        await ui.call('pets.native');
        const state = native.status();
        assert(state.visible && state.roleId === fish && state.location === chosenRoom);
        const python = path.join(workspace,'preview','friends-native-stage','stage','resources','native-companion','runtime','python.exe');
        await runFile(python,['-I','-B','-X','utf8',path.join(workspace,'tools','verify-native-hwnd.py'),
          'private',String(state.hwnd),String(state.pid)],{windowsHide:true,timeout:8000});
        await ui.wait(()=>ui.visible(input),'小鲸鱼打开原私聊');
        assert.equal(await ui.run(()=>document.querySelector('.page-content')?.dataset.dailyConversation),conversationId);
        assert.equal(counter('model_requests'),0);
        await ui.call('pets.close');
      });
      await check('角色头像与门牌分别保存', async () => {
        await sharp({create:{width:64,height:64,channels:3,background:'#527a85'}}).png().toFile(path.join(root,'portrait.png'));
        for (const target of [{kind:'role',roleId:fish},{kind:'brand'}]) {
          const {ticket} = await ui.call('portraits.pick',target);
          const {revision} = await ui.call('portraits.save',{...target,ticket});
          assert.match((await ui.call('portraits.read',{...target,revision})).image,/^data:image\/webp;base64,/u);
        }
      });
      for (let i=0; i<136; i++) store.addMessage(fish,'desktop','user',i===2 ? oldQuote : `合成历史 ${i+1}。`);
      const branch = store.memory.createLocal(fish,{name:'合流隔离支线',kind:'private',includePersona:false});
      store.addMessage(fish,branch.room,'user','月白纸鲸只在这条合成支线。');
      const mom = studio.family.record().members.find(member => member.key === 'mom').id;
      store.addMessage(mom,'desktop','user','月白纸鲸只在另一个角色。');
      studio.update();
      await openChat();
      await check('旧历史分页及同会话搜索定位', async () => {
        const page = await ui.call('private.history.page',scope);
        assert(page.older && page.messages.length === 60);
        await ui.click('[data-continuity-older]');
        await ui.wait(() => ui.hasText('.messages','合成历史 40。'),'加载较早消息');
        const result = await ui.call('private.history.search',{...scope,query:'月白纸鲸'});
        assert.equal(result.results.length,1);
        await ui.click('[data-continuity-search]');
        await ui.fill('[data-continuity-query]','月白纸鲸');
        await ui.click(`[data-continuity-result="${result.results[0].id}"]`);
        await ui.wait(() => ui.hasText('.continuity-located',oldQuote),'定位合成原话');
        const wrong = await ui.ipc('private.history.search',{...scope,roleId:mom,query:'月白纸鲸'});
        assert.equal(wrong.ok,false);
        await ui.click('[data-continuity-latest]');
      });
      await check('原话回顾与记忆依据随撤回重算', async () => {
        const messageId = store.addMessage(fish,'desktop','user',recallQuote);
        const sourceId = sql.prepare("SELECT id FROM content_sources WHERE kind='message' AND ref_id=?").get(messageId).id;
        const memoryId = studio.saveMemory({roleId:fish,room:'desktop',content:recallQuote,sourceId:messageId,kind:'observation'});
        studio.update();
        const recap = await ui.call('private.history.recap',scope);
        assert(recap.days.flatMap(day=>day.items).some(item=>item.messageId===messageId && item.sourceId===sourceId));
        assert.equal((await ui.call('recall.mode',{mode:'hybrid'})).engine,'embedding');
        const turn = await submit('你还记得上次说好拿哪个装热茶的出门吗？');
        await terminal(turn.id);
        const row = sql.prepare("SELECT message_id FROM task_messages WHERE task_id=? AND phase='output'").get(turn.id);
        const basis = await ui.call('recall.basis',{...scope,messageId:row.message_id});
        assert(basis.items.some(item=>item.state==='current' && item.content===recallQuote &&
          item.sources.some(source=>source.id===sourceId)));
        assert.equal(basis.engine,'embedding');
        await ui.call('memory.source.retract',{...scope,id:sourceId});
        const current = await ui.call('private.history.recap',scope);
        assert(!current.days.flatMap(day=>day.items).some(item=>item.messageId===messageId));
        assert.equal(store.memory.memoryAvailable(fish,'desktop',memoryId),false);
      });
      if (coreEdition) {
        assert.equal((await ui.call('life.memory.view',{roleId:fish})).mode,'off');
        await revealNav('memory');
        await ui.fill('[data-core-memory-mode]','limited');
        await ui.wait(async ()=>(await ui.call('life.memory.view',{roleId:fish})).mode==='limited','本人明确开启生活记忆');
        await openChat();
      }
      let firstStory;
      let proposalId;
      let proposalSource;
      let goalId;
      let moodAtClose;
      await check('编号回合消费草稿，第一稿正式落盘', async () => {
        await ui.call('story.start',{roleId:fish,allowMemory:false,expectedStoryId:null,expectedVersion:0});
        const turn = await submit(firstTurn);
        await terminal(turn.id);
        firstStory = await verifySavedStory(1);
        assert.equal(firstStory.work.conversationId,conversationId);
        assert.equal(store.setting(fieldKey(conversationId),null),null);
      });
      if (coreEdition) await check('首稿产生自主候选，确认后同一角色有跨天惦记', async () => {
        const modelCount = counter('model_requests');
        const proposal = await ui.wait(async ()=> (await ui.call('life.memory.view',{roleId:fish})).items
          .find(item=>item.kind==='story-choice' && item.status==='pending'),'首稿后生成自主提议');
        proposalId=proposal.id; proposalSource=proposal.sourceId;
        await revealNav('memory');
        await ui.click(`[data-core-memory-row="${proposalId}"] [data-core-memory-action="accept"]`);
        const active=await ui.wait(async()=> {
          const lifeState = await ui.call('life.state.view',{roleId:fish});
          return lifeState.goal?.status==='active' ? lifeState : null;
        },'采纳后显示在同一核心');
        assert(active.mood?.intensity>0);
        goalId=active.goal.id;
        moodAtClose=active.mood.intensity;
        await revealNav('family');
        await ui.wait(()=>ui.visible('[data-core-goal-status="active"]'),'客厅显示正在惦记');
        await ui.call('pets.native');
        await ui.wait(()=>native.status().activity==='想接着写','原生小鲸鱼收到状态');
        await ui.click('[data-core-goal-action="defer"]');
        await ui.wait(()=>ui.visible('[data-core-goal-status="deferred"]'),'客厅显示暂缓');
        await ui.wait(()=>native.status().activity==='先放一放','原生小鲸鱼同步暂缓');
        const shot=await window.webContents.capturePage();
        assert(!shot.isEmpty());
        fs.writeFileSync(path.join(root,'他现在.png'),shot.toPNG(),{flag:'wx'});
        await ui.call('pets.close');
        assert.equal(counter('model_requests'),modelCount);
      });
      const count = counter('model_requests');
      await check('离家实际时段单记并等待重开', () => noAdditionalModel(count, async () => {
        await revealNav('family');
        await changeVisit(true);
        awayClock.advance(30_000);
        homeAway.tick();
        assert.equal(homeAway.status().active.liveCount,1);
      }));
      await openChat();
      await check('退出前输入末笔草稿', async () => {
        await ui.fill(input,closeDraft);
        writeJson(path.join(root,'reopen-daily.json'),{...identity,tripId:homeAway.status().active.id,
          storyId:firstStory.work.id,room:chosenRoom,requests:count,proposalId,proposalSource,goalId,moodAtClose});
      });
    } else {
      const previous = JSON.parse(fs.readFileSync(path.join(root,'reopen-daily.json'),'utf8'));
      await check('重新启动保留原角色、房间、私聊与末笔草稿', async () => {
        assert.deepEqual(identity,{libraryId:previous.libraryId,fish:previous.fish,conversationId:previous.conversationId});
        assert.equal((await ui.call('integration.view')).residents.find(entry=>entry.roleId===fish)?.location,previous.room);
        assert(snapshot.portraits?.brand && snapshot.portraits.roles.some(row=>row.roleId===fish));
        await openChat();
        await ui.wait(async () => (await ui.field(input)) === closeDraft,'读回最后一笔草稿');
        assert.equal(counter('model_requests'),previous.requests);
      });
      if (coreEdition) await check('重开保留暂缓，恢复由同一个他接续', async () => {
        const lifeState = await ui.call('life.state.view',{roleId:fish});
        assert.equal(lifeState.goal?.id,previous.goalId);
        assert.equal(lifeState.goal?.status,'deferred');
        assert(lifeState.mood?.intensity>0 && lifeState.mood.intensity<previous.moodAtClose);
        await revealNav('family');
        await ui.click('[data-core-goal-action="resume"]');
        await ui.wait(()=>ui.visible('[data-core-goal-status="active"]'),'客厅恢复本件惦记');
        await openChat();
      });
      await check('原稿跨模拟时钟继续到第二稿', async () => {
        assert.equal((await verifySavedStory(1)).work.id,previous.storyId);
        const turn = await submit(secondTurn);
        await terminal(turn.id);
        assert.equal((await verifySavedStory(2)).work.id,previous.storyId);
      });
      if (coreEdition) await check('第二稿落盘后才完成惦记',async()=>{
        const state=await ui.call('life.state.view',{roleId:fish});
        assert.equal(state.goal?.id,previous.goalId);
        assert.equal(state.goal?.status,'completed');
        assert(state.mood?.intensity>0);
      });
      const count = counter('model_requests');
      await check('回家回顾区分实际运行与补记，书签和休息可回看', () => noAdditionalModel(count, async () => {
        await revealNav('family');
        await changeVisit(false);
        const diary = await ui.call('home.away.read',{visitId:previous.tripId});
        assert.equal(diary.roleId,fish);
        assert(diary.events.some(row=>row.source==='live'));
        assert(diary.events.some(row=>row.source==='catchup'));
        assert(diary.bookmark?.page>=1);
        const actions = diary.events.flatMap(row=>row.choice?.action ? [row.choice.action] : []);
        assert.deepEqual(actions,coreEdition ? ['read','defer'] : ['read','defer','read']);
        const again = await ui.call('home.away.read',{visitId:previous.tripId});
        assert.deepEqual(again,diary);
        await ui.wait(async () => {
          if (await ui.visible(away('review-dialog')+'[open]')) return true;
          await ui.run(selector => {
            const control = document.querySelector(selector);
            if (control?.isConnected && control.getClientRects().length && !control.disabled) control.click();
          }, away('review-open'));
          return false;
        },'同一趟回家回顾');
        await ui.wait(() => ui.hasText(away('review-dialog'),diary.bookmark.title),'回顾显示已保存书签');
        const image = await window.webContents.capturePage();
        assert(!image.isEmpty());
        fs.writeFileSync(path.join(root,'回家回顾.png'),image.toPNG(),{flag:'wx'});
        await ui.click(away('review-close'));
      }));
      if (coreEdition) await check('自动保留只留阅读短记，周月回顾与撤回对应', async () => {
        const notes = await ui.call('life.memory.view',{roleId:fish});
        assert(notes.items.some(item=>item.kind==='reading'&&item.status==='kept'));
        assert(!notes.items.some(item=>item.kind!=='reading'&&item.status==='kept'));
        await ui.click('[data-core-nav="days"]');
        await ui.click('[data-core-days-period="month"]');
        await ui.wait(()=>ui.visible('[data-core-days][data-core-period="month"] [data-core-day-kind="simulation"]'),'月回顾显示模拟活动');
        const monthly=await ui.call('life.days.view',{roleId:fish,period:'month'});
        assert(monthly.items.some(item=>item.kind==='story' && item.storyId===previous.storyId));
        const screen=await window.webContents.capturePage();
        assert(!screen.isEmpty());
        fs.writeFileSync(path.join(root,'一起的日子.png'),screen.toPNG(),{flag:'wx'});
        const source=previous.proposalSource;
        await ui.call('memory.source.retract',{...scope,id:source});
        assert.equal((await ui.call('life.state.view',{roleId:fish})).goal,null);
        const revised=await ui.call('life.days.view',{roleId:fish,period:'month'});
        assert(!revised.items.some(item=>item.sourceId===source));
        assert(revised.items.some(item=>item.kind==='simulation'));
        assert.equal(counter('model_requests'),count);
      });
      await check('备份与恢复保留同一档案和未发草稿，副本不能发言', () => noAdditionalModel(count, async () => {
        await openChat();
        await ui.fill(input,backupDraft);
        await ui.wait(() => store.setting(fieldKey(conversationId),null)?.text===backupDraft,'备份前草稿保存');
        const backup = await ui.call('maintenance.backup');
        assert(backup.backupId);
        const restore = await ui.call('maintenance.restore');
        assert(restore.verified && restore.isolated);
        await ui.call('review.backup.open');
        const copy = makeDriver(await ui.wait(()=>getRecovery(),'分离恢复窗口'));
        const draft = await copy.call('private.draft.get',scope);
        assert.equal(draft.text,backupDraft);
        assert.equal(draft.editable,false);
        assert.equal((await copy.ipc('private.draft.put',{...scope,text:'不可改动'})).ok,false);
        assert.equal((await copy.ipc('chat.send',{roleId:fish,content:'不可发送'})).ok,false);
      }));
    }
    report.ok = true;
  } finally {
    report.modelRequests = counter('model_requests');
    report.snapshotIdentity = identity;
    writeJson(path.join(root,phase+'.json'),report);
  }
}
