import {randomUUID} from 'node:crypto';
import {isPrivateCandidate} from '../core/offline-environment.mjs';
import {contentHash} from '../core/memory-policy.mjs';
import {transaction} from '../core/role-models.mjs';
import {safeModeStatus} from '../core/safe-mode.mjs';

// Keep the daily .4 wire format and stored draft keys.
const PAGE_SIZE = 60;
const SEARCH_SIZE = 24;
const CONTEXT_SIZE = 20;
const RECAP_PER_DAY = 6;
const DAY = 86_400_000;
const LOCAL_OFFSET = 8 * 3_600_000;
const MAX_DRAFT_LENGTH = 10000;
const TOKEN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const KEY_PREFIX = 'conest.draft.v1:';
const RESUME_KEY = 'conest.workspace.privateResume.v1';
const SCOPE_FIELDS = ['roleId', 'room', 'conversationId'];
const OWNER = 'human:local-owner';
const error = (code, message) => Object.assign(Error(message), {code});
const invalidScope = () => error('PRIVATE_SCOPE', '这份记录不属于选中的本机私聊。');
const draftChanged = () => error('DRAFT_CHANGED', '当前草稿已经变化，请核对输入框后再发送。');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);
const isRevision = value => typeof value === 'string' && TOKEN.test(value);

