import assert from 'node:assert/strict';
import {test} from 'node:test';
import {hybridRecall} from '../core/recall-hybrid.mjs';

function memories(entries) {
  return entries.map(([id, content], recordedAt) => ({
    kind: 'personal',
    memory: {id, content, recordedAt, claim: {kind: 'observation', verification: 'observed_statement'}},
  }));
}

test('recall supports exact short nicknames, quoted names and letter-number codes', () => {
  const rows = memories([
    ['nick', '阿棠的卡放在玄关柜里。'],
    ['longer-nick', '阿棠棠的卡放在厨房柜里。'],
    ['peer', '阿桥的卡放在窗边，是花了二十元买的。'],
    ['name', '林岚把资料放在抽屉里。'],
    ['code', 'Q7 放在书柜里。'],
    ['longer-code', 'Q70 放在衣柜里。'],
    ['prefixed-code', 'XQ7 放在门边。'],
    ['hyphenated', 'R7-K 在包里。'],
    ['longer-hyphenated', 'R7-K2 在桌上。'],
  ]);
  for (const [query, expected] of [
    ['阿棠的卡放在哪儿？', 'nick'],
    ['你还记得阿棠的卡放哪儿吗？', 'nick'],
    ['「林岚」把资料放哪儿了？', 'name'],
    ['Ｑ７放哪儿了？', 'code'],
    ['先前 R7-K 放哪儿了？', 'hyphenated'],
  ]) {
    const result = hybridRecall(rows, query);
    assert.equal(result.decision, 'matched', query);
    assert.equal(result.items.length, 1, query);
    assert.equal(result.items[0].candidate.memory.id, expected, query);
    assert.equal(result.items[0].method, 'text', query);
  }
});

test('short references clarify vague, unsupported and conflicting details', () => {
  const rows = memories([
    ['nick', '阿棠的卡放在玄关柜里。'],
    ['other-price', '阿桥的卡是花了二十元买的。'],
    ['mixed', '阿棠的卡没记录价格。阿桥那张卡是三十元。'],
    ['mixed-clause', '阿棠的卡放进盒里，阿桥的卡是二十元。'],
    ['one', 'Q7 放在书柜里。'],
    ['two', 'Q7 放在包里。'],
  ]);
  for (const [query, expected] of [
    ['阿棠那件事还记得吗？', 'unknown-detail'],
    ['阿棠的卡多少钱？', 'unknown-detail'],
    ['阿岑的卡放在哪儿？', 'no-match'],
    ['Q8 放哪儿了？', 'no-match'],
    ['Q7 放哪儿了？', 'ambiguous'],
  ]) {
    const result = hybridRecall(rows, query);
    assert.equal(result.decision, 'clarify', query);
    assert.equal(result.reason, expected, query);
    assert.deepEqual(result.items, [], query);
  }
  const oneRecord = memories([['conflicting', 'Q7 放在书柜里。Q7 放在包里。']]);
  assert.equal(hybridRecall(oneRecord, 'Q7 放哪儿了？').reason, 'ambiguous');
});

test('an explicitly rescheduled code answers with the new date and rejects the old one', () => {
  const rows = memories([
    ['appointment', 'B-17 从周四改到周五下午。'],
    ['other', 'B-170 改到周一。'],
  ]);
  const rescheduled = hybridRecall(rows, 'Ｂ－１７改到哪一天了？');
  assert.equal(rescheduled.items[0]?.candidate.memory.id, 'appointment');
  assert.equal(hybridRecall(rows, '周五是 B-17 吗？').decision, 'matched');
  const oldDate = hybridRecall(rows, '周四是 B-17 吗？');
  assert.equal(oldDate.decision, 'clarify');
  assert.equal(oldDate.reason, 'unknown-detail');
  assert.deepEqual(oldDate.items, []);
});

