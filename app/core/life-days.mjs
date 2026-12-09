import {prepareRead} from './read-statement.mjs';
import {storyReceipt} from './story-evidence.mjs';

const OWNER = 'human:local-owner';
const ROOM = 'desktop';
const DAY = 86_400_000;
const SHANGHAI = 8 * 3_600_000;
const MAX_TIME = Date.UTC(9999, 11, 1);
const MAX_OFFSET = Object.freeze({week: 520, month: 120});
const PER_KIND = 6;
const SCAN_LIMIT = 120;
const TYPES = ['chat', 'memory', 'home', 'story', 'simulation'];
const ARG_FIELDS = new Set(['roleId', 'period', 'offset']);

const badArguments = () =>
  Object.assign(Error('回顾只接受当前角色和有效的周、月期数。'), {code: 'LIFE_DAYS_ARGUMENTS'});
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const isId = value =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 160 &&
  value === value.trim() &&
  value.isWellFormed() &&
  !/[\u0000-\u001f\u007f]/u.test(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0 && value < MAX_TIME;
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((value, index) => value === b[index]);
const localDay = at => new Date(at + SHANGHAI).toISOString().slice(0, 10);
const parse = value => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

function range(period, offset, now) {
  const local = new Date(now + SHANGHAI);
  if (period === 'week') {
    const today = Math.floor((now + SHANGHAI) / DAY) * DAY - SHANGHAI;
    const sinceMonday = (local.getUTCDay() + 6) % 7;
    const start = today - (sinceMonday + offset * 7) * DAY;
    const end = start + 7 * DAY;
    return {start, end, label: `${localDay(start)} 至 ${localDay(end - 1)}`};
  }
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth() - offset;
  const start = Date.UTC(year, month, 1) - SHANGHAI;
  const end = Date.UTC(year, month + 1, 1) - SHANGHAI;
  return {start, end, label: localDay(start).slice(0, 7)};
}

function excerpt(value, limit) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed()) return '';
  const text = Array.from(value);
  return text.length > limit ? text.slice(0, limit - 1).join('') + '…' : value;
}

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
      continue;
    for (const event of visit.events.slice(0, 42)) {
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
        continue;
      const label = event.source === 'live' ? '运行时记下' : '回家补记';
      const title = excerpt(event.title, 65),
        text = excerpt(event.text, 180);
      if (!title || !text) continue;
      const id = 'simulation:' + event.id;
      items.set(id, {id, kind: 'simulation', at, title: `小屋模拟 · ${label} · ${title}`, text, visitId: visit.id});
    }
  }
  return [...items.values()];
}

