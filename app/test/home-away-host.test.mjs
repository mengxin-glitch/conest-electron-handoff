import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import path from 'node:path';
import test from 'node:test';
import {Studio} from '../core/service.mjs';
import {RecallLab} from '../core/recall-lab.mjs';
import {createHomeAwayChat, createHomeAwayContact} from '../core/home-away-chat.mjs';
import {IntegrationState} from '../desktop/integration-state.mjs';
import {mountHomeAway} from '../desktop/home-away-host.mjs';
import {createReviewDispatcher} from '../desktop/review-policy.mjs';
import {makeTestTempDir} from './test-temp.mjs';

const settingKey = 'home.away.v1';
const platform = {type: 'platform', id: 'all'};

function fixture(t, {start = '2026-11-24T08:29:45+08:00', readingChoices = false, standalone = false} = {}) {
  const library = path.join(makeTestTempDir('conest-away-host-'), 'library');
  const studio = new Studio({directory: library, vault: {async get() { throw Error('unexpected credential read'); }},
    autoEnrollNewWithdrawals: true, async model() { throw Error('unexpected model call'); }});
  let host;
  t.after(() => { host?.close(); studio.shutdown(); studio.db.close(); });
  const {members} = studio.family.ensure();
  const first = members.find(row => row.key === 'fish').id;
  const other = members.find(row => row.key === 'dragon').id;
  const integration = new IntegrationState(studio);
  integration.move({roleId: first, location: '门廊'});
  const power = new EventEmitter();
  let wall = Date.parse(start), mono = 0;
  const clock = {now: () => wall, monotonic: () => mono};
  host = mountHomeAway(studio, integration, {power, clock, period: 3600000, readingChoices});
  const invoke = createReviewDispatcher({studio, integration, homeAway: host, standalone});
  const request = async (method, args = {}) => {
    const result = await invoke('home.away.' + method, args);
    assert.equal(result.ok, true, result.error);
    return result.value;
  };
  return {studio, integration, power, host, first, other, invoke, request, clock,
    move(milliseconds, elapsed = milliseconds) { wall += milliseconds; mono += elapsed; }};
}

