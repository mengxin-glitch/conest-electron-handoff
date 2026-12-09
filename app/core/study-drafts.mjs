import {transaction} from './role-models.mjs';
import {shanghaiSlot} from './reading-plans.mjs';
import {checkedSummary} from './web-study.mjs';

export class StudyDrafts {
  constructor(studio) {
    this.studio = studio;
    this.store = studio.db;
    this.db = this.store.db;
    this.runtime = this.store.runtime;
  }
  grant(plan) {
    return plan && this.db.prepare('SELECT * FROM study_grants WHERE plan_id=?').get(plan.id);
  }
  authorized(plan, g = this.grant(plan), slotMinute = null) {
    if (
      !plan?.enabled ||
      !g?.enabled ||
      g.plan_version !== plan.version ||
      this.store.modelConfig(plan.role_id)?.id !== g.config_id
    )
      return false;
    const boundary = this.store.setting('study.grantWindow.' + plan.id);
    return (
      boundary?.version === g.version &&
      Number.isSafeInteger(boundary.afterMinute) &&
      (slotMinute === null || slotMinute > boundary.afterMinute)
    );
  }
  used(planId, day) {
    return this.db
      .prepare(
        `SELECT count(*) AS n FROM study_drafts d JOIN runtime_tasks t ON t.id=d.task_id
      WHERE d.plan_id=? AND d.day=? AND (t.state IN ('queued','running') OR EXISTS
      (SELECT 1 FROM task_attempts a WHERE a.task_id=t.id AND a.kind='model' AND a.state IN ('submitted','succeeded','rejected','unknown')))`
      )
      .get(planId, day).n;
  }
  configure({roleId, room = 'desktop', expectedPlanVersion, expectedVersion, expectedConfigId, enabled, dailyLimit}) {
    const plans = this.studio.readingPlans,
      p = plans.plan(roleId);
    if (!plans.ordinary() || !p || p.room !== room || p.version !== expectedPlanVersion)
      throw Error('阅读计划或资料已变化，请重新打开。');
    if (typeof enabled !== 'boolean' || !Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 6)
      throw Error('每天的自动草稿名额须为一至六次。');
    if (enabled) {
      const scope = this.studio.webStudy.scope(roleId, room, true);
      if (!p.enabled || scope.scene.version !== p.scene_version) throw Error('请先核对并启用当前阅读计划。');
    }
    const config = this.store.publicModelConfig(roleId),
      old = this.grant(p);
    if ((old?.version || 0) !== expectedVersion) throw Error('自动整理授权已变化。');
    if (enabled && config?.status !== 'configured') throw Error('请先为这个角色配置模型。');
    if (enabled && expectedConfigId !== config.id) throw Error('模型配置已变化，请重新核对模型和服务地址。');
    transaction(this.db, () => {
      if (old) {
        const change = this.db
          .prepare(
            'UPDATE study_grants SET version=version+1,plan_version=?,config_id=?,enabled=?,daily_limit=? WHERE plan_id=? AND version=?'
          )
          .run(p.version, config.id, +enabled, dailyLimit, p.id, expectedVersion);
        if (!change.changes) throw Error('自动整理授权已变化。');
      } else
        this.db
          .prepare('INSERT INTO study_grants VALUES(?,1,?,?,?,?)')
          .run(p.id, p.version, config.id, +enabled, dailyLimit);
      const key = 'study.grantWindow.' + p.id,
        prior = this.store.setting(key);
      const afterMinute = Math.max(shanghaiSlot(this.runtime.now()).minute, p.observed_minute, prior?.afterMinute ?? 0);
      this.store.setSetting(key, {version: expectedVersion + 1, afterMinute});
    });
    for (const job of this.studio.jobs.values())
      if (job.draftPlanId === p.id) job.abort(Error('自动整理授权已经修改。'));
    this.studio.update();
    return this.status(roleId, room);
  }
  status(roleId, room = 'desktop', {filter = 'all', before = null} = {}) {
    this.studio.webStudy.scope(roleId, room);
    if (!['all', 'pending'].includes(filter) || (before !== null && (!Number.isSafeInteger(before) || before < 1)))
      throw Error('草稿分页位置无效。');
    const p = this.studio.readingPlans.plan(roleId);
    if (!p || p.room !== room)
      return {
        enabled: false,
        version: 0,
        drafts: [],
        used: 0,
        dailyLimit: 1,
        pendingCount: 0,
        nextBefore: null,
        filter,
      };
    const g = this.grant(p),
      day = shanghaiSlot(this.runtime.now()).day;
    const pending = "d.decision='pending' AND t.state='completed' AND d.body IS NOT NULL";
    const pendingCount = this.db
      .prepare(
        'SELECT count(*) AS n FROM study_drafts d JOIN runtime_tasks t ON t.id=d.task_id WHERE d.plan_id=? AND ' +
          pending
      )
      .get(p.id).n;
    const rows = this.db
      .prepare(
        `SELECT d.*,t.state,t.context_id,t.reason,o.sequence FROM study_drafts d JOIN runtime_tasks t ON t.id=d.task_id
      JOIN runtime_order o ON o.task_id=t.id WHERE d.plan_id=? AND (? IS NULL OR o.sequence<?) AND (?='all' OR (${pending})) ORDER BY o.sequence DESC LIMIT 31`
      )
      .all(p.id, before, before, filter);
    const nextBefore = rows.length > 30 ? rows[29].sequence : null;
    const drafts = rows.slice(0, 30).map(row => {
      let usable = false,
        citations = [];
      if (row.body && row.state === 'completed' && row.decision !== 'discarded') {
        try {
          const source = this.studio.webStudy.current(roleId, room, row.read_id, row.text_hash);
          this.store.memory.assertContext(row.context_id, {roleId, room});
          const {ids} = checkedSummary(row.body, source.record.paragraphs);
          usable = !row.memory_id || this.store.memory.memoryAvailable(roleId, room, row.memory_id);
          if (usable)
            citations = this.studio.webStudy.article(source.row, source.record).filter(p => ids.includes(p.id));
        } catch {}
      }
      const evidence = this.db
        .prepare(
          `SELECT a.state,a.evidence_json,r.state AS budgetState FROM task_attempts a LEFT JOIN budget_reservations r ON r.attempt_id=a.id
        WHERE a.task_id=? AND a.kind='model' ORDER BY a.ordinal DESC LIMIT 1`
        )
        .get(row.task_id);
      return {
        id: row.task_id,
        day: row.day,
        url: row.url,
        readId: row.read_id,
        hash: row.text_hash,
        state: row.state,
        decision: row.decision,
        unknown:
          evidence?.budgetState === 'unknown' ||
          (evidence?.state === 'unknown' &&
            JSON.parse(evidence.evidence_json || '{}').externalOutcome !== 'response_received'),
        reason: row.reason,
        usable,
        citations,
        body: usable ? row.body : null,
      };
    });
    return {
      enabled: this.authorized(p, g),
      version: g?.version || 0,
      dailyLimit: g?.daily_limit || 1,
      used: this.used(p.id, day),
      drafts,
      pendingCount,
      nextBefore,
      filter,
    };
  }
  async afterRead(ticket) {
    const p = ticket.plan,
      g = this.grant(p),
      slot = this.db.prepare('SELECT * FROM reading_slots WHERE id=?').get(ticket.id);
    if (!ticket.grantVersion || g?.version !== ticket.grantVersion || !['new', 'changed'].includes(slot.state)) return;
    const task = transaction(this.db, () => {
      const plans = this.studio.readingPlans,
        live = plans.plan(p.role_id);
      if (
        !plans.armed ||
        !plans.ordinary() ||
        live.version !== p.version ||
        !this.authorized(live, g, shanghaiSlot(slot.created).minute) ||
        slot.day !== shanghaiSlot(this.runtime.now()).day
      )
        return;
      const {row, record} = this.studio.webStudy.readTarget(p.role_id, p.room, slot.read_id);
      if (plans.baseline(p, ticket.source)?.row.id !== row.id) return;
      const previous = this.studio.webStudy.contentSubmission(p.role_id, p.room, record.requestedUrl, record.textHash);
      if (
        previous ||
        this.used(p.id, slot.day) >= g.daily_limit ||
        this.db
          .prepare('SELECT 1 FROM study_drafts WHERE plan_id=? AND url=? AND text_hash=?')
          .get(p.id, record.requestedUrl, record.textHash)
      )
        return;
      const created = this.runtime.createTask({
        roleId: p.role_id,
        room: p.room,
        source: 'desktop',
        parentId: slot.task_id,
        rootId: slot.root_id,
        configId: g.config_id,
        transport: {generationOnly: true},
        input: {
          maintenance: true,
          action: 'web_auto_draft',
          text: '为本次计划阅读整理一份待审草稿。',
          readId: slot.read_id,
          sourceHash: record.textHash,
          sourceId: row.id,
        },
      });
      this.db
        .prepare(
          `INSERT INTO study_drafts(task_id,plan_id,grant_version,slot_id,day,read_id,source_id,url,text_hash) VALUES(?,?,?,?,?,?,?,?,?)`
        )
        .run(
          created.id,
          p.id,
          g.version,
          slot.id,
          slot.day,
          slot.read_id,
          row.id,
          record.requestedUrl,
          record.textHash
        );
      return created;
    });
    if (task) await this.studio.runner.schedule(task);
  }
  guard(task, {submitting = false} = {}) {
    const plans = this.studio.readingPlans,
      p = plans.plan(task.role_id),
      g = this.grant(p);
    const row = this.db
      .prepare(
        'SELECT d.*,s.created AS slotCreated FROM study_drafts d JOIN reading_slots s ON s.id=d.slot_id WHERE d.task_id=?'
      )
      .get(task.id);
    if (
      !row ||
      !plans.armed ||
      !plans.ordinary() ||
      !this.authorized(p, g, shanghaiSlot(row.slotCreated).minute) ||
      row.plan_id !== p.id ||
      row.grant_version !== g.version ||
      p.room !== task.room ||
      task.config_id !== g.config_id ||
      this.runtime.now() < task.created
    )
      throw Error('自动整理授权已失效。');
    const scope = this.studio.webStudy.scope(p.role_id, p.room, true);
    if (scope.scene.version !== p.scene_version || scope.sceneState !== 'active') throw Error('整理主题已变化。');
    if (submitting && (row.day !== shanghaiSlot(this.runtime.now()).day || this.used(p.id, row.day) > g.daily_limit))
      throw Error('本次自动整理名额已失效。');
    const source = JSON.parse(p.sources_json).find(s => s.url === row.url);
    if (!source || plans.baseline(p, source)?.row.id !== row.source_id) throw Error('用于草稿的网页已变化或撤回。');
    return row;
  }
  review({roleId, room = 'desktop', taskId, expectedHash, decision}) {
    if (!this.studio.readingPlans.ordinary() || !['approved', 'discarded'].includes(decision))
      throw Error('请在普通资料内核对这份草稿。');
    const result = transaction(this.db, () => {
      const task = this.runtime.task(taskId),
        p = this.studio.readingPlans.plan(roleId);
      const d = this.db.prepare('SELECT * FROM study_drafts WHERE task_id=? AND plan_id=?').get(taskId, p?.id || '');
      if (
        !d ||
        task.role_id !== roleId ||
        task.room !== room ||
        !d.body ||
        task.state !== 'completed' ||
        d.text_hash !== expectedHash
      )
        throw Error('所选草稿和原文不匹配。');
      if (d.decision === decision) return d.memory_id;
      if (d.decision !== 'pending') throw Error('这份草稿已经处理。');
      let memory = null;
      if (decision === 'approved') {
        this.studio.webStudy.scope(roleId, room, true);
        const {row, record} = this.studio.webStudy.current(roleId, room, d.read_id, d.text_hash);
        this.store.memory.assertContext(task.context_id, {roleId, room});
        const {ids} = checkedSummary(d.body, record.paragraphs);
        const attempt = this.db
          .prepare(
            "SELECT request_id FROM task_attempts WHERE task_id=? AND kind='model' AND state='succeeded' AND context_id=?"
          )
          .get(taskId, task.context_id);
        if (
          !attempt ||
          !this.db
            .prepare('SELECT 1 FROM context_sources WHERE context_id=? AND source_key=?')
            .get(task.context_id, 'S:' + row.id)
        )
          throw Error('草稿缺少来源回执。');
        const msg = this.store.addMessage(roleId, room, 'assistant', d.body, 'desktop', null, task.context_id, taskId);
        memory = this.store.memory.saveMemory(
          {roleId, room, kind: 'inference', sourceId: msg, content: d.body},
          {
            sourceId: row.id,
            origin: record.finalUrl,
            readId: d.read_id,
            requestId: attempt.request_id,
            paragraphIds: ids,
            readAt: record.readAt,
          }
        );
      }
      this.db.prepare('UPDATE study_drafts SET decision=?,memory_id=? WHERE task_id=?').run(decision, memory, taskId);
      return memory;
    });
    this.studio.update();
    return {memoryId: result};
  }
}