function identifier(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 160 &&
    value.trim() === value &&
    value.isWellFormed() &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function requireFields(args, extra) {
  const allowed = new Set([...SCOPE_FIELDS, ...extra]);
  if (
    !object(args) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
    Reflect.ownKeys(args).some(key => !allowed.has(key) || !own(Object.getOwnPropertyDescriptor(args, key), 'value')) ||
    !SCOPE_FIELDS.every(field => own(args, field) && identifier(args[field]))
  )
    throw invalidScope();
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const validDraft = text =>
  typeof text === 'string' &&
  text.length <= MAX_DRAFT_LENGTH &&
  text.isWellFormed() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text);
const storedDraft = row => row?.format === 1 && isRevision(row.revision) && validDraft(row.text);
const sameList = (raw, expected) =>
  Array.isArray(raw) && raw.length === expected.length && raw.every((item, index) => item === expected[index]);
const sourceFields =
  's.id AS sourceId,s.status AS sourceStatus,s.body_hash AS sourceHash,s.metadata_json AS sourceMetadata';
const messageFields = `m.rowid AS sequence,m.id,m.role_id,m.room,m.speaker,m.content,m.source,m.created,${sourceFields}`;
// Schema 12 keeps the conversation ID on the message's registry entry. Join it
// explicitly. role_id+room alone is insufficient to identify an original quote.
const messageSource =
  "FROM messages m JOIN content_sources s ON s.kind='message' AND s.ref_id=m.id AND s.role_id=m.role_id";
const inScope =
  "WHERE s.conversation_id=? AND m.role_id=? AND m.room=? AND s.audience_json=? AND m.source<>'memory-proposal'";
const olderThan = 'AND (m.created,m.rowid) < (?,?)';
const newerThan = 'AND (m.created,m.rowid) > (?,?)';
const newestFirst = 'ORDER BY m.created DESC,m.rowid DESC LIMIT ?';
const oldestFirst = 'ORDER BY m.created,m.rowid LIMIT ?';

function checkedBody(row) {
  return (
    typeof row.content === 'string' &&
    parse(row.sourceMetadata)?.messageSpeaker === row.speaker &&
    contentHash(row.content) === row.sourceHash
  );
}

// A registered restore may supply its read-only db without opening a second
// Store. In that case history is archival, and no quote claims current usability.
export function createContinuityService(studio, {readOnly = false} = {}) {
  const store = studio.db;
  const db = store.db;
  const conversation =
    db.prepare(`SELECT c.id,c.role_id,c.room,c.scene_id,c.route_json,c.audience_json,s.kind,s.world_id,s.state
    FROM conversations c JOIN roles r ON r.id=c.role_id JOIN scenes s ON s.id=c.scene_id
    WHERE c.id=? AND c.role_id=? AND c.room=? AND c.channel='desktop' AND c.audience_verified=1
      AND ((s.kind='private' AND s.world_id IS NULL) OR (s.kind='fiction' AND s.world_id IS NOT NULL))
      AND s.state IN ('active','closed')`);
  const members = db.prepare(
    "SELECT principal FROM scene_members WHERE scene_id=? AND state='active' ORDER BY principal"
  );
  const keyArgs = scope => [scope.id, scope.role_id, scope.room, scope.audience_json];
  // Preserve the isolation window's existing distinction between chat history
  // and story drafts, whose source bindings are checked by its story reader.
  const historyScope =
    readOnly || store.recoveryStatus()?.isolated === true
      ? `${inScope} AND m.source<>'story-draft' AND m.speaker IN ('user','assistant')`
      : inScope;
  const message = db.prepare(`SELECT ${messageFields} ${messageSource} ${historyScope} AND m.id=?`);
  const recent = db.prepare(`SELECT ${messageFields} ${messageSource} ${historyScope} ${newestFirst}`);
  const older = db.prepare(`SELECT ${messageFields} ${messageSource} ${historyScope} ${olderThan} ${newestFirst}`);
  const newer = db.prepare(`SELECT ${messageFields} ${messageSource} ${historyScope} ${newerThan} ${oldestFirst}`);
  const position = 'instr(lower(m.content),lower(needle.phrase))';
  // Wildcards and punctuation are literal. Bound cursors and search terms never
  // enter a model request.
  const searchStatement = cursor =>
    db.prepare(`WITH needle(phrase) AS (VALUES (?)), hits AS (
    SELECT ${messageFields},needle.phrase,${position} AS pos
    ${messageSource} CROSS JOIN needle ${historyScope} AND ${position}>0 ${cursor} ${newestFirst}
  ) SELECT *,substr(content,max(1,pos-38),length(phrase)+92) AS excerpt,
    length(content)>max(1,pos-38)+length(phrase)+91 AS tail
    FROM hits ORDER BY created DESC,sequence DESC`);
  // The actual source transport must be a desktop exchange. Exclude specialized
  // task inputs/outputs (e.g. web study and fiction work) even if they reuse that
  // transport. The public reply of a per-turn candidate is kept in history.
  const recapRows = db.prepare(`SELECT ${messageFields} ${messageSource} ${inScope}
    AND m.source='desktop' AND m.speaker IN ('user','assistant') AND s.status='active'
    AND m.created>=? AND m.created<=?
    AND NOT EXISTS (SELECT 1 FROM task_messages tm JOIN runtime_tasks t ON t.id=tm.task_id
      WHERE tm.message_id=m.id AND (t.role_id<>m.role_id OR t.conversation_id<>s.conversation_id
        OR t.source<>'desktop' OR CASE WHEN json_valid(t.input_json)
          THEN json_type(t.input_json,'$.action') IS NOT NULL OR json_type(t.input_json,'$.family') IS NOT NULL
          ELSE 1 END))
    ORDER BY m.created DESC,m.rowid DESC`);
  const searchRecent = searchStatement('');
  const searchOlder = searchStatement(olderThan);
  const settingRow = db.prepare('SELECT value FROM settings WHERE key=?');
  const isolation = () => readOnly || store.recoveryStatus()?.isolated === true;

  function scope(args, extra = []) {
    requireFields(args, extra);
    const found = conversation.get(args.conversationId, args.roleId, args.room);
    if (!found || (isolation() && found.kind !== 'private')) throw invalidScope();
    const route = parse(found.route_json),
      audience = [OWNER, 'role:' + found.role_id];
    if (
      !object(route) ||
      Object.keys(route).length !== 3 ||
      route.kind !== 'desktop' ||
      route.room !== found.room ||
      route.owner !== OWNER ||
      !sameList(parse(found.audience_json), audience) ||
      !sameList(
        members.all(found.scene_id).map(row => row.principal),
        audience
      )
    )
      throw invalidScope();
    return found;
  }

  function anchor(found, id) {
    if (!identifier(id)) throw error('PRIVATE_HISTORY_CURSOR', '消息定位无效，请重试。');
    const entry = message.get(...keyArgs(found), id);
    if (!entry || !checkedBody(entry)) throw error('PRIVATE_HISTORY_CURSOR', '没有找到这段私聊里的原话。');
    return entry;
  }

  // Use one synchronous core read per result. BEGIN keeps lookup of known
  // conversations inside an existing transaction. Refuse an overlay that would
  // require modifying the main database during an inspection.
  function checkedRead(work) {
    if (isolation()) return work(false);
    const safe = safeModeStatus(store).active;
    if (safe && store.withdrawals.managed({probe: true})) {
      // Core ledger recovery can finish a pending witness write. A safe-mode
      // inspection should instead display local archival history in this case.
      try {
        const witness = store.withdrawals.journal.readWitness();
        const progress = db.prepare('SELECT applied_sequence,applied_hash FROM withdrawal_state WHERE id=1').get();
        if (
          witness.pending ||
          !witness.bindingConfirmed ||
          progress?.applied_sequence !== witness.sequence ||
          progress.applied_hash !== witness.headHash ||
          witness.databaseSequence !== witness.sequence
        )
          return work(false);
      } catch {
        return work(false);
      }
    }
    // The function never yields and READ operations may be nested by the host.
    let ran = false;
    const run = () => {
      ran = true;
      return work(true);
    };
    const readTransaction = fn => {
      if (db.isTransaction) return fn();
      db.exec('BEGIN');
      try {
        return fn();
      } finally {
        db.exec('ROLLBACK');
      }
    };
    try {
      if (!safe) return store.memory.withdrawalRead(() => readTransaction(run));
      const alreadyReadOnly = db.prepare('PRAGMA query_only').get().query_only === 1;
      if (!alreadyReadOnly) db.exec('PRAGMA query_only=ON');
      try {
        return readTransaction(() => store.memory.withdrawalRead(run));
      } finally {
        if (!alreadyReadOnly) db.exec('PRAGMA query_only=OFF');
      }
    } catch (cause) {
      if (ran) throw cause;
      return work(false);
    }
  }

  function currentSource(found, row, enabled, validation) {
    if (!enabled || found.state !== 'active' || row.sourceStatus !== 'active') return null;
    try {
      validation.scope ??= store.memory.scope(found.role_id, found.room);
      if (validation.scope.conversation.id !== found.id || validation.scope.sceneId !== found.scene_id) return null;
      const checked = store.memory._checkedSource(row.sourceId, validation.scope, new Map(), validation.trail);
      const expected = row.speaker === 'assistant' ? 'role:' + found.role_id : OWNER;
      return checked.source.kind === 'message' && checked.metadata.speaker === expected && checked.body === row.content
        ? checked
        : null;
    } catch {
      return null;
    }
  }

  function present(found, rows) {
    const validation = {trail: new Set()};
    return checkedRead(enabled =>
      rows.filter(checkedBody).map(row => {
        const recallState = currentSource(found, row, enabled, validation)
          ? 'available'
          : row.sourceStatus === 'needs_review'
            ? 'needs_review'
            : 'unavailable';
        const {sequence, id, role_id, room, speaker, content, source, created} = row;
        return {sequence, id, role_id, room, speaker, content, source, created, recallState};
      })
    );
  }

  function editable(found) {
    return (
      !studio.closed &&
      found.state === 'active' &&
      !isolation() &&
      !safeModeStatus(store).active &&
      !(store.setting('offline.profile', null) && !studio.simulation?.active() && !isPrivateCandidate(store))
    );
  }

  function readDraft(found) {
    const item = parse(settingRow.get(KEY_PREFIX + found.id)?.value);
    return storedDraft(item) ? item : null;
  }

  function draftView(found, current = readDraft(found)) {
    return {text: current?.text ?? '', revision: current?.revision ?? null, editable: editable(found)};
  }

  function consumeDraft(args, revision, text) {
    if (!db.isTransaction || !isRevision(revision)) throw draftChanged();
    const found = scope(args);
    const prior = readDraft(found);
    if (!editable(found) || prior?.revision !== revision || prior.text !== text) throw draftChanged();
    db.prepare('DELETE FROM settings WHERE key=?').run(KEY_PREFIX + found.id);
  }

  function resumeScope(args) {
    const found = scope(args);
    if (found.kind !== 'private' || !editable(found)) throw invalidScope();
    return {roleId: found.role_id, room: found.room, conversationId: found.id};
  }

  return {
    getResume() {
      if (isolation() || safeModeStatus(store).active) return {scope: null};
      const saved = settingRow.get(RESUME_KEY);
      if (!saved) return null;
      const selected = parse(saved.value);
      if (!selected) return {scope: null};
      try {
        return {scope: resumeScope(selected)};
      } catch (cause) {
        if (cause.code !== 'PRIVATE_SCOPE') throw cause;
        return {scope: null};
      }
    },
    putResume(selected) {
      if (isolation()) throw invalidScope();
      const checked = selected === null ? null : resumeScope(selected);
      store.executionLock.assert();
      if (settingRow.get(RESUME_KEY)?.value !== JSON.stringify(checked)) store.setSetting(RESUME_KEY, checked);
      return {scope: checked};
    },
    page(args) {
      const found = scope(args, ['before']);
      const mark = args.before == null ? null : anchor(found, args.before);
      const rows = mark
        ? older.all(...keyArgs(found), mark.created, mark.sequence, PAGE_SIZE + 1)
        : recent.all(...keyArgs(found), PAGE_SIZE + 1);
      const page = rows.slice(0, PAGE_SIZE).reverse();
      return {
        messages: present(found, page),
        older: rows.length > PAGE_SIZE ? (page.find(checkedBody)?.id ?? null) : null,
      };
    },
    search(args) {
      const found = scope(args, ['query', 'before']);
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query || query.length > 100 || !query.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(query)) {
        throw error('PRIVATE_HISTORY_QUERY', '请输入 1 至 100 个字查找原话。');
      }
      const mark = args.before == null ? null : anchor(found, args.before);
      const rows = mark
        ? searchOlder.all(query, ...keyArgs(found), mark.created, mark.sequence, SEARCH_SIZE + 1)
        : searchRecent.all(query, ...keyArgs(found), SEARCH_SIZE + 1);
      const results = rows
        .slice(0, SEARCH_SIZE)
        .filter(checkedBody)
        .map(row => ({
          id: row.id,
          created: row.created,
          speaker: row.speaker,
          snippet: (row.pos > 39 ? '…' : '') + row.excerpt + (row.tail ? '…' : ''),
        }));
      return {results, older: rows.length > SEARCH_SIZE ? (results.at(-1)?.id ?? null) : null};
    },
    around(args) {
      const found = scope(args, ['messageId']);
      const mark = anchor(found, args.messageId);
      const previous = older.all(...keyArgs(found), mark.created, mark.sequence, CONTEXT_SIZE + 1);
      const next = newer.all(...keyArgs(found), mark.created, mark.sequence, CONTEXT_SIZE + 1);
      const page = [...previous.slice(0, CONTEXT_SIZE).reverse(), mark, ...next.slice(0, CONTEXT_SIZE)];
      return {
        messages: present(found, page),
        older: previous.length > CONTEXT_SIZE ? (page.find(checkedBody)?.id ?? null) : null,
        newer: next.length > CONTEXT_SIZE ? (page.findLast(checkedBody)?.id ?? null) : null,
      };
    },
    recap(args) {
      const found = scope(args, ['days']);
      const days = args.days === undefined ? 7 : args.days;
      if (!Number.isInteger(days) || days < 1 || days > 14)
        throw error('PRIVATE_HISTORY_DAYS', '回顾天数须为 1 至 14。');
      if (found.kind !== 'private' || found.state !== 'active' || isolation()) return {days: []};
      const now = store.now();
      const since = (Math.floor((now + LOCAL_OFFSET) / DAY) - days + 1) * DAY - LOCAL_OFFSET;
      const byDay = new Map(),
        validation = {trail: new Set()};
      return checkedRead(enabled => {
        if (!enabled) return {days: []};
        for (const row of recapRows.iterate(...keyArgs(found), since, now)) {
          const checked = currentSource(found, row, enabled, validation);
          if (!checked || checked.metadata.transport !== 'desktop') continue;
          const date = new Date(row.created + LOCAL_OFFSET).toISOString().slice(0, 10);
          if (!byDay.has(date)) byDay.set(date, {date, items: [], omitted: 0});
          const bucket = byDay.get(date);
          if (bucket.items.length === RECAP_PER_DAY) bucket.omitted++;
          else
            bucket.items.push({
              messageId: row.id,
              sourceId: row.sourceId,
              text: checked.body,
              speaker: row.speaker,
              at: row.created,
            });
        }
        return {days: [...byDay.values()].map(day => ({...day, items: day.items.reverse()}))};
      });
    },
    getDraft(args) {
      return draftView(scope(args));
    },
    putDraft(args) {
      const found = scope(args, ['text']);
      if (!editable(found)) throw error('PRIVATE_READ_ONLY', '这段私聊目前只供查看，草稿没有改动。');
      if (!validDraft(args.text)) throw error('DRAFT_TEXT', '草稿须在 10000 个字符以内。');
      store.executionLock.assert();
      return transaction(db, () => {
        const current = readDraft(found);
        if (!args.text) {
          db.prepare('DELETE FROM settings WHERE key=?').run(KEY_PREFIX + found.id);
          return draftView(found, null);
        }
        if (current?.text === args.text) return draftView(found, current);
        const next = {format: 1, text: args.text, revision: randomUUID(), updatedAt: store.now()};
        store.setSetting(KEY_PREFIX + found.id, next);
        return draftView(found, next);
      });
    },
    prepareDraftConsumption(args, room) {
      if (!own(args, 'draftRevision') && !own(args, 'draftConversationId')) return undefined;
      const request = {roleId: args.roleId, room, conversationId: args.draftConversationId};
      const found = scope(request);
      const prior = readDraft(found);
      if (
        !editable(found) ||
        !isRevision(args.draftRevision) ||
        prior?.revision !== args.draftRevision ||
        prior.text !== args.content
      )
        throw draftChanged();
      return accepted => {
        if (
          accepted.id !== found.id ||
          accepted.role_id !== found.role_id ||
          accepted.room !== found.room ||
          accepted.scene_id !== found.scene_id
        )
          throw invalidScope();
        consumeDraft(request, args.draftRevision, args.content);
      };
    },
    consumeTurnDraft(accepted, revision) {
      // Called only by the trusted renderer host after numbered turn dedup.
      consumeDraft(
        {roleId: accepted.roleId, room: accepted.room, conversationId: accepted.conversationId},
        revision,
        accepted.text
      );
    },
  };
}

export const PRIVATE_READ_METHODS = Object.freeze({
  'private.history.page': 'page',
  'private.history.search': 'search',
  'private.history.around': 'around',
  'private.history.recap': 'recap',
  'private.draft.get': 'getDraft',
});
