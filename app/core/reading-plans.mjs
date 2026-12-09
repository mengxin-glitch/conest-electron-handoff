import {randomUUID} from 'node:crypto';
import {transaction} from './role-models.mjs';
import {fingerprint} from './runtime-state.mjs';
import {webError, publicPageUrl} from './web-page.mjs';
import {interruptedReading} from './reading-plan-schema.mjs';

const min = t => Math.floor(t / 60000);
const parse = JSON.parse;
export function shanghaiSlot(t) {
  const iso = new Date(t + 8 * 3600000).toISOString();
  return {day: iso.slice(0, 10), time: iso.slice(11, 16), minute: min(t)};
}
const clockTime = t => typeof t === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t);
const error = (code, text) => webError(code, text);
function validSource(entry) {
  if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 1) return false;
  const value = entry.readId ?? entry.url;
  return typeof value === 'string' && value.length > 0;
}

export class ReadingPlans {
  constructor(studio) {
    this.studio = studio;
    this.store = studio.db;
    this.db = this.store.db;
    this.runtime = this.store.runtime;
    this.web = studio.webStudy;
    this.armed = false;
    this.timer = null;
  }
  ordinary() {
    return (
      !this.studio.closed && !this.store.setting('offline.profile', null) && !this.store.recoveryStatus()?.isolated
    );
  }
  plan(roleId) {
    return this.db.prepare('SELECT * FROM reading_plans WHERE role_id=?').get(roleId);
  }
  status(roleId, room = 'desktop') {
    this.web.scope(roleId, room);
    const plan = this.plan(roleId),
      day = shanghaiSlot(this.runtime.now()).day;
    if (plan && plan.room !== room) return {plan: null, elsewhere: true, slots: [], used: 0, day};
    if (!plan) return {plan: null, elsewhere: false, slots: [], used: 0, day};
    const slots = this.db
      .prepare('SELECT * FROM reading_slots WHERE plan_id=? ORDER BY created DESC,day DESC,time DESC LIMIT 40')
      .all(plan.id);
    return {
      plan: {
        id: plan.id,
        version: plan.version,
        enabled: !!plan.enabled,
        sources: parse(plan.sources_json),
        times: parse(plan.times_json),
        dailyLimit: plan.daily_limit,
        room,
        automaticModel: false,
      },
      day,
      used: this.used(roleId, day),
      slots,
      elsewhere: false,
    };
  }
  used(roleId, day) {
    return this.db
      .prepare('SELECT COALESCE(SUM(charged),0) AS n FROM reading_slots WHERE role_id=? AND day=?')
      .get(roleId, day).n;
  }
  latestSource(roleId, conversationId, url) {
    // A user's clock can run backwards. Include withdrawn rows, so losing
    // authority over the latest capture never selects an earlier one instead.
    return this.db
      .prepare(
        `SELECT s.ref_id,s.body_hash FROM content_sources s
      JOIN runtime_order o ON o.task_id=s.ref_id WHERE s.role_id=? AND s.conversation_id=?
      AND s.kind='external' AND json_extract(s.metadata_json,'$.webRead.requestedUrl')=?
      ORDER BY o.sequence DESC LIMIT 1`
      )
      .get(roleId, conversationId, url);
  }
  configure({
    roleId,
    room = 'desktop',
    expectedVersion,
    readIds = [],
    urls = [],
    orderedSources,
    times,
    dailyLimit,
    enabled,
    automaticModel = false,
  }) {
    if (!this.ordinary()) throw error('PLAN_PROFILE', '请在普通原资料中管理阅读计划。');
    if (automaticModel !== false || typeof enabled !== 'boolean')
      throw error('PLAN_AUTH', '本版只接受单独的自动读页授权。');
    if (
      !Array.isArray(times) ||
      times.length < 1 ||
      times.length > 6 ||
      !times.every(clockTime) ||
      new Set(times).size !== times.length
    )
      throw error('PLAN_TIMES', '请填写一至六个不重复的北京时间，格式为 HH:mm。');
    if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 6)
      throw error('PLAN_LIMIT', '每天的计划阅读上限为一至六次。');
    if (
      !Array.isArray(readIds) ||
      !Array.isArray(urls) ||
      (orderedSources !== undefined && (readIds.length || urls.length))
    )
      throw error('PLAN_SOURCES', '请只提交一份阅读来源列表。');
    const entries =
      orderedSources === undefined
        ? [...readIds.map(readId => ({readId})), ...urls.map(url => ({url}))]
        : orderedSources;
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 8 || !entries.every(validSource))
      throw error('PLAN_SOURCES', '请选择或填写一至八个公开网页来源。');
    const scope = this.web.scope(roleId, room, enabled);
    if (scope.sceneState !== 'active') throw error('PLAN_SCOPE', '请先打开这个私人主题。');
    const existing = this.plan(roleId);
    const previousSources = existing?.room === room ? parse(existing.sources_json) : [];
    const sources = entries.map(entry => {
      const chosen = entry.readId ? this.web.readTarget(roleId, room, entry.readId) : null;
      const url = chosen ? chosen.record.requestedUrl : publicPageUrl(entry.url);
      const previous = this.latestSource(roleId, scope.conversation.id, url);
      const latest = previous ? this.web.current(roleId, room, previous.ref_id, previous.body_hash) : null;
      const kept = previousSources.find(s => s.url === url);
      const seedId = entry.readId ?? kept?.seedId ?? previous?.ref_id ?? '';
      let checked = null;
      if (seedId)
        checked =
          latest?.record.readId === seedId
            ? latest
            : this.web.current(roleId, room, seedId, chosen?.record.textHash ?? kept?.hash);
      return {
        id: fingerprint([roleId, scope.conversation.id, url]),
        seedId,
        hash: checked?.record.textHash || null,
        url,
        title: checked?.record.title || new URL(url).hostname,
      };
    });
    if (new Set(sources.map(s => s.id)).size !== sources.length)
      throw error('PLAN_SOURCES', '同一个来源只需选择一次。');
    const now = this.runtime.now(),
      id = transaction(this.db, () => {
        const old = this.plan(roleId);
        if (old && old.room !== room) throw error('PLAN_SCOPE', '请到这个角色建立计划的私人主题管理。');
        if (expectedVersion !== (old?.version || 0)) throw error('PLAN_CHANGED', '阅读计划已经变化，请重新核对。');
        if (old) {
          const sameOrder =
            sources.length === previousSources.length && sources.every((s, i) => s.id === previousSources[i].id);
          this.db
            .prepare(
              'UPDATE reading_plans SET scene_version=?,version=version+1,enabled=?,sources_json=?,times_json=?,daily_limit=?,cursor=?,observed_minute=MAX(observed_minute,?),updated=? WHERE id=?'
            )
            .run(
              scope.scene.version,
              +enabled,
              JSON.stringify(sources),
              JSON.stringify([...times].sort()),
              dailyLimit,
              sameOrder ? old.cursor : 0,
              min(now),
              now,
              old.id
            );
          return old.id;
        }
        const id = randomUUID();
        this.db
          .prepare('INSERT INTO reading_plans VALUES(?,?,?,?,?,?,1,?,?,?,?,0,?,?)')
          .run(
            id,
            roleId,
            room,
            scope.conversation.id,
            scope.sceneId,
            scope.scene.version,
            +enabled,
            JSON.stringify(sources),
            JSON.stringify([...times].sort()),
            dailyLimit,
            min(now),
            now
          );
        return id;
      });
    this.abort(id);
    this.studio.update();
    return this.status(roleId, room);
  }
  pause({roleId, room = 'desktop', expectedVersion}) {
    if (!this.ordinary()) throw error('PLAN_PROFILE', '请在普通原资料中管理阅读计划。');
    const p = this.plan(roleId);
    if (!p || p.room !== room || p.version !== expectedVersion)
      throw error('PLAN_CHANGED', '阅读计划已经变化，请重新核对。');
    this.db
      .prepare(
        'UPDATE reading_plans SET enabled=0,version=version+1,observed_minute=MAX(observed_minute,?),updated=? WHERE id=?'
      )
      .run(min(this.runtime.now()), this.runtime.now(), p.id);
    this.abort(p.id);
    this.studio.update();
    return this.status(roleId, room);
  }
  abort(id) {
    for (const c of this.studio.jobs.values())
      if (c.readingPlanId === id) c.abort(error('PLAN_CHANGED', '计划已暂停或更改，本次读取停止。'));
  }
  fence(scope = null) {
    if (!this.ordinary()) return;
    const minute = min(this.runtime.now());
    if (scope?.type === 'role')
      this.db
        .prepare('UPDATE reading_plans SET observed_minute=MAX(observed_minute,?) WHERE role_id=?')
        .run(minute, scope.id);
    else if (scope?.type === 'scene')
      this.db
        .prepare('UPDATE reading_plans SET observed_minute=MAX(observed_minute,?) WHERE scene_id=?')
        .run(minute, scope.id);
    else
      this.db
        .prepare('UPDATE reading_plans SET observed_minute=MAX(observed_minute,?) WHERE observed_minute<?')
        .run(minute, minute);
  }
  start() {
    if (this.armed || !this.ordinary()) return;
    if (!this.recovered) {
      this.recover();
      this.recovered = true;
    }
    this.fence();
    this.armed = true;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, 5000);
    this.timer.unref?.();
  }
  stop() {
    this.armed = false;
    clearInterval(this.timer);
    this.timer = null;
    for (const c of this.studio.jobs.values()) if (c.readingPlanId) c.abort(error('PLAN_STOPPED', '阅读调度已停止。'));
  }
  recover() {
    this.runtime.assertOwner();
    for (const row of this.db.prepare("SELECT * FROM reading_slots WHERE state='claimed'").all()) {
      this.fail(row, '计划曾中断，同一时段不会再次发起。');
    }
  }
  baseline(plan, source) {
    const seed = source.seedId ? this.web.current(plan.role_id, plan.room, source.seedId, source.hash) : null;
    const latest = this.latestSource(plan.role_id, plan.conversation_id, source.url);
    if (!latest || latest.ref_id === source.seedId) return seed;
    return this.web.current(plan.role_id, plan.room, latest.ref_id, latest.body_hash);
  }
  claim(id, now) {
    const when = shanghaiSlot(now);
    return transaction(this.db, () => {
      const plan = this.db.prepare('SELECT * FROM reading_plans WHERE id=? AND enabled=1').get(id);
      if (!plan || when.minute <= plan.observed_minute) return null;
      this.db.prepare('UPDATE reading_plans SET observed_minute=? WHERE id=?').run(when.minute, id);
      if (!parse(plan.times_json).includes(when.time)) return null;
      const sources = parse(plan.sources_json),
        source = sources[plan.cursor % sources.length],
        slotId = randomUUID();
      const grant = this.studio.studyDrafts.grant(plan),
        grantVersion = this.studio.studyDrafts.authorized(plan, grant, when.minute) ? grant.version : 0;
      let baselineId = source.seedId,
        task = null,
        detail = '',
        selected = false;
      try {
        const scope = this.web.scope(plan.role_id, plan.room, true);
        if (scope.sceneState !== 'active' || scope.scene.version !== plan.scene_version)
          throw error('PLAN_SCOPE', '主题或成员范围变化，需要重新保存计划。');
        if (this.used(plan.role_id, when.day) >= plan.daily_limit)
          throw error('PLAN_LIMIT', '这个角色今天的计划阅读名额已用完。');
        if (
          this.db
            .prepare(
              "SELECT 1 FROM runtime_tasks WHERE role_id=? AND room=? AND state IN ('queued','running') AND json_extract(input_json,'$.action')='web_read'"
            )
            .get(plan.role_id, plan.room)
        )
          throw error('WEB_BUSY', '这个主题正在读网页。');
        selected = true;
        baselineId = this.baseline(plan, source)?.record.readId || '';
        const identity = {
          planId: id,
          version: plan.version,
          slotId,
          day: when.day,
          time: when.time,
          sourceId: source.id,
          seedId: source.seedId,
          baselineId,
          grantVersion,
        };
        this.db.exec('SAVEPOINT plan_task');
        try {
          task = this.runtime.createTask({
            roleId: plan.role_id,
            room: plan.room,
            source: 'observe',
            input: {maintenance: true, action: 'web_read', url: source.url, readingPlan: identity},
            deadlineMs: grantVersion ? 120000 : 20000,
          });
        } catch (e) {
          this.db.exec('ROLLBACK TO plan_task');
          throw e;
        } finally {
          this.db.exec('RELEASE plan_task');
        }
      } catch (e) {
        detail = e.message;
      }
      this.db
        .prepare('INSERT INTO reading_slots VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          slotId,
          id,
          plan.version,
          plan.role_id,
          when.day,
          when.time,
          source.id,
          source.url,
          baselineId,
          task?.id || null,
          task?.root_id || null,
          task ? 'claimed' : 'skipped',
          task ? 1 : 0,
          null,
          detail || null,
          now,
          task ? null : now
        );
      if (selected) this.db.prepare('UPDATE reading_plans SET cursor=cursor+1 WHERE id=?').run(id);
      return {id: slotId, plan, source, baselineId, grantVersion, task, created: now};
    });
  }
  guard(ticket, admitting = false) {
    const {plan, source, task} = ticket;
    if (!this.armed || !this.ordinary() || this.runtime.now() < ticket.created)
      throw error('PLAN_STOPPED', '计划执行条件或时钟已变化。');
    if (admitting && min(this.runtime.now()) !== min(ticket.created))
      throw error('PLAN_WINDOW', '当前时段已经结束，未开始新的联网读取。');
    const live = this.db
      .prepare(
        `SELECT p.version,p.enabled,s.state FROM reading_plans p JOIN reading_slots s ON s.plan_id=p.id
      WHERE p.id=? AND s.id=? AND s.task_id=? AND s.root_id=?`
      )
      .get(plan.id, ticket.id, task.id, task.root_id);
    if (!live?.enabled || live.version !== plan.version || live.state !== 'claimed')
      throw error('PLAN_CHANGED', '计划已暂停或改变。');
    const scope = this.web.scope(plan.role_id, plan.room, true);
    if (scope.scene.version !== plan.scene_version || scope.sceneState !== 'active')
      throw error('PLAN_SCOPE', '原计划的主题范围已变化。');
    const baseline = this.baseline(plan, source);
    if ((baseline?.record.readId || '') !== ticket.baselineId)
      throw error('PLAN_SOURCE_CHANGED', '来源版本已经变化，本时段停止读取。');
    return baseline;
  }
  finish(ticket, state, readId, detail) {
    const result = this.db
      .prepare("UPDATE reading_slots SET state=?,read_id=?,detail=?,ended=? WHERE id=? AND state='claimed'")
      .run(state, readId, detail, this.runtime.now(), ticket.id);
    if (result.changes !== 1) throw error('PLAN_SLOT', '计划时段记录已经变化。');
  }
  fail(slot, detail) {
    transaction(this.db, () => {
      const row = this.db.prepare("SELECT * FROM reading_slots WHERE id=? AND state='claimed'").get(slot.id);
      if (!row) return;
      const attempts = this.db
        .prepare('SELECT state,evidence_json FROM task_attempts WHERE task_id=?')
        .all(row.task_id);
      const {state, charged} = interruptedReading(attempts);
      this.db
        .prepare('UPDATE reading_slots SET state=?,charged=?,detail=?,ended=? WHERE id=?')
        .run(state, charged, String(detail).slice(0, 300), this.runtime.now(), row.id);
      const taskState = this.runtime.task(row.task_id).state;
      if (taskState === 'queued') this.runtime.cancelTask(row.task_id, 'PLAN_NOT_STARTED');
      else if (taskState === 'running')
        this.runtime.finishTask(row.task_id, state === 'unknown' ? 'unknown' : 'failed', 'PLAN_NOT_COMPLETED');
    });
  }
  async run(ticket) {
    if (!ticket.task) return;
    try {
      await this.web.readPlanned(ticket);
      if (ticket.grantVersion) await this.studio.studyDrafts.afterRead(ticket);
    } catch (e) {
      if (!this.studio.closed) this.fail(ticket, e.message);
    }
  }
  async tick() {
    if (!this.armed || !this.ordinary()) return;
    this.runtime.assertOwner();
    const jobs = [];
    for (const {id} of this.db.prepare('SELECT id FROM reading_plans WHERE enabled=1 ORDER BY id').all()) {
      const ticket = this.claim(id, this.runtime.now());
      if (ticket) jobs.push(this.run(ticket));
    }
    await Promise.all(jobs);
    if (jobs.length) this.studio.update();
  }
}
