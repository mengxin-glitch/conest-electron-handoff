import {
  requestedDetails,
  sharesRequiredTopic,
  assertedSentences,
  detailsSupported,
  hasRecallTopic,
  matchingRecallTopics,
  needsTopicMatch,
  hasConflictingDetails,
} from './recall-topic-evidence.mjs';
import {recallCalendarDates, recallCalendarEvidence} from './recall-calendar.mjs';

// Ranking only. Callers supply candidates already checked for source and audience.
const words = new Intl.Segmenter('zh', {granularity: 'word'});
const normalize = value =>
  String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .slice(0, 2400);
const weak = new Set(
  '什么 哪个 哪些 哪儿 哪里 哪位 怎么 为什么 多少 几点 啥 之前 以前 先前 上次 当时 我们 你们 他们 记得 还记得 记忆 记录 事情 约定 安排 说过 说好 一起 一下 还是 希望 告诉 那个 这个 那次 这次 那条 这条 出门 东西 的话 来着 就是 到底 是否 能否 如何 the what which remember about you did was were'.split(
    ' '
  )
);
const genericConcepts = new Set(['rain', 'letter']);
const timeWords = new Set(['现在', '以前', '过去', '平时', '平常', '一般', '通常', '今天', '当天', '以后', '最近']);
const habitTiming = /平时|平常|平日|通常|一般|习惯/u;
const habitualStatement =
  /一直|一向|向来|每[次天早晚周]|常(?:常)?(?:会|要|用|带|把|都|不|做|吃|喝|去)|总(?:是|会|要|用|带|把|都|不)/u;
const habitQuestionWords = /什么|哪|几|怎么|怎样|多少|谁/u;
const firstPersonActivity = new RegExp(
  `^我(?:自己)?(?:${habitTiming.source}|[在去到回出看用带吃喝写做听骑跑玩睡买放拿住穿])`,
  'u'
);
const changesSpeaker = /,\s*(?:你|他|她|他们|我们)/u;
const sentenceBreak = /[。!?;\n]+/u;
const addsAnotherRequest = /顺便|另外|接着|以及|并且|(?:再|并|还)(?:帮|请|给我|说说|讲讲|分析|建议)/u;
const singleHan = /^\p{Script=Han}$/u;
const habitGlue = new Set('我 你 他 她 们 的 了 吗 呢 要 去 在 哪 几 谁'.split(' '));
const weekday = '(?:星期|礼拜|周)[一二三四五六日天](?:清早|清晨|早晨|早上|上午|中午|午后|下午|傍晚|晚上|夜里)?';
const timePattern = new RegExp(weekday, 'gu');
const reschedule = new RegExp(
  `(?:从|原定|原本是|本来是)${weekday}[\\s,，、]*(?:改到|改为|移到|提前到|推迟到)(${weekday})`,
  'u'
);
const canonicalTime = value =>
  value
    .replace(/^(?:星期|礼拜)/u, '周')
    .replace('周天', '周日')
    .replace(/清早|清晨|早晨|早上/u, '上午')
    .replace('午后', '下午')
    .replace('夜里', '晚上');
const dates = value => [...new Set((value.match(timePattern) || []).map(canonicalTime))];
const coverage = (required, known) =>
  required.length === 0 || required.some(a => known.some(b => b === a || (a.length === 2 && b.startsWith(a))));
const isConflict = (a, b) =>
  a.some(x => b.some(y => x.slice(0, 2) !== y.slice(0, 2) || (x.length > 2 && y.length > 2 && x !== y)));