const order = (a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
function chronicle(items) {
  if (!items.length) return ['这段时间暂无可核对的记录。'];
  const highlights = TYPES.map(kind => items.find(item => item.kind === kind))
    .filter(Boolean)
    .sort((a, b) => order(b, a));
  return highlights
    .map(item => {
      const prefix = `${localDay(item.at)}，${item.title}`;
      return item.text ? `${prefix}：「${excerpt(item.text, 50)}」` : `${prefix}。`;
    })
    .concat(`按当前可核对记录生成，每种最多显示 ${PER_KIND} 条，选中记录可回查出处。`);
}

/** A trusted local display service. Every view rebuilds its bounded chronicle. */
export function createLifeDays(studio, {readAwayVisits} = {}) {
  const store = studio.db;
  const {db, memory} = store;
  return Object.freeze({
    view(args) {
      if (
        !isObject(args) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
        Reflect.ownKeys(args).some(
          key => !ARG_FIELDS.has(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(args, key), 'value')
        ) ||
        !Object.hasOwn(args, 'roleId') ||
        !Object.hasOwn(args, 'period')
      )
        throw badArguments();
      const {roleId, period, offset = 0} = args;
      if (
        typeof roleId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,100}$/u.test(roleId) ||
        !['week', 'month'].includes(period) ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > MAX_OFFSET[period]
      )
        throw badArguments();
      const now = store.now();
      if (!isTime(now)) throw badArguments();
      const {start, end, label} = range(period, offset, now);
      const frame = {period, offset, label};
      const empty = reason => ({...frame, items: [], chronicle: [reason], hasOlder: false});
      if (studio.closed || store.recoveryStatus()?.isolated === true) return empty('恢复副本仅保留隔离查阅。');
      try {
        return checkedRead(store, () => {
          const scope = activePrivateScope(store, roleId, now);
          if (!scope) return empty('原私聊的范围尚未确认，请回到原私聊核对。');
          const conversationId = scope.conversation.id;
          const audience = scope.conversation.audience_json;
          const common = {roleId, conversationId, room: ROOM};
          const trail = new Set();
          const source = id => {
            const checked = memory._checkedSource(id, scope, new Map(), trail);
            if (checked.source.audience_json !== audience || checked.metadata.webRead) return null;
            return checked;
          };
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
          function memoryItem(row, home) {
            if (!isTime(row.at)) return null;
            const checked = memory._checkedMemory(row.id, scope, new Map(), trail);
            const {claim} = checked;
            if (
              checked.audience_json !== audience ||
              checked.webDerived ||
              claim.kind !== 'observation' ||
              claim.operation ||
              !['observed_statement', 'system_evidence'].includes(claim.verification)
            )
              return null;
            const refs = parse(checked.source_ids_json);
            const text = excerpt(checked.content, 180);
            if (!Array.isArray(refs) || !text) return null;
            let origin = null,
              link = null;
            for (const ref of refs) {
              const checkedSource = source(ref.id);
              if (!checkedSource) return null;
              const {source: registered, body, metadata} = checkedSource;
              if (registered.kind === 'home_event') {
                if (
                  !home ||
                  origin ||
                  metadata.speaker !== 'world:home' ||
                  registered.created !== row.at ||
                  metadata.occurredAt !== row.at
                )
                  return null;
                origin = checkedSource;
              } else if (registered.kind === 'message') {
                const message = prepareRead(db, `SELECT m.id ${chatSource} AND m.id=?`).get(
                  conversationId,
                  roleId,
                  audience,
                  registered.ref_id
                );
                if (
                  !message ||
                  ![OWNER, 'role:' + roleId].includes(metadata.speaker) ||
                  metadata.transport !== 'desktop'
                )
                  return null;
              } else if (registered.kind === 'owner_note') {
                if (metadata.speaker !== OWNER) return null;
              } else if (registered.kind === 'role_choice_proposal') {
                if (
                  claim.creationMethod !== 'role_proposal_owner_accepted' ||
                  claim.proposal?.format !== 2 ||
                  metadata.speaker !== 'role:' + roleId
                )
                  return null;
              } else return null;
              if (body === checked.content || (!link && body.includes(checked.content))) link = registered;
            }
            if (home !== !!origin || !link || (!home && claim.verification !== 'observed_statement')) return null;
            const kind = home ? 'home' : 'memory';
            const title = home
              ? '已记录的家事'
              : claim.creationMethod === 'role_proposal_owner_accepted' && claim.proposal?.format === 2
                ? '已保留的角色选择'
                : '已保留的交流观察';
            return {
              ...common,
              id: kind + ':' + row.id,
              kind,
              at: row.at,
              title,
              text,
              sourceId: link.id,
              ...(link.kind === 'message' ? {messageId: link.ref_id} : {}),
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
          const simulations = localSimulations(readAwayVisits, roleId, now).sort(order);
          const readers = [
            [chatRows, [conversationId, roleId, audience], chat],
            [prepareRead(db, memorySql(false)), [roleId, scope.sceneId, audience], row => memoryItem(row, false)],
            [prepareRead(db, memorySql(true)), [roleId, scope.sceneId, audience], row => memoryItem(row, true)],
            [storyRows, [roleId, conversationId, scope.sceneId], story],
          ];
          function* collect(lower, upper, limit) {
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
                  if (++count === limit) break;
                }
              }
            }
            yield* simulations.filter(item => item.at >= lower && item.at < upper).slice(0, limit);
          }
          const items = [...collect(Math.max(0, start), Math.min(end, now + 1), PER_KIND)].sort(order);
          const searchFrom = Math.max(0, range(period, MAX_OFFSET[period], now).start);
          const hasOlder = offset < MAX_OFFSET[period] && !collect(searchFrom, start, 1).next().done;
          return {...frame, items, chronicle: chronicle(items), hasOlder};
        });
      } catch {
        return empty('部分资料或停用记录待核对，回顾暂未显示。');
      }
    },
  });
}
