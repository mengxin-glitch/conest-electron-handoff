import {prepareRead} from './read-statement.mjs';
import {transaction} from './role-models.mjs';
import {fingerprint, runtimeError} from './runtime-state.mjs';
import {storyReceipt} from './story-evidence.mjs';

const OWNER = 'human:local-owner';
const INDEX_PREFIX = 'core.turn.v1:';
const DRAFT_REVISION_TOKEN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

const argumentError = () => runtimeError('TURN_ARGUMENTS', '回合参数格式无效。');
const scopeError = (message = '当前角色与私人桌面对话的授权不匹配。') => runtimeError('TURN_SCOPE', message);
const recordError = () => runtimeError('TURN_RECORD_INVALID', '回合记录无法核对，请检查资料。');
const busyError = () => runtimeError('TURN_TRANSACTION', '请在当前资料事务结束后操作回合。');

const validId = value =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 160 &&
  value.trim() === value &&
  value.isWellFormed() &&
  !/[\u0000-\u001f\u007f]/.test(value);

const validText = value =>
  typeof value === 'string' &&
  value.length <= 10000 &&
  value.trim().length > 0 &&
  value.isWellFormed() &&
  !value.includes('\0');

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const equalList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);

function fields(args, allowed) {
  if (
    !isObject(args) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
    Reflect.ownKeys(args).some(
      name => !allowed.includes(name) || !Object.hasOwn(Object.getOwnPropertyDescriptor(args, name), 'value')
    )
  ) {
    throw argumentError();
  }
  return args;
}

function numberedPayload(args, resolveImages) {
  const allowed = ['submissionId', 'text', 'storyId', ...(resolveImages ? ['attachments', 'memoryCandidate'] : [])];
  const {submissionId, text, attachments = [], memoryCandidate = false, storyId} = fields(args, allowed);
  if (
    !validId(submissionId) ||
    !Array.isArray(attachments) ||
    attachments.length > 3 ||
    ![...attachments].every(validId) ||
    new Set(attachments).size !== attachments.length ||
    typeof memoryCandidate !== 'boolean' ||
    (storyId != null && (!validId(storyId) || memoryCandidate || !validText(text))) ||
    (!validText(text) && !(text === '' && attachments.length))
  ) {
    throw argumentError();
  }
  // Preserve the hashes of text submissions recorded by earlier versions.
  const payload = attachments.length || memoryCandidate ? [text, attachments, memoryCandidate] : [text];
  if (storyId !== undefined) payload.push({storyId});
  return {submissionId, text, attachments, memoryCandidate, storyId, payloadHash: fingerprint(payload)};
}

function jsonObject(value, invalid) {
  let result;
  try {
    result = JSON.parse(value);
  } catch {
    throw invalid();
  }
  if (!isObject(result)) throw invalid();
  return result;
}

// Read-only scope lookup deliberately precedes any helper that might create a conversation.
function verifyPrivateScope(db, {roleId, conversationId, room = null, principal = OWNER}) {
  const row = prepareRead(
    db,
    `SELECT c.room,c.scene_id,c.route_json,c.audience_json
    FROM conversations c JOIN roles r ON r.id=c.role_id JOIN scenes s ON s.id=c.scene_id
    WHERE c.id=? AND r.id=? AND c.channel='desktop' AND c.audience_verified=1
      AND s.kind='private' AND s.world_id IS NULL`
  ).get(conversationId, roleId);
  if (!row || (room !== null && row.room !== room)) throw scopeError();
  const route = jsonObject(row.route_json, scopeError);
  const expected = [principal, 'role:' + roleId].sort();
  let audience;
  try {
    audience = JSON.parse(row.audience_json);
  } catch {
    throw scopeError();
  }
  const members = prepareRead(
    db,
    `SELECT principal FROM scene_members
    WHERE scene_id=? AND state='active' ORDER BY principal`
  ).all(row.scene_id);
  if (
    route.kind !== 'desktop' ||
    route.owner !== principal ||
    route.room !== row.room ||
    Object.keys(route).length !== 3 ||
    !equalList(audience, expected) ||
    !equalList(
      members.map(member => member.principal),
      expected
    )
  ) {
    throw scopeError();
  }
  return {roleId, conversationId, principal, sceneId: row.scene_id, room: row.room, route: JSON.stringify(route)};
}

