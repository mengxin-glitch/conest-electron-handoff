// One verified projection of a bounded window of life records.
// The period review and 「他的今天」 both read through this single path, so the
// source, audience and withdrawal checks cannot drift apart. Reads never write.
import {prepareRead} from './read-statement.mjs';
import {storyReceipt} from './story-evidence.mjs';

const OWNER = 'human:local-owner';
const ROOM = 'desktop';
export const DAY = 86_400_000;
export const SHANGHAI = 8 * 3_600_000;
const MAX_TIME = Date.UTC(9999, 11, 1);
const SCAN_LIMIT = 120;

export const LIFE_VIEW_FAILURES = Object.freeze({
  isolated: 'LIFE_VIEW_ISOLATED',
  scope: 'LIFE_VIEW_SCOPE',
  unverified: 'LIFE_VIEW_UNVERIFIED',
});

export const LIFE_VIEW_MESSAGES = Object.freeze({
  [LIFE_VIEW_FAILURES.isolated]: '恢复副本仅保留隔离查阅。',
  [LIFE_VIEW_FAILURES.scope]: '原私聊的范围尚未确认，请回到原私聊核对。',
  [LIFE_VIEW_FAILURES.unverified]: '部分资料或停用记录待核对，回顾暂未显示。',
});

const FAILURE_CODES = new Set(Object.values(LIFE_VIEW_FAILURES));

const failure = code => Object.assign(Error(LIFE_VIEW_MESSAGES[code]), {code});

/** A tagged read failure the callers can tell apart from a genuinely empty window. */
export function knownFailure(error) {
  const code = error?.code;
  return FAILURE_CODES.has(code) ? {code, message: LIFE_VIEW_MESSAGES[code]} : null;
}

export const localDay = at => new Date(at + SHANGHAI).toISOString().slice(0, 10);
export const isTime = value => Number.isSafeInteger(value) && value >= 0 && value < MAX_TIME;
export const orderRecords = (a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function excerpt(value, limit) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed()) return '';
  const text = Array.from(value);
  return text.length > limit ? text.slice(0, limit - 1).join('') + '…' : value;
}

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const isId = value =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 160 &&
  value === value.trim() &&
  value.isWellFormed() &&
  !/[\u0000-\u001f\u007f]/u.test(value);
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((value, index) => value === b[index]);
const parse = value => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

function detailTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value)) return null;
  const at = Date.parse(value);
  return isTime(at) && new Date(at).toISOString() === value ? at : null;
}

function activePrivateScope(store, roleId, now) {
  const {db, memory} = store;
  // Never let a projection create a conversation for a missing or mismatched role.
  const existing = prepareRead(
    db,
    `SELECT c.id,c.scene_id,c.route_json,c.audience_json
    FROM conversations c JOIN roles r ON r.id=c.role_id JOIN scenes s ON s.id=c.scene_id
    WHERE r.id=? AND c.room='desktop' AND c.channel='desktop' AND c.audience_verified=1
      AND s.kind='private' AND s.world_id IS NULL AND s.state='active'`
  ).get(roleId);
  if (!existing) return null;
  const route = parse(existing.route_json),
    audience = [OWNER, 'role:' + roleId];
  if (
    !isObject(route) ||
    Object.keys(route).length !== 3 ||
    route.kind !== 'desktop' ||
    route.room !== ROOM ||
    route.owner !== OWNER ||
    !sameList(parse(existing.audience_json), audience)
  )
    return null;
  const scope = memory.scope(roleId, ROOM);
  if (
    scope.conversation.id !== existing.id ||
    scope.sceneId !== existing.scene_id ||
    !scope.verifiedAudience ||
    !sameList([...scope.activeMembers].sort(), audience)
  )
    return null;
  if (
    scope.members.some(
      member =>
        !Number.isSafeInteger(member.joined_version) ||
        member.joined_version < 1 ||
        member.joined_version > scope.scene.version
    )
  )
    return null;
  return {...scope, now};
}

