import {randomUUID} from 'node:crypto';

const PAGE_SIZE = 60;
const SEARCH_SIZE = 24;
const CONTEXT_SIZE = 20;
const MAX_DRAFT_LENGTH = 10000;
const TOKEN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const KEY_PREFIX = 'conest.draft.v1:';
const SCOPE_FIELDS = ['roleId', 'room', 'conversationId'];

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function requireFields(args, extra) {
  const allowed = new Set([...SCOPE_FIELDS, ...extra]);
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !allowed.has(key)) ||
    !SCOPE_FIELDS.every(field => identifier(args[field]))) {
    throw new Error('请重新打开这段本机私聊。');
  }
}

const validDraft = text => typeof text === 'string' && text.length <= MAX_DRAFT_LENGTH &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text);
const storedDraft = row => row?.format === 1 && typeof row.revision === 'string' && TOKEN.test(row.revision) && validDraft(row.text);

export function createContinuityService(studio) {
  const store = studio.db;
  const db = store.db;
  const conversation = db.prepare(`SELECT c.id,c.role_id,c.room,c.route_json,s.state
    FROM conversations c JOIN scenes s ON s.id=c.scene_id
    WHERE c.id=? AND c.role_id=? AND c.room=? AND c.channel='desktop'
      AND c.audience_verified=1 AND s.kind IN ('private','fiction')`);
  const message = db.prepare(`SELECT rowid AS sequence,id,role_id,room,speaker,content,source,created
    FROM messages WHERE role_id=? AND room=? AND id=? AND source<>'memory-proposal'`);
  const recallSource = db.prepare(`SELECT id,status FROM content_sources
    WHERE kind='message' AND ref_id=? AND role_id=? AND conversation_id=?`);
  const selectMessages = 'SELECT m.rowid AS sequence,m.id,m.role_id,m.room,m.speaker,m.content,m.source,m.created';
  const inScope = "FROM messages m WHERE m.role_id=? AND m.room=? AND m.source<>'memory-proposal'";
  const olderThan = 'AND (m.created,m.rowid) < (?,?)';
  const newerThan = 'AND (m.created,m.rowid) > (?,?)';
  const newestFirst = 'ORDER BY m.created DESC,m.rowid DESC LIMIT ?';
  const oldestFirst = 'ORDER BY m.created,m.rowid LIMIT ?';
  const recent = db.prepare(`${selectMessages} ${inScope} ${newestFirst}`);
  const older = db.prepare(`${selectMessages} ${inScope} ${olderThan} ${newestFirst}`);
  const newer = db.prepare(`${selectMessages} ${inScope} ${newerThan} ${oldestFirst}`);
  const position = 'instr(lower(m.content),lower(needle.phrase))';
  // Queries and cursor marks are bound values. Percent signs and underscores are
  // plain characters, and searching never adds text to the model context.
  const searchStatement = cursor => db.prepare(`WITH needle(phrase) AS (VALUES (?)), hits AS (
    SELECT m.id,m.speaker,m.created,m.rowid AS sequence,m.content,needle.phrase,${position} AS pos
    FROM messages m CROSS JOIN needle
    WHERE m.role_id=? AND m.room=? AND m.source<>'memory-proposal' AND ${position}>0
    ${cursor} ${newestFirst}
  ) SELECT id,speaker,created,pos,
    substr(content,max(1,pos-38),length(phrase)+92) AS excerpt,
    length(content)>max(1,pos-38)+length(phrase)+91 AS tail
    FROM hits ORDER BY created DESC,sequence DESC`);
  const searchRecent = searchStatement('');
  const searchOlder = searchStatement(olderThan);
  const deleteDraft = db.prepare('DELETE FROM settings WHERE key=?');

  function scope(args, extra = []) {
    requireFields(args, extra);
    const found = conversation.get(args.conversationId, args.roleId, args.room);
    let route;
    if (found) try { route = JSON.parse(found.route_json); } catch { /* Unverified route. */ }
    if (!found || route?.kind !== 'desktop' || route.room !== found.room || route.owner !== 'human:local-owner') {
      throw new Error('这份记录不属于选中的本机私聊。');
    }
    return found;
  }

  function anchor(found, id) {
    if (!identifier(id)) throw new Error('消息定位无效，请重试。');
    const entry = message.get(found.role_id, found.room, id);
    if (!entry) throw new Error('没有找到这段私聊里的原话。');
    return entry;
  }

  function present(found, row) {
    const source = recallSource.get(row.id, found.role_id, found.id);
    let recallState = source?.status === 'needs_review' ? 'needs_review' : 'unavailable';
    try {
      if (source) {
        // Match the original history's source status. Audit visibility does not
        // grant recall or make this data available in another room.
        store.memory.readSourceForContext(found.role_id, found.room, source.id);
        recallState = 'available';
      }
    } catch { /* Retain the local historical message and its original status. */ }
    return {...row, recallState};
  }

  function editable(found) {
    return !studio.closed && found.state === 'active' && !store.recoveryStatus()?.isolated &&
      !(store.setting('offline.profile', null) && !studio.simulation?.active());
  }

  function readDraft(found) {
    try {
      const item = store.setting(KEY_PREFIX + found.id, null);
      return storedDraft(item) ? item : null;
    } catch { return null; }
  }

  function draftView(found, current = readDraft(found)) {
    return {text: current?.text ?? '', revision: current?.revision ?? null, editable: editable(found)};
  }

  return {
    page(args) {
      const found = scope(args, ['before']);
      const mark = args.before === undefined || args.before === null ? null : anchor(found, args.before);
      const rows = mark ? older.all(found.role_id, found.room, mark.created, mark.sequence, PAGE_SIZE + 1)
        : recent.all(found.role_id, found.room, PAGE_SIZE + 1);
      const page = rows.slice(0, PAGE_SIZE).reverse();
      return {messages: page.map(row => present(found, row)), older: rows.length > PAGE_SIZE ? page[0].id : null};
    },
    search(args) {
      const found = scope(args, ['query', 'before']);
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query || query.length > 100 || /[\u0000-\u001f\u007f]/u.test(query)) throw new Error('请输入 1 至 100 个字查找原话。');
      const mark = args.before === undefined || args.before === null ? null : anchor(found, args.before);
      const rows = mark ? searchOlder.all(query, found.role_id, found.room, mark.created, mark.sequence, SEARCH_SIZE + 1)
        : searchRecent.all(query, found.role_id, found.room, SEARCH_SIZE + 1);
      const results = rows.slice(0, SEARCH_SIZE).map(row => ({
        id: row.id, created: row.created, speaker: row.speaker,
        snippet: (row.pos > 39 ? '…' : '') + row.excerpt + (row.tail ? '…' : ''),
      }));
      return {results, older: rows.length > SEARCH_SIZE ? results.at(-1).id : null};
    },
    around(args) {
      const found = scope(args, ['messageId']);
      const mark = anchor(found, args.messageId);
      const previous = older.all(found.role_id, found.room, mark.created, mark.sequence, CONTEXT_SIZE + 1);
      const next = newer.all(found.role_id, found.room, mark.created, mark.sequence, CONTEXT_SIZE + 1);
      const page = [...previous.slice(0, CONTEXT_SIZE).reverse(), mark, ...next.slice(0, CONTEXT_SIZE)];
      return {messages: page.map(row => present(found, row)), older: previous.length > CONTEXT_SIZE ? page[0].id : null,
        newer: next.length > CONTEXT_SIZE ? page.at(-1).id : null};
    },
    getDraft(args) { return draftView(scope(args)); },
    putDraft(args) {
      const found = scope(args, ['text']);
      if (!editable(found)) throw new Error('这段私聊目前只供查看，草稿没有改动。');
      if (!validDraft(args.text)) throw new Error('草稿须在 10000 个字符以内。');
      store.executionLock.assert();
      const current = readDraft(found);
      if (!args.text) {
        deleteDraft.run(KEY_PREFIX + found.id);
        return draftView(found, null);
      }
      if (current?.text === args.text) return draftView(found, current);
      const next = {format:1, text:args.text, revision:randomUUID(), updatedAt:store.now()};
      store.setSetting(KEY_PREFIX + found.id, next);
      return draftView(found, next);
    },
    prepareDraftConsumption(args, room) {
      if (!Object.hasOwn(args, 'draftRevision') && !Object.hasOwn(args, 'draftConversationId')) return undefined;
      const found = scope({roleId:args.roleId, room, conversationId:args.draftConversationId});
      const prior = readDraft(found);
      if (!editable(found) || !prior || prior.revision !== args.draftRevision || prior.text !== args.content) {
        throw new Error('当前草稿已经变化，请核对输入框后再发送。');
      }
      // TaskRunner invokes only after registering the new message and task, in
      // the same transaction. A rollback restores the draft along with them.
      return accepted => {
        if (!db.isTransaction || accepted.id !== found.id || accepted.role_id !== found.role_id || accepted.room !== found.room) {
          throw new Error('发送记录与草稿会话不匹配。');
        }
        if (readDraft(found)?.revision === prior.revision) deleteDraft.run(KEY_PREFIX + found.id);
      };
    },
  };
}