function readSettingJson(db, key) {
  const row = prepareRead(db, 'SELECT value FROM settings WHERE key=?').get(key);
  return row ? jsonObject(row.value, recordError) : null;
}

function scopedTask(db, scope, taskId) {
  return prepareRead(
    db,
    `SELECT t.id,t.input_id,t.input_json,t.route_json,t.state,t.model_state,t.context_id
    FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id AND o.kind='task'
    JOIN task_messages m ON m.task_id=t.id AND m.message_id=t.input_id AND m.phase='input'
    WHERE t.id=? AND t.role_id=? AND t.conversation_id=? AND t.scene_id=? AND t.room=?
      AND t.source='desktop' AND t.event_id IS NULL AND t.parent_id IS NULL`
  ).get(taskId, scope.roleId, scope.conversationId, scope.sceneId, scope.room);
}

function checkedTurn(scope, record, submissionId, task, input) {
  const binding = input?.coreTurn;
  if (
    !record ||
    !task ||
    task.route_json !== scope.route ||
    !isObject(binding) ||
    record.taskId !== task.id ||
    record.inputId !== task.input_id ||
    input.messageId !== task.input_id ||
    record.taskHash !== fingerprint(task.input_json) ||
    record.format !== 1 ||
    binding.format !== 1 ||
    record.submissionId !== submissionId ||
    binding.submissionId !== submissionId ||
    typeof record.payloadHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(record.payloadHash) ||
    binding.payloadHash !== record.payloadHash ||
    ['roleId', 'conversationId', 'sceneId', 'principal'].some(
      key => record[key] !== scope[key] || binding[key] !== scope[key]
    )
  ) {
    throw recordError();
  }
  return {task, input, submissionId, payloadHash: record.payloadHash};
}

function publicState({task, submissionId}) {
  return {turnId: task.id, submissionId, state: task.state};
}

function outputRows(db, scope, task, transport) {
  return prepareRead(
    db,
    `SELECT m.id,s.id AS source_id,d.context_id
    FROM task_messages t JOIN messages m ON m.id=t.message_id
    LEFT JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id
      AND s.role_id=m.role_id AND s.conversation_id=?
    LEFT JOIN message_derivations d ON d.message_id=m.id AND d.role_id=m.role_id
    WHERE t.task_id=? AND t.phase='output' AND m.role_id=? AND m.room=?
      AND m.speaker='assistant' AND m.source=? LIMIT 2`
  ).all(scope.conversationId, task.id, scope.roleId, scope.room, transport);
}

function currentMessage(store, scope, row, task) {
  if (!row?.source_id || !task.context_id || row.context_id !== task.context_id) return null;
  try {
    const source = store.memory.readSourceForContext(scope.roleId, scope.room, row.source_id);
    return source.kind === 'message' && source.speaker === 'role:' + scope.roleId ? source.body : null;
  } catch {
    return null;
  }
}

function currentDraft(store, scope, task, row) {
  const {db} = store;
  let metadata = {status: 'withheld'};
  try {
    const receipt = storyReceipt(db, task.id);
    const draft = receipt.event.draft;
    if (
      !draft ||
      !Number.isSafeInteger(draft.number) ||
      draft.number < 1 ||
      !row ||
      draft.messageId !== row.id ||
      draft.sourceId !== row.source_id ||
      !task.context_id ||
      row.context_id !== task.context_id
    ) {
      return metadata;
    }
    metadata = {...metadata, storyId: receipt.event.storyId, version: draft.number};
    let text;
    for (const ref of receipt.bindings) {
      const proof = prepareRead(db, 'SELECT version,body_hash FROM content_sources WHERE id=?').get(ref.sourceId);
      if (!proof || proof.version !== ref.version || proof.body_hash !== ref.hash) return metadata;
      const source = store.memory.readSourceForContext(scope.roleId, scope.room, ref.sourceId);
      if (ref.sourceId === draft.sourceId) text = source.body;
    }
    return typeof text === 'string' ? {...metadata, status: 'available', text} : metadata;
  } catch {
    return metadata;
  }
}