// Read one consistent view, including the core's withdrawal proofs. If a ledger
// needs recovery, this viewer leaves it for the ordinary host to recover.
function checkedRead(store, fn) {
  const {db, memory, withdrawals} = store;
  if (db.isTransaction) throw Error('请在资料提交结束后查看回顾。');
  const readOnly = db.prepare('PRAGMA query_only').get().query_only === 1;
  if (!readOnly) db.exec('PRAGMA query_only=ON');
  try {
    db.exec('BEGIN');
    try {
      if (withdrawals?.managed({probe: true})) {
        const witness = withdrawals.journal.readWitness();
        const progress = prepareRead(db, 'SELECT applied_sequence,applied_hash FROM withdrawal_state WHERE id=1').get();
        if (
          witness.pending ||
          !witness.bindingConfirmed ||
          progress?.applied_sequence !== witness.sequence ||
          progress.applied_hash !== witness.headHash ||
          witness.databaseSequence !== witness.sequence
        ) {
          throw Error('独立停用记录待核对。');
        }
      }
      return memory.withdrawalRead(fn);
    } finally {
      db.exec('ROLLBACK');
    }
  } finally {
    if (!readOnly) db.exec('PRAGMA query_only=OFF');
  }
}

const ordinaryTaskMessage = `NOT EXISTS (
  SELECT 1 FROM task_messages tm JOIN runtime_tasks t ON t.id=tm.task_id
  WHERE tm.message_id=m.id AND (t.role_id<>m.role_id OR t.conversation_id<>s.conversation_id OR t.source<>'desktop'
    OR CASE WHEN json_valid(t.input_json) THEN (
      json_type(t.input_json,'$.family') IS NOT NULL OR
      (json_type(t.input_json,'$.action') IS NOT NULL AND
        COALESCE(json_extract(t.input_json,'$.action'),'')<>'chat_memory_candidate')
    ) ELSE 1 END)
)`;
const chatSource = `FROM messages m JOIN content_sources s
  ON s.kind='message' AND s.ref_id=m.id AND s.role_id=m.role_id
  WHERE s.conversation_id=? AND m.role_id=? AND s.audience_json=? AND s.status='active'
    AND m.room='desktop' AND m.source='desktop' AND m.speaker IN ('user','assistant')
    AND s.created=m.created AND ${ordinaryTaskMessage}`;
const homeRef = `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(v.source_ids_json) THEN v.source_ids_json ELSE '[]' END) ref
  JOIN content_sources origin ON origin.id=json_extract(CASE WHEN ref.type='object' THEN ref.value ELSE '{}' END,'$.id')
  WHERE origin.kind='home_event')`;
const memorySql = home => `SELECT m.id,m.created AS at FROM memories m
  JOIN memory_heads h ON h.memory_id=m.id
  JOIN memory_versions v ON v.id=h.version_id AND v.memory_id=m.id
  WHERE m.role_id=? AND m.room='desktop' AND m.status='active' AND v.status='active'
    AND v.scene_id=? AND v.audience_json=?
    AND CASE WHEN json_valid(v.claim_json) THEN json_extract(v.claim_json,'$.kind')='observation' ELSE 0 END
    AND ${home ? homeRef : 'NOT ' + homeRef}
    AND m.created>=? AND m.created<?
  ORDER BY m.created DESC,m.id LIMIT ?`;

/** A finished away visit only contributes events stamped inside its own window. */
function visitWindow(visit, roleId, now) {
  const start = detailTime(visit?.startedAt),
    end = detailTime(visit?.endedAt);
  if (
    !isId(visit?.id) ||
    visit.roleId !== roleId ||
    start === null ||
    end === null ||
    end < start ||
    end > now ||
    !Array.isArray(visit.events)
  )
    return null;
  return {start, end, events: visit.events};
}

function simulationItem(visit, event, {start, end}) {
  const at = detailTime(event?.at),
    filled = detailTime(event?.filledAt);
  if (
    !isId(event?.id) ||
    !event.id.startsWith(visit.id + ':') ||
    at === null ||
    filled === null ||
    at <= start ||
    at > end ||
    filled < at ||
    filled > end ||
    !['live', 'catchup'].includes(event.source)
  )
    return null;
  const label = event.source === 'live' ? '运行时记下' : '回家补记';
  const title = excerpt(event.title, 65),
    text = excerpt(event.text, 180);
  if (!title || !text) return null;
  const id = 'simulation:' + event.id;
  return {id, kind: 'simulation', at, title: `小屋模拟 · ${label} · ${title}`, text, visitId: visit.id};
}

function localSimulations(readAwayVisits, roleId, now) {
  if (typeof readAwayVisits !== 'function') return [];
  let visits;
  try {
    visits = readAwayVisits(roleId);
  } catch {
    return [];
  }
  if (!Array.isArray(visits)) return [];
  const items = new Map();
  for (const visit of visits.slice(0, 5)) {
    const window = visitWindow(visit, roleId, now);
    if (!window) continue;
    for (const event of window.events.slice(0, 42)) {
      const item = simulationItem(visit, event, window);
      if (item) items.set(item.id, item);
    }
  }
  return [...items.values()];
}

