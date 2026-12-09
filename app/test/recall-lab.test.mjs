import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {Studio} from '../core/service.mjs';
import {RecallLab} from '../core/recall-lab.mjs';
import {recallRehearsalModel} from '../desktop/integration-recall.mjs';
import {makeTestTempDir} from './test-temp.mjs';

const notLocal = () => {
  throw Error('测试只使用本机替身。');
};
const WALK = '周日一起散步时带上蓝色保温杯。';
const QUESTION = '星期天出去遛弯，之前说好拿哪个装热茶的？';
const UPDATED = '周日一起散步时带上银色保温杯。';
const DECOY = '周日一起散步时给另一位伙伴带橙色保温杯。';
const KEY = 'desktop.integration.recall.basis.v1:';

async function fixture(embedder = null, model = recallRehearsalModel) {
  const library = path.join(makeTestTempDir('conest-recall-core-'), 'library');
  const calls = [];
  const studio = new Studio({
    directory: library,
    vault: {get: notLocal},
    connectorFactory: notLocal,
    autoEnrollNewWithdrawals: true,
    model: args => {
      calls.push(args);
      return model(args);
    },
  });
  const store = studio.db,
    db = store.db,
    lock = store.executionLock;
  const lab = (studio.recallLab = new RecallLab(store, embedder));
  try {
    const roleId = studio.saveRole({name: '合成小鲸鱼', dailyLimit: 1000000}).id;
    const peerId = studio.saveRole({name: '合成另一位伙伴'}).id;
    await studio.saveModel({roleId, baseUrl: 'http://127.0.0.1:9/v1', model: 'recall-test-local', authMode: 'none'});
    const room = store.memory.createLocal(roleId, {name: '另一条原会话'}).room;
    const remember = (content, owner = roleId, where = 'desktop') => {
      const sourceId = store.addMessage(owner, where, 'user', content);
      const id = studio.saveMemory({roleId: owner, room: where, sourceId, content, kind: 'observation'});
      return store.memories(owner, where).find(row => row.id === id);
    };
    const send = async content => {
      const previousCalls = calls.length;
      const envelope = await studio.chat({roleId, content, returnEnvelope: true});
      const row = db
        .prepare('SELECT message_id AS id FROM message_derivations WHERE context_id=?')
        .get(envelope.contextId);
      const args = {roleId, room: 'desktop', messageId: row.id};
      return {
        args,
        basis: lab.basis(args),
        answer: envelope.answer,
        prompt: calls.length > previousCalls ? calls.at(-1).messages : null,
      };
    };
    return {
      studio,
      store,
      db,
      lab,
      calls,
      roleId,
      peerId,
      room,
      remember,
      send,
      async close() {
        await lab.close();
        studio.shutdown();
        try {
          store.close();
        } finally {
          lock.close();
        }
      },
    };
  } catch (error) {
    studio.shutdown();
    try {
      store.close();
    } finally {
      lock.close();
    }
    throw error;
  }
}

const omitted = entry => !Object.hasOwn(entry, 'content') && entry.sources.length === 0;

test('a dated private lookup quotes the matching original and honors withdrawal', async () => {
  const fx = await fixture(null, notLocal);
  try {
    const first = '１２月０７日晚上散步，说好带银色保温杯。';
    const original = `${first}12月9日晚上散步，说好带蓝色保温杯。`;
    const memory = fx.remember(original);
    fx.remember('12月7日说过风有点大。12月9日散步时另带了灰色保温杯。');
    fx.remember('12月7日晚上散步，说好带红色保温杯。', fx.roleId, fx.room);
    const question = '12月7号晚上那次，你还记得散步说好带的保温杯是什么颜色吗？';
    const {answer, basis, args} = await fx.send(question);
    assert.equal(answer, `我查到这条记录「${first}」`);
    const checked = basis.items.filter(item => item.state === 'current' && item.content === original);
    assert.equal(checked.length, 1);
    const [sourceId] = memory.sourceIds;
    assert.equal(fx.lab.source({...args, sourceId}).body, original);
    const missing = await fx.send('12月8号那次，你还记得散步说好带的保温杯是什么颜色吗？');
    assert.equal(missing.basis.decision, 'clarify');
    assert.deepEqual(missing.basis.items, []);
    fx.store.memory.retractSource(fx.roleId, 'desktop', sourceId);
    const retracted = fx.lab.basis(args).items.find(item => item.method === 'text' && item.state === 'withdrawn');
    assert.equal(retracted?.state, 'withdrawn', JSON.stringify(fx.lab.basis(args)));
    assert.equal((await fx.send(question)).answer.startsWith('我没找到能核对的原话。'), true);
    assert.equal(fx.calls.length, 0);
  } finally {
    await fx.close();
  }
});