const nameStart = String.raw`(?<=^|[^\p{Script=Han}]|[给和跟问找替]|关于|记得|提到|先前|之前)`;
const nameEnd = String.raw`(?=$|[^\p{Script=Han}]|的|那|把|将|说|放|在|送|买|改|记得|先前|之前|几点|几号|哪天|呢|吗)`;
const nicknamePart = String.raw`阿\p{Script=Han}` + nameEnd;
const nickname = new RegExp(nameStart + nicknamePart, 'gu');
const quotedPart = String.raw`[「『“"]([\p{Script=Han}]{2,4})[」』”"]`;
const quotedName = new RegExp(quotedPart, 'gu');
const codePart = String.raw`(?<![a-z0-9_-])[a-z]{1,6}-?\d{1,6}(?:-[a-z0-9]{1,6})?(?![a-z0-9_-])`;
const code = new RegExp(codePart, 'gu');
const newSubject = new RegExp(`[,，]\\s*(?=${nicknamePart}|${quotedPart}|${codePart})`, 'u');

function explicitReferences(value) {
  const names = new Set([...(value.match(nickname) || []), ...[...value.matchAll(quotedName)].map(([, name]) => name)]);
  const codes = new Set(value.match(code) || []);
  return [
    ...[...names].filter(name => !weak.has(name)).map(name => new RegExp(nameStart + name + nameEnd, 'u')),
    ...[...codes].map(name => new RegExp(`(?<![a-z0-9_-])${name}(?![a-z0-9_-])`, 'u')),
  ];
}

function requestsNewAdvice(value) {
  const asksForAdvice = /(?:给.{0,8}|有什么|有啥|求)建议|帮.{0,6}(?:规划|做.{0,3}计划)/u.test(value);
  const newActivity =
    /第一次|首次|初次|一次新的|新计划|这次(?:我|我们)?(?:想|打算|准备)|(?:我|我们)(?:想|打算|准备)(?:在|于)?[^。！？?]{0,10}(?:去|做|带|拿|准备)/u.test(
      value
    );
  const asksHow =
    /怎么|怎样|如何|(?:该|要)准备(?:什么|哪些)|(?:带|拿|准备)(?:点|些)?什么(?:比较|更)?(?:合适|适合)|(?:去哪|放哪)(?:里|儿)?(?:比较|更)?(?:合适|适合)/u.test(
      value
    );
  return asksForAdvice || (newActivity && asksHow);
}

function personalHabitQuestion(value) {
  return value
    .split(sentenceBreak)
    .map(sentence => sentence.trim())
    .find(
      sentence =>
        firstPersonActivity.test(sentence) &&
        habitTiming.test(sentence) &&
        habitQuestionWords.test(sentence) &&
        !changesSpeaker.test(sentence) &&
        !/如果|假如|假设|应该|该不该|适合|推荐|建议/u.test(sentence)
    );
}

export function isRecallQuestion(query) {
  const value = normalize(query);
  if (requestsNewAdvice(value) && !asksForPriorRecord(value)) return false;
  if (personalHabitQuestion(value)) return true;
  const asks =
    /[?？]|什么|哪个|哪儿|哪里|哪把|哪条|哪(?:一)?天|周几|怎么|还是|还要|谁|多少|几点|几号|还会|要不要|有没有|吗$/u.test(
      value
    );
  const cue =
    /记得|记不记得|之前|先前|以前|上次|上回|当时|说好|约定|安排|来着|还要|回忆|那(?:封|盏|台|本|把|只|次|件事|条约定)/u.test(
      value
    );
  return (
    (asks &&
      (cue ||
        dates(value).length > 0 ||
        isCalendarRecallRequest(value) ||
        explicitReferences(value).length > 0 ||
        hasRecallTopic(value))) ||
    /想起|回忆一下|查一下.{0,15}约定|帮我找.{0,15}记录|你记不记得/u.test(value)
  );
}

function features(text) {
  const value = normalize(text);
  const tokens = new Set();
  for (const part of words.segment(value)) {
    const word = part.segment;
    if (
      part.isWordLike &&
      Array.from(word).length >= 2 &&
      !weak.has(word) &&
      !/^[\d.]+$/u.test(word) &&
      !dates(word).length
    )
      tokens.add(word);
    if (tokens.size >= 60) break;
  }
  const concepts = matchingRecallTopics(value);
  return {value, tokens: [...tokens], concepts, times: dates(value)};
}

