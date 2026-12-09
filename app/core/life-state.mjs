import {isPrivateCandidate} from './offline-environment.mjs';
import {prepareRead} from './read-statement.mjs';
import {transaction} from './role-models.mjs';
import {readStoryWork, storyHash, storyKeys, storyReceipt, storySetting} from './story-evidence.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GOAL_LIFETIME = 3 * DAY;
const HABIT_WINDOW = 30 * DAY;
const MAX_FOLLOWUPS = 6;
const MAX_TIME = Date.UTC(9999, 11, 31);
const CONTROL_KEY = 'life.goal.control.v1:';
const OWNER = 'human:local-owner';
const statuses = Object.freeze({
  defer: 'deferred',
  resume: 'active',
  drop: 'dropped',
});
const editable = new Set(['active', 'deferred']);
const presentation = Object.freeze({
  active: {summary: '他想把这篇共创接着写。', pet: '想接着写', cue: '语气可以略带期待，照常回应。'},
  deferred: {summary: '他暂时把这件事放一放，原稿还在。', pet: '先放一放', cue: '语气可以平和从容，照常回应。'},
  completed: {summary: '他已经接着写完一稿。', pet: '写完一稿', cue: '语气可以轻松一点，照常回应。'},
  expired: {summary: '这件惦记已过期，原稿还在。'},
  dropped: {summary: '这件惦记已放下，原稿还在。'},
});
const error = (code, message) => Object.assign(new Error(message), {code});
const invalid = () => error('LIFE_STATE_EVIDENCE', '这件事的来源或状态需要重新核对。');
const isRecord = value =>
  value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const validId = value =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 160 &&
  value.isWellFormed() &&
  !/[\s\u0000-\u001f\u007f]/u.test(value);
const validTime = value => Number.isSafeInteger(value) && value > 0 && value <= MAX_TIME;
const positive = value => Number.isSafeInteger(value) && value > 0;
const validFields = (args, fields) =>
  isRecord(args) &&
  Reflect.ownKeys(args).length === fields.length &&
  fields.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(args, key) ?? {}, 'value'));
const dayInHome = time => Math.floor((time + 8 * HOUR) / DAY);
const blank = () => ({goal: null, mood: null, summary: '此刻没有可核对的惦记。', canControl: false, habit: null});

function validSignal(signal, roleId) {
  return (
    isRecord(signal) &&
    signal.roleId === roleId &&
    [signal.id, signal.conversationId, signal.storyId, signal.sourceId].every(validId) &&
    positive(signal.draftNumber) &&
    signal.draftNumber <= Number.MAX_SAFE_INTEGER - MAX_FOLLOWUPS &&
    positive(signal.sourceVersion) &&
    validTime(signal.at) &&
    signal.at <= MAX_TIME - GOAL_LIFETIME &&
    (signal.memoryId === undefined || validId(signal.memoryId))
  );
}

/**
 * Read the life-state projection from an accepted story choice and saved drafts.
 * The only independent state is the owner's control of that exact goal. Reads,
 * elapsed time and repeated opens never create new activity or advance a draft.
 */