test('a direct question returns the checked picnic record even if the configured model would invent a detail', async () => {
  const invented = '上次说要查的是野餐篮里的食物是否都准备好了。';
  const original = '周末计划到山坡野餐，出门前检查餐盒。';
  const question = '去山边吃便当，上次说要查什么？请用一句话回答。';
  const fx = await fixture(null, async args => {
    args.beforeSubmit();
    args.onDelta?.(invented);
    return {answer: invented, usage: {prompt_tokens: 5, completion_tokens: 5}};
  });
  try {
    const memory = fx.remember(original);
    fx.remember('去河边野餐前先检查野餐篮。');
    fx.remember('去山坡野餐，回家后还要检查雨具。');
    const scope = fx.store.memory.scope(fx.roleId, 'desktop');
    const api = fx.studio.turns.bind({roleId: fx.roleId, conversationId: scope.conversation.id});
    const stream = [];
    fx.studio.on('turn:event', event => stream.push(event));
    const submitted = api.submit({submissionId: 'picnic-quote', text: question});
    await fx.studio.runner.pending.get(submitted.turnId);

    const {reply, state} = api.read({turnId: submitted.turnId});
    assert.equal(state, 'completed');
    assert.equal(reply.status, 'available');
    assert.equal(reply.text, `我查到这条记录「${original}」`);
    const args = {roleId: fx.roleId, room: 'desktop', messageId: reply.messageId};
    const basis = fx.lab.basis(args);
    assert.equal(basis.decision, 'matched');
    assert.deepEqual(
      basis.items.map(item => item.content),
      [original]
    );
    assert.equal(fx.lab.source({...args, sourceId: memory.sourceIds[0]}).body, original);
    assert.equal(fx.store.runtime.task(submitted.turnId).model_state, 'not_requested');
    assert.equal(api.submit({submissionId: 'picnic-quote', text: question}).reused, true);
    assert.deepEqual(api.read({turnId: submitted.turnId}).reply, reply);
    assert.equal((await fx.send(question)).answer, reply.text);
    assert.equal(fx.calls.length, 0);
    assert.deepEqual(stream, []);
    assert.deepEqual(fx.store.modelRequests(fx.roleId), []);

    const mixed = await fx.send('去山边吃便当，上次说要查什么？再帮我拟一份清单。');
    assert.equal(mixed.answer, invented);
    assert.equal(fx.calls.length, 1);
    assert.equal(mixed.basis.decision, 'matched');

    const revision = '周末计划到山坡野餐，出门前检查饭盒。';
    fx.studio.reviseMemory({
      roleId: fx.roleId,
      id: memory.id,
      expectedVersionId: memory.version_id,
      content: revision,
      kind: 'observation',
    });
    const revised = await fx.send(question);
    assert.equal(revised.answer, `我查到这条记录「${revision}」`);
    assert.equal(revised.basis.items[0].version, 2);
    assert.equal(fx.lab.basis(args).items[0].state, 'superseded');

    fx.store.memory.retractSource(fx.roleId, 'desktop', memory.sourceIds[0]);
    assert.equal(api.read({turnId: submitted.turnId}).reply.status, 'withheld');
    assert.deepEqual(fx.lab.source({...revised.args, sourceId: memory.sourceIds[0]}), {
      state: 'withdrawn',
      version: 1,
    });
    assert(fx.store.history(fx.roleId).some(row => row.content === original));
    const after = await fx.send(question);
    assert.equal(after.basis.decision, 'clarify');
    assert.match(after.answer, /原话.*线索/u);
    const newAdvice = await fx.send('我要准备一次新的野餐，能给我一条建议吗？');
    assert.equal(newAdvice.basis.decision, 'background');
    assert.ok(!JSON.stringify(newAdvice.prompt).includes(original));
    assert.equal(fx.calls.length, 2);
  } finally {
    await fx.close();
  }
});