// A memory stays visible only while its claim is still a verified observation for
// the same audience; operations and web-derived claims never enter a view.
function usableClaim(checked, audience) {
  const {claim} = checked;
  if (
    checked.audience_json !== audience ||
    checked.webDerived ||
    claim.kind !== 'observation' ||
    claim.operation ||
    !['observed_statement', 'system_evidence'].includes(claim.verification)
  )
    return null;
  return claim;
}

function memoryTitle(claim, home) {
  if (home) return '已记录的家事';
  return claim.creationMethod === 'role_proposal_owner_accepted' && claim.proposal?.format === 2
    ? '已保留的角色选择'
    : '已保留的交流观察';
}

/**
 * The part one source reference plays in a memory: a home event is the recorded
 * origin, every other kind has to stay a re-openable statement of this chat.
 */
function refRole(view, checkedSource, content, at) {
  const {source: registered, metadata} = checkedSource;
  const {claim, home} = view;
  if (registered.kind === 'home_event')
    return !home || metadata.speaker !== 'world:home' || registered.created !== at || metadata.occurredAt !== at
      ? null
      : 'origin';
  if (registered.kind === 'message') {
    const message = prepareRead(view.db, `SELECT m.id ${chatSource} AND m.id=?`).get(
      view.conversationId,
      view.roleId,
      view.audience,
      registered.ref_id
    );
    return message && [OWNER, 'role:' + view.roleId].includes(metadata.speaker) && metadata.transport === 'desktop'
      ? 'link'
      : null;
  }
  if (registered.kind === 'owner_note') return metadata.speaker === OWNER ? 'link' : null;
  if (registered.kind !== 'role_choice_proposal') return null;
  return claim.creationMethod === 'role_proposal_owner_accepted' &&
    claim.proposal?.format === 2 &&
    metadata.speaker === 'role:' + view.roleId
    ? 'link'
    : null;
}

function memoryItem(view, row, home) {
  if (!isTime(row.at)) return null;
  const checked = view.memory._checkedMemory(row.id, view.scope, new Map(), view.trail);
  const claim = usableClaim(checked, view.audience);
  const refs = parse(checked.source_ids_json);
  const text = excerpt(checked.content, 180);
  if (!claim || !Array.isArray(refs) || !text) return null;
  const context = {...view, claim, home};
  let origin = null,
    link = null;
  for (const ref of refs) {
    const checkedSource = view.source(ref.id);
    if (!checkedSource) return null;
    const role = refRole(context, checkedSource, checked.content, row.at);
    if (!role || (role === 'origin' && origin)) return null;
    if (role === 'origin') origin = checkedSource;
    const {source: registered, body} = checkedSource;
    if (body === checked.content || (!link && body.includes(checked.content))) link = registered;
  }
  if (home !== !!origin || !link || (!home && claim.verification !== 'observed_statement')) return null;
  const kind = home ? 'home' : 'memory';
  return {
    ...view.common,
    id: kind + ':' + row.id,
    kind,
    at: row.at,
    title: memoryTitle(claim, home),
    text,
    sourceId: link.id,
    ...(link.kind === 'message' ? {messageId: link.ref_id} : {}),
  };
}

/**
 * Project every record that is still verifiable inside one closed time window.
 * Items keep their existing source ids so the caller can re-open the origin.
 */
