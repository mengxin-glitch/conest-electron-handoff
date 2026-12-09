import {prepareRead} from './read-statement.mjs';
import {contentHash, memoryLabel} from './memory-policy.mjs';
import {rankMemories} from './memory-recall.mjs';
import {
  asksForPriorRecord,
  isCalendarRecallRequest,
  isRecallQuestion,
  needsHabitClarification,
  personalHabitHistoryReply,
  personalHabitMemoryReply,
} from './recall-hybrid.mjs';

const MODE = 'desktop.integration.recall.mode.v1';
const BASIS = 'desktop.integration.recall.basis.v1:';
const methods = new Set(['text', 'concept', 'embedding', 'background', 'time', 'home']);
const modes = new Set(['classic', 'hybrid']);
const decisions = new Set(['matched', 'clarify', 'background']);
const reasons = new Set(['matched', 'no-match', 'unknown-detail', 'ambiguous', 'recent', 'scoped-history']);
const validId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
const unavailable = () => new Error('这条回复的记忆依据暂不可核对。');
const same = (a, b) => !!a && !!b && a.version === b.version && a.fingerprint === b.fingerprint;

export function clarificationText({reason, options}) {
  if (reason === 'ambiguous' && options?.length === 2) return `你是问${options[0]}还是${options[1]}的约定？`;
  if (reason === 'ambiguous') return '我找到几条不一样的原话。你记得是哪一次吗？';
  if (reason === 'unknown-detail') return '相关原话里没有能核对的细节。你还记得别的线索吗？';
  return '我没找到能核对的原话。你还记得时间或其他线索吗？';
}

function validLocalBasis(saved) {
  const clarification = saved.decision === 'clarify' && saved.items.length === 0;
  const matched = saved.decision === 'matched' && saved.reason === 'matched' && saved.items.length > 0;
  if (saved.homeActivity === true) {
    if (saved.homeHabit === true) {
      const home = saved.items.filter(item => item.method === 'home').length;
      const habit = saved.items.filter(item => item.method === 'text').length;
      return (
        saved.mode === 'hybrid' &&
        (clarification ||
          (matched && home + habit === saved.items.length && habit <= 1 && (saved.homePeriod === 'today' || home <= 1)))
      );
    }
    const compatibleCount = saved.homePeriod === 'today' || saved.items.length === 1;
    return clarification || (matched && compatibleCount && saved.items.every(item => item.method === 'home'));
  }
  const quote = matched && saved.items.length === 1 && ['text', 'concept'].includes(saved.items[0].method);
  return saved.mode === 'hybrid' && (clarification || quote);
}

function savedBasis(linked) {
  const saved = JSON.parse(linked.value);
  if (
    saved.format !== 1 ||
    saved.contextId !== linked.context_id ||
    !modes.has(saved.mode) ||
    !['concept', 'embedding'].includes(saved.engine) ||
    !decisions.has(saved.decision) ||
    !reasons.has(saved.reason) ||
    !Array.isArray(saved.items) ||
    saved.items.length > 12 ||
    saved.items.some(row => !row || !validId(row.id) || !methods.has(row.method)) ||
    new Set(saved.items.map(row => row.id)).size !== saved.items.length
  )
    throw unavailable();
  if (linked.model_state === 'not_requested' && !validLocalBasis(saved)) throw unavailable();
  return saved;
}

function followsHomeActivity(db, scope, inputId) {
  return prepareRead(
    db,
    `SELECT CASE WHEN json_extract(s.value,'$.homePeriod')='today' THEN 'today' ELSE 'visit' END AS period FROM (
      SELECT id,speaker FROM messages WHERE role_id=? AND room=? AND id<>?
      ORDER BY created DESC,rowid DESC LIMIT 1
    ) AS previous JOIN settings s ON s.key=?||previous.id
    WHERE previous.speaker='assistant' AND json_valid(s.value) AND json_extract(s.value,'$.homeActivity')=1`
  ).get(scope.roleId, scope.conversation.room, inputId, BASIS)?.period;
}

/** A private, opt-in projection. The source of truth stays in context_sources and memory_versions. */
export class RecallLab {
  constructor(store, embedder = null) {
    this.store = store;
    this.db = store.db;
    this.memory = store.memory;
    this.embedder = embedder;
  }

