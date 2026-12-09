import {randomUUID} from 'node:crypto';
import {isPrivateCandidate} from './offline-environment.mjs';
import {createHomeAway} from './home-away.mjs';
import {contentHash} from './memory-policy.mjs';
import {prepareRead} from './read-statement.mjs';
import {transaction} from './role-models.mjs';
import {storyReceipt, storyTurnDigest} from './story-evidence.mjs';

const OWNER = 'human:local-owner';
const ROOM = 'desktop';
const POLICY = 'life.memory.policy.v1:';
const ITEMS = 'life.memory.item.v1:';
const MODES = new Set(['off', 'review', 'limited']);
const KINDS = new Set(['role-choice', 'story-choice', 'reading']);
const HOUR = 3_600_000;
const HOME_KEY = 'home.away.v1';
const TURN_COOLDOWN = 6 * HOUR;
const READ_COOLDOWN = 20 * HOUR;
const MAX_AGE = 48 * HOUR;
const PAGE_SIZE = 36;
const MAX_PENDING = 4;
const BOOK = '窗边小事';
const BOOK_PAGES = 120;
const MAX_ROW = 4096;
const roleKey = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/u.test(value);
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/u.test(value);
const seal = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const time = value => count(value) && value <= Date.UTC(9999, 11, 31);
const digest = value => contentHash(JSON.stringify(value));
const json = value => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
const localError = (code, message) => Object.assign(new Error(message), {code});
const badArguments = () => localError('LIFE_MEMORY_ARGUMENTS', '请核对选择的伙伴和记忆操作。');
const unavailable = () => localError('LIFE_MEMORY_UNAVAILABLE', '原私聊、资料状态或运行范围已变化。');
const invalid = () => localError('LIFE_MEMORY_EVIDENCE', '这条记忆的原话、出处或版本已变化，请重新打开核对。');
const prefix = roleId => ITEMS + roleId + ':';
const keyFor = (roleId, itemId) => prefix(roleId) + itemId;
const pair = roleId => [OWNER, 'role:' + roleId].sort();
const arrayEquals = (a, b) => Array.isArray(a) && a.length === b.length && a.every((value, i) => value === b[i]);

function argsAre(args, fields) {
  return (
    args &&
    [Object.prototype, null].includes(Object.getPrototypeOf(args)) &&
    Reflect.ownKeys(args).length === fields.length &&
    fields.every(field => Object.hasOwn(Object.getOwnPropertyDescriptor(args, field) ?? {}, 'value'))
  );
}

function ordinaryChoice(body) {
  if (typeof body !== 'string' || body.length > 96 || !body.isWellFormed()) return false;
  // Exact self-directed statements about the role's own small activities.
  // A question, a quote, or a claim about someone else is outside this rule.
  return /^我(?:想|愿意|打算|更愿意)(?:今天|明天|下次|有空时|待会儿)?(?:先|再|接着|继续)?(?:写(?:这个故事|这篇故事|这篇稿子|这封信)|(?:把)?(?:这本书|这本小书)读完|读(?:这本书|这本小书|一会儿书)|休息(?:一会儿|一下)?|暂缓阅读|把(?:这封信|这篇稿子)先放一放)[。！.!]?$/u.test(
    body
  );
}

const storyChoiceText = '角色本轮选择：继续';
const readingText = after => `《${BOOK}》的书签留在第 ${after} 页。`;