test('trusted review facade mounts one local heartbeat and fences sleep from live activity', async t => {
  const {studio, power, host, first, invoke, request, move} = fixture(t);
  const fresh = await request('status');
  assert.equal(fresh.active, null);
  assert(fresh.canLeave);
  assert.deepEqual((await invoke('snapshot', {})).value.integration.homeAway, fresh);
  assert.equal((await invoke('home.away.leave', {expectedRevision: fresh.revision, roleId: 'elsewhere'})).ok, false);
  const visit = (await request('leave', {expectedRevision: fresh.revision})).active;
  assert.equal(visit.roleId, first);
  assert.equal((await request('leave', {expectedRevision: fresh.revision})).active.id, visit.id);
  move(30000);
  assert.equal(host.tick(), true);
  assert.equal((await request('status')).active.liveCount, 1);
  power.emit('suspend');
  move(30_000, 0);
  assert.equal(host.tick(), false);
  move(6 * 3600_000, 0);
  power.emit('resume');
  const diary = await request('read', {visitId: visit.id});
  assert.deepEqual(diary.events.map(row => row.source), ['live', 'catchup']);
  assert.equal(diary.events[1].room, '门廊');
  assert.equal(diary.events[1].title.includes('午后'), true);
  const counts = ['messages', 'memories', 'runtime_tasks', 'model_requests', 'group_posts'];
  for (const table of counts) assert.equal(studio.db.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
  host.close();
  assert.equal(power.listenerCount('resume'), 0);
  assert.equal(studio.listenerCount('scope:changed'), 0);
  assert.equal((await invoke('home.away.status', {})).ok, false);
  assert.equal(studio.db.setting(settingKey).active.id, visit.id);
});

test('existing platform pause and resume skip away slots and preserve the trip', async t => {
  const {studio, power, first, request, move} = fixture(t);
  const visit = (await request('leave', {expectedRevision: 0})).active;
  studio.stopScope(platform);
  assert.equal((await request('status')).paused, true);
  move(6 * 3600_000 + 60_000);
  studio.resumeScope(platform);
  assert.equal((await request('status')).paused, false);
  assert.deepEqual((await request('read', {visitId: visit.id})).events, []);
  move(7 * 3600_000);
  power.emit('resume');
  const returned = await request('return', {visitId: visit.id});
  assert.equal(returned.active, null);
  assert.equal(returned.recent[0].roleId, first);
  assert.equal(returned.recent[0].catchupCount, 1);
  assert.equal(returned.recent[0].liveCount, 0);
  assert.deepEqual(await request('return', {visitId: visit.id}), returned);
});

test('desktop activity exposes only the active resident and distinguishes a live record from a supplement', async t => {
  const {studio, power, host, first, request, move, invoke} = fixture(t, {standalone: true});
  const snapshot = async () => (await invoke('snapshot', {})).value;
  assert.equal(host.recentActivity(), null);
  assert.equal((await snapshot()).integration.homeActivity, null);
  const {active} = await request('leave', {expectedRevision: 0});
  move(30_000);
  assert.equal(host.tick(), true);
  const {events: [firstEvent]} = await request('read', {visitId: active.id});
  assert.deepEqual(host.recentActivity(), {
    roleId: first,
    title: firstEvent.title,
    room: firstEvent.room,
    at: firstEvent.at,
    source: 'live',
  });
  assert.deepEqual((await snapshot()).integration.homeActivity, host.recentActivity());
  power.emit('suspend');
  assert.equal(host.recentActivity(), null);
  move(6 * 3_600_000, 0);
  power.emit('resume');
  assert.equal(host.recentActivity()?.source, 'catchup');
  assert.equal((await snapshot()).integration.homeActivity?.source, 'catchup');
  studio.stopScope(platform);
  assert.equal(host.recentActivity(), null);
  assert.equal((await snapshot()).integration.homeActivity, null);
  studio.resumeScope(platform);
  assert.equal(host.recentActivity()?.source, 'catchup');
  const role = {type: 'role', id: first};
  studio.stopScope(role);
  assert.deepEqual((await snapshot()).runtime.pausedScopes, [role]);
  assert.equal((await snapshot()).integration.homeActivity, null);
  studio.resumeScope(role);
  await request('return', {visitId: active.id});
  assert.equal(host.recentActivity(), null);
  assert.equal((await snapshot()).integration.homeActivity, null);
});

test('return-home chat answers from a scoped activity and stops citing it after withdrawal', async t => {
  const {studio, host, first, other, request, move, invoke, clock} = fixture(t);
  const lab = new RecallLab(studio.db);
  lab.homeActivity = createHomeAwayChat(studio, host, clock);
  studio.recallLab = lab;
  let modelCalls = 0;
  studio.model = async ({messages}) => {
    modelCalls++;
    assert.doesNotMatch(JSON.stringify(messages), /泡茶|茶杯/u);
    return {answer: '这轮是平常聊天。', usage: {prompt_tokens: 3, completion_tokens: 3}};
  };
  for (const roleId of [first, other]) {
    await studio.saveModel({roleId, baseUrl: 'https://example.invalid/v1', model: 'test', authMode: 'none'});
  }
  const {active} = await request('leave', {expectedRevision: 0});
  move(30_000);
  assert.equal(host.tick(), true);
  await request('return', {visitId: active.id});
  const diary = await request('read', {visitId: active.id});
  const input = '我回来啦，你刚才在干嘛？';
  assert.match(await studio.chat({roleId: first, content: input}), /厨房.*茶/u);
  assert.equal(modelCalls, 0);
  const message = studio.db.history(first).at(-1);
  const args = {roleId: first, room: 'desktop', messageId: message.id};
  const item = lab.basis(args).items[0];
  assert.equal(item.state, 'current');
  const {id: sourceId} = item.sources[0];
  assert.match(lab.source({...args, sourceId}).body, new RegExp(diary.events[0].text, 'u'));
  assert.equal(await studio.chat({roleId: other, content: input}), '这轮是平常聊天。');
  const reply = await invoke('memory.source.retract', {roleId: first, room: 'desktop', id: sourceId});
  assert.equal(reply.ok, true);
  assert.equal(lab.basis(args).items[0].state, 'withdrawn');
  assert.match(await studio.chat({roleId: first, content: input}), /没有.*核对/u);
  assert.equal(modelCalls, 1);
  assert.deepEqual(await request('read', {visitId: active.id}), diary);
});

test('a consented live reading can produce one scoped greeting and loses its body after withdrawal', async t => {
  const {studio, host, first, other, request, move, invoke, clock} = fixture(t, {
    start: '2026-11-24T13:50:00+08:00', readingChoices: true, standalone: true,
  });
  studio.db.now=studio.db.runtime.now=clock.now;
  const proposals=[];
  studio.model=async ({messages})=>{
    proposals.push(messages);
    return {answer:'{"decision":"offer"}',usage:{prompt_tokens:8,completion_tokens:4}};
  };
  await studio.saveModel({roleId:first,baseUrl:'http://127.0.0.1:9/v1',model:'activity-test',authMode:'none'});
  const cfg=studio.contacts.configureManualBudget({roleId:first,expectedBudgetId:null});
  const grant={roleId:first,expectedVersion:0,expectedConfigId:cfg.modelId,expectedBudgetId:cfg.budgetId,
    enabled:true,rules:{timeZone:'Asia/Shanghai',start:'10:00',end:'21:00',minIntervalMinutes:30,dailyLimit:2,trigger:'home_activity'}};
  studio.contacts.activitySource=createHomeAwayContact(studio,host);
  studio.contacts.start();
  await studio.contacts.tick();
  assert.deepEqual(proposals,[]);
  studio.contacts.configure(grant);
  studio.db.addMessage(first,'desktop','user','CONTACT_PRIVATE_HISTORY');

  const {active}=await request('leave',{expectedRevision:0});
  move(39*60_000+45_000);
  host.tick();
  move(30_000);
  host.tick();
  await request('return',{visitId:active.id});
  const diary=await request('read',{visitId:active.id});
  assert.equal(diary.events.at(-1).source,'live');
  await Promise.all([studio.contacts.tick(),studio.contacts.tick()]);
  const [proposal]=studio.contacts.status(first).events;
  assert.equal(proposal.state,'ready',proposal.reason);
  assert.equal(proposal.usable,true);
  assert.equal(proposal.origin,'home_activity');
  assert.equal(proposal.activity.visitId,active.id);
  assert.ok(proposal.body.includes(diary.events[0].text));
  assert.equal(proposals.length,1);
  assert.equal(proposals[0].length,2);
  assert.doesNotMatch(JSON.stringify(proposals[0]),/CONTACT_PRIVATE_HISTORY/u);
  assert.equal(studio.contacts.status(other).events.length,0);
  assert.equal(studio.db.history(first).filter(row=>row.speaker==='user').length,1);

  studio.contacts.review({roleId:first,id:proposal.id,decision:'seen'});
  move(31*60_000);
  await studio.contacts.tick();
  assert.equal(proposals.length,1);
  assert.equal(studio.contacts.events(first).length,1);
  assert.equal((await invoke('memory.source.retract',{roleId:first,room:'desktop',id:active.id})).ok,true);
  const [withdrawn]=studio.contacts.status(first).events;
  assert.equal(withdrawn.body,null);
  assert.equal(withdrawn.activity,null);
  assert.equal(withdrawn.usable,false);
  assert.deepEqual(await request('read',{visitId:active.id}),diary);
});

test('a known home question gets a local availability reply when the record cannot be used', async t => {
  const {studio, host, first, request, clock} = fixture(t);
  const recall = new RecallLab(studio.db);
  recall.homeActivity = createHomeAwayChat(studio, host, clock);
  studio.recallLab = recall;
  await studio.saveModel({roleId: first, baseUrl: 'https://example.invalid/v1', model: 'test', authMode: 'none'});
  const question = '你今天在小屋里做了什么？';
  const send = () => studio.chat({roleId: first, content: question});

  assert.equal(await send(), '今天还没有可核对的小屋活动记录。');
  studio.home.setMemorySync(false);
  assert.equal(await send(), '小屋记忆同步已关闭。');
  studio.home.setMemorySync(true);
  await request('leave', {expectedRevision: 0});
  assert.equal(await send(), '这段离家还在进行。回家后可以核对小屋活动。');
  assert.equal(studio.db.modelRequests(first).length, 0);
});

test('a book question uses the visit after a home reply and reports a catch-up as such', async t => {
  const {studio, host, first, request, move, clock} = fixture(t, {
    start: '2026-11-24T14:29:45+08:00',
    readingChoices: true,
  });
  const lab = new RecallLab(studio.db);
  lab.mode('classic');
  lab.homeActivity = createHomeAwayChat(studio, host, clock);
  studio.recallLab = lab;
  let modelCalls = 0;
  studio.model = async () => {
    modelCalls++;
    return {answer: '你说的是哪本书？', usage: {prompt_tokens: 3, completion_tokens: 3}};
  };
  await studio.saveModel({roleId: first, baseUrl: 'https://example.invalid/v1', model: 'test', authMode: 'none'});
  const {active} = await request('leave', {expectedRevision: 0});
  move(30_000, 0);
  await request('return', {visitId: active.id});
  const visit = await request('read', {visitId: active.id});
  const send = content => studio.chat({roleId: first, content});
  const bookQuestion = '那本书读到第几页了？';
  assert.equal(await send(bookQuestion), '你说的是哪本书？');
  assert.match(await send('我不在的时候你都做了什么？'), /小屋按时间补记/u);
  assert.match(await send('趁我不在的时候，在门廊有没有做点什么？'), /小屋按时间补记/u);
  assert.match(await send(bookQuestion), new RegExp(`书签夹在第 ${visit.bookmark.page} 页`, 'u'));
  const message = studio.db.history(first).at(-1);
  const {mode, items: [item]} = lab.basis({roleId: first, room: 'desktop', messageId: message.id});
  assert.equal(mode, 'classic');
  assert.match(item.content, /按时间补记/u);
  assert.equal(item.sources[0].id, active.id);
  assert.equal(studio.db.db.prepare('SELECT count(*) AS n FROM content_sources WHERE id=?').get(active.id).n, 1);
  assert.equal(modelCalls, 1);
});

test('return-home paraphrases use the recorded activity and honor explicit rooms', async t => {
  const {studio, host, first, other, integration, request, move, clock} = fixture(t, {
    start: '2026-11-24T14:29:45+08:00',
    readingChoices: true,
    standalone: true,
  });
  const recall = new RecallLab(studio.db);
  recall.homeActivity = createHomeAwayChat(studio, host, clock);
  studio.recallLab = recall;
  const modelInputs = [];
  const ordinary = '这轮是平常聊天。';
  studio.model = async ({messages}) => {
    modelInputs.push(messages);
    return {answer: ordinary, usage: {prompt_tokens: 3, completion_tokens: 3}};
  };
  for (const roleId of [first, other]) {
    await studio.saveModel({roleId, baseUrl: 'https://example.invalid/v1', model: 'test', authMode: 'none'});
  }
  const send = content => studio.chat({roleId: first, content});
  const paraphrase = '趁我不在的时候，在客厅有没有做点什么？';
  assert.match(await send(paraphrase), /没有.*核对/u);
  integration.move({roleId: first, location: '客厅'});
  const {active} = await request('leave', {expectedRevision: 0});
  move(30_000);
  assert.equal(host.tick(), true);
  await request('return', {visitId: active.id});
  const {bookmark, events: [reading]} = await request('read', {visitId: active.id});
  assert.equal(reading.room, '客厅');
  assert.equal(reading.source, 'live');

  const readingQuestions = [
    paraphrase,
    '我回来啦，你刚才在干嘛？',
    '我到家啦。你有没有在客厅做些啥呢？',
    '我出去那会儿，你在忙啥？',
    '今天你在小屋里忙什么呀 ？',
  ];
  for (const question of readingQuestions) {
    const answer = await send(question);
    assert.ok(answer.includes(reading.text), `${question} → ${answer}`);
    const message = studio.db.history(first).at(-1);
    const basis = recall.basis({roleId: first, room: 'desktop', messageId: message.id});
    assert.deepEqual(basis.items.flatMap(item => item.sources.map(source => source.id)), [active.id]);
  }
  assert.match(await send('那本书读到第几页了？'), new RegExp(`第 ${bookmark.page} 页`, 'u'));
  assert.match(await send('我不在家那会儿，你在厨房有没有忙些什么？'), /没有.*核对/u);
  assert.equal(modelInputs.length, 0);

  const ordinaryQuestions = [
    '我回来啦！晚饭吃什么？',
    '你在干嘛？',
    '我明天出门的时候，你想在客厅做什么？',
    '趁我不在的时候，你在公司有没有做点什么？',
    '刚才你在客厅做了什么菜？',
    '如果我不在的时候，你在客厅会干嘛？',
  ];
  for (const question of ordinaryQuestions) assert.equal(await send(question), ordinary, question);
  assert.equal(await studio.chat({roleId: other, content: paraphrase}), ordinary);
  assert.equal(modelInputs.length, ordinaryQuestions.length + 1);
  assert.doesNotMatch(JSON.stringify(modelInputs.at(-1)), /窗边小事|夹好书签/u);
});

test('ordinary chat can answer a home question alongside another request with checked sources', async t => {
  const {studio, host, first, other, request, move, clock, integration, invoke} = fixture(t, {
    start: '2026-11-24T14:29:45+08:00',
    readingChoices: true,
    standalone: true,
  });
  const recall = new RecallLab(studio.db);
  recall.homeActivity = createHomeAwayChat(studio, host, clock);
  studio.recallLab = recall;
  const inputs = [];
  studio.model = async ({messages}) => {
    inputs.push(messages);
    return {answer: '我听着呢。', usage: {prompt_tokens: 3, completion_tokens: 3}};
  };
  for (const roleId of [first, other])
    await studio.saveModel({roleId, baseUrl: 'https://example.invalid/v1', model: 'test', authMode: 'none'});
  const old = '我喝柠檬茶要三分糖。';
  const preference = '我喝柠檬茶平时要一分糖。';
  const memoryId = studio.saveMemory({roleId: first, content: old, kind: 'observation'});
  const prior = studio.db.memories(first).find(row => row.id === memoryId);
  studio.reviseMemory({roleId: first, id: memoryId, expectedVersionId: prior.version_id, content: preference});
  const replyTo = (roleId, content) => studio.turns.send({roleId, content, storyId: null});
  const historyLine = '刚下地铁，下雨了。';
  await replyTo(first, historyLine);
  integration.move({roleId: first, location: '客厅'});
  const {active} = await request('leave', {expectedRevision: 0});
  move(30_000);
  assert.equal(host.tick(), true);
  await request('return', {visitId: active.id});
  const {events: [reading]} = await request('read', {visitId: active.id});
  const mixed = '我有点累。你刚才在小屋里做了什么？我平时喝柠檬茶要几分糖？顺便给蓝书签起个名字。';
  assert.equal(await replyTo(first, mixed), '我听着呢。');
  const prompt = inputs.at(-1);
  assert.equal(prompt.at(-1).content, mixed);
  assert.ok(prompt.some(message => message.content === historyLine));
  assert.ok(prompt[0].content.includes(reading.text));
  assert.ok(prompt[0].content.includes(preference));
  const evidence = {roleId: first, room: 'desktop', messageId: studio.db.history(first).at(-1).id};
  const {items} = recall.basis(evidence);
  assert.ok(items.some(item => item.sources.some(source => source.id === active.id)));
  assert.ok(items.some(item => item.version === 2 && item.content === preference));

  assert.equal(await replyTo(other, mixed), '我听着呢。');
  assert.ok(!JSON.stringify(inputs.at(-1)).includes(reading.text));
  assert.ok(!JSON.stringify(inputs.at(-1)).includes(preference));
  assert.equal((await invoke('memory.source.retract', {roleId: first, room: 'desktop', id: active.id})).ok, true);
  assert.equal(recall.basis(evidence).items.find(item => item.method === 'home').state, 'withdrawn');
  assert.equal(await replyTo(first, mixed), '我听着呢。');
  assert.ok(!JSON.stringify(inputs.at(-1)).includes(reading.text));
  assert.ok(inputs.at(-1)[0].content.includes('没有可核对的记录'));
});

test('one private reply acknowledges tiredness and reads two individually checked answers without a model', async t => {
  const {studio, host, first, other, request, move, clock, integration, invoke} = fixture(t, {
    start: '2026-11-24T14:29:45+08:00',
    readingChoices: true,
    standalone: true,
  });
  const recall = new RecallLab(studio.db);
  recall.homeActivity = createHomeAwayChat(studio, host, clock);
  studio.recallLab = recall;
  const forwarded = [];
  studio.model = async ({messages}) => {
    forwarded.push(messages);
    return {answer: '模型自由接话。', usage: {prompt_tokens: 3, completion_tokens: 3}};
  };
  for (const roleId of [first, other])
    await studio.saveModel({roleId, baseUrl: 'https://example.invalid/v1', model: 'test', authMode: 'none'});
  const preferred = '我喝柠檬茶平时要一分糖。';
  const original = studio.saveMemory({roleId: first, content: '我喝柠檬茶平时要三分糖。', kind: 'observation'});
  const {version_id: version} = studio.db.memories(first).find(row => row.id === original);
  studio.reviseMemory({roleId: first, id: original, expectedVersionId: version, content: preferred});
  studio.saveMemory({roleId: first, content: '我平时喝柠檬茶，红茶要七分糖。', kind: 'observation'});
  integration.move({roleId: first, location: '客厅'});
  const {active} = await request('leave', {expectedRevision: 0});
  move(30_000);
  assert.equal(host.tick(), true);
  await request('return', {visitId: active.id});
  const {events: [reading]} = await request('read', {visitId: active.id});

  const message = '我今天有点累。你刚才在小屋里做了什么？我平时喝柠檬茶要几分糖？';
  const read = (text, roleId = first) => studio.turns.send({roleId, content: text, storyId: null});
  const answer = await read(message);
  assert.match(answer, /辛苦/u);
  assert.ok(answer.includes(reading.text));
  assert.match(answer, /一分糖/u);
  assert.doesNotMatch(answer, /三分糖|七分糖/u);
  assert.equal(forwarded.length, 0);
  const evidence = {roleId: first, room: 'desktop', messageId: studio.db.history(first).at(-1).id};
  const {items} = recall.basis(evidence);
  assert.deepEqual(items.map(({method, version}) => [method, version]), [['home', 1], ['text', 2]]);
  assert.ok(items[0].sources.some(source => source.id === active.id));
  assert.equal(items[1].content, preferred);
  assert.equal(await read(message, other), '模型自由接话。');
  assert.doesNotMatch(JSON.stringify(forwarded.at(-1)), /七分糖|一分糖|夹好书签/u);

  const alternate = '我今天有点累。你刚才在小屋里做了什么？我平时喝菊花茶要几分糖？';
  assert.match(await read(alternate), /没找到.*核对.*习惯/u);
  assert.equal(forwarded.length, 1);
  assert.equal((await invoke('memory.source.retract', {roleId: first, room: 'desktop', id: active.id})).ok, true);
  assert.equal(recall.basis(evidence).items[0].state, 'withdrawn');
  const after = await read(message);
  assert.match(after, /辛苦.*没有可核对的记录.*一分糖/u);
  assert.doesNotMatch(after, /夹好书签/u);
  assert.equal(forwarded.length, 1);
});

test('a request for company gets a short acknowledgment and a verified home answer in the same turn', async t => {
  const {studio, host, first, request, move, clock, integration, invoke} = fixture(t, {
    start: '2026-11-24T14:29:45+08:00',
    readingChoices: true,
    standalone: true,
  });
  const recall = new RecallLab(studio.db);
  recall.homeActivity = createHomeAwayChat(studio, host, clock);
  studio.recallLab = recall;
  await studio.saveModel({roleId: first, baseUrl: 'https://example.invalid/v1', model: 'test', authMode: 'none'});
  integration.move({roleId: first, location: '客厅'});
  const {active} = await request('leave', {expectedRevision: 0});
  move(30_000);
  assert.equal(host.tick(), true);
  await request('return', {visitId: active.id});
  const {events: [reading]} = await request('read', {visitId: active.id});

  const send = content => studio.turns.send({roleId: first, content, storyId: null});
  const question = '陪我坐一会儿就好。你刚才在小屋里做了什么？';
  const spoken = await send(question);
  assert.match(spoken, /^好，我在。/u);
  assert.ok(spoken.includes(reading.text));
  assert.equal(studio.db.modelRequests(first).length, 0);
  const {id: messageId} = studio.db.history(first).at(-1);
  const evidence = recall.basis({roleId: first, room: 'desktop', messageId});
  assert.deepEqual(evidence.items.flatMap(item => item.sources.map(source => source.id)), [active.id]);
  assert.equal((await invoke('memory.source.retract', {roleId: first, room: 'desktop', id: active.id})).ok, true);
  const after = await send(question);
  assert.equal(after, '好，我在。这段小屋活动没有可核对的记录。');
  assert.equal(studio.db.modelRequests(first).length, 0);
});

test('today and just now use their own visit records, and a withdrawn visit is omitted on re-ask', async t => {
  const {studio, host, first, request, move, invoke, clock} = fixture(t, {readingChoices: true});
  const recall = new RecallLab(studio.db);
  recall.homeActivity = createHomeAwayChat(studio, host, clock);
  studio.recallLab = recall;
  await studio.saveModel({roleId: first, baseUrl: 'https://example.invalid/v1', model: 'test', authMode: 'none'});
  const endVisit = async (ms, live = false) => {
    const {revision} = await request('status');
    const {active} = await request('leave', {expectedRevision: revision});
    move(ms);
    if (live) host.tick();
    await request('return', {visitId: active.id});
    return request('read', {visitId: active.id});
  };
  const morning = await endVisit(30_000, true);
  move(Date.parse('2026-11-24T14:29:45+08:00') - clock.now());
  const afternoon = await endVisit(30_000, true);
  const empty = await endVisit(60_000);
  assert.deepEqual(empty.events, []);
  const send = content => studio.chat({roleId: first, content});
  assert.equal(await send('你刚才在干嘛？'), '这段小屋活动没有可核对的记录。');
  const answer = await send('你今天都做了什么？');
  assert.ok(answer.includes(morning.events[0].text));
  assert.ok(answer.includes(afternoon.events[0].text));
  assert.ok(answer.indexOf(morning.events[0].text) < answer.indexOf(afternoon.events[0].text));
  const old = {roleId: first, room: 'desktop', messageId: studio.db.history(first).at(-1).id};
  const sourceIds = args => recall.basis(args).items.flatMap(item => item.sources.map(source => source.id));
  assert.deepEqual(sourceIds(old), [morning.id, afternoon.id]);
  assert.match(await send('那本书读到第几页了？'), new RegExp(`第 ${afternoon.bookmark.page} 页`, 'u'));
  const removed = await invoke('memory.source.retract', {roleId: first, room: 'desktop', id: morning.id});
  assert.equal(removed.ok, true);
  const later = await send('今天你都做了些什么？');
  assert.ok(later.includes(afternoon.events[0].text));
  assert.ok(!later.includes(morning.events[0].text));
  assert.deepEqual(sourceIds({...old, messageId: studio.db.history(first).at(-1).id}), [afternoon.id]);
  assert.equal(recall.basis(old).items[0].state, 'withdrawn');
  assert.deepEqual(await request('read', {visitId: morning.id}), morning);
  move(Date.parse('2026-11-25T00:01:00+08:00') - clock.now());
  assert.equal(await send('今天都在忙什么？'), '今天还没有可核对的小屋活动记录。');
  assert.equal(studio.db.modelRequests(first).length, 0);
});