function projectWindow(store, readAwayVisits, {roleId, start, end, now, limit, olderFrom}) {
  const {db, memory} = store;
  const scope = activePrivateScope(store, roleId, now);
  if (!scope) throw failure(LIFE_VIEW_FAILURES.scope);
  const conversationId = scope.conversation.id;
  const audience = scope.conversation.audience_json;
  const common = {roleId, conversationId, room: ROOM};
  const trail = new Set();
  const source = id => {
    const checked = memory._checkedSource(id, scope, new Map(), trail);
    if (checked.source.audience_json !== audience || checked.metadata.webRead) return null;
    return checked;
  };
  const view = {db, memory, scope, audience, conversationId, roleId, trail, source, common};
  function chat(row) {
    const checked = source(row.sourceId);
    const expected = row.speaker === 'user' ? OWNER : 'role:' + roleId;
    if (checked?.metadata.speaker !== expected || checked.metadata.transport !== 'desktop' || !isTime(row.at))
      return null;
    const text = excerpt(checked.body, 180);
    if (!text) return null;
    return {
      ...common,
      id: 'chat:' + row.id,
      kind: 'chat',
      at: row.at,
      title: row.speaker === 'user' ? '你在原私聊的原话' : '他在原私聊的回信',
      text,
      sourceId: row.sourceId,
      messageId: row.id,
    };
  }
  function story(row) {
    const receipt = storyReceipt(db, row.id),
      evt = receipt.event;
    const draft = evt.draft,
      title = excerpt(evt.planAfter?.title, 80);
    if (
      !draft ||
      !title ||
      !isTime(row.at) ||
      evt.created !== row.at ||
      evt.roleId !== roleId ||
      evt.conversationId !== conversationId ||
      evt.sceneId !== scope.sceneId ||
      !Number.isSafeInteger(draft.number) ||
      draft.number < 1 ||
      draft.number > receipt.work.draftCount
    )
      return null;
    for (const binding of receipt.bindings) {
      const checked = source(binding.sourceId);
      if (!checked || checked.source.version !== binding.version || checked.source.body_hash !== binding.hash)
        return null;
    }
    return {
      ...common,
      id: 'story:' + row.id,
      kind: 'story',
      at: row.at,
      title: `虚构共创《${title}》保存了第 ${draft.number} 稿`,
      storyId: evt.storyId,
      taskId: row.id,
    };
  }
  const chatRows = prepareRead(
    db,
    `SELECT m.id,m.created AS at,m.speaker,s.id AS sourceId ${chatSource}
    AND m.created>=? AND m.created<? ORDER BY m.created DESC,m.rowid DESC LIMIT ?`
  );
  const storyRows = prepareRead(
    db,
    `SELECT t.id,
    CASE WHEN json_valid(s.value) THEN json_extract(s.value,'$.created') END AS at
    FROM runtime_tasks t JOIN settings s ON s.key='story.turn.v1:'||t.id
    WHERE t.role_id=? AND t.conversation_id=? AND t.scene_id=? AND t.room='desktop'
      AND t.source='desktop' AND t.state='completed' AND t.model_state='completed'
      AND CASE WHEN json_valid(s.value) THEN json_type(s.value,'$.draft.number')='integer' ELSE 0 END
      AND at>=? AND at<? ORDER BY at DESC,t.id LIMIT ?`
  );
  const simulations = localSimulations(readAwayVisits, roleId, now).sort(orderRecords);
  const readers = [
    [chatRows, [conversationId, roleId, audience], chat],
    [prepareRead(db, memorySql(false)), [roleId, scope.sceneId, audience], row => memoryItem(view, row, false)],
    [prepareRead(db, memorySql(true)), [roleId, scope.sceneId, audience], row => memoryItem(view, row, true)],
    [storyRows, [roleId, conversationId, scope.sceneId], story],
  ];
  function* collect(lower, upper, cap) {
    if (lower >= upper) return;
    for (const [statement, keys, project] of readers) {
      let count = 0;
      for (const row of statement.all(...keys, lower, upper, SCAN_LIMIT)) {
        let item;
        try {
          item = project(row);
        } catch {
          continue;
        }
        if (item) {
          yield item;
          if (++count === cap) break;
        }
      }
    }
    yield* simulations.filter(item => item.at >= lower && item.at < upper).slice(0, cap);
  }
  const items = [...collect(Math.max(0, start), Math.min(end, now + 1), limit)].sort(orderRecords);
  const hasOlder = isTime(olderFrom) && !collect(Math.max(0, olderFrom), start, 1).next().done;
  return {items, hasOlder};
}

/**
 * @param {object} studio Studio instance; `studio.db` owns the verified store.
 * @param {{readAwayVisits?: (roleId: string) => unknown[]}} options
 */
export function createLifeRecords(studio, {readAwayVisits} = {}) {
  const store = studio.db;
  return Object.freeze({
    /**
     * @param {{roleId: string, start: number, end: number, now: number, limit: number,
     *   olderFrom?: number | null}} window
     */
    read({roleId, start, end, now, limit, olderFrom = null}) {
      if (studio.closed || store.recoveryStatus()?.isolated === true) throw failure(LIFE_VIEW_FAILURES.isolated);
      try {
        return checkedRead(store, () =>
          projectWindow(store, readAwayVisits, {roleId, start, end, now, limit, olderFrom})
        );
      } catch (error) {
        if (knownFailure(error)) throw error;
        throw failure(LIFE_VIEW_FAILURES.unverified);
      }
    },
  });
}