function evidenceForReading(visit) {
  const ended = Date.parse(visit?.endedAt ?? '');
  const started = Date.parse(visit?.startedAt ?? '');
  if (
    !id(visit?.id) ||
    !roleKey(visit.roleId) ||
    !time(started) ||
    !time(ended) ||
    ended < started ||
    !Array.isArray(visit.events) ||
    visit.events.length > 42 ||
    visit.bookmark?.title !== BOOK
  )
    return null;
  const event = visit.events.findLast(row => row?.choice?.action === 'read');
  const choice = event?.choice;
  const at = Date.parse(event?.at ?? '');
  const filledAt = Date.parse(event?.filledAt ?? '');
  if (
    !choice ||
    !time(at) ||
    !time(filledAt) ||
    at <= started ||
    filledAt < at ||
    filledAt > ended ||
    !count(choice.pageBefore) ||
    !count(choice.pageAfter) ||
    choice.pageAfter <= choice.pageBefore ||
    choice.pageAfter - choice.pageBefore > 4 ||
    choice.pageAfter > BOOK_PAGES ||
    choice.pageAfter !== visit.bookmark.page ||
    typeof event.slot !== 'string' ||
    !/^\d{4}-\d\d-\d\dT14:30$/u.test(event.slot) ||
    event.id !== `${visit.id}:${event.slot}` ||
    !['live', 'catchup'].includes(event.source)
  )
    return null;
  const proof = {
    visitId: visit.id,
    at,
    filledAt,
    ended,
    slot: event.slot,
    before: choice.pageBefore,
    after: choice.pageAfter,
    origin: event.source,
  };
  return {...proof, hash: digest([visit.roleId, started, proof])};
}