  assertLab() {
    if (this.store.recoveryStatus()?.isolated) throw unavailable();
  }

  mode(next) {
    this.assertLab();
    if (next !== undefined) {
      if (!modes.has(next)) throw Error('请选择原版召回或混合召回。');
      this.store.setSetting(MODE, next);
    }
    return {
      mode: this.store.setting(MODE) === 'classic' ? 'classic' : 'hybrid',
      engine: this.embedder?.available ? 'embedding' : 'concept',
    };
  }

  async options(roleId, room, inputId, signal) {
    const {mode} = this.mode();
    const canEmbed = mode === 'hybrid' && this.embedder?.available;
    if (room !== 'desktop' || !inputId || (!this.homeActivity && !canEmbed)) return {mode};
    const batch = this.memory.withdrawalRead(() => {
      const scope = this.memory.scope(roleId, room);
      if (
        !scope.verifiedAudience ||
        scope.sceneState !== 'active' ||
        scope.scene.kind !== 'private' ||
        scope.conversation.channel !== 'desktop'
      )
        return null;
      const input = prepareRead(
        this.db,
        "SELECT id FROM content_sources WHERE kind='message' AND ref_id=? AND role_id=? AND conversation_id=?"
      ).get(inputId, roleId, scope.conversation.id);
      if (!input) return null;
      const query = this.memory._source(input.id, scope, new Map()).body;
      const activity = this.homeActivity?.(scope, query, () => followsHomeActivity(this.db, scope, inputId));
      if (activity) return {activity};
      if (!canEmbed || !isRecallQuestion(query)) return null;
      const notebook = prepareRead(this.db, 'SELECT 1 FROM settings WHERE key=?');
      const rows = [];
      const trail = new Set();
      for (const known of this.memory.listMemories(roleId, room)) {
        if (
          known.claim?.kind !== 'observation' ||
          known.claim.verification !== 'observed_statement' ||
          known.claim.operation ||
          known.claim.reading ||
          notebook.get('family.note.' + known.id)
        )
          continue;
        try {
          const row = this.memory._memory(known.id, scope, new Map(), trail);
          if (!row.webDerived)
            rows.push({memory: {id: known.id, version: row.id, content: row.content, recordedAt: row.created}});
        } catch {
          /* A withdrawn or unverifiable source is omitted. */
        }
      }
      return {
        query,
        rows: rankMemories(rows, query)
          .slice(0, 64)
          .map(({memory}) => memory),
      };
    });
    if (batch?.activity) return {mode, homeActivity: batch.activity};
    if (!batch?.rows.length) return {mode};
    signal?.throwIfAborted();
    let scores;
    try {
      scores = await this.embedder.score(batch.query, batch.rows);
    } catch {
      return {mode};
    }
    if (!(scores instanceof Map) || !scores.size) return {mode};
    const checked = new Map(batch.rows.map(row => [row.id, row]));
    return {
      mode,
      similarity: (query, candidate) => {
        const row = checked.get(candidate.id);
        if (query === batch.query && row?.version === candidate.versionId && row.content === candidate.content)
          return scores.get(candidate.id);
      },
    };
  }

  localReply({recall, memories, history}, query) {
    if (recall?.homeContext) return null;
    if (recall?.homeAnswer) return recall.homeAnswer;
    const cue = recall?.lab;
    if (cue?.mode !== 'hybrid') return null;
    if (cue.canQuote && memories.length && cue.excerpt) return `我查到这条记录「${cue.excerpt}」`;
    if (cue.canQuote && memories.length === 1) return `我查到这条记录「${memories[0].content}」`;
    if (cue.decision === 'matched') {
      const rememberedHabit = personalHabitMemoryReply(query, memories);
      if (rememberedHabit) return rememberedHabit;
    }
    const recentHabit = personalHabitHistoryReply(query, history);
    if (recentHabit) return recentHabit;
    if (
      cue.decision === 'clarify' &&
      ['no-match', 'unknown-detail'].includes(cue.reason) &&
      needsHabitClarification(query, history)
    ) {
      return cue.reason === 'unknown-detail'
        ? '我没找到能核对你问的习惯细节。你愿意补充一下吗？'
        : '我没找到能核对的习惯记录。你愿意说说吗？';
    }
    if (
      cue.decision === 'clarify' &&
      (cue.reason === 'ambiguous' || asksForPriorRecord(query) || isCalendarRecallRequest(query))
    ) {
      return clarificationText(cue);
    }
    return null;
  }