test('calendar dates keep an answer with the same day, time and topic', () => {
  const rows = memories([
    ['early', '12月7日晚上散步，说好带银色保温杯。'],
    ['later', '12月9日晚上散步，说好带蓝色保温杯。'],
    ['morning', '12月7日上午散步，说好带绿色保温杯。'],
    ['mixed', '12月7日说周末可能下雨。12月9日晚上散步，说好带灰色保温杯。'],
    ['joined', '12月7日记了出门时间，12月9日晚上散步说好带灰色保温杯。'],
  ]);
  const question = time => `${time}那次，你还记得散步说好带的保温杯是什么颜色吗？`;
  const first = hybridRecall(rows, question('１２月０７号晚上'));
  assert.deepEqual(
    first.items.map(item => item.candidate.memory.id),
    ['early']
  );
  assert.equal(first.canQuote, true);
  assert.equal(first.excerpt, '12月7日晚上散步，说好带银色保温杯。');
  assert.equal(hybridRecall(rows, question('12月8日')).reason, 'no-match');
  assert.equal(hybridRecall(rows, question('12月9日')).reason, 'ambiguous');
  assert.equal(hybridRecall(rows, question('12月7日')).reason, 'ambiguous');
  assert.equal(hybridRecall(rows, question('2026年12月7日晚间')).reason, 'no-match');
});

test('a calendar date keeps the exact code and its rescheduled time together', () => {
  const rows = memories([
    ['previous-year', '2025年12月09日晚上取 B-17。'],
    ['current', 'B-17 从2026年12月7日改到2026年12月9日晚上。'],
    ['other', '2026年12月9日在门口取 B-170。'],
  ]);
  const request = query => hybridRecall(rows, query);
  const current = request('2026年12月9号是 B-17 吗？');
  assert.deepEqual(
    current.items.map(item => item.candidate.memory.id),
    ['current']
  );
  assert.equal(current.excerpt, 'B-17 从2026年12月7日改到2026年12月9日晚上。');
  const old = request('2026年12月7号是 B-17 吗？');
  assert.equal(old.reason, 'unknown-detail');
  assert.deepEqual(old.items, []);
  assert.equal(request('12月9号是 B-17 吗？').reason, 'ambiguous');
});

test('a dated lookup can quote one original sentence while a new dated plan stays current', () => {
  const earlier = '１２月０７日晚上散步，说好带银色保温杯。';
  const rows = memories([['combined', `${earlier}12月9日晚上散步，说好带蓝色保温杯。`]]);
  const matched = hybridRecall(rows, '12月7日晚间那次，你还记得散步说好带的保温杯是什么颜色吗？');
  assert.equal(matched.excerpt, earlier);
  const plan = hybridRecall(rows, '12月7日我想去散步，带什么合适？');
  assert.equal(plan.decision, 'background');
  assert.deepEqual(plan.items, []);
});

test('ordinary words still use concept matching', () => {
  const rows = memories([['cat', '出门前给猫换水，备用水放门边。']]);
  const result = hybridRecall(rows, '先前说好给小猫怎么换水？');
  assert.equal(result.items[0]?.candidate.memory.id, 'cat');
  assert.equal(result.items[0]?.method, 'concept');
});

test('ordinary questions about the owner’s habits remember relevant durable statements without requiring recall words', () => {
  const rows = memories([
    ['habit', '我去城西看鸟时总带蓝色封皮的云栖册。'],
    ['one-time', '今天去城西看鸟，我带了红色笔记。'],
    ['other-habit', '我去城西买菜时通常带绿色帆布袋和红色笔记。'],
    ['other-author', '我去城西看鸟时总带望远镜。'],
  ]);
  for (const row of rows) row.memory.claim.speaker = 'human:local-owner';
  rows.at(-1).memory.claim.speaker = 'role:other';
  for (const question of ['我去城西看鸟通常带哪本笔记？', '我平时去城西看鸟带什么？', '我去城西看鸟时，通常带什么？']) {
    const result = hybridRecall(rows, question);
    assert.equal(result.decision, 'matched', question);
    assert.deepEqual(
      result.items.map(item => item.candidate.memory.id),
      ['habit'],
      question
    );
    assert.equal(result.canQuote === true, false);
  }
  for (const question of [
    '你平时去城西看鸟带什么？',
    '我朋友平时去城西看鸟带什么？',
    '我刚回家，你平时去城西看鸟带什么？',
    '如果我平时去城西看鸟，应该带什么？',
  ]) {
    assert.deepEqual(hybridRecall(rows, question).items, [], question);
  }
});

