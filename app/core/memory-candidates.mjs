import {readProvidedOwnerMemoryDecisions, recordOwnerMemoryDecision} from './owner-memory-decisions.mjs';
import {transaction} from './role-models.mjs';
import {
  candidateAuthority,
  candidateKey,
  candidateHash,
  candidateOrigin,
  candidateRecord,
  candidateReviewHash,
  checkedCandidateAnswer,
  completedCandidate,
  messageBinding,
  PUBLIC_CHOICE_SOURCE,
} from './memory-candidate-evidence.mjs';
import {parseMemoryChat, candidateMessage, candidateFailure} from './memory-candidate-policy.mjs';
import {insertSource} from './memory-schema.mjs';
const error = (code, message) => Object.assign(Error(message), {code});
const actions = {
  view: ['roleId', 'room', 'before'],
  source: ['roleId', 'room', 'id'],
  review: ['roleId', 'room', 'id', 'expectedVersion', 'reviewHash', 'decision'],
};
export function assertCandidateRequest(action, args) {
  const keys = actions[action];
  if (
    !keys ||
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).some(k => !keys.includes(k)) ||
    typeof args.roleId !== 'string' ||
    !args.roleId ||
    (args.room !== undefined && args.room !== 'desktop') ||
    (action === 'source' && (typeof args.id !== 'string' || !args.id))
  )
    throw error('MEMORY_CANDIDATE_ARGUMENTS', '记忆提议请求包含不支持的范围或参数。');
}
function decisionTime(record) {
  const approval = record.approval;
  if (
    approval?.actor !== 'human:local-owner' ||
    approval.decision !== record.status ||
    approval.reviewHash !== record.reviewHash ||
    record.reviewHash !== candidateReviewHash(record)
  )
    return null;
  return Number.isSafeInteger(approval.at) && Number.isFinite(new Date(approval.at).getTime()) ? approval.at : null;
}
export class MemoryCandidates {
  constructor(studio) {
    this.studio = studio;
    this.store = studio.db;
    this.db = this.store.db;
    this.runtime = this.store.runtime;
  }
  save(r) {
    this.store.setSetting(candidateKey(r.id, r.format), r);
    return r;
  }
  scope(roleId, room = 'desktop', running = false) {
    return this.studio.story.scope(roleId, room, running);
  }
  available({roleId, room, source, existingId, images, storyId}) {
    this.scope(roleId, room, true);
    if (source !== 'desktop' || existingId || images.length)
      throw error('MEMORY_CANDIDATE_SCOPE', '这一版请在个人桌面对话中，用一条纯文字来信让她考虑记住。');
    if (storyId !== null && this.studio.story.forChat(roleId, room))
      throw error('MEMORY_CANDIDATE_STORY', '请先暂停当前故事共创，再让她考虑记住这句话；故事原稿会保留。');
  }
  register(task) {
    const scope = this.scope(task.role_id, task.room, true),
      format = JSON.parse(task.input_json).memoryCandidate?.format;
    if (![1, 2].includes(format)) throw error('MEMORY_CANDIDATE_ARGUMENTS', '本轮记忆提议的授权无法核对。');
    return this.save({
      format,
      authority: candidateAuthority(format),
      id: task.id,
      taskId: task.id,
      roleId: task.role_id,
      room: task.room,
      conversationId: task.conversation_id,
      sceneId: task.scene_id,
      sceneVersion: scope.scene.version,
      version: 1,
      status: 'requesting',
      profile: this.studio.story.identity(),
      taskHash: candidateHash(task.input_json),
      configId: task.config_id,
      rootId: task.root_id,
      input: messageBinding(this.db, task.input_id),
      created: this.runtime.now(),
      proposedBy: 'role:' + task.role_id,
    });
  }
  binding(r, b, trail = new Set()) {
    const source = this.store.memory._source(b.sourceId, this.scope(r.roleId, r.room), new Map(), trail);
    if (source.source.version !== b.version || source.source.body_hash !== b.hash)
      throw error('MEMORY_CANDIDATE_CHANGED', '原话或提议来源已经变化，请重新核对。');
    return source;
  }
  current(r, running = false) {
    const scope = this.scope(r.roleId, r.room, running);
    if (
      !this.studio.story.ordinary() ||
      scope.sceneState !== 'active' ||
      !scope.verifiedAudience ||
      scope.conversation.id !== r.conversationId ||
      scope.sceneId !== r.sceneId ||
      scope.scene.version !== r.sceneVersion ||
      r.profile !== this.studio.story.identity()
    )
      throw error('MEMORY_CANDIDATE_SCOPE', '提议属于原来的资料或会话范围，当前不能采纳。');
    return scope;
  }
  guard(task) {
    const r = candidateRecord(this.db, task.id),
      input = JSON.parse(task.input_json);
    this.current(r, true);
    if (
      r.status !== 'requesting' ||
      task.role_id !== r.roleId ||
      task.conversation_id !== r.conversationId ||
      task.scene_id !== r.sceneId ||
      task.config_id !== r.configId ||
      task.root_id !== r.rootId ||
      candidateHash(task.input_json) !== r.taskHash ||
      input.action !== 'chat_memory_candidate' ||
      input.maintenance !== true ||
      input.memoryCandidate?.format !== r.format ||
      input.messageId !== task.input_id ||
      input.images?.length ||
      task.source !== 'desktop'
    )
      throw error('MEMORY_CANDIDATE_CHANGED', '本轮记忆提议的授权或任务已经变化。');
    const s = this.binding(r, r.input),
      m = this.db.prepare('SELECT * FROM messages WHERE id=?').get(task.input_id);
    if (s.source.ref_id !== task.input_id || m?.speaker !== 'user' || m.source !== 'desktop' || s.body !== input.text)
      throw error('MEMORY_CANDIDATE_SOURCE', '本轮原话来源无法核对。');
    if (input.storyId !== null && this.studio.story.forChat(r.roleId, r.room))
      throw error('MEMORY_CANDIDATE_STORY', '当前已进入故事共创，本轮普通记忆提议未继续。');
    return r;
  }
  adopt(task, contextId, raw, requestId) {
    const r = this.guard(task),
      parsed = parseMemoryChat(raw, JSON.parse(task.input_json).text, r.format);
    const answerId = this.store.addMessage(
      r.roleId,
      r.room,
      'assistant',
      parsed.answer,
      'desktop',
      null,
      contextId,
      task.id
    );
    const answer =
      r.format === 2 ? this.db.prepare('SELECT content FROM messages WHERE id=?').get(answerId).content : parsed.answer;
    Object.assign(r, {
      status: parsed.status,
      contextId,
      requestId,
      answer: messageBinding(this.db, answerId),
      code: parsed.code || null,
      completedAt: this.runtime.now(),
    });
    if (parsed.status === 'pending') {
      r.content = r.format === 2 ? answer : parsed.content;
      r.reason = parsed.reason;
      if (r.format === 2) {
        const scope = this.scope(r.roleId, r.room);
        const sourceId = insertSource(this.db, {
          roleId: r.roleId,
          conversation: scope.conversation,
          kind: PUBLIC_CHOICE_SOURCE,
          refId: r.taskId,
          body: answer,
          metadata: {speaker: r.proposedBy, reviewState: 'ready'},
        });
        r.proposal = {sourceId, version: 1, hash: r.answer.hash};
      } else {
        const id = this.store.addMessage(
          r.roleId,
          r.room,
          'assistant',
          candidateMessage(r),
          'memory-proposal',
          null,
          contextId,
          task.id
        );
        r.proposal = messageBinding(this.db, id);
      }
      r.reviewHash = candidateReviewHash(r);
    }
    this.save(r);
    this.runtime.finishTask(task.id, 'completed', null, {modelState: 'completed', contextId});
    if (r.status === 'pending') completedCandidate(this.db, r.id);
    return answer;
  }
  verify(r, cache = new Map()) {
    return this.store.memory.withdrawalRead(() => {
      this.current(r);
      const e = completedCandidate(this.db, r.id),
        trail = new Set();
      trail.validationCache = cache;
      this.binding(r, r.input, trail);
      this.binding(r, r.answer, trail);
      this.binding(r, r.proposal, trail);
      const c = this.store.memory._validatedContext(r.contextId, cache).context;
      if (c.role_id !== r.roleId || c.conversation_id !== r.conversationId)
        throw error('MEMORY_CANDIDATE_SCOPE', '提议的来源范围不一致。');
      return e;
    });
  }
  _decisionOriginal(record, scope, profile) {
    const unavailable = () => error('MEMORY_CANDIDATE_SOURCE', '这条决定的原话目前无法核对。');
    if (
      !profile ||
      record.profile !== profile ||
      record.roleId !== scope.roleId ||
      record.conversationId !== scope.conversation.id ||
      record.sceneId !== scope.sceneId ||
      record.sceneVersion !== scope.scene.version ||
      !scope.verifiedAudience ||
      scope.sceneState !== 'active' ||
      !['accepted', 'rejected'].includes(record.status) ||
      decisionTime(record) === null
    )
      throw unavailable();
    const task = this.db
      .prepare(
        `SELECT t.*
      FROM runtime_tasks t JOIN task_messages l ON l.task_id=t.id AND l.message_id=t.input_id AND l.phase='input'
      JOIN messages m ON m.id=t.input_id AND m.role_id=t.role_id AND m.room=t.room
      WHERE t.id=? AND t.role_id=? AND t.conversation_id=? AND t.scene_id=? AND t.room='desktop'
        AND t.source='desktop' AND t.state='completed' AND m.speaker='user' AND m.source='desktop'`
      )
      .get(record.taskId, scope.roleId, scope.conversation.id, scope.sceneId);
    if (!task || task.input_id !== record.input?.messageId || candidateHash(task.input_json) !== record.taskHash)
      throw unavailable();
    const ref = candidateOrigin(record);
    const messageId = record.format === 2 ? checkedCandidateAnswer(this.db, record, task).id : task.input_id;
    const {source, body} = this.store.memory._source(ref.sourceId, scope, new Map());
    if (
      source.kind !== 'message' ||
      source.ref_id !== messageId ||
      source.version !== ref.version ||
      source.body_hash !== ref.hash ||
      body !== record.content
    )
      throw unavailable();
    return {id: source.id, body, kind: source.kind, status: source.status, version: source.version};
  }
  _canReadOriginal(record, scope, profile) {
    try {
      this._decisionOriginal(record, scope, profile);
      return true;
    } catch {
      return false;
    }
  }
  original(args) {
    assertCandidateRequest('source', args);
    const scope = this.scope(args.roleId, args.room),
      profile = this.studio.story.ordinary() ? this.studio.story.identity() : null;
    try {
      return this.store.memory.withdrawalRead(() =>
        this._decisionOriginal(candidateRecord(this.db, args.id), scope, profile)
      );
    } catch {
      throw error('MEMORY_CANDIDATE_SOURCE', '这条决定的原话目前无法核对。');
    }
  }
  turnSummaries(scope, messages) {
    if (!this.studio.story.ordinary()) return [];
    return readProvidedOwnerMemoryDecisions(this.store, scope, messages, () => {
      const profile = this.studio.story.identity();
      return {
        profile,
        originalAvailable: id => {
          try {
            return this._canReadOriginal(candidateRecord(this.db, id), scope, profile);
          } catch {
            return false;
          }
        },
      };
    });
  }
  // Cache exists only inside this synchronous read; each later read/adoption starts fresh.
  view(args) {
    try {
      return this.store.memory.withdrawalRead(() => this._view(args));
    } catch (e) {
      if (!String(e.code || '').startsWith('WITHDRAWAL_')) throw e;
      return this._view(args, false);
    }
  }
  _view(args, canVerify = true) {
    const cache = new Map();
    assertCandidateRequest('view', args);
    const before = args.before ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(before) || before < 1) throw error('MEMORY_CANDIDATE_ARGUMENTS', '提议记录页码无效。');
    const scope = this.scope(args.roleId, args.room);
    const rows = this.db
      .prepare(
        "SELECT s.value,t.state,t.reason,o.sequence FROM settings s JOIN runtime_tasks t ON t.id=json_extract(s.value,'$.taskId') JOIN runtime_order o ON o.task_id=t.id WHERE (s.key LIKE 'memory.candidate.v1:%' OR s.key LIKE 'memory.candidate.v2:%') AND t.role_id=? AND t.conversation_id=? AND o.sequence<? ORDER BY o.sequence DESC LIMIT 60"
      )
      .all(args.roleId, scope.conversation.id, before);
    let profile;
    return rows.map(row => {
      const r = candidateRecord(this.db, JSON.parse(row.value).id);
      if (r.roleId !== args.roleId || r.conversationId !== scope.conversation.id)
        throw error('MEMORY_CANDIDATE_SCOPE', '记录与当前角色范围不一致。');
      const settled = ['accepted', 'rejected'].includes(r.status);
      let usable = false,
        notice =
          r.status === 'none'
            ? '她这次没有提出要保存的原话。'
            : r.status === 'invalid'
              ? candidateFailure(r.code)
              : null;
      if (r.status === 'pending') {
        try {
          if (canVerify) {
            this.verify(r, cache);
            usable = true;
          }
        } catch {
          /* A stale proposal stays visible but cannot be adopted. */
        }
        if (!usable) notice = '原话、提议或使用范围已经变化，当前不能采纳。';
      }
      const state =
        r.status === 'requesting' ? (['queued', 'running'].includes(row.state) ? 'processing' : 'failed') : r.status;
      if (settled && profile === undefined)
        profile = canVerify && this.studio.story.ordinary() ? this.studio.story.identity() : null;
      const origin = candidateOrigin(r) || r.input;
      const sourceInfo = settled
        ? {decidedAt: decisionTime(r), originalAvailable: this._canReadOriginal(r, scope, profile)}
        : {
            content: r.content || null,
            reason: r.reason || null,
            sourceId: origin.sourceId,
            sourceMessageId: origin.messageId,
            proposalSourceId: r.proposal?.sourceId || null,
          };
      return {
        id: r.id,
        sequence: row.sequence,
        roleId: r.roleId,
        status: state,
        version: r.version,
        reviewHash: r.reviewHash || null,
        answerMessageId: r.answer?.messageId || null,
        memoryId: r.memoryId || null,
        usable,
        created: r.created,
        ...sourceInfo,
        ...(r.format === 2 ? {quoteKind: 'role-choice'} : {}),
        notice:
          state === 'failed' ? candidateFailure(row.reason) || '本轮未完成；没有保存新的回复或记忆提议。' : notice,
      };
    });
  }
  review(args) {
    assertCandidateRequest('review', args);
    if (
      !['accepted', 'rejected'].includes(args.decision) ||
      !Number.isSafeInteger(args.expectedVersion) ||
      typeof args.id !== 'string' ||
      typeof args.reviewHash !== 'string'
    ) {
      throw error('MEMORY_CANDIDATE_ARGUMENTS', '请明确采纳或拒绝当前这条提议。');
    }
    const outcome = transaction(this.db, () => {
      const r = candidateRecord(this.db, args.id);
      if (r.roleId !== args.roleId || r.room !== (args.room || 'desktop'))
        throw error('MEMORY_CANDIDATE_SCOPE', '这条提议不属于当前角色。');
      const scope = this.current(r);
      if (args.reviewHash !== r.reviewHash) throw error('MEMORY_CANDIDATE_CHANGED', '提议已变化，请重新查看。');
      if (['accepted', 'rejected'].includes(r.status)) {
        if (r.status !== args.decision || args.expectedVersion !== r.version - 1)
          throw error('MEMORY_CANDIDATE_DECIDED', '这条提议已经处理，不能改成另一个决定。');
        return {status: r.status, memoryId: r.memoryId || null, duplicate: true};
      }
      if (r.status !== 'pending' || r.version !== args.expectedVersion)
        throw error('MEMORY_CANDIDATE_CHANGED', '提议已经变化，请重新查看。');
      let verified = true;
      if (args.decision === 'accepted') this.verify(r);
      else {
        try {
          this.verify(r);
        } catch {
          verified = false;
        }
      }
      r.status = args.decision;
      r.version++;
      r.approval = {
        actor: 'human:local-owner',
        decision: args.decision,
        at: this.runtime.now(),
        reviewHash: r.reviewHash,
      };
      this.save(r);
      if (r.status === 'accepted') {
        r.memoryId = this.store.memory.saveRoleProposal(r.id);
        this.save(r);
        this.store.memory._memory(r.memoryId, scope, new Map());
      }
      if (verified && r.format === 1) recordOwnerMemoryDecision(this.store, scope, r.profile, r);
      return {status: r.status, memoryId: r.memoryId || null, duplicate: false};
    });
    this.studio.contacts.ownerControl?.(args.roleId);
    this.studio.update();
    return outcome;
  }
}