function isMemoryStatement(row) {
  const claim = row.memory.claim;
  return (
    row.kind === 'personal' &&
    !row.memory.webDerived &&
    claim?.kind === 'observation' &&
    claim.verification === 'observed_statement' &&
    !claim.operation
  );
}

const output = (decision, reason, items = [], options = [], choiceEvidence = []) => ({
  decision,
  reason,
  items,
  options,
  choiceEvidence,
});
const shortTime =
  /^(?:是)?(?:星期|礼拜|周)[一二三四五六日天](?:清早|清晨|早晨|早上|上午|中午|午后|下午|傍晚|晚上|夜里)?(?:的?那次)?[。!?]?$/u;

export function asksForPriorRecord(query) {
  const value = normalize(query);
  if (
    shortTime.test(value) ||
    /(?:你|还)记得|记不记得|怎么说的|说过什么|说好.{0,12}(?:什么|哪|怎么)|来着|约定|原话|回忆一下|帮我(?:找|查).{0,15}记录|(?<!别|不要|不用|不必)(?:参考|沿用|按|照)(?:我们)?(?:先前|之前|以前|上次|上回|当时)/u.test(
      value
    )
  )
    return true;
  return value
    .split(/[,。!?;\n]/u)
    .some(
      clause =>
        /上(?:次|回)|当时|^(?:(?:你|我|咱们|我们)\s*)?(?:先前|之前|以前)/u.test(clause.trim()) &&
        /什么|哪|谁|几|多少|怎么|怎样|如何|有没有|要不要|[吗么呢]\s*$/u.test(clause)
    );
}

function mayQuoteRecord(value, needed) {
  if (!needed.length || value.length >= 2400 || requestsNewAdvice(value)) return false;
  const [question, ...tail] = value
    .split(/[。!?;\n]/u)
    .map(part => part.trim())
    .filter(Boolean);
  const format = /^(?:请)?(?:用一句话(?:回答|回复)|(?:照|按|按照)原话(?:回答|回复|复述))$/u;
  return (
    !!question &&
    !addsAnotherRequest.test(question) &&
    tail.every(part => format.test(part)) &&
    asksForPriorRecord(question)
  );
}

export function isCalendarRecallRequest(query) {
  const value = normalize(query);
  const asks = /[?？]|什么|哪个|哪(?:一)?|几[日天点]|谁|多少|颜色|吗$/u.test(value);
  return (
    recallCalendarDates(value).length > 0 &&
    !requestsNewAdvice(value) &&
    (asksForPriorRecord(value) || (asks && (explicitReferences(value).length > 0 || hasRecallTopic(value))))
  );
}

function mayQuoteCalendar(value, needed, references) {
  if (mayQuoteRecord(value, needed)) return true;
  if (!references.length || addsAnotherRequest.test(value) || requestsNewAdvice(value)) return false;
  return value.split(/[。!?;\n]+/u).filter(part => part.trim()).length === 1;
}

function matchedRecord(candidate, method, canQuote, excerpt) {
  return {...output('matched', 'matched', [{candidate, method}]), canQuote, ...(canQuote && excerpt ? {excerpt} : {})};
}

function hasDistinctiveText(words) {
  return words.length >= 2 || words.some(word => Array.from(word).length >= 3);
}

function habitFeatures(question) {
  const anchors = value => {
    const terms = features(value).tokens.filter(word => !timeWords.has(word) && !habitTiming.test(word));
    const segments = [...words.segment(value)];
    // ICU can split short activities such as 看鸟 into two one-character words.
    for (let i = 1; i < segments.length; i++) {
      const first = segments[i - 1].segment;
      const second = segments[i].segment;
      if (singleHan.test(first) && singleHan.test(second) && !habitGlue.has(first) && !habitGlue.has(second))
        terms.push(first + second);
    }
    return [...new Set(terms.filter(word => !/^我/u.test(word)))];
  };
  const topic = anchors(question.split(habitQuestionWords, 1)[0]);
  return {...features(question), tokens: hasDistinctiveText(topic) ? topic : anchors(question)};
}