function readOutputs(store, scope, {task, input}) {
  const result = {turnId: task.id, state: task.state, reply: {status: 'none'}, draft: {status: 'none'}};
  const hasReply = task.model_state === 'completed' || (task.model_state === 'not_requested' && !input.action);
  if (task.state !== 'completed' || !hasReply) return result;
  const isStory = input.action === 'story_turn';
  const replies = outputRows(store.db, scope, task, isStory ? 'story-reply' : 'desktop');
  const drafts = isStory ? outputRows(store.db, scope, task, 'story-draft') : [];
  const reply = replies.length === 1 ? replies[0] : null;
  result.reply = reply ? {status: 'withheld', messageId: reply.id} : {status: 'withheld'};
  if (drafts.length) result.draft = {status: 'withheld'};

  // Group both projections in one checked withdrawal read. Neither an audit
  // body nor the model's return value is a fallback for an unavailable source.
  try {
    return store.withdrawals.read(() => {
      const text = currentMessage(store, scope, reply, task);
      return {
        ...result,
        reply: typeof text === 'string' ? {status: 'available', messageId: reply.id, text} : result.reply,
        draft: drafts.length === 1 ? currentDraft(store, scope, task, drafts[0]) : result.draft,
      };
    });
  } catch {
    return result;
  }
}

function notifyDesktopUserActivity(studio, {roleId, content, images}) {
  const room = 'desktop';
  if (studio.features?.runTurnHookSync) {
    studio.features.runTurnHookSync('onUserActivity', {studio, roleId, room, source: 'desktop', content, images});
  } else if (studio.contacts?.userActivity) {
    studio.contacts.userActivity(roleId);
  }
  studio.emit('turn:user-activity', {roleId, room});
}

function hasNonEmptyChatPayload(content, images) {
  return (typeof content === 'string' && content.trim().length > 0) || Boolean(images?.length);
}

/**
 * Unified single-source-of-truth turn service powering interactive chat, numbered idempotent
 * private turns (`turn.*`, `core.turn.*`, `review.turn.*`), draft continuation, status queries,
 * and withdrawal-checked output reads.
 */
export class TurnService {
  constructor(studio) {
    this.studio = studio;
  }

  verifyPrivateScope({roleId, conversationId, room = null, principal = OWNER}) {
    if (!validId(roleId) || !validId(conversationId) || (room !== null && !validId(room)) || principal !== OWNER) {
      throw scopeError();
    }
    return verifyPrivateScope(this.studio.db.db, {roleId, conversationId, room, principal});
  }

  send(args, options) {
    const {roleId, content, images} = args;
    if (
      (args.source || 'desktop') === 'desktop' &&
      (args.room || 'desktop') === 'desktop' &&
      hasNonEmptyChatPayload(content, images)
    ) {
      notifyDesktopUserActivity(this.studio, {roleId, content, images});
    }
    return this.studio.runner.chat(args, options);
  }

  stop(roleId, room = 'desktop') {
    this.studio.stop(roleId, room);
    this.studio.emit('turn:stop', {roleId, room});
    return true;
  }