export function createLifeState(studio, {acceptedStory = () => null} = {}) {
  if (typeof acceptedStory !== 'function') throw TypeError('生活状态需要同步的已采纳来源读取器。');
  const store = studio.db;
  const db = store.db;
  const memory = store.memory;
  const runtime = store.runtime;
  const unavailableProfile = () =>
    studio.closed ||
    store.recoveryStatus()?.isolated === true ||
    !!(store.setting('offline.profile', null) && !isPrivateCandidate(store));

  function privateScope(roleId, conversationId) {
    const row = prepareRead(
      db,
      `SELECT c.id FROM conversations c JOIN scenes s ON s.id=c.scene_id
      WHERE c.role_id=? AND c.room='desktop' AND c.channel='desktop' AND c.audience_verified=1
        AND s.kind='private' AND s.world_id IS NULL AND s.state='active'`
    ).get(roleId);
    // Only read an existing private conversation. The memory helper can initialize
    // a room when no row exists, so this check must precede that helper.
    if (row?.id !== conversationId) return null;
    const scope = memory.scope(roleId, 'desktop');
    const ownerAndRole = [OWNER, 'role:' + roleId].sort();
    if (
      !scope.verifiedAudience ||
      scope.conversation.id !== row.id ||
      scope.sceneState !== 'active' ||
      scope.audience.length !== 2 ||
      scope.activeMembers.length !== 2 ||
      !ownerAndRole.every(expected => scope.audience.includes(expected) && scope.activeMembers.includes(expected))
    )
      return null;
    return scope;
  }

  function checkReceipt(taskId, scope, storyId, number, trail) {
    const {event, draft, bindings} = storyReceipt(db, taskId);
    if (
      !draft ||
      event.roleId !== scope.roleId ||
      event.conversationId !== scope.conversation.id ||
      event.sceneId !== scope.sceneId ||
      event.storyId !== storyId ||
      event.draft.number !== number ||
      !validTime(event.created)
    )
      throw invalid();
    const proofs = new Map();
    for (const ref of bindings) {
      const {source} = memory._source(ref.sourceId, scope, proofs, trail);
      if (
        source.kind !== 'message' ||
        source.ref_id !== ref.messageId ||
        source.version !== ref.version ||
        source.body_hash !== ref.hash
      )
        throw invalid();
    }
    return event;
  }

  function checkOrigin(signal, scope, trail) {
    const rows = prepareRead(
      db,
      `SELECT t.task_id AS taskId FROM task_messages t
      JOIN messages m ON m.id=t.message_id
      JOIN content_sources s ON s.ref_id=m.id AND s.kind='message'
      WHERE t.phase='output' AND m.speaker='assistant' AND m.source='story-reply'
        AND s.id=? AND s.role_id=? AND s.conversation_id=? AND s.version=? LIMIT 2`
    ).all(signal.sourceId, scope.roleId, scope.conversation.id, signal.sourceVersion);
    if (rows.length !== 1) throw invalid();
    const origin = checkReceipt(rows[0].taskId, scope, signal.storyId, signal.draftNumber, trail);
    if (
      origin.reply.sourceId !== signal.sourceId ||
      origin.reply.version !== signal.sourceVersion ||
      origin.created > signal.at ||
      !['continue', 'revise'].includes(origin.fields.decision)
    )
      throw invalid();
    return origin;
  }

  function followups(scope, signal, work, origin, now, trail) {
    const next = signal.draftNumber + 1;
    if (work.draftCount < next) return {completion: null, habit: null};
    const rows = prepareRead(
      db,
      `SELECT taskId, number FROM (
      SELECT t.id AS taskId, CASE WHEN json_valid(r.value) THEN json_extract(r.value, '$.draft.number') END AS number
      FROM runtime_tasks t JOIN settings r ON r.key=?||t.id
      WHERE t.role_id=? AND t.conversation_id=? AND t.scene_id=? AND t.room='desktop' AND t.source='desktop'
        AND CASE WHEN json_valid(t.input_json) THEN json_extract(t.input_json, '$.story.id') END=?
    ) WHERE number BETWEEN ? AND ? ORDER BY number, taskId LIMIT ?`
    ).all(
      storyKeys.turn(''),
      scope.roleId,
      scope.conversation.id,
      scope.sceneId,
      signal.storyId,
      next,
      Math.min(work.draftCount, signal.draftNumber + MAX_FOLLOWUPS),
      MAX_FOLLOWUPS + 1
    );
    if (rows[0]?.number !== next || rows[1]?.number === next) throw invalid();

    // If the known next draft lost a proof, stop projecting the old goal too.
    // It must not revert to an active request to write a draft already saved.
    const first = checkReceipt(rows[0].taskId, scope, signal.storyId, next, trail);
    if (first.created < origin.created || first.created > now) throw invalid();
    const completion = first.created < signal.at + GOAL_LIFETIME ? first : null;
    const days = new Set();
    let count = 0;
    for (const [index, row] of rows.entries()) {
      if (!positive(row.number) || rows[index - 1]?.number === row.number || rows[index + 1]?.number === row.number)
        continue;
      try {
        const event = index === 0 ? first : checkReceipt(row.taskId, scope, signal.storyId, row.number, trail);
        if (event.created >= first.created && event.created <= now && now - event.created < HABIT_WINDOW) {
          days.add(dayInHome(event.created));
          count++;
        }
      } catch {
        /* A later unusable draft contributes no evidence of a habit. */
      }
    }
    return {completion, habit: days.size >= 2 ? {label: '会隔天接着写', count} : null};
  }

  function control(id, startedAt, expiresAt, now) {
    const key = CONTROL_KEY + id;
    const raw = store.setting(key, null);
    if (raw === null) return {key, status: 'active', revision: 0};
    if (
      raw?.format !== 1 ||
      raw.id !== id ||
      !Object.values(statuses).includes(raw.status) ||
      !positive(raw.revision) ||
      !validTime(raw.at) ||
      raw.at < startedAt ||
      raw.at >= expiresAt ||
      raw.at > now
    )
      throw invalid();
    return {key, status: raw.status, revision: raw.revision, at: raw.at};
  }

  function permitsControl(scope) {
    return (
      store.setting('safe.mode', null)?.active !== true &&
      !store.turnOrderStatus().externalBlocked &&
      !store.withdrawals.status({refresh: false}).blocked &&
      !runtime.scopes(scope.roleId, scope.sceneId).some(({type, id}) => runtime.control(type, id).paused)
    );
  }

  function inspect(roleId, conversationId) {
    try {
      if (unavailableProfile()) return null;
      return memory.withdrawalRead(() => {
        const now = runtime.now();
        if (!validTime(now)) return null;
        const signal = acceptedStory(roleId);
        if (
          !validSignal(signal, roleId) ||
          (conversationId !== undefined && signal.conversationId !== conversationId) ||
          signal.at > now
        )
          return null;
        const scope = privateScope(roleId, signal.conversationId);
        if (!scope || storySetting(db, storyKeys.head(signal.conversationId)) !== signal.storyId) return null;
        const work = readStoryWork(db, signal.storyId);
        if (
          work.roleId !== roleId ||
          work.conversationId !== signal.conversationId ||
          work.sceneId !== scope.sceneId ||
          work.sceneVersion !== scope.scene.version ||
          work.systemHold ||
          work.draftCount < signal.draftNumber
        )
          return null;
        const trail = new Set();
        const origin = checkOrigin(signal, scope, trail);
        let adopted;
        if (signal.memoryId) {
          const proofs = new Map();
          adopted = memory._memory(signal.memoryId, scope, proofs, trail);
          if (adopted.number !== 1 || !proofs.has('S:' + signal.sourceId)) throw invalid();
        }
        const id = storyHash([
          'life.goal.v1',
          signal.id,
          roleId,
          signal.conversationId,
          signal.storyId,
          signal.draftNumber,
          signal.sourceId,
          signal.sourceVersion,
          signal.at,
        ]);
        const startedAt = signal.at;
        const expiresAt = startedAt + GOAL_LIFETIME;
        const prior = control(id, startedAt, expiresAt, now);
        const {completion, habit} = followups(scope, signal, work, origin, now, trail);
        const status =
          prior.status === 'dropped'
            ? 'dropped'
            : completion
              ? 'completed'
              : now >= expiresAt
                ? 'expired'
                : prior.status;
        const permitted = permitsControl(scope);
        const goal = {
          id,
          status,
          title: '把这篇共创接着写',
          startedAt,
          expiresAt,
          draftNumber: status === 'completed' ? completion.draft.number : signal.draftNumber,
          progress: status === 'completed' ? 1 : 0,
          sourceId: signal.sourceId,
        };
        const entry = presentation[status];
        let mood = null;
        if (editable.has(status) || status === 'completed') {
          const finished = status === 'completed';
          const at = finished ? completion.created : startedAt;
          const strength = (finished ? 0.85 : 0.7) * 0.5 ** ((now - at) / DAY);
          if (strength >= 0.1)
            mood = {
              label: finished ? '满足' : status === 'deferred' ? '安静' : '期待',
              intensity: Math.round(strength * 1000) / 1000,
              at,
              reason: finished ? '同一篇共创保存了下一稿。' : '这次共创的续写选择已采纳。',
            };
        }
        return {
          view: {goal, mood, summary: entry.summary, canControl: permitted && editable.has(status), habit},
          prior,
          now,
          permitted,
          entry,
          origin,
          completion,
          memoryId: signal.memoryId,
          memoryVersionId: adopted?.id,
        };
      });
    } catch {
      return null;
    }
  }

  function view(args) {
    if (!validFields(args, ['roleId']) || !validId(args.roleId))
      throw error('LIFE_STATE_ARGUMENTS', '请选择要查看的伙伴。');
    return inspect(args.roleId)?.view ?? blank();
  }

  function change(args) {
    if (
      !validFields(args, ['roleId', 'goalId', 'action']) ||
      !validId(args.roleId) ||
      !validId(args.goalId) ||
      typeof args.action !== 'string' ||
      !Object.hasOwn(statuses, args.action)
    ) {
      throw error('LIFE_STATE_ARGUMENTS', '生活状态控制参数有误，请刷新后再试。');
    }
    if (unavailableProfile()) throw error('LIFE_STATE_READ_ONLY', '这份资料只供查看。');
    store.executionLock.assert();
    if (db.isTransaction) throw error('LIFE_STATE_BUSY', '请在当前资料操作结束后再试。');
    const status = statuses[args.action];
    const changed = transaction(db, () => {
      const current = inspect(args.roleId);
      if (!current || current.view.goal.id !== args.goalId)
        throw error('LIFE_STATE_CHANGED', '这件惦记已变化，请刷新后重新核对。');
      if (!current.permitted) throw error('LIFE_STATE_PAUSED', '当前生活状态只供查看。');
      if (current.view.goal.status === status) return false;
      if (!current.view.canControl || current.prior.revision >= Number.MAX_SAFE_INTEGER) {
        throw error('LIFE_STATE_FINISHED', '这件惦记已经结束。');
      }
      store.setSetting(current.prior.key, {
        format: 1,
        id: args.goalId,
        status,
        at: current.now,
        revision: current.prior.revision + 1,
      });
      return true;
    });
    if (changed) studio.update();
    return view({roleId: args.roleId});
  }

  function visibleSignal(current) {
    return (
      current?.permitted &&
      current.entry.cue &&
      (current.view.goal.status !== 'completed' || current.now - current.completion.created < GOAL_LIFETIME)
    );
  }

  function cue(args) {
    if (!validFields(args, ['roleId', 'conversationId']) || !validId(args.roleId) || !validId(args.conversationId))
      return null;
    const current = inspect(args.roleId, args.conversationId);
    if (!visibleSignal(current)) return null;
    const {goal} = current.view;
    const finished = goal.status === 'completed';
    const bindings = event => [event.input, event.reply, event.draft].map(ref => ref.sourceId);
    const sourceIds = [...new Set([...bindings(current.origin), ...(finished ? bindings(current.completion) : [])])];
    return {
      text: current.entry.cue,
      token: storyHash([
        'life.cue.v1',
        goal.id,
        goal.status,
        current.prior.revision,
        current.memoryVersionId ?? null,
        finished ? [current.completion.draft.sourceId, current.completion.draft.version] : null,
      ]),
      sourceIds,
      ...(current.memoryId ? {memoryId: current.memoryId} : {}),
    };
  }

  function petStatus(roleId) {
    if (!validId(roleId)) return null;
    const current = inspect(roleId);
    return visibleSignal(current) ? current.entry.pet : null;
  }

  return Object.freeze({view, change, cue, petStatus});
}