test('recent statements with common frequency wording can support a same-chat habit question', () => {
  const rows = memories([['habit', '我去城西看鸟时常带黄色封面的鸟鸣册。']]);
  rows[0].memory.claim.speaker = 'human:local-owner';
  assert.equal(hybridRecall(rows, '我去城西看鸟通常带哪本笔记？').decision, 'matched');
});

test('a paraphrase about printed photos finds the album and verifies the requested detail', () => {
  const rows = memories([
    ['album', '上次合照冲洗后装进蓝色相册。'],
    ['book', '读书摘抄收进红色本子。'],
    ['unrelated-album', '手机里的相册已经关闭同步。'],
  ]);
  for (const query of ['先前把洗好的照片收进哪个本子？', '先前用的影集是什么颜色？']) {
    const result = hybridRecall(rows, query);
    assert.equal(result.decision, 'matched', query);
    assert.equal(result.items[0]?.candidate.memory.id, 'album', query);
  }
  for (const query of ['上次说相册是多少钱？', '你还记得那个本子是什么牌子吗？']) {
    const result = hybridRecall(rows, query);
    assert.equal(result.decision, 'clarify', query);
    assert.deepEqual(result.items, [], query);
  }
  const withoutOriginal = hybridRecall(rows.slice(1), '先前把洗好的照片收进哪个本子？');
  assert.equal(withoutOriginal.decision, 'clarify');
  assert.deepEqual(withoutOriginal.items, []);
});

test('a flat bicycle tire question selects repair advice for the right vehicle', () => {
  const question = '单车外胎瘪掉了，上次有说怎么修么？';
  const rows = memories([
    ['repair', '自行车轮胎没气就用修补套件，骑车前检查胎压。'],
    ['service', '单车外胎瘪了，平时出门前记得检查胎压。'],
    ['car', '汽车外胎瘪掉了，上次用充气泵临时补气，修理花了五十元。'],
    ['lock', '单车的车锁花了二十元，锁芯卡住可以加润滑剂。'],
  ]);
  const result = hybridRecall(rows, question);
  assert.equal(result.decision, 'matched');
  assert.deepEqual(
    result.items.map(item => item.candidate.memory.id),
    ['repair']
  );

  const withoutRepair = hybridRecall(rows.slice(1), question);
  assert.equal(withoutRepair.reason, 'unknown-detail');
  assert.deepEqual(withoutRepair.items, []);

  const withoutBicycleTire = hybridRecall(rows.slice(2), question);
  assert.equal(withoutBicycleTire.reason, 'no-match');
  assert.deepEqual(withoutBicycleTire.items, []);
});

test('a bicycle tire price needs an amount for the tire itself', () => {
  const question = '自行车轮胎多少钱来着？';
  const rows = memories([
    ['mixed', '自行车轮胎没气就用修补套件，车锁花了八十块。'],
    ['lock', '自行车的车锁花了二十元。'],
  ]);
  const missing = hybridRecall(rows, question);
  assert.equal(missing.reason, 'unknown-detail');
  assert.deepEqual(missing.items, []);

  const withPrice = hybridRecall([...rows, ...memories([['price', '单车外胎四十五元。']])], question);
  assert.equal(withPrice.decision, 'matched');
  assert.deepEqual(
    withPrice.items.map(item => item.candidate.memory.id),
    ['price']
  );
});

test('a bedtime fan paraphrase excludes other devices and other times of day', () => {
  const question = '晚上就寝前那台风扇该怎么办？';
  const rows = memories([
    ['fan', '平常夜里睡觉先把落地扇关掉。'],
    ['air-conditioner', '晚上就寝前给空调定时一小时，到点会自动关掉。'],
    ['nap', '中午午睡前把风扇打开。'],
    ['morning', '早上起床后把台扇打开。'],
    ['during-sleep', '晚上睡着后电扇开着。'],
    ['two-times', '午睡前开风扇，晚间就寝前把空调关掉。'],
  ]);
  const result = hybridRecall(rows, question);
  assert.equal(result.decision, 'matched');
  assert.deepEqual(
    result.items.map(item => item.candidate.memory.id),
    ['fan']
  );

  const withoutFanRoutine = hybridRecall(rows.slice(1), question);
  assert.equal(withoutFanRoutine.reason, 'no-match');
  assert.deepEqual(withoutFanRoutine.items, []);
});