test('new advice keeps old agreements out of recall while an explicit follow-up still finds them', async () => {
  const fx = await fixture();
  const picnic = '去河边野餐，上次说要检查路线。';
  const coffee = '早上用咖啡机打完奶泡，及时冲洗蒸汽管。';
  try {
    for (const content of [picnic, coffee]) fx.studio.saveMemory({roleId: fx.roleId, content, kind: 'observation'});
    for (const question of [
      '我要准备一次新的野餐，能给我一条建议吗？',
      '上次野餐忘了带垫子，这次想重新准备，有什么建议？',
      '第一次做奶泡，咖啡机的蒸汽棒要怎么清洁？',
    ]) {
      const {basis, prompt} = await fx.send(question);
      assert.equal(basis.decision, 'background', question);
      assert.deepEqual(basis.items, [], question);
      assert.ok(prompt, question);
      assert.ok(!JSON.stringify(prompt).includes(picnic), question);
      assert.ok(!JSON.stringify(prompt).includes(coffee), question);
    }

    const lookup = await fx.send('去河边野餐，上次说要查什么？');
    assert.equal(lookup.basis.decision, 'matched');
    assert.deepEqual(
      lookup.basis.items.map(item => item.content),
      [picnic]
    );
    assert.equal(lookup.answer, `我查到这条记录「${picnic}」`);
    assert.equal(lookup.prompt, null);

    const advice = await fx.send('这次想去河边野餐，参考上次的安排，有什么建议？');
    assert.equal(advice.basis.decision, 'matched');
    assert.deepEqual(
      advice.basis.items.map(item => item.content),
      [picnic]
    );
    assert.ok(advice.prompt[0].content.includes(picnic));
  } finally {
    await fx.close();
  }
});

test('private chat uses the corrected preference and keeps a one-time request in the current turn', async () => {
  const old = '我喝柠檬茶要三分糖。';
  const current = '我喝柠檬茶现在要一分糖。';
  const oldReply = '记住了，柠檬茶三分糖。';
  const today = '今天这杯柠檬茶先做三分糖。';
  const fx = await fixture(null, async ({messages}) => ({
    answer: messages.at(-1).content === old ? oldReply : '好呀。',
    usage: {prompt_tokens: 5, completion_tokens: 5},
  }));
  try {
    await fx.send(old);
    const sourceId = fx.store.history(fx.roleId).find(row => row.content === old).id;
    const id = fx.studio.saveMemory({roleId: fx.roleId, room: 'desktop', sourceId, content: old, kind: 'observation'});
    const previous = fx.store.memories(fx.roleId, 'desktop').find(row => row.id === id);
    fx.studio.reviseMemory({roleId: fx.roleId, id, expectedVersionId: previous.version_id, content: current});

    const mixed = await fx.send('你还记得我喝柠檬茶现在要几分糖吗？另外帮我挑个点心。');
    assert.deepEqual(
      mixed.basis.items.map(item => [item.version, item.content]),
      [[2, current]]
    );
    assert.ok(mixed.prompt[0].content.includes(current));
    assert.ok(!mixed.prompt.some(message => [old, oldReply].includes(message.content)));
    assert.deepEqual(
      fx.store
        .history(fx.roleId)
        .slice(0, 2)
        .map(row => row.content),
      [old, oldReply]
    );

    async function checkCurrent(question) {
      const turn = await fx.send(question);
      assert.deepEqual(
        turn.basis.items.map(item => [item.version, item.content]),
        [[2, current]]
      );
      assert.ok(turn.prompt);
      assert.ok(turn.prompt[0].content.includes(current));
      assert.ok(!turn.prompt.some(message => [old, oldReply].includes(message.content)));
      return turn;
    }
    await checkCurrent('我现在喝柠檬茶要几分糖？');

    const temporary = await checkCurrent(today);
    assert.equal(temporary.prompt.at(-1).content, today);
    const followUp = await checkCurrent('那今天这杯柠檬茶是几分糖？');
    assert.ok(followUp.prompt.some(message => message.role === 'user' && message.content === today));
    const after = await checkCurrent('我平时喝柠檬茶要几分糖？');
    const anotherDrink = await fx.send('我平时喝菊花茶要几分糖？');
    assert.deepEqual(anotherDrink.basis.items, []);
    assert.match(anotherDrink.answer, /没找到能核对的习惯记录/u);
    assert.equal(anotherDrink.prompt, null);
    const [head] = fx.store.memories(fx.roleId, 'desktop');
    assert.equal(head.version, 2);
    assert.equal(head.content, current);
    assert.equal(fx.lab.source({...after.args, sourceId: previous.sourceIds[0]}).body, old);
  } finally {
    await fx.close();
  }
});