  bind(options, {beforeCommit, resolveImages} = {}) {
    const {roleId, conversationId, principal = OWNER} = fields(options, ['roleId', 'conversationId', 'principal']);
    if (beforeCommit !== undefined && typeof beforeCommit !== 'function') throw argumentError();
    if (resolveImages !== undefined && typeof resolveImages !== 'function') throw argumentError();
    if (!validId(roleId) || !validId(conversationId) || principal !== OWNER) throw scopeError();
    const {studio} = this;
    const store = studio.db;
    const db = store.db;
    const runner = studio.runner;
    runner.assertOpen();
    if (db.isTransaction) throw busyError();
    const scope = verifyPrivateScope(db, {roleId, conversationId, principal});
    const scopeKey = INDEX_PREFIX + fingerprint([roleId, conversationId, principal]);
    const latestKey = scopeKey + ':latest';
    const submissionKey = id => scopeKey + ':submission:' + fingerprint([id]);

    const assertBound = () => {
      runner.assertOpen();
      if (db.isTransaction) throw busyError();
      const current = verifyPrivateScope(db, scope);
      if (current.sceneId !== scope.sceneId || current.room !== scope.room || current.route !== scope.route) {
        throw scopeError();
      }
    };
    const bySubmission = id => {
      const record = readSettingJson(db, submissionKey(id));
      if (!record) return null;
      if (!validId(record.taskId)) throw recordError();
      const task = scopedTask(db, scope, record.taskId);
      return checkedTurn(scope, record, id, task, task && jsonObject(task.input_json, recordError));
    };
    const byTurn = id => {
      const task = scopedTask(db, scope, id);
      if (!task) return null;
      const input = jsonObject(task.input_json, recordError);
      if (!Object.hasOwn(input, 'coreTurn')) return null;
      const submissionId = input.coreTurn?.submissionId;
      if (!validId(submissionId)) throw recordError();
      return checkedTurn(scope, readSettingJson(db, submissionKey(submissionId)), submissionId, task, input);
    };
    const reuse = (turn, payloadHash) => {
      if (turn.payloadHash !== payloadHash)
        throw runtimeError('SUBMISSION_CONFLICT', '该提交编号已绑定另一段正文或发送选项。');
      return {...publicState(turn), reused: true};
    };

    return Object.freeze({
      submit(args) {
        const {submissionId, text, attachments, memoryCandidate, storyId, payloadHash} = numberedPayload(
          args,
          resolveImages
        );
        assertBound();
        const prior = bySubmission(submissionId);
        if (prior) return reuse(prior, payloadHash);
        let task, reused, images;
        try {
          transaction(db, () => {
            const existing = bySubmission(submissionId);
            if (existing) {
              reused = reuse(existing, payloadHash);
              return;
            }
            // A task with a missing index entry should never become a new submission.
            if (
              prepareRead(
                db,
                `SELECT 1 FROM runtime_tasks WHERE role_id=? AND conversation_id=?
              AND source='desktop' AND CASE WHEN json_valid(input_json)
                THEN json_extract(input_json,'$.coreTurn.submissionId') END=? LIMIT 1`
              ).get(roleId, conversationId, submissionId)
            ) {
              throw recordError();
            }
            const binding = {
              format: 1,
              roleId,
              conversationId,
              sceneId: scope.sceneId,
              principal,
              submissionId,
              payloadHash,
            };
            images = attachments.length ? resolveImages(attachments, scope) : [];
            task = runner.createChatTask(
              {roleId, room: scope.room, content: text, images, memoryCandidate, storyId},
              binding
            );
            // Host-only, after replay checks and within the durable acceptance transaction.
            if (beforeCommit) {
              const result = beforeCommit(Object.freeze({...scope, text, inputId: task.input_id}));
              if (result !== undefined) throw TypeError('编号回合的受理钩子必须同步完成。');
            }
            db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(
              submissionKey(submissionId),
              JSON.stringify({
                ...binding,
                taskId: task.id,
                inputId: task.input_id,
                taskHash: fingerprint(task.input_json),
              })
            );
            store.setSetting(latestKey, {submissionId, turnId: task.id});
          });
        } catch (cause) {
          if (typeof cause?.code === 'string' && !cause.code.startsWith('ERR_')) throw cause;
          throw Object.assign(new Error('回合未能受理。', {cause}), {code: 'TURN_SUBMIT_FAILED'});
        }
        if (reused) return reused;
        // Only fresh, committed desktop input can cancel an in-flight contact.
        try {
          if (scope.room === 'desktop') {
            notifyDesktopUserActivity(studio, {roleId, content: text, images});
          }
        } catch {
          // Receipt already committed. Don't run the model if contact fencing failed.
          try {
            task = store.runtime.cancelTask(task.id, 'CONTACT_ACTIVITY_FAILED');
          } catch {
            /* preserve receipt */
          }
          return {...publicState({task, submissionId}), reused: false};
        }
        // The acknowledgement is durable even if scheduling is interrupted.
        try {
          runner.schedule(task).catch(() => {});
        } catch {
          /* runner recovery owns queued work */
        }
        return {...publicState({task, submissionId}), reused: false};
      },
      status(args = {}) {
        fields(args, ['turnId', 'submissionId']);
        const hasTurn = Object.hasOwn(args, 'turnId');
        const hasSubmission = Object.hasOwn(args, 'submissionId');
        if (
          (hasTurn && hasSubmission) ||
          (hasTurn && !validId(args.turnId)) ||
          (hasSubmission && !validId(args.submissionId))
        ) {
          throw argumentError();
        }
        assertBound();
        if (hasTurn || hasSubmission) {
          const found = hasTurn ? byTurn(args.turnId) : bySubmission(args.submissionId);
          return found ? publicState(found) : null;
        }
        const latest = readSettingJson(db, latestKey);
        if (!latest) return null;
        if (!validId(latest.submissionId) || !validId(latest.turnId)) throw recordError();
        const found = bySubmission(latest.submissionId);
        if (!found || found.task.id !== latest.turnId) throw recordError();
        return publicState(found);
      },
      read(args) {
        const {turnId} = fields(args, ['turnId']);
        if (!validId(turnId)) throw argumentError();
        assertBound();
        const found = byTurn(turnId);
        return found ? readOutputs(store, scope, found) : null;
      },
    });
  }