function habitEvidence(memory) {
  memory = memory.memory ?? memory;
  if (memory.claim.speaker !== 'human:local-owner') return [];
  const currentCorrection = memory.claim.creationMethod === 'correction';
  return assertedSentences(memory.content).filter(line => {
    const normalized = normalize(line);
    return currentCorrection || habitTiming.test(normalized) || habitualStatement.test(normalized);
  });
}

function habitQuestionText(query) {
  const value = normalize(query);
  const question = personalHabitQuestion(value);
  return question &&
    !addsAnotherRequest.test(value) &&
    value.split(sentenceBreak).filter(part => part.trim()).length === 1
    ? question
    : null;
}

function supportsHabitDetail(text, topic, needed, references = []) {
  return (
    hasDistinctiveText(topic.tokens.filter(token => text.includes(token))) &&
    references.every(reference => reference.test(text)) &&
    detailsSupported(needed, text, topic.concepts)
  );
}

function matchingHabitLines(question, evidence) {
  const habitQuery = habitFeatures(question);
  const needed = requestedDetails(habitQuery);
  return [
    ...new Set(
      evidence.flatMap(({content, speaker}) =>
        speaker !== 'human:local-owner'
          ? []
          : assertedSentences(content).filter(original => {
              const line = normalize(original);
              return (
                (habitTiming.test(line) || habitualStatement.test(line)) &&
                !habitQuestionWords.test(line) &&
                supportsHabitDetail(line, habitQuery, needed)
              );
            })
      )
    ),
  ];
}

function replyFromHabitEvidence(line) {
  return `我记得你说过，${line.replace(/^我/u, '')}`;
}

export function personalHabitDetail(query, candidates) {
  const question = habitQuestionText(query);
  if (!question || asksForPriorRecord(question)) return null;
  const topic = habitFeatures(question);
  const needed = requestedDetails(topic);
  if (!needed.length) return null;
  const references = explicitReferences(question);
  const matches = new Map();
  for (const candidate of candidates.filter(isMemoryStatement)) {
    for (const line of habitEvidence(candidate)) {
      if (
        !/^我/u.test(line) ||
        !normalize(line)
          .split(/[,;、]/u)
          .some(clause => /^我/u.test(clause) && supportsHabitDetail(clause, topic, needed, references))
      )
        continue;
      matches.set(line, candidate);
    }
  }
  if (!matches.size) return {answer: '我没找到能核对的习惯记录。'};
  if (matches.size > 1) return {answer: '我查到几条不一样的记录，你平时按哪一种？'};
  const [line, candidate] = matches.entries().next().value;
  return {candidate, answer: replyFromHabitEvidence(line)};
}

export function personalHabitMemoryReply(query, memories) {
  const question = habitQuestionText(query);
  if (!question) return null;
  const lines = matchingHabitLines(
    question,
    memories.flatMap(memory => habitEvidence(memory).map(content => ({content, speaker: memory.claim.speaker})))
  );
  return lines.length === 1 ? replyFromHabitEvidence(lines[0]) : null;
}

export function personalHabitHistoryReply(query, history) {
  const question = habitQuestionText(query);
  if (!question) return null;
  const lines = matchingHabitLines(
    question,
    history.flatMap(message =>
      message.role === 'user' ? [{content: message.content, speaker: 'human:local-owner'}] : []
    )
  );
  return lines.length === 1 ? replyFromHabitEvidence(lines[0]) : null;
}

export function needsHabitClarification(query, history) {
  return habitQuestionText(query) !== null && personalHabitHistoryReply(query, history) === null;
}