test('an unsupported habit receives a local clarification while a recent scoped statement can still guide a reply', async () => {
  const note = '我去城西看鸟时总带蓝色封皮的云栖册。';
  const question = '我去城西看鸟通常带哪本笔记？';
  const fx = await fixture(null, async ({messages, beforeSubmit}) => {
    beforeSubmit();
    assert.ok(messages.some(message => message.role === 'user' && message.content === note));
    return {answer: '你通常带云栖册。', usage: {prompt_tokens: 5, completion_tokens: 5}};
  });
  try {
    const source = fx.remember(note);
    fx.store.memory.retractSource(fx.roleId, 'desktop', source.sourceIds[0]);
    fx.remember(note, fx.peerId);
    const missing = await fx.send(question);
    assert.match(missing.answer, /没找到能核对的习惯记录/u);
    assert.equal(missing.prompt, null);
    assert.deepEqual(missing.basis.items, []);

    fx.store.addMessage(fx.roleId, 'desktop', 'user', note);
    const ongoing = await fx.send(question);
    assert.equal(ongoing.answer, '我记得你说过，去城西看鸟时总带蓝色封皮的云栖册。');
    assert.equal(ongoing.prompt, null);
    assert.deepEqual(ongoing.basis.items, []);
    assert.equal(fx.calls.length, 0);
  } finally {
    await fx.close();
  }
});

test('a matching habit without the asked detail does not fall through to a model that could guess', async () => {
  const question = '我去城西看鸟通常几点开始？';
  const fx = await fixture(null, async ({messages, beforeSubmit}) => {
    beforeSubmit();
    const knowsTime = messages.some(
      message => message.role === 'user' && message.content === '我去城西看鸟时，一般早上七点开始。'
    );
    return {answer: knowsTime ? '你一般七点开始。' : '你一般五点开始。', usage: {}};
  });
  try {
    const note = '我去城西看鸟时总带蓝色封皮的云栖册。';
    fx.remember(note);
    const known = await fx.send('我去城西看鸟通常带哪本笔记？');
    assert.equal(known.answer, '我记得你说过，去城西看鸟时总带蓝色封皮的云栖册。');
    assert.deepEqual(
      known.basis.items.map(item => item.content),
      [note]
    );
    assert.equal(known.prompt, null);
    assert.equal(fx.calls.length, 0);

    const missing = await fx.send(question);
    assert.equal(missing.basis.reason, 'unknown-detail');
    assert.equal(missing.prompt, null);
    assert.match(missing.answer, /没找到能核对你问的习惯细节/u);
    assert.ok(!JSON.stringify(fx.calls).includes('五点'));
    fx.store.addMessage(fx.roleId, 'desktop', 'user', '我去城西看鸟时，一般早上七点开始。');
    const continued = await fx.send(question);
    assert.equal(continued.answer, '我记得你说过，去城西看鸟时，一般早上七点开始。');
    assert.equal(continued.prompt, null);
    assert.equal(fx.calls.length, 0);
  } finally {
    await fx.close();
  }
});