export function createLifeMemory(studio) {
  const store = studio.db;
  const {db, memory, runtime} = store;
  let awayReader;

  function unavailableProfile() {
    return (
      studio.closed ||
      !!store.recoveryStatus()?.isolated ||
      !!(store.setting('offline.profile', null) && !isPrivateCandidate(store))
    );
  }

  function privateScope(roleId) {
    if (!roleKey(roleId)) return null;
    const row = prepareRead(
      db,
      `SELECT c.id FROM conversations c JOIN roles r ON r.id=c.role_id
      JOIN scenes s ON s.id=c.scene_id WHERE r.id=? AND c.room='desktop' AND c.channel='desktop'
        AND c.audience_verified=1 AND s.kind='private' AND s.world_id IS NULL AND s.state='active'`
    ).get(roleId);
    if (!row) return null;
    // scope() only follows this already-existing, validated conversation.
    const scope = memory.scope(roleId, ROOM);
    const expected = pair(roleId);
    if (
      scope.conversation.id !== row.id ||
      !scope.verifiedAudience ||
      !arrayEquals(json(scope.conversation.audience_json), expected) ||
      !arrayEquals([...scope.activeMembers].sort(), expected) ||
      scope.route.kind !== ROOM ||
      scope.route.room !== ROOM ||
      scope.route.owner !== OWNER ||
      Object.keys(scope.route).length !== 3 ||
      !count(scope.scene.version) ||
      scope.scene.version === 0
    )
      return null;
    const binding = digest([roleId, row.id, scope.sceneId, scope.scene.version, expected, scope.route]);
    return {...scope, binding};
  }

  function assertWritable(scope, recordedGate = null) {
    if (!scope || unavailableProfile()) throw unavailable();
    store.assertWritable('整理生活记忆');
    runtime.assertGate(scope.roleId, scope.sceneId, recordedGate);
  }

  function permitted(scope) {
    if (!scope || unavailableProfile() || store.setting('safe.mode', null)?.active) return false;
    return (
      !store.turnOrderStatus().externalBlocked &&
      !store.withdrawals.status({refresh: false}).blocked &&
      !runtime.scopes(scope.roleId, scope.sceneId).some(({type, id}) => runtime.control(type, id).paused)
    );
  }

  function policy(roleId) {
    const row = prepareRead(
      db,
      'SELECT CASE WHEN length(value)<=? THEN value END AS value FROM settings WHERE key=?'
    ).get(MAX_ROW, POLICY + roleId);
    if (!row) return null;
    const p = json(row.value);
    if (
      p?.format !== 1 ||
      p.roleId !== roleId ||
      !seal(p.binding) ||
      !id(p.generation) ||
      !MODES.has(p.mode) ||
      !time(p.since) ||
      !count(p.sequence) ||
      !time(p.lastProposal) ||
      !time(p.lastReading)
    )
      throw invalid();
    return p;
  }

  function writePolicy(p) {
    store.setSetting(POLICY + p.roleId, p);
  }

  function readItem(roleId, key, raw) {
    const item = json(raw);
    if (
      item?.format !== 1 ||
      item.roleId !== roleId ||
      !seal(item.id) ||
      key !== keyFor(roleId, item.id) ||
      !seal(item.binding) ||
      !id(item.conversationId) ||
      !time(item.at) ||
      !KINDS.has(item.kind)
    )
      throw invalid();
    if (item.kind === 'reading') {
      if (
        !seal(item.reading?.hash) ||
        !id(item.reading.visitId) ||
        item.id !== digest([ITEMS, roleId, item.conversationId, 'reading', item.reading.visitId])
      )
        throw invalid();
    } else if (
      !id(item.taskId) ||
      !seal(item.proof) ||
      !seal(item.textHash) ||
      item.id !== digest([ITEMS, roleId, item.conversationId, 'turn', item.taskId])
    )
      throw invalid();
    if (item.decision !== null) {
      const d = item.decision;
      if (
        d?.actor !== OWNER ||
        !seal(d.seal) ||
        !time(d.at) ||
        d.at < item.at ||
        (item.kind === 'reading' ? d.type !== 'forget' : !['accept', 'skip'].includes(d.type)) ||
        (d.type === 'accept' && (!id(d.memoryId) || !id(d.memoryVersionId)))
      )
        throw invalid();
    }
    return item;
  }

  function findItem(roleId, itemId) {
    const row = prepareRead(
      db,
      'SELECT key, CASE WHEN length(value)<=? THEN value END AS value FROM settings WHERE key=?'
    ).get(MAX_ROW, keyFor(roleId, itemId));
    if (!row) throw invalid();
    return readItem(roleId, row.key, row.value);
  }

  function itemRows(roleId, onlyAcceptedStory = false) {
    const lower = prefix(roleId);
    const eligible = `key>=? AND key<? AND length(value)<=${MAX_ROW} AND json_valid(value)`;
    if (onlyAcceptedStory) {
      return prepareRead(
        db,
        `SELECT key,value FROM settings WHERE ${eligible}
        AND json_extract(value,'$.kind')='story-choice' AND json_extract(value,'$.decision.type')='accept'
        ORDER BY json_extract(value,'$.decision.at') DESC, json_extract(value,'$.sequence') DESC, key DESC`
      ).all(lower, lower + '\uffff');
    }
    return prepareRead(
      db,
      `SELECT key,value FROM settings WHERE ${eligible}
      ORDER BY CASE WHEN json_extract(value,'$.kind')<>'reading' AND json_type(value,'$.decision')='null'
        THEN 0 ELSE 1 END, json_extract(value,'$.at') DESC, key DESC LIMIT ?`
    ).all(lower, lower + '\uffff', PAGE_SIZE);
  }

  function pendingRows(scope) {
    const lower = prefix(scope.roleId);
    return prepareRead(
      db,
      `SELECT key,value FROM settings WHERE key>=? AND key<?
      AND CASE WHEN length(value)<=${MAX_ROW} AND json_valid(value) THEN
        json_extract(value,'$.binding')=? AND json_extract(value,'$.kind') IN ('role-choice','story-choice')
        AND json_type(value,'$.decision')='null' END`
    ).iterate(lower, lower + '\uffff', scope.binding);
  }

  function recentQuote(scope, textHash, after) {
    const lower = prefix(scope.roleId);
    return !!prepareRead(
      db,
      `SELECT 1 FROM settings WHERE key>=? AND key<?
      AND CASE WHEN length(value)<=${MAX_ROW} AND json_valid(value) THEN
        json_extract(value,'$.binding')=? AND json_extract(value,'$.kind')='role-choice'
        AND json_extract(value,'$.textHash')=? AND json_extract(value,'$.at')>? END LIMIT 1`
    ).get(lower, lower + '\uffff', scope.binding, textHash, after);
  }

  function checkedSource(scope, binding, speaker, transport) {
    const row = prepareRead(
      db,
      `SELECT id,version,body_hash,status,metadata_json FROM content_sources
      WHERE id=? AND kind='message' AND ref_id=? AND role_id=? AND conversation_id=? AND audience_json=?`
    ).get(binding.sourceId, binding.messageId, scope.roleId, scope.conversation.id, scope.conversation.audience_json);
    const meta = json(row?.metadata_json);
    if (
      !row ||
      row.status !== 'active' ||
      row.version !== binding.version ||
      row.body_hash !== binding.hash ||
      meta?.transport !== transport ||
      meta.messageSpeaker !== speaker ||
      meta.sceneVersion !== scope.scene.version
    )
      throw invalid();
    const original = memory.readSourceForContext(scope.roleId, ROOM, row.id);
    if (
      original.kind !== 'message' ||
      contentHash(original.body) !== row.body_hash ||
      original.speaker !== (speaker === 'user' ? OWNER : 'role:' + scope.roleId)
    )
      throw invalid();
    return original.body;
  }

  function committedTurn(taskId, scope) {
    const task = prepareRead(
      db,
      `SELECT t.*,o.sequence FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id AND o.kind='task'
      WHERE t.id=? AND t.role_id=? AND t.conversation_id=? AND t.scene_id=? AND t.room='desktop'
        AND t.source='desktop' AND t.state='completed' AND t.model_state='completed' AND t.send_state='not_requested'
        AND t.parent_id IS NULL AND t.event_id IS NULL`
    ).get(taskId, scope.roleId, scope.conversation.id, scope.sceneId);
    const input = json(task?.input_json);
    if (
      !task ||
      !count(task.sequence) ||
      !task.context_id ||
      task.route_json !== scope.conversation.route_json ||
      !input ||
      input.messageId !== task.input_id ||
      !Array.isArray(input.images) ||
      input.images.length ||
      (Object.hasOwn(input, 'action') && input.action !== 'story_turn')
    )
      return null;
    const attempts = prepareRead(
      db,
      `SELECT a.id,a.ended,r.id AS requestId FROM task_attempts a
      JOIN model_requests r ON r.id=a.request_id AND r.status='completed' AND r.role_id=? AND r.config_id=?
      JOIN request_contexts rc ON rc.request_id=r.id AND rc.context_id=a.context_id
      WHERE a.task_id=? AND a.context_id=? AND a.kind='model' AND a.state='succeeded' LIMIT 2`
    ).all(scope.roleId, task.config_id, task.id, task.context_id);
    if (attempts.length !== 1 || !time(attempts[0].ended)) return null;
    return {task, input, attempt: attempts[0]};
  }

  function ordinaryBindings({task, input}, scope) {
    const rows = prepareRead(
      db,
      `SELECT m.id AS messageId,s.id AS sourceId,s.version,s.body_hash AS hash,
      m.speaker,tm.phase,d.context_id FROM task_messages tm JOIN messages m ON m.id=tm.message_id
      JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id AND s.role_id=m.role_id AND s.conversation_id=?
      LEFT JOIN message_derivations d ON d.message_id=m.id AND d.role_id=m.role_id
      WHERE tm.task_id=? AND m.role_id=? AND m.room='desktop' AND m.source='desktop' LIMIT 3`
    ).all(scope.conversation.id, task.id, scope.roleId);
    const original = rows.find(
      row => row.phase === 'input' && row.speaker === 'user' && row.messageId === task.input_id
    );
    const reply = rows.find(
      row => row.phase === 'output' && row.speaker === 'assistant' && row.context_id === task.context_id
    );
    if (
      rows.length !== 2 ||
      !original ||
      !reply ||
      original.sourceId !== input.sourceProof?.id ||
      original.version !== input.sourceProof.version ||
      original.hash !== input.sourceProof.hash
    )
      throw invalid();
    if (checkedSource(scope, original, 'user', ROOM) !== input.text) throw invalid();
    const text = checkedSource(scope, reply, 'assistant', ROOM);
    if (!ordinaryChoice(text)) return null;
    return {
      kind: 'role-choice',
      text,
      reply,
      proof: digest([task.id, task.context_id, task.input_json, original, reply]),
      reason: '本机规则从这轮已保存的原话识别到伙伴明确表达了自己的意愿。',
    };
  }

  function turnEvidence(committed, scope) {
    if (committed.input.action !== 'story_turn') return ordinaryBindings(committed, scope);
    const {event, work} = storyReceipt(db, committed.task.id);
    if (
      event.fields.decision !== 'continue' ||
      !event.draft ||
      !count(event.draft.number) ||
      event.draft.number === 0 ||
      event.draft.number > work.draftCount ||
      event.requestId !== committed.attempt.requestId ||
      work.sceneVersion !== scope.scene.version ||
      work.systemHold
    )
      return null;
    if (checkedSource(scope, event.input, 'user', ROOM) !== committed.input.text) throw invalid();
    const body = checkedSource(scope, event.reply, 'assistant', 'story-reply');
    checkedSource(scope, event.draft, 'assistant', 'story-draft');
    if (!body.split('\n').includes(storyChoiceText)) throw invalid();
    return {
      kind: 'story-choice',
      text: storyChoiceText,
      reply: event.reply,
      proof: storyTurnDigest(event),
      storyId: event.storyId,
      draftNumber: event.draft.number,
      reason: `本机规则根据已保存的共创回执提出。伙伴这轮选择继续，第 ${event.draft.number} 稿已实际保存。`,
    };
  }

  function archivedReading(visitId, roleId) {
    // The domain validates and projects its existing archive. This reader only
    // calls read(), with no heartbeat, model adapter, or independent writer.
    const home = studio.family.record();
    if (home?.members.find(member => member.key === 'fish')?.id !== roleId || !id(home.model)) return null;
    awayReader ??= createHomeAway(studio);
    const visit = awayReader.read({visitId});
    const reading = evidenceForReading(visit);
    if (!reading || visit.roleId !== roleId) return null;
    const state = json(
      prepareRead(
        db,
        `SELECT CASE WHEN length(CAST(value AS BLOB))<=49152 THEN value END AS value
      FROM settings WHERE key=?`
      ).get(HOME_KEY)?.value
    );
    const bound = state?.recent?.find(row => row.id === visitId && row.roleId === roleId && row.sceneId === home.model);
    if (!bound || bound.endedAt !== reading.ended) return null;
    return {reading, sceneId: bound.sceneId, gate: bound.gate};
  }

  function resolve(item, scope) {
    if (!scope || scope.binding !== item.binding || scope.conversation.id !== item.conversationId) throw invalid();
    if (item.kind === 'reading') {
      const archive = archivedReading(item.reading.visitId, item.roleId);
      const current = archive?.reading;
      if (!current || archive.sceneId !== item.homeSceneId || current.hash !== item.reading.hash) throw invalid();
      const source = current.origin === 'live' ? '运行时记下' : '回家补记';
      return {
        text: readingText(current.after),
        visitId: current.visitId,
        reason: `由已归档的本机模拟阅读进度生成（${source}），保留为该伙伴的自用短记。`,
      };
    }
    const committed = committedTurn(item.taskId, scope);
    const candidate = committed && turnEvidence(committed, scope);
    if (
      !candidate ||
      candidate.kind !== item.kind ||
      candidate.proof !== item.proof ||
      contentHash(candidate.text) !== item.textHash
    )
      throw invalid();
    if (item.decision?.type === 'accept') {
      const proofs = new Map();
      const current = memory._memory(item.decision.memoryId, scope, proofs);
      if (
        current.id !== item.decision.memoryVersionId ||
        current.content !== candidate.text ||
        current.claim.createdBy !== OWNER ||
        current.claim.kind !== 'observation' ||
        current.claim.verification !== 'observed_statement' ||
        !proofs.has('S:' + candidate.reply.sourceId)
      )
        throw invalid();
    }
    return candidate;
  }

  function reviewSeal(item, p) {
    return digest([item, p?.generation ?? null]);
  }

  function publicItem(item, scope, p, editable) {
    const result = {id: item.id, kind: item.kind, at: item.at, conversationId: item.conversationId};
    if (item.decision?.type === 'forget')
      return {...result, status: 'withdrawn', text: '', reason: '这条自用短记已经停用。'};
    let current;
    try {
      current = memory.withdrawalRead(() => resolve(item, scope));
    } catch {
      return {...result, status: 'withdrawn', text: '', reason: '出处或版本已变化，旧正文已停止使用。'};
    }
    const status =
      item.kind === 'reading'
        ? 'kept'
        : item.decision?.type === 'accept'
          ? 'accepted'
          : item.decision?.type === 'skip'
            ? 'skipped'
            : 'pending';
    return {
      ...result,
      status,
      text: current.text,
      reason: current.reason,
      ...(current.reply ? {sourceId: current.reply.sourceId} : {}),
      ...(item.kind === 'story-choice' ? {storyId: current.storyId, draftNumber: current.draftNumber} : {}),
      ...(current.visitId ? {visitId: current.visitId, adoptedBy: 'system:life-memory'} : {}),
      ...(item.decision?.memoryId ? {memoryId: item.decision.memoryId} : {}),
      ...(editable && (status === 'kept' || (status === 'pending' && p && p.mode !== 'off'))
        ? {reviewHash: reviewSeal(item, p)}
        : {}),
    };
  }

  function view(args) {
    if (!argsAre(args, ['roleId']) || !roleKey(args.roleId)) throw badArguments();
    if (unavailableProfile()) return {mode: 'off', items: []};
    const roleId = args.roleId;
    const scope = privateScope(roleId);
    const stored = policy(roleId);
    const p = stored?.binding === scope?.binding ? stored : null;
    const editable = permitted(scope);
    const items = itemRows(roleId).flatMap(row => {
      try {
        return [publicItem(readItem(roleId, row.key, row.value), scope, p, editable)];
      } catch {
        return [];
      }
    });
    return {mode: p?.mode ?? 'off', items};
  }

  function configure(args) {
    if (!argsAre(args, ['roleId', 'mode']) || !roleKey(args.roleId) || !MODES.has(args.mode)) throw badArguments();
    if (unavailableProfile() || db.isTransaction) throw unavailable();
    transaction(db, () => {
      const scope = privateScope(args.roleId);
      assertWritable(scope);
      const prior = policy(args.roleId);
      if (prior?.binding === scope.binding && prior.mode === args.mode) return;
      const at = runtime.now();
      if (!time(at)) throw unavailable();
      const {sequence} = prepareRead(db, 'SELECT COALESCE(MAX(sequence),0) AS sequence FROM runtime_order').get();
      writePolicy({
        format: 1,
        roleId: args.roleId,
        mode: args.mode,
        binding: scope.binding,
        generation: randomUUID(),
        since: at,
        sequence,
        lastProposal: prior?.lastProposal ?? 0,
        lastReading: prior?.lastReading ?? 0,
      });
    });
    return view({roleId: args.roleId});
  }

  function review(args) {
    if (
      !argsAre(args, ['roleId', 'id', 'decision', 'reviewHash']) ||
      !roleKey(args.roleId) ||
      !seal(args.id) ||
      !['accept', 'skip'].includes(args.decision) ||
      !seal(args.reviewHash)
    )
      throw badArguments();
    if (unavailableProfile() || db.isTransaction) throw unavailable();
    let scope, p;
    const item = transaction(db, () => {
      scope = privateScope(args.roleId);
      assertWritable(scope);
      p = policy(args.roleId);
      if (!p || p.binding !== scope.binding || p.mode === 'off') throw unavailable();
      const item = findItem(args.roleId, args.id);
      if (item.kind === 'reading') throw invalid();
      if (item.decision?.type === args.decision && item.decision.seal === args.reviewHash) return item;
      if (item.decision || reviewSeal(item, p) !== args.reviewHash) throw invalid();
      return memory.withdrawalRead(() => {
        const candidate = resolve(item, scope);
        const at = runtime.now();
        if (!time(at) || at < item.at) throw unavailable();
        const decision = {type: args.decision, actor: OWNER, at, seal: args.reviewHash};
        if (args.decision === 'accept') {
          decision.memoryId = memory.saveMemory({
            roleId: args.roleId,
            room: ROOM,
            sourceId: candidate.reply.messageId,
            kind: 'observation',
            content: candidate.text,
          });
          decision.memoryVersionId = memory._memory(decision.memoryId, scope, new Map()).id;
        }
        const next = {...item, decision};
        store.setSetting(keyFor(item.roleId, item.id), next);
        return next;
      });
    });
    return publicItem(item, scope, p, true);
  }

  function forget(args) {
    if (
      !argsAre(args, ['roleId', 'id', 'reviewHash']) ||
      !roleKey(args.roleId) ||
      !seal(args.id) ||
      !seal(args.reviewHash)
    )
      throw badArguments();
    if (unavailableProfile() || db.isTransaction) throw unavailable();
    const item = transaction(db, () => {
      const scope = privateScope(args.roleId);
      assertWritable(scope);
      const stored = policy(args.roleId);
      const p = stored?.binding === scope.binding ? stored : null;
      const item = findItem(args.roleId, args.id);
      if (item.kind !== 'reading' || item.binding !== scope.binding) throw invalid();
      if (item.decision?.type === 'forget' && item.decision.seal === args.reviewHash) return item;
      if (item.decision || reviewSeal(item, p) !== args.reviewHash) throw invalid();
      const at = runtime.now();
      if (!time(at) || at < item.at) throw unavailable();
      const next = {...item, decision: {type: 'forget', actor: OWNER, at, seal: args.reviewHash}};
      store.setSetting(keyFor(item.roleId, item.id), next);
      return next;
    });
    return publicItem(item, null, null, false);
  }

  function onTurn(taskId) {
    if (!id(taskId) || unavailableProfile() || db.isTransaction) return null;
    const owner = prepareRead(
      db,
      `SELECT role_id FROM runtime_tasks WHERE id=? AND source='desktop' AND room='desktop'
      AND state='completed' AND model_state='completed'`
    ).get(taskId);
    if (!roleKey(owner?.role_id)) return null;
    const selected = policy(owner.role_id);
    if (!selected || selected.mode === 'off') return null;
    return transaction(db, () => {
      const roleId = owner.role_id;
      const scope = privateScope(roleId);
      const p = policy(roleId);
      if (!scope || !p || p.binding !== scope.binding || p.mode === 'off') return null;
      const committed = committedTurn(taskId, scope);
      if (!committed || committed.task.sequence <= p.sequence || committed.attempt.ended < p.since) return null;
      const gate = json(committed.task.gate_json);
      if (!Array.isArray(gate) || gate.length !== 3) return null;
      try {
        assertWritable(scope, gate);
      } catch {
        return null;
      }
      const at = runtime.now();
      if (!time(at) || committed.attempt.ended > at || at < p.since) return null;
      const next = {...p, sequence: committed.task.sequence};
      const withinWindow =
        at - committed.attempt.ended <= MAX_AGE && (!p.lastProposal || at - p.lastProposal >= TURN_COOLDOWN);
      let item;
      if (withinWindow) {
        let pending = 0;
        for (const row of pendingRows(scope)) {
          let old;
          try {
            old = readItem(roleId, row.key, row.value);
          } catch {
            continue;
          }
          if (publicItem(old, scope, p, false).status === 'pending' && ++pending === MAX_PENDING) break;
        }
        if (pending < MAX_PENDING) {
          let candidate;
          try {
            candidate = memory.withdrawalRead(() => turnEvidence(committed, scope));
          } catch (error) {
            if (String(error?.code).startsWith('ERR_SQLITE')) throw error;
          }
          if (candidate) {
            const itemId = digest([ITEMS, roleId, scope.conversation.id, 'turn', taskId]);
            const textHash = contentHash(candidate.text);
            const repeatedText = candidate.kind === 'role-choice' && recentQuote(scope, textHash, at - 24 * HOUR);
            if (!repeatedText && !prepareRead(db, 'SELECT 1 FROM settings WHERE key=?').get(keyFor(roleId, itemId))) {
              item = {
                format: 1,
                id: itemId,
                roleId,
                conversationId: scope.conversation.id,
                binding: scope.binding,
                kind: candidate.kind,
                at,
                taskId,
                sequence: committed.task.sequence,
                textHash,
                proof: candidate.proof,
                decision: null,
              };
              store.setSetting(keyFor(roleId, itemId), item);
              next.lastProposal = at;
            }
          }
        }
      }
      writePolicy(next);
      return item ? publicItem(item, scope, next, true) : null;
    });
  }

  function onReturn(detail) {
    const offered = evidenceForReading(detail);
    if (!offered || unavailableProfile() || db.isTransaction || policy(detail.roleId)?.mode !== 'limited') return null;
    return transaction(db, () => {
      const roleId = detail.roleId;
      const scope = privateScope(roleId);
      const p = policy(roleId);
      if (!scope || !p || p.binding !== scope.binding || p.mode !== 'limited') return null;
      try {
        assertWritable(scope);
      } catch {
        return null;
      }
      const archive = archivedReading(offered.visitId, roleId);
      if (!archive || archive.reading.hash !== offered.hash || !Array.isArray(archive.gate)) return null;
      const familyScene = prepareRead(
        db,
        `SELECT s.version FROM scenes s JOIN group_spaces g ON g.scene_id=s.id
        JOIN scene_members m ON m.scene_id=s.id WHERE s.id=? AND s.kind='family' AND s.state='active'
          AND g.channel='desktop-group' AND m.principal=? AND m.state='active'`
      ).get(archive.sceneId, 'role:' + roleId);
      const controls = runtime.scopes(roleId, archive.sceneId).map(({type, id}) => runtime.control(type, id));
      if (
        !familyScene ||
        controls.some(control => control.paused) ||
        !arrayEquals(archive.gate, [familyScene.version, ...controls.map(control => control.epoch)])
      )
        return null;
      const {reading, sceneId: homeSceneId} = archive;
      const at = runtime.now();
      if (
        !time(at) ||
        reading.ended > at ||
        reading.at < p.since ||
        at - reading.ended > MAX_AGE ||
        (p.lastReading && reading.at - p.lastReading < READ_COOLDOWN)
      )
        return null;
      const itemId = digest([ITEMS, roleId, scope.conversation.id, 'reading', reading.visitId]);
      if (prepareRead(db, 'SELECT 1 FROM settings WHERE key=?').get(keyFor(roleId, itemId))) return null;
      const item = {
        format: 1,
        id: itemId,
        roleId,
        conversationId: scope.conversation.id,
        binding: scope.binding,
        kind: 'reading',
        at: reading.at,
        reading,
        homeSceneId,
        decision: null,
      };
      store.setSetting(keyFor(roleId, itemId), item);
      writePolicy({...p, lastReading: reading.at});
      return publicItem(item, scope, p, true);
    });
  }

  function acceptedStory(roleId) {
    if (!roleKey(roleId) || unavailableProfile()) return null;
    try {
      const scope = privateScope(roleId);
      const p = policy(roleId);
      if (!scope || p?.binding !== scope.binding || p.mode === 'off') return null;
      return memory.withdrawalRead(() => {
        for (const row of itemRows(roleId, true)) {
          try {
            const item = readItem(roleId, row.key, row.value);
            const current = resolve(item, scope);
            const {at, memoryId} = item.decision;
            if (at > runtime.now()) continue;
            return {
              id: item.id,
              roleId,
              conversationId: scope.conversation.id,
              storyId: current.storyId,
              draftNumber: current.draftNumber,
              at,
              sourceId: current.reply.sourceId,
              sourceVersion: current.reply.version,
              memoryId,
            };
          } catch {
            /* Try earlier accepted choices only if their live proofs still match. */
          }
        }
        return null;
      });
    } catch {
      return null;
    }
  }

  return Object.freeze({view, configure, review, forget, onTurn, onReturn, acceptedStory});
}