function correctionContext(records, rawQuery) {
  const corrected = records.filter(
    ({memory: {claim}}) => claim?.creationMethod === 'correction' && claim.createdBy === 'human:local-owner'
  );
  if (!corrected.length || requestsNewAdvice(normalize(rawQuery))) return output('background', 'scoped-history');
  const tokens = features(rawQuery).tokens.filter(word => !timeWords.has(word));
  const matches = [];
  for (const candidate of corrected) {
    if (!isMemoryStatement(candidate)) continue;
    const body = normalize(candidate.memory.content);
    if (!hasDistinctiveText(tokens.filter(word => body.includes(word)))) continue;
    matches.push({candidate, method: 'text'});
    if (matches.length === 12) break;
  }
  // Corrections guide ordinary replies. Only explicit record lookups may quote directly.
  return matches.length ? output('matched', 'matched', matches) : output('background', 'scoped-history');
}

function referenceAnswer(statements, query, references, needed) {
  const mentions = value => references.every(reference => reference.test(value));
  const candidates = statements
    .map(candidate => ({candidate, body: normalize(candidate.memory.content)}))
    .filter(({body}) => mentions(body));
  if (!candidates.length) return output('clarify', 'no-match');
  if (!needed.length && !query.times.length && !query.calendar) return output('clarify', 'unknown-detail');
  const supported = new Map();
  for (const {candidate, body} of candidates) {
    const lines = query.calendar
      ? recallCalendarEvidence(candidate.memory.content, query.calendar)
      : assertedSentences(body);
    for (const original of lines.flatMap(sentence => sentence.split(newSubject))) {
      const line = normalize(original);
      if (!mentions(line) || !needed.every(pattern => pattern.test(line))) continue;
      if (query.calendar && explicitReferences(line).length > references.length) continue;
      const currentDay = reschedule.exec(line)?.[1];
      if (!coverage(query.times, currentDay ? [canonicalTime(currentDay)] : dates(line))) continue;
      const previous = supported.get(line);
      if (!previous || candidate.memory.recordedAt > previous.candidate.memory.recordedAt)
        supported.set(line, {candidate, original});
    }
  }
  if (!supported.size) return output('clarify', 'unknown-detail');
  if (supported.size > 1) return output('clarify', 'ambiguous');
  const {candidate, original} = supported.values().next().value;
  const canQuote = query.calendar
    ? mayQuoteCalendar(query.value, needed, references)
    : mayQuoteRecord(query.value, needed);
  return matchedRecord(candidate, 'text', canQuote, query.calendar ? original.trim() : undefined);
}

function bestTopicalAnswer(probable, query, needed) {
  if (!probable.length) return output('clarify', 'no-match');
  const exactTopic = needsTopicMatch(query.concepts);
  const floor = probable[0].score * 0.61;
  const relevant = probable.filter(
    item =>
      (query.calendar || exactTopic || item.score >= floor) &&
      coverage(query.times, item.doc.times) &&
      detailsSupported(needed, item.doc.value, query.concepts)
  );
  if (!relevant.length) return output('clarify', 'unknown-detail');
  if (hasConflictingDetails(relevant, needed)) return output('clarify', 'ambiguous');
  const [first] = relevant;
  if (
    query.calendar &&
    (relevant.some(item => item.doc.value !== first.doc.value) ||
      new Set(relevant.map(item => item.candidate.memory.id)).size !== 1)
  )
    return output('clarify', 'ambiguous');
  const conflict = relevant
    .slice(1)
    .find(item => first.score - item.score < 3 && isConflict(first.doc.times, item.doc.times));
  if (conflict) {
    const times = [...new Set([...first.doc.times, ...conflict.doc.times])];
    const paired = times.length === 2 && first.doc.times.length === 1 && conflict.doc.times.length === 1;
    return output('clarify', 'ambiguous', [], paired ? times : [], paired ? [first.candidate, conflict.candidate] : []);
  }
  const canQuote =
    (relevant.length === 1 || !!query.calendar) &&
    first.method !== 'embedding' &&
    (query.calendar
      ? mayQuoteCalendar(query.value, needed, explicitReferences(query.value))
      : mayQuoteRecord(query.value, needed));
  return matchedRecord(first.candidate, first.method, canQuote, first.excerpt);
}