  _resolveScoped(raw, method, {continuity = null, resolveImages} = {}) {
    if (!isObject(raw)) throw scopeError('请先打开对应角色的私人对话。');
    const {roleId, room, conversationId, ...args} = raw;
    if (![roleId, room, conversationId].every(validId)) {
      throw scopeError('请先打开对应角色的私人对话。');
    }
    const match = prepareRead(
      this.studio.db.db,
      `SELECT id FROM conversations WHERE id=? AND role_id=? AND room=? AND channel='desktop'`
    ).get(conversationId, roleId, room);
    if (!match) throw scopeError('角色或对话已变化，请重新打开。');
    let beforeCommit;
    if (Object.hasOwn(args, 'draftRevision')) {
      const revision = args.draftRevision;
      if (!continuity || method !== 'submit' || typeof revision !== 'string' || !DRAFT_REVISION_TOKEN.test(revision)) {
        throw argumentError();
      }
      delete args.draftRevision;
      beforeCommit = accepted => continuity.consumeTurnDraft(accepted, revision);
    }
    return {api: this.bind({roleId, conversationId}, {beforeCommit, resolveImages}), args};
  }

  submitScoped(raw, options) {
    const {api, args} = this._resolveScoped(raw, 'submit', options);
    return api.submit(args);
  }

  statusScoped(raw) {
    const {api, args} = this._resolveScoped(raw, 'status');
    return api.status(args);
  }

  readScoped(raw) {
    const {api, args} = this._resolveScoped(raw, 'read');
    return api.read(args);
  }
}

export function createCoreTurnApi(studio, options, hooks) {
  return (studio.turns ?? new TurnService(studio)).bind(options, hooks);
}