test('repeat corrections drop only the superseded source exchange and keep unrelated history', async () => {
  const old = '我平时用蓝色保温杯。';
  const compound = '我平时用蓝色保温杯。今天也约了朋友。';
  const updated = '我现在用绿色保温杯。';
  const exchangeReply = '好，保温杯选蓝色的。';
  const fx = await fixture(null, async ({messages}) => ({
    answer: messages.at(-1).content === old ? exchangeReply : '嗯。',
    usage: {prompt_tokens: 5, completion_tokens: 5},
  }));
  try {
    await fx.send(old);
    const sourceId = fx.store.history(fx.roleId).find(row => row.content === old).id;
    const id = fx.studio.saveMemory({roleId: fx.roleId, room: 'desktop', sourceId, content: old, kind: 'observation'});
    await fx.send(compound);
    for (const content of ['我现在用银色保温杯。', updated]) {
      const head = fx.store.memories(fx.roleId, 'desktop').find(row => row.id === id);
      fx.studio.reviseMemory({roleId: fx.roleId, id, expectedVersionId: head.version_id, content});
    }
    const {basis, prompt} = await fx.send('我平时用什么颜色的保温杯？');
    assert.deepEqual(
      basis.items.map(item => [item.version, item.content]),
      [[3, updated]]
    );
    assert.ok(prompt.some(message => message.content === compound));
    assert.ok(!prompt.some(message => [old, exchangeReply].includes(message.content)));
    assert.ok(fx.store.history(fx.roleId).some(message => message.content === old));
  } finally {
    await fx.close();
  }
});

test('a numbered memory question receives only a local clarification once its source is withdrawn', async () => {
  const guessed = '出门前检查帽子、防晒用品和野餐篮。';
  const original = '周末计划到山坡野餐，出门前检查餐盒。';
  const question = '去山边吃便当，上次说要查什么？';
  const fx = await fixture(null, async args => {
    args.beforeSubmit();
    args.onDelta?.(guessed);
    return {answer: guessed, usage: {prompt_tokens: 5, completion_tokens: 5}};
  });
  try {
    const stream = [];
    fx.studio.on('turn:event', event => stream.push(event));
    const memory = fx.remember(original);
    fx.store.memory.retractSource(fx.roleId, 'desktop', memory.sourceIds[0]);
    const scope = fx.store.memory.scope(fx.roleId, 'desktop');
    const api = fx.studio.turns.bind({roleId: fx.roleId, conversationId: scope.conversation.id});
    const submitted = api.submit({submissionId: 'withdrawn-picnic', text: question});
    await fx.studio.runner.pending.get(submitted.turnId);

    const {reply, state} = api.read({turnId: submitted.turnId});
    assert.equal(state, 'completed');
    assert.equal(reply.status, 'available');
    assert.match(reply.text, /原话.*线索/u);
    assert.equal(fx.lab.basis({roleId: fx.roleId, room: 'desktop', messageId: reply.messageId}).decision, 'clarify');
    assert.equal(fx.calls.length, 0);
    assert.deepEqual(stream, []);
    assert.deepEqual(fx.store.modelRequests(fx.roleId), []);
    assert.equal(fx.store.usage(fx.roleId).calls, 0);
    assert.equal(fx.store.runtime.task(submitted.turnId).model_state, 'not_requested');
    assert.equal(api.submit({submissionId: 'withdrawn-picnic', text: question}).reused, true);
    assert.throws(() => api.submit({submissionId: 'withdrawn-picnic', text: '另一段正文'}), {
      code: 'SUBMISSION_CONFLICT',
    });
    const history = fx.store.history(fx.roleId);
    assert.equal(history.filter(row => row.content === question).length, 1);
    assert.ok(history.some(row => row.content === original));
    assert.equal(
      history.some(row => row.content === guessed),
      false
    );

    for (const question of ['出门之前给猫要准备什么？', '上次野餐忘了带垫子，你能给点新建议吗？']) {
      const advice = await fx.send(question);
      assert.equal(advice.answer, guessed);
    }
    assert.equal(fx.calls.length, 2);
  } finally {
    await fx.close();
  }
});