function recallDocs(statements, {habit, calendar, references, similarity}) {
  return statements.flatMap(candidate => {
    const body = habit ? habitEvidence(candidate).join('\n') : candidate.memory.content;
    if (!body || (habit && !references.every(reference => reference.test(body)))) return [];
    const lines = calendar ? recallCalendarEvidence(body, calendar) : [body];
    return lines.map(line => ({
      candidate,
      doc: features(line),
      semantic: similarity?.(candidate.memory),
      excerpt: calendar ? line : undefined,
    }));
  });
}

export function hybridRecall(records, rawQuery, {similarity = null, continued = null} = {}) {
  if (continued && isMemoryStatement(continued))
    return output('matched', 'matched', [{candidate: continued, method: 'time'}]);
  const value = normalize(rawQuery);
  if (shortTime.test(value)) return output('clarify', 'no-match');
  if (!isRecallQuestion(value)) return correctionContext(records, value);
  const [calendar, additionalDate] = isCalendarRecallRequest(value) ? recallCalendarDates(value) : [];
  if (additionalDate) return output('clarify', 'ambiguous');
  const habit = !calendar && !asksForPriorRecord(value) && personalHabitQuestion(value);
  const q = {...(habit ? habitFeatures(habit) : features(value)), calendar};
  const explicit = /记得|先前|之前|上次|上回|以前|说过|当时|说好|来着|约定/u.test(q.value);
  const statements = records.filter(isMemoryStatement);
  const needed = requestedDetails(q);
  const references = explicitReferences(q.value);
  if (references.length && !habit) return referenceAnswer(statements, q, references, needed);
  const docs = recallDocs(statements, {habit, calendar, references, similarity});
  const leaders = docs
    .filter(row => Number.isFinite(row.semantic))
    .sort((a, b) => b.semantic - a.semantic)
    .slice(0, 2);
  const idf = new Map(
    q.tokens.map(word => [
      word,
      Math.min(2.8, 1 + Math.log1p(docs.length / (1 + docs.filter(d => d.doc.value.includes(word)).length))),
    ])
  );
  const probable = [];
  for (const {candidate, doc, semantic, excerpt} of docs) {
    if (!sharesRequiredTopic(q.concepts, doc.concepts)) continue;
    if (
      (q.concepts.includes('dog') && doc.concepts.includes('cat') && !doc.concepts.includes('dog')) ||
      (q.concepts.includes('cat') && doc.concepts.includes('dog') && !doc.concepts.includes('cat'))
    )
      continue;
    const common = q.concepts.filter(name => doc.concepts.includes(name));
    const focal = common.filter(name => !genericConcepts.has(name));
    const literal = q.tokens.filter(word => doc.value.includes(word));
    const strength = literal.reduce((sum, word) => sum + (idf.get(word) || 0), 0);
    const topical = focal.length > 0 || hasDistinctiveText(literal);
    const runnerUp = leaders.find(row => row.candidate !== candidate)?.semantic ?? 0;
    const dense = Number.isFinite(semantic) && semantic >= 0.53 && (literal.length > 0 || focal.length > 0);
    const denseOnly = explicit && Number.isFinite(semantic) && semantic >= 0.62 && semantic - runnerUp >= 0.1;
    if (!topical && !dense && !denseOnly) continue;
    const score =
      3.25 * focal.length +
      common.length * 0.65 +
      Math.min(6, strength) +
      (dense || denseOnly ? 1.5 + 3 * Math.max(0, semantic - 0.53) : 0);
    const method =
      literal.length >= 2 || literal.some(word => Array.from(word).length >= 3)
        ? 'text'
        : focal.length
          ? 'concept'
          : 'embedding';
    probable.push({candidate, method, score, doc, excerpt});
  }
  probable.sort(
    (a, b) =>
      b.score - a.score ||
      b.candidate.memory.recordedAt - a.candidate.memory.recordedAt ||
      a.candidate.memory.id.localeCompare(b.candidate.memory.id)
  );
  return bestTopicalAnswer(probable, q, needed);
}
