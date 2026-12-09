import {randomUUID} from 'node:crypto';
import {transaction} from './role-models.mjs';
import {readStoryAnswer, storyReply, storyDraft, storyFailureReason} from './story-policy.mjs';
import {storyKeys, storyHash, storySetting, readStoryWork, storyReceipt, messageBinding} from './story-evidence.mjs';
import {withdrawalHash} from './withdrawal-schema.mjs';
import {isPrivateCandidate} from './offline-environment.mjs';
const error = (code, message) => Object.assign(new Error(message), {code});
const fields = {
  view: ['roleId', 'room', 'beforeDraft', 'resumeToken'],
  start: ['roleId', 'room', 'allowMemory', 'expectedStoryId', 'expectedVersion'],
  control: ['roleId', 'room', 'storyId', 'expectedVersion', 'userPaused', 'allowMemory'],
  draft: ['roleId', 'room', 'storyId', 'taskId'],
};
const validResumeToken = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function assertStoryRequest(action, args) {
  if (action === 'homeResume') {
    if (
      !args ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
      Object.keys(args).some(k => k !== 'expected') ||
      (Object.hasOwn(args, 'expected') && !validResumeToken(args.expected))
    )
      throw error('STORY_ARGUMENTS', '小屋共创入口参数无效。');
    return;
  }
  const allowed = Object.hasOwn(fields, action) ? fields[action] : null;
  if (
    !allowed ||
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
    Object.keys(args).some(k => !allowed.includes(k)) ||
    typeof args.roleId !== 'string' ||
    !args.roleId ||
    args.roleId.length > 120 ||
    (args.room !== undefined && args.room !== 'desktop')
  )
    throw error('STORY_ARGUMENTS', '创作请求包含不支持的范围或参数。');
  if (action === 'view' && Object.hasOwn(args, 'resumeToken') && !validResumeToken(args.resumeToken))
    throw error('STORY_ARGUMENTS', '小屋共创入口参数无效。');
}
export class StoryWork {
  constructor(studio) {
    this.studio = studio;
    this.store = studio.db;
    this.db = this.store.db;
    this.runtime = this.store.runtime;
    this.recover();
  }
  ordinary() {
    return (
      !this.studio.closed &&
      !this.store.recoveryStatus()?.isolated &&
      (!this.store.setting('offline.profile', null) || isPrivateCandidate(this.store))
    );
  }
  identity() {
    return storyHash({
      physical: this.store.withdrawals.journal.sourceIdentity(),
      libraryId: this.store.withdrawals.libraryId,
      restoreId: this.store.recoveryStatus()?.restoreId ?? null,
    });
  }
  scope(roleId, room = 'desktop', running = false) {
    if (room !== 'desktop') throw error('STORY_SCOPE', '本次共创只使用这位伙伴原有的个人桌面对话。');
    this.store.role(roleId);
    const scope = this.store.memory.scope(roleId, room);
    if (scope.conversation.channel !== 'desktop' || scope.scene.kind !== 'private')
      throw error('STORY_SCOPE', '创作不属于当前个人空间。');
    if (running) {
      if (!this.ordinary()) throw error('STORY_PROFILE', '请在普通原资料中继续创作。');
      this.store.assertExternalAllowed();
      this.runtime.assertGate(roleId, scope.sceneId);
      if (scope.sceneState !== 'active' || !scope.verifiedAudience)
        throw error('STORY_SCOPE', '这个个人空间暂不可继续创作。');
    }
    return scope;
  }
  head(scope) {
    const id = storySetting(this.db, storyKeys.head(scope.conversation.id));
    if (!id) return null;
    const w = readStoryWork(this.db, id);
    if (w.roleId !== scope.roleId || w.conversationId !== scope.conversation.id || w.sceneId !== scope.sceneId)
      throw error('STORY_SCOPE', '创作记录与当前角色或对话不匹配。');
    return w;
  }
  save(w) {
    this.store.setSetting(storyKeys.work(w.id), w);
    return w;
  }
  assertCurrent(w, {running = false} = {}) {
    const scope = this.scope(w.roleId, w.room, running),
      head = this.head(scope);
    if (head?.id !== w.id || head.version !== w.version) throw error('STORY_CHANGED', '这段创作已变化，请重新核对。');
    if (
      running &&
      (w.systemHold || w.userPaused || w.profile !== this.identity() || w.sceneVersion !== scope.scene.version)
    )
      throw error('STORY_PAUSED', '创作暂停或范围已变化；原稿与决定仍保留。');
    return scope;
  }
  bindings(w) {
    if (!w.lastTurnId) {
      if (w.plan || w.draftCount || w.latestDraftTaskId) throw error('STORY_EVIDENCE', '当前计划没有可核对来源。');
      return [];
    }
    const latest = storyReceipt(this.db, w.lastTurnId).event;
    if (
      latest.storyId !== w.id ||
      JSON.stringify(latest.planAfter) !== JSON.stringify(w.plan) ||
      latest.fields.decision !== w.lastChoice ||
      latest.fields.reason !== w.lastReason ||
      latest.draftCountAfter !== w.draftCount ||
      latest.latestDraftTaskId !== w.latestDraftTaskId
    )
      throw error('STORY_EVIDENCE', '当前计划和实际结果记录不一致。');
    const refs = [latest.reply];
    if (w.latestDraftTaskId) {
      const draft = storyReceipt(this.db, w.latestDraftTaskId).event;
      if (draft.storyId !== w.id || !draft.draft || draft.draft.number !== w.draftCount)
        throw error('STORY_EVIDENCE', '最新稿件引用不一致。');
      refs.push(draft.draft);
    } else if (w.draftCount) throw error('STORY_EVIDENCE', '稿件记录缺失。');
    return refs;
  }
  validateBindings(w, refs = this.bindings(w)) {
    for (const ref of refs) {
      const row = this.db.prepare('SELECT version,body_hash FROM content_sources WHERE id=?').get(ref.sourceId);
      if (!row || row.version !== ref.version || row.body_hash !== ref.hash)
        throw error('STORY_EVIDENCE', '创作依据已更正或停用，请先核对。');
      this.store.memory.readSourceForContext(w.roleId, w.room, ref.sourceId);
    }
    return refs;
  }
  homeResume(args) {
    assertStoryRequest('homeResume', args);
    if (!this.ordinary()) return null;
    const home = this.studio.family.record();
    if (!home) return null;
    const existing = this.db.prepare(
      "SELECT c.id FROM conversations c JOIN settings h ON h.key=?||c.id WHERE c.role_id=? AND c.room='desktop' AND c.channel='desktop'"
    );
    const entries = home.members
      .map(({id}) => ({id, conversation: existing.get(storyKeys.head(''), id)}))
      .filter(row => row.conversation);
    if (!entries.length) return null;
    try {
      return this.store.memory.withdrawalRead(() => {
        const profile = this.identity();
        let latest = null,
          latestOrder = 0;
        for (const {id, conversation} of entries) {
          try {
            const scope = this.scope(id, 'desktop', true),
              w = this.head(scope);
            if (
              !w ||
              scope.conversation.id !== conversation.id ||
              !w.latestDraftTaskId ||
              !w.draftCount ||
              w.systemHold ||
              w.profile !== profile ||
              w.sceneVersion !== scope.scene.version ||
              !['continue', 'revise', 'pause'].includes(w.lastChoice) ||
              (!w.userPaused && w.lastChoice !== 'pause' && this.store.publicModelConfig(id)?.status !== 'configured')
            )
              continue;
            this.validateBindings(w);
            const draft = storySetting(this.db, storyKeys.turn(w.latestDraftTaskId));
            const order = this.db
              .prepare("SELECT sequence FROM runtime_order WHERE message_id=? AND kind='message'")
              .get(draft?.draft?.messageId ?? null)?.sequence;
            if (
              !Number.isSafeInteger(draft?.created) ||
              draft.created <= 0 ||
              !Number.isSafeInteger(order) ||
              order <= latestOrder
            )
              continue;
            latestOrder = order;
            latest = {
              roleId: id,
              roleName: this.store.role(id).name,
              conversationId: scope.conversation.id,
              storyId: w.id,
              version: w.version,
              draftCount: w.draftCount,
              savedAt: draft.created,
              paused: w.userPaused,
              rolePaused: w.lastChoice === 'pause',
              token: storyHash([id, scope.conversation.id, w.id, w.version, w.latestDraftTaskId]),
            };
          } catch {
            /* A stale or unavailable story contributes no home entry. */
          }
        }
        return args.expected && latest?.token !== args.expected ? null : latest;
      });
    } catch {
      return null;
    }
  }
  view(args) {
    assertStoryRequest('view', args);
    const before = args.beforeDraft ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(before) || before < 1) throw error('STORY_ARGUMENTS', '稿件页码范围无效。');
    const scope = this.scope(args.roleId, args.room),
      w = this.head(scope);
    if (!w)
      return {
        work: null,
        drafts: [],
        draftCursor: null,
        modelReady: this.store.publicModelConfig(args.roleId)?.status === 'configured',
      };
    let usable = true,
      reason = null;
    try {
      this.assertCurrent(w, {running: true});
      this.validateBindings(w);
    } catch (e) {
      usable = false;
      reason = e.message;
    }
    const rows = this.db
      .prepare(
        "SELECT value FROM settings WHERE key LIKE 'story.turn.v1:%' AND json_extract(value,'$.storyId')=? AND json_extract(value,'$.draft.number')<? ORDER BY json_extract(value,'$.draft.number') DESC LIMIT 31"
      )
      .all(w.id, before)
      .map(r => JSON.parse(r.value));
    const drafts = rows
      .slice(0, 30)
      .map(e => ({taskId: e.taskId, number: e.draft.number, title: e.planAfter?.title, created: e.created}));
    const lastRun = this.db
      .prepare(
        "SELECT r.value,t.state,t.reason FROM settings r JOIN runtime_tasks t ON t.id=json_extract(r.value,'$.taskId') JOIN runtime_order o ON o.task_id=t.id WHERE r.key LIKE 'story.run.v1:%' AND json_extract(r.value,'$.storyId')=? ORDER BY o.sequence DESC LIMIT 1"
      )
      .get(w.id);
    const resume = args.resumeToken ? this.homeResume({expected: args.resumeToken}) : null;
    return {
      work: w,
      usable,
      reason,
      drafts,
      draftCursor: rows.length > 30 ? drafts.at(-1).number : null,
      modelReady: this.store.publicModelConfig(w.roleId)?.status === 'configured',
      execution: lastRun
        ? {
            state: lastRun.state,
            reason: lastRun.reason,
            failure: ['failed', 'unknown'].includes(lastRun.state) ? storyFailureReason(lastRun.reason) : null,
          }
        : null,
      ...(args.resumeToken
        ? {
            resumeValid:
              resume?.roleId === w.roleId &&
              resume.storyId === w.id &&
              resume.version === w.version &&
              resume.conversationId === w.conversationId,
          }
        : {}),
    };
  }
  start(args) {
    assertStoryRequest('start', args);
    if (typeof args.allowMemory !== 'boolean')
      throw error('STORY_ARGUMENTS', '请明确是否允许角色选择记下本次真实共创进展。');
    const scope = this.scope(args.roleId, args.room, true),
      now = this.runtime.now();
    let previous;
    const work = transaction(this.db, () => {
      previous = this.head(scope);
      if (
        (previous?.id || null) !== (args.expectedStoryId || null) ||
        (previous?.version || 0) !== args.expectedVersion
      )
        throw error('STORY_CHANGED', '当前创作已经变化，请重新打开。');
      const w = {
        format: 1,
        authority: 'private-story-v1',
        id: randomUUID(),
        roleId: args.roleId,
        room: 'desktop',
        conversationId: scope.conversation.id,
        sceneId: scope.sceneId,
        sceneVersion: scope.scene.version,
        version: 1,
        profile: this.identity(),
        created: now,
        updated: now,
        userPaused: false,
        allowMemory: args.allowMemory,
        systemHold: false,
        control: {actor: 'human:local-owner', at: now},
        plan: null,
        lastChoice: 'unchanged',
        lastReason: '',
        lastTurnId: null,
        latestDraftTaskId: null,
        draftCount: 0,
      };
      this.save(w);
      this.store.setSetting(storyKeys.head(scope.conversation.id), w.id);
      return w;
    });
    if (previous) this.cancel(previous.id, 'STORY_RESTARTED');
    this.studio.contacts.ownerControl?.(args.roleId);
    this.studio.update();
    return this.view({roleId: work.roleId});
  }
  control(args) {
    assertStoryRequest('control', args);
    const scope = this.scope(args.roleId, args.room, true),
      w = this.head(scope);
    if (!w || w.id !== args.storyId || w.version !== args.expectedVersion)
      throw error('STORY_CHANGED', '当前创作已经变化，请重新核对。');
    const keys = ['userPaused', 'allowMemory'].filter(k => Object.hasOwn(args, k));
    if (!keys.length || keys.some(k => typeof args[k] !== 'boolean'))
      throw error('STORY_ARGUMENTS', '请明确这次创作控制。');
    if (keys.some(k => w[k] !== args[k])) {
      const next = {
        ...w,
        version: w.version + 1,
        updated: this.runtime.now(),
        control: {actor: 'human:local-owner', at: this.runtime.now()},
      };
      for (const key of keys) next[key] = args[key];
      this.save(next);
      this.cancel(w.id, 'STORY_OWNER_CHANGED');
      this.studio.contacts.ownerControl?.(w.roleId);
      this.studio.update();
    }
    return this.view({roleId: w.roleId});
  }
  forChat(roleId, room, expectedStoryId) {
    if (expectedStoryId === null || room !== 'desktop' || !this.ordinary()) return null;
    const w = this.head(this.scope(roleId, room));
    if (!w || w.userPaused || w.systemHold) return null;
    if (expectedStoryId !== undefined && w.id !== expectedStoryId) return null;
    this.assertCurrent(w, {running: true});
    this.validateBindings(w);
    return {id: w.id, format: 1};
  }
  prepare(task) {
    const input = JSON.parse(task.input_json),
      w = readStoryWork(this.db, input.story?.id);
    this.assertCurrent(w, {running: true});
    if (
      task.source !== 'desktop' ||
      task.role_id !== w.roleId ||
      task.room !== w.room ||
      task.conversation_id !== w.conversationId ||
      task.scene_id !== w.sceneId ||
      input.action !== 'story_turn' ||
      input.maintenance !== true ||
      input.story.format !== 1 ||
      input.messageId !== task.input_id
    )
      throw error('STORY_TASK', '这次请求不属于当前创作。');
    const user = this.db
      .prepare("SELECT * FROM messages WHERE id=? AND role_id=? AND room=? AND speaker='user' AND source='desktop'")
      .get(task.input_id, w.roleId, w.room);
    if (!user) throw error('STORY_TASK', '创作需要真实的本机来信。');
    this.studio.runner.assertInput(task);
    this.validateBindings(w);
    if (storySetting(this.db, storyKeys.run(task.id))) throw error('STORY_DUPLICATE', '本次创作请求已被处理。');
    const run = {
      format: 1,
      taskId: task.id,
      storyId: w.id,
      roleId: w.roleId,
      baseVersion: w.version,
      profile: w.profile,
      taskHash: storyHash(task.input_json),
      created: this.runtime.now(),
    };
    this.store.setSetting(storyKeys.run(task.id), run);
    return run;
  }
  guard(task) {
    const run = storySetting(this.db, storyKeys.run(task.id)),
      input = JSON.parse(task.input_json);
    if (
      !run ||
      run.format !== 1 ||
      run.taskId !== task.id ||
      run.storyId !== input.story?.id ||
      run.roleId !== task.role_id ||
      run.taskHash !== storyHash(task.input_json)
    )
      throw error('STORY_TASK', '创作请求缺少执行凭据。');
    const w = readStoryWork(this.db, run.storyId);
    this.assertCurrent(w, {running: true});
    if (w.version !== run.baseVersion || w.profile !== run.profile)
      throw error('STORY_CHANGED', '生成期间创作控制已改变，本次结果不继续采用。');
    this.runtime.assertTask(task.id);
    this.studio.runner.assertInput(task);
    this.validateBindings(w);
    return w;
  }
  context(task) {
    const w = this.guard(task),
      refs = this.validateBindings(w);
    let latestDraft = null;
    if (w.latestDraftTaskId) {
      const receipt = storyReceipt(this.db, w.latestDraftTaskId);
      latestDraft = {number: receipt.event.draft.number, text: receipt.draft.content};
    }
    return {
      sources: refs.map(r => r.sourceId),
      state: {
        id: w.id,
        plan: w.plan,
        roleChoice: w.lastChoice,
        expressedReason: w.lastReason,
        userPaused: w.userPaused,
        allowRoleMemory: w.allowMemory,
        latestDraft,
      },
    };
  }
  boundSource(w, scope, ref, transport) {
    const row = this.db
      .prepare(
        "SELECT * FROM content_sources WHERE id=? AND kind='message' AND role_id=? AND conversation_id=? AND ref_id=?"
      )
      .get(ref.sourceId, w.roleId, w.conversationId, ref.messageId);
    if (!row || row.body_hash !== ref.hash || row.audience_json !== scope.conversation.audience_json) return null;
    const meta = JSON.parse(row.metadata_json);
    return meta?.reviewState === 'ready' &&
      meta.sceneVersion === w.sceneVersion &&
      meta.transport === transport &&
      meta.messageSpeaker === 'assistant' &&
      meta.speaker === 'role:' + w.roleId
      ? row
      : null;
  }
  withdrawnDraft(w, scope, draft) {
    if (
      !draft ||
      !this.ordinary() ||
      w.profile !== this.identity() ||
      w.sceneVersion !== scope.scene.version ||
      scope.sceneState !== 'active' ||
      !scope.verifiedAudience
    )
      return false;
    const row = this.boundSource(w, scope, draft, 'story-draft');
    if (!row || row.status !== 'retracted' || row.version !== draft.version + 1) return false;
    const operation = this.store.withdrawals.existingOperation(
      withdrawalHash(['source_withdrawal', 'source', draft.sourceId])
    );
    return (
      operation?.purpose === 'source_withdrawal' &&
      operation.effects.length === 1 &&
      operation.effects[0].kind === 'source' &&
      operation.effects[0].id === draft.sourceId
    );
  }
  passiveContext(task) {
    if (task.source !== 'desktop' || task.room !== 'desktop') return null;
    const input = JSON.parse(task.input_json),
      action = input.action;
    if (action && !['contact_proposal', 'chat_memory_candidate'].includes(action)) return null;
    const scope = this.scope(task.role_id),
      w = this.head(scope);
    if (!w) return null;
    this.assertCurrent(w);
    const refs = this.bindings(w),
      [reply, draft] = refs;
    const omit =
      !Object.hasOwn(input, 'action') &&
      w.userPaused &&
      !w.systemHold &&
      w.control?.actor === 'human:local-owner' &&
      task.conversation_id === w.conversationId &&
      task.scene_id === w.sceneId &&
      task.route_json === scope.conversation.route_json &&
      this.withdrawnDraft(w, scope, draft);
    if (omit) {
      // The entire snapshot is omitted. Check the other binding's identity without requiring its derived text.
      const row = this.boundSource(w, scope, reply, 'story-reply');
      if (!row || row.version !== reply.version || row.status !== 'active')
        throw error('STORY_EVIDENCE', '创作依据已更正或停用，请先核对。');
    } else this.validateBindings(w, refs);
    const order = this.db.prepare('SELECT sequence FROM runtime_order WHERE task_id=?').get(task.id);
    if (
      !order ||
      refs.some(
        ref =>
          (this.db.prepare('SELECT sequence FROM runtime_order WHERE message_id=?').get(ref.messageId)?.sequence ??
            Infinity) >= order.sequence
      )
    )
      throw error('STORY_ORDER', '创作资料晚于本轮请求，未混入较晚结果。');
    if (omit) return null;
    return {
      storyId: w.id,
      version: w.version,
      sources: refs.map(ref => ref.sourceId),
      state: {
        plan: w.plan,
        roleChoice: w.lastChoice,
        expressedReason: w.lastReason,
        userPaused: w.userPaused,
        systemHold: w.systemHold,
        savedDrafts: w.draftCount,
      },
    };
  }
  guardPassive(snapshot) {
    if (!snapshot) return;
    const w = readStoryWork(this.db, snapshot.storyId);
    this.assertCurrent(w);
    if (w.version !== snapshot.version) throw error('STORY_CHANGED', '创作状态在本轮期间变化，旧状态的回复不再采用。');
    this.validateBindings(w);
  }
  adopt(task, contextId, raw, requestId) {
    const w = this.guard(task),
      parsed = readStoryAnswer(raw, w.plan),
      plan = parsed.plan || w.plan,
      reply = storyReply(parsed, plan),
      number = w.draftCount + (parsed.draft ? 1 : 0);
    const replyId = this.store.addMessage(
      w.roleId,
      w.room,
      'assistant',
      reply,
      'story-reply',
      null,
      contextId,
      task.id
    );
    const draftId = parsed.draft
      ? this.store.addMessage(
          w.roleId,
          w.room,
          'assistant',
          storyDraft(plan.title, number, parsed.draft),
          'story-draft',
          null,
          contextId,
          task.id
        )
      : null;
    const meaningful = parsed.decision !== 'unchanged',
      event = {
        format: 1,
        taskId: task.id,
        storyId: w.id,
        roleId: w.roleId,
        conversationId: w.conversationId,
        sceneId: w.sceneId,
        rootId: task.root_id,
        configId: task.config_id,
        contextId,
        requestId,
        taskHash: storyHash(task.input_json),
        actorName: this.store.role(w.roleId).name,
        created: this.runtime.now(),
        fields: {decision: parsed.decision, reason: parsed.reason, plan: parsed.plan, remember: parsed.remember},
        planAfter: plan,
        draftCountAfter: number,
        latestDraftTaskId: draftId ? task.id : w.latestDraftTaskId,
        memoryAllowed: w.allowMemory,
        memoryId: null,
        input: messageBinding(this.db, task.input_id),
        reply: messageBinding(this.db, replyId),
        draft: draftId ? {...messageBinding(this.db, draftId), number} : null,
      };
    this.store.setSetting(storyKeys.turn(task.id), event);
    if (meaningful)
      this.save({
        ...w,
        version: w.version + 1,
        updated: this.runtime.now(),
        plan,
        lastChoice: parsed.decision,
        lastReason: parsed.reason,
        lastTurnId: task.id,
        latestDraftTaskId: event.latestDraftTaskId,
        draftCount: number,
      });
    this.runtime.finishTask(task.id, 'completed', null, {modelState: 'completed', contextId});
    if (parsed.remember && w.allowMemory) {
      event.memoryId = this.store.memory.saveStoryProgress(task.id);
      this.store.setSetting(storyKeys.turn(task.id), event);
    }
    return {answer: reply, replyId, draftId, memoryId: event.memoryId};
  }
  draft(args) {
    assertStoryRequest('draft', args);
    this.scope(args.roleId, args.room);
    const receipt = storyReceipt(this.db, args.taskId),
      e = receipt.event;
    if (e.roleId !== args.roleId || e.storyId !== args.storyId || !e.draft)
      throw error('STORY_SCOPE', '稿件不属于当前角色和创作。');
    let usable = true;
    try {
      for (const ref of receipt.bindings) {
        const row = this.db.prepare('SELECT version,body_hash FROM content_sources WHERE id=?').get(ref.sourceId);
        if (!row || row.version !== ref.version || row.body_hash !== ref.hash) throw Error();
        this.store.memory.readSourceForContext(e.roleId, 'desktop', ref.sourceId);
      }
    } catch {
      usable = false;
    }
    return {number: e.draft.number, title: e.planAfter.title, body: receipt.draft.content, usable, created: e.created};
  }
  cancel(id, reason) {
    for (const t of this.db
      .prepare(
        "SELECT id FROM runtime_tasks WHERE json_extract(input_json,'$.story.id')=? AND state IN ('queued','running')"
      )
      .all(id))
      this.runtime.cancelTask(t.id, reason);
    for (const c of this.studio.jobs.values()) if (c.storyId === id) c.abort(error(reason, '本轮创作已停止。'));
  }
  recover() {
    for (const row of this.db.prepare("SELECT value FROM settings WHERE key LIKE 'story.work.v1:%'").all()) {
      let w;
      try {
        w = JSON.parse(row.value);
        readStoryWork(this.db, w.id);
      } catch {
        continue;
      }
      if (!this.ordinary() || w.profile !== this.identity())
        this.save({
          ...w,
          version: w.version + 1,
          userPaused: true,
          allowMemory: false,
          systemHold: true,
          control: {actor: 'system:profile-check', at: this.runtime.now()},
        });
    }
    for (const t of this.db
      .prepare("SELECT id FROM runtime_tasks WHERE state='queued' AND json_extract(input_json,'$.action')='story_turn'")
      .all())
      this.runtime.cancelTask(t.id, 'STORY_RESTARTED');
  }
}