test('classic / hybrid use the same private source and only the current version can be read', async () => {
  const fx = await fixture();
  try {
    const entry = fx.remember(WALK);
    const foreign = fx.remember(DECOY, fx.peerId);
    fx.remember('周日散步时在另一条会话用红色保温杯。', fx.roleId, fx.room);
    fx.lab.mode('classic');
    const classic = await fx.send(QUESTION);
    assert.equal(classic.basis.decision, 'clarify');
    assert.equal(classic.basis.items[0]?.method, 'background');
    fx.lab.mode('hybrid');
    const hybrid = await fx.send(QUESTION);
    assert.equal(hybrid.basis.items.length, 1);
    assert.equal(hybrid.basis.items[0].content, WALK);
    assert.equal(hybrid.basis.items[0].method, 'concept');
    assert.equal(hybrid.basis.items[0].version, 1);
    assert(hybrid.answer.includes(WALK));
    assert(!JSON.stringify(hybrid.prompt).includes(DECOY));
    const link = {...hybrid.args, sourceId: entry.sourceIds[0]};
    assert.equal(fx.lab.source(link).body, WALK);
    assert.throws(() => fx.lab.basis({...hybrid.args, roleId: fx.peerId}));
    assert.throws(() => fx.lab.basis({...hybrid.args, room: fx.room}));
    assert.throws(() => fx.lab.source({...link, sourceId: foreign.sourceIds[0]}));
    const persisted = fx.db.prepare('SELECT value FROM settings WHERE key=?').get(KEY + hybrid.args.messageId).value;
    assert(!persisted.includes(WALK));
    fx.studio.reviseMemory({
      roleId: fx.roleId,
      id: entry.id,
      expectedVersionId: entry.version_id,
      content: UPDATED,
      kind: 'observation',
    });
    const past = fx.lab.basis(hybrid.args).items[0];
    assert.equal(past.state, 'superseded');
    assert(omitted(past));
    assert.deepEqual(fx.lab.source(link), {state: 'superseded', version: 1});
    const updated = await fx.send(QUESTION);
    assert.equal(updated.basis.items[0].content, UPDATED);
    assert.equal(updated.basis.items[0].version, 2);
    assert(updated.answer.includes(UPDATED));
    const current = fx.store.memories(fx.roleId, 'desktop').find(row => row.id === entry.id);
    fx.studio.reviseMemory({
      roleId: fx.roleId,
      id: entry.id,
      expectedVersionId: current.version_id,
      status: 'retracted',
    });
    assert(omitted(fx.lab.basis(updated.args).items[0]));
    assert.equal(fx.lab.basis(updated.args).items[0].state, 'withdrawn');
    const after = await fx.send(QUESTION);
    assert.equal(after.basis.decision, 'clarify');
    assert.deepEqual(after.basis.items, []);
    assert.equal(after.prompt, null);
    // Withdrawing one card does not revoke its independently usable chat original.
    const beforeSourceWithdrawal = await fx.send('我们先随便聊聊。');
    assert(beforeSourceWithdrawal.prompt.some(message => message.role === 'user' && message.content === WALK));
    assert(!JSON.stringify(beforeSourceWithdrawal.prompt).includes(UPDATED));
    fx.store.memory.retractSource(fx.roleId, 'desktop', entry.sourceIds[0]);
    const stopped = await fx.send(QUESTION);
    assert.deepEqual(stopped.basis.items, []);
    assert.equal(stopped.prompt, null);
    const afterSourceWithdrawal = await fx.send('我来聊一件新事。');
    assert(!JSON.stringify(afterSourceWithdrawal.prompt).includes(WALK));
    assert(!JSON.stringify(afterSourceWithdrawal.prompt).includes(UPDATED));
  } finally {
    await fx.close();
  }
});

test('revalidate version and withdrawal after a pending vector search', async () => {
  let begin, resume;
  const entered = new Promise(resolve => {
      begin = resolve;
    }),
    hold = new Promise(resolve => {
      resume = resolve;
    });
  const embedder = {
    available: true,
    async score(query, rows) {
      begin({query, rows});
      await hold;
      return new Map(rows.map(row => [row.id, 0.98]));
    },
    close() {},
  };
  const fx = await fixture(embedder);
  try {
    const entry = fx.remember(WALK);
    fx.remember(DECOY, fx.peerId);
    fx.remember('周日散步时携带灰色保温杯。', fx.roleId, fx.room);
    const pending = fx.send(QUESTION);
    const batch = await entered;
    assert.deepEqual(
      batch.rows.map(row => row.content),
      [WALK]
    );
    fx.store.memory.retractSource(fx.roleId, 'desktop', entry.sourceIds[0]);
    resume();
    const finished = await pending;
    assert.equal(finished.basis.decision, 'clarify');
    assert.deepEqual(finished.basis.items, []);
    assert.equal(finished.prompt, null);
    assert.equal(fx.calls.length, 0);
  } finally {
    resume();
    await fx.close();
  }
});