  ids(roleId, room, messages) {
    this.assertLab();
    if (room !== 'desktop') return [];
    const replies = messages
      .filter(message => message.speaker === 'assistant' && validId(message.id))
      .map(message => message.id);
    if (!replies.length) return [];
    return prepareRead(
      this.db,
      `SELECT m.id FROM json_each(?) ids JOIN messages m ON m.id=ids.value
      JOIN settings s ON s.key=?||m.id WHERE m.role_id=? AND m.room=? AND m.speaker='assistant'`
    )
      .all(JSON.stringify(replies), BASIS, roleId, room)
      .map(row => row.id);
  }

  record({roleId, room, messageId, context}) {
    if (!context.recall?.lab) return;
    this.assertLab();
    if (room !== 'desktop' || !validId(messageId) || !this.db.isTransaction) throw unavailable();
    const linked = prepareRead(
      this.db,
      'SELECT 1 FROM message_derivations WHERE message_id=? AND role_id=? AND context_id=?'
    ).get(messageId, roleId, context.id);
    if (!linked) throw unavailable();
    const {mode, engine, decision, reason, homeActivity, homePeriod, homeHabit} = context.recall.lab;
    const items = context.memories.map(m => ({id: m.id, method: m.recallMethod}));
    if (items.length > 12 || items.some(m => !validId(m.id) || !methods.has(m.method))) throw unavailable();
    this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(
      BASIS + messageId,
      JSON.stringify({
        format: 1,
        contextId: context.id,
        mode,
        engine,
        decision,
        reason,
        items,
        ...(homeActivity ? {homeActivity: true} : {}),
        ...(homePeriod ? {homePeriod} : {}),
        ...(homeHabit ? {homeHabit: true} : {}),
      })
    );
  }

  load({roleId, room, messageId}) {
    this.assertLab();
    if (room !== 'desktop' || !validId(roleId) || !validId(messageId)) throw unavailable();
    const linked = prepareRead(
      this.db,
      `SELECT c.id AS conversation_id,c.scene_id,c.channel,c.audience_json,c.route_json,t.model_state,
        x.id AS context_id,x.scene_version,x.dependencies_hash,
        x.audience_json AS historical_audience,x.route_json AS historical_route,s.value
      FROM messages m JOIN conversations c ON c.role_id=m.role_id AND c.room=m.room
      JOIN message_derivations d ON d.message_id=m.id AND d.role_id=m.role_id
      JOIN scoped_contexts x ON x.id=d.context_id AND x.conversation_id=c.id AND x.role_id=m.role_id AND x.scene_id=c.scene_id
      JOIN task_messages o ON o.message_id=m.id AND o.phase='output'
      JOIN runtime_tasks t ON t.id=o.task_id AND t.state='completed' AND t.model_state IN ('completed','not_requested') AND t.context_id=x.id
        AND t.role_id=m.role_id AND t.conversation_id=c.id AND t.source='desktop'
      JOIN settings s ON s.key=?||m.id
      WHERE m.id=? AND m.role_id=? AND m.room=? AND m.speaker='assistant' AND c.channel='desktop'`
    ).get(BASIS, messageId, roleId, room);
    if (!linked) throw unavailable();
    const saved = savedBasis(linked);
    const scope = this.memory.scope(roleId, room);
    const verified =
      scope.verifiedAudience &&
      scope.sceneState === 'active' &&
      scope.scene.kind === 'private' &&
      scope.conversation.id === linked.conversation_id &&
      scope.scene.version === linked.scene_version &&
      linked.audience_json === linked.historical_audience &&
      linked.route_json === linked.historical_route &&
      scope.audience.every(member => scope.activeMembers.includes(member));
    const rows = prepareRead(
      this.db,
      'SELECT source_key,version,fingerprint FROM context_sources WHERE context_id=?'
    ).all(linked.context_id);
    if (
      !rows.length ||
      rows.length > 256 ||
      contentHash(JSON.stringify(rows.sort((a, b) => a.source_key.localeCompare(b.source_key)))) !==
        linked.dependencies_hash
    )
      throw unavailable();
    return {saved, scope, verified, proofs: new Map(rows.map(row => [row.source_key, row]))};
  }