test('a bedtime fan question verifies that the action applies to the fan', () => {
  const question = '睡前那台电扇要怎么设置？';
  const rows = memories([
    ['mixed', '晚上睡觉前把空调关闭，落地扇放床边。'],
    ['same-clause', '睡前关掉空调并把落地扇放床边。'],
    ['feature', '睡前常看到外壳上的标记，台扇有定时功能。'],
  ]);
  const withoutAction = hybridRecall(rows, question);
  assert.equal(withoutAction.reason, 'unknown-detail');
  assert.deepEqual(withoutAction.items, []);

  const withAction = hybridRecall([...rows, ...memories([['timer', '就寝前，先把落地扇定时半小时。']])], question);
  assert.equal(withAction.decision, 'matched');
  assert.deepEqual(
    withAction.items.map(item => item.candidate.memory.id),
    ['timer']
  );
});

test('opposing bedtime fan operations require clarification', () => {
  const question = '晚上就寝前那台风扇该怎么办？';
  const off = ['off', '平常夜里睡觉先把落地扇关掉。'];
  for (const opposite of ['晚上就寝前把风扇打开。', '睡前落地扇别关。']) {
    const result = hybridRecall(memories([off, ['on', opposite]]), question);
    assert.equal(result.reason, 'ambiguous');
    assert.deepEqual(result.items, []);
  }
  const agreement = hybridRecall(memories([off, ['also-off', '上床前不要打开落地扇。']]), question);
  assert.equal(agreement.decision, 'matched');
  assert.equal(agreement.items.length, 1);
});

test('a mountainside picnic paraphrase finds its own pre-departure check', () => {
  const question = '去山边吃便当，上次说要查什么？';
  const rows = memories([
    ['picnic', '周末计划到山坡野餐，出门前检查餐盒。'],
    ['other-place', '去河边野餐，上次说要检查路线。'],
    ['unrelated', '去山边吃便当暂定周六。出门前检查餐盒是去公司的事。'],
    ['afterwards', '上次去山坡野餐，回来后要检查餐盒。'],
  ]);
  const answer = hybridRecall(rows, question);
  assert.equal(answer.decision, 'matched');
  assert.deepEqual(
    answer.items.map(item => item.candidate.memory.id),
    ['picnic']
  );

  const noCheck = hybridRecall(rows.slice(1), question);
  assert.equal(noCheck.reason, 'unknown-detail');
  assert.deepEqual(noCheck.items, []);
  assert.equal(hybridRecall(rows.slice(1, 2), question).reason, 'no-match');
});

test('a coffee frothing nozzle question requires care for that part', () => {
  const question = '咖啡的打泡喷嘴弄完之后要怎样来着？';
  const rows = memories([
    ['coffee', '早上用咖啡机打完奶泡，及时冲洗蒸汽管。'],
    ['other-device', '蒸汽清洁机的喷嘴弄完之后要拆下来晾干。'],
    ['mixed', '咖啡机打完奶泡，马上冲洗杯子，蒸汽棒旁有块抹布。'],
    ['other-sentence', '我把咖啡机的蒸汽棒用过了。之后记得冲洗厨房水管。'],
  ]);
  const answer = hybridRecall(rows, question);
  assert.equal(answer.decision, 'matched');
  assert.deepEqual(
    answer.items.map(item => item.candidate.memory.id),
    ['coffee']
  );

  const noCare = hybridRecall(rows.slice(1), question);
  assert.equal(noCare.reason, 'unknown-detail');
  assert.deepEqual(noCare.items, []);
  assert.equal(hybridRecall(rows.slice(1, 2), question).reason, 'no-match');
});