test('an encoder failure falls back to concepts, and clock choices are bound to both original statements', async () => {
  const fx = await fixture({available: true, score: async () => new Map(), close() {}});
  try {
    fx.remember(WALK);
    const a = fx.remember('周一：给蓝雪花浇水前先摸土，土干了再浇。');
    const b = fx.remember('周四：给蓝雪花浇水前先看天，预报有雨就先等一等。');
    const walk = await fx.send(QUESTION);
    assert.equal(walk.basis.engine, 'concept');
    assert.equal(walk.basis.items[0].content, WALK);
    const ambiguous = await fx.send('蓝雪花浇水的约定是什么？');
    assert.equal(ambiguous.basis.reason, 'ambiguous');
    assert.deepEqual(ambiguous.basis.items, []);
    assert.match(ambiguous.answer, /周[一四]还是周[一四]/u);
    assert.equal(ambiguous.prompt, null);
    const context = fx.db
      .prepare('SELECT context_id FROM message_derivations WHERE message_id=?')
      .get(ambiguous.args.messageId).context_id;
    const choices = fx.db
      .prepare("SELECT source_key FROM context_sources WHERE context_id=? AND source_key LIKE 'M:%'")
      .all(context);
    assert.deepEqual(new Set(choices.map(row => row.source_key)), new Set(['M:' + a.id, 'M:' + b.id]));
    assert.throws(() => fx.lab.source({...ambiguous.args, sourceId: a.sourceIds[0]}));
    const chosen = await fx.send('周四');
    assert.equal(chosen.basis.items[0].method, 'time');
    assert.equal(chosen.basis.items[0].content, b.content);
    await fx.send('蓝雪花浇水的约定是什么？');
    fx.store.memory.retractSource(fx.roleId, 'desktop', b.sourceIds[0]);
    const stale = await fx.send('周四');
    assert.equal(stale.basis.decision, 'clarify');
    assert.deepEqual(stale.basis.items, []);
  } finally {
    await fx.close();
  }
});

for (const source of ['model', 'local clarification', 'local quote']) {
  test(`a basis write failure rolls back the ${source} reply and its receipt`, async () => {
    const fx = await fixture();
    try {
      if (source === 'model') fx.remember(WALK);
      if (source === 'local quote') fx.remember('周末计划到山坡野餐，出门前检查餐盒。');
      const question = source === 'local quote' ? '去山边吃便当，上次说要查什么？' : QUESTION;
      fx.db.exec(`CREATE TEMP TRIGGER fail_recall_basis BEFORE INSERT ON settings
        WHEN NEW.key LIKE 'desktop.integration.recall.basis.v1:%' BEGIN SELECT RAISE(ABORT,'synthetic basis write failed'); END`);
      await assert.rejects(fx.studio.chat({roleId: fx.roleId, content: question}), /synthetic basis write failed/);
      assert.equal(fx.db.prepare("SELECT count(*) n FROM messages WHERE speaker='assistant'").get().n, 0);
      assert.equal(fx.db.prepare("SELECT count(*) n FROM task_messages WHERE phase='output'").get().n, 0);
      assert.equal(fx.db.prepare("SELECT count(*) n FROM runtime_tasks WHERE state='completed'").get().n, 0);
      assert.equal(fx.db.prepare("SELECT count(*) n FROM model_requests WHERE status='completed'").get().n, 0);
      assert.equal(fx.db.prepare("SELECT count(*) n FROM task_attempts WHERE state='succeeded'").get().n, 0);
      assert.equal(fx.db.prepare('SELECT count(*) n FROM settings WHERE key LIKE ?').get(KEY + '%').n, 0);
      assert.equal(fx.calls.length, source === 'model' ? 1 : 0);
      assert(fx.store.history(fx.roleId).some(row => row.speaker === 'user' && row.content === question));
    } finally {
      await fx.close();
    }
  });
}