  versionRow(item, evidence) {
    const {scope, proofs} = evidence;
    const binding = proofs.get('M:' + item.id);
    if (!binding) throw unavailable();
    const row = prepareRead(
      this.db,
      `SELECT m.status AS memory_status,h.version_id AS head_id,v.id AS version_id,v.number,v.source_ids_json
      FROM memories m JOIN memory_versions v ON v.memory_id=m.id AND v.id=?
      JOIN memory_heads h ON h.memory_id=m.id WHERE m.id=? AND m.role_id=? AND m.room=? AND v.scene_id=?`
    ).get(binding.version, item.id, scope.roleId, scope.conversation.room, scope.sceneId);
    if (!row) throw unavailable();
    return row;
  }

  resolve(item, evidence, row = this.versionRow(item, evidence)) {
    const {scope, verified, proofs} = evidence;
    const result = {label: '记忆条目', version: row.number, method: item.method, state: 'unavailable', sources: []};
    if (!verified) return result;
    if (row.memory_status === 'retracted') return {...result, state: 'withdrawn'};
    if (row.head_id !== row.version_id) return {...result, state: 'superseded'};
    const refs = JSON.parse(row.source_ids_json);
    if (!Array.isArray(refs) || !refs.length || refs.length > 128) return result;
    try {
      this.store.withdrawals?.assertUsable('memory_version', row.version_id);
      for (const ref of refs) {
        if (!validId(ref?.id) || !Number.isSafeInteger(ref.version) || !proofs.has('S:' + ref.id)) return result;
        const source = prepareRead(
          this.db,
          'SELECT status,version FROM content_sources WHERE id=? AND role_id=? AND conversation_id=?'
        ).get(ref.id, scope.roleId, scope.conversation.id);
        if (source?.status === 'retracted') return {...result, state: 'withdrawn'};
        if (!source || source.version !== ref.version) return result;
        this.store.withdrawals?.assertUsable('source', ref.id);
      }
      const checked = new Map();
      const memory = this.memory._memory(item.id, scope, checked);
      if (memory.id !== row.version_id || [...checked].some(([key, proof]) => !same(proofs.get(key), proof)))
        return result;
      return {
        ...result,
        label: memoryLabel(memory.claim),
        state: 'current',
        content: memory.content,
        sources: refs.map(ref => ({id: ref.id, version: ref.version})),
      };
    } catch (error) {
      return error?.code === 'CONTENT_WITHDRAWN' ? {...result, state: 'withdrawn'} : result;
    }
  }

  basis(args) {
    return this.memory.withdrawalRead(() => {
      const evidence = this.load(args);
      const {mode, engine, decision, reason, items} = evidence.saved;
      return {mode, engine, decision, reason, items: items.map(item => this.resolve(item, evidence))};
    });
  }

  source(args) {
    if (!validId(args.sourceId)) throw unavailable();
    return this.memory.withdrawalRead(() => {
      const evidence = this.load(args);
      let inactive;
      for (const item of evidence.saved.items) {
        const version = this.versionRow(item, evidence);
        const refs = JSON.parse(version.source_ids_json);
        const bound =
          Array.isArray(refs) && refs.find(ref => ref?.id === args.sourceId && Number.isSafeInteger(ref.version));
        if (!bound || evidence.proofs.get('S:' + bound.id)?.version !== String(bound.version)) continue;
        const row = this.resolve(item, evidence, version);
        if (row.state !== 'current') {
          inactive ??= {state: row.state, version: bound.version};
          continue;
        }
        const source = this.memory.inspectSourceForOwner(args.roleId, args.room, bound.id);
        if (source.version === bound.version && source.status === 'active')
          return {state: 'current', version: source.version, kind: source.kind, body: source.body};
      }
      if (inactive) return inactive;
      throw unavailable();
    });
  }

  close() {
    return this.embedder?.close();
  }
}
