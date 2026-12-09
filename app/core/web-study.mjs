import {transaction} from './role-models.mjs';
import {fingerprint} from './runtime-state.mjs';
import {insertSource} from './memory-schema.mjs';
import {contentHash} from './memory-policy.mjs';
import {extractPage, getPageHop, publicPageUrl, webError} from './web-page.mjs';

const readAction = 'web_read',
  summaryAction = 'web_summary';
const parse = JSON.parse;
export function checkedSummary(answer, paragraphs) {
  const text = String(answer || '').trim();
  const ids = [...new Set([...text.matchAll(/\[(P\d+)\]/g)].map(m => m[1]))];
  if (!text || text.length > 1600 || !ids.length || ids.some(id => !paragraphs.some(p => p.id === id))) {
    throw webError('WEB_CITATIONS', '模型未给出可核对的段落引用或笔记超长。摘要未采用，可以重新整理。');
  }
  return {text, ids};
}

export class WebStudy {
  constructor(studio) {
    this.studio = studio;
    this.store = studio.db;
    this.db = this.store.db;
    this.runtime = this.store.runtime;
  }
  scope(roleId, room, execute = false) {
    this.store.role(roleId);
    const c = this.db.prepare('SELECT id,channel FROM conversations WHERE role_id=? AND room=?').get(roleId, room);
    if (c?.channel !== 'desktop') throw webError('WEB_SCOPE', '请先选择属于这个角色的本机私人主题。');
    const scope = this.store.memory.scope(roleId, room);
    if (
      scope.scene.kind !== 'private' ||
      !scope.verifiedAudience ||
      scope.audience.some(id => !scope.activeMembers.includes(id))
    )
      throw webError('WEB_SCOPE', '网页学习仅用于受众已核对的私人主题。');
    if (execute) {
      if (this.store.setting('offline.profile', null))
        throw webError('OFFLINE_TOOL_DISABLED', '离线群聊演练不访问网页。');
      this.runtime.assertGate(roleId, scope.sceneId);
    }
    return scope;
  }
  readTarget(roleId, room, id) {
    const row = this.db
      .prepare(
        "SELECT s.* FROM content_sources s JOIN conversations c ON c.id=s.conversation_id WHERE s.ref_id=? AND s.kind='external' AND s.role_id=? AND c.room=? AND c.role_id=s.role_id"
      )
      .get(id, roleId, room);
    if (!row) throw webError('WEB_READ_MISSING', '本角色和主题中没有这份网页。');
    const record = parse(row.metadata_json).webRead;
    const task = this.runtime.task(id);
    if (
      !record ||
      task.role_id !== roleId ||
      task.room !== room ||
      parse(task.input_json).action !== readAction ||
      task.state !== 'completed'
    )
      throw webError('WEB_PROOF', '网页读取依据不完整。');
    const attempt = this.runtime.attempt(record.attemptId),
      evidence = parse(attempt.evidence_json || '{}');
    if (
      attempt.task_id !== id ||
      attempt.state !== 'succeeded' ||
      evidence.sourceId !== row.id ||
      evidence.captureHash !== fingerprint(record) ||
      record.textHash !== contentHash(row.body) ||
      row.body_hash !== record.textHash
    )
      throw webError('WEB_PROOF', '网页来源与读取回执不匹配。');
    return {row, record, task};
  }
  current(roleId, room, id, expectedHash) {
    const target = this.readTarget(roleId, room, id);
    if (target.record.textHash !== expectedHash) throw webError('WEB_CHANGED', '网页版本已变化，请重新打开阅读记录。');
    this.store.memory.readSourceForContext(roleId, room, target.row.id);
    return target;
  }
  read(args) {
    return this.readPage(args, null);
  }
  readPlanned(ticket) {
    return this.readPage({roleId: ticket.plan.role_id, room: ticket.plan.room, url: ticket.source.url}, ticket);
  }
  async readPage({roleId, room = 'desktop', url, replaces = null, expectedHash}, scheduled) {
    const scope = this.scope(roleId, room, true);
    const prior = replaces ? this.current(roleId, room, replaces, expectedHash) : null;
    const requestedUrl = publicPageUrl(prior ? prior.record.requestedUrl : url);
    if (scheduled) this.studio.readingPlans.guard(scheduled, true);
    const active = this.db
      .prepare(
        "SELECT 1 FROM runtime_tasks WHERE role_id=? AND room=? AND id<>? AND state IN ('queued','running') AND json_extract(input_json,'$.action')=?"
      )
      .get(roleId, room, scheduled?.task.id || '', readAction);
    if (active) throw webError('WEB_BUSY', '这个主题正在读网页，请等本次读取结束。');
    const task =
      scheduled?.task ||
      this.runtime.createTask({
        roleId,
        room,
        source: 'observe',
        input: {maintenance: true, action: readAction, url: requestedUrl, replaces},
        deadlineMs: 20000,
      });
    this.runtime.claim(task.id);
    const controller = new AbortController(),
      key = 'web:' + task.id;
    Object.assign(controller, {taskId: task.id, roleId, sceneId: scope.sceneId, readingPlanId: scheduled?.plan.id});
    this.studio.jobs.set(key, controller);
    const timer = setTimeout(() => controller.abort(webError('WEB_TIMEOUT', '网页读取超时，正文未保存。')), 15000);
    const check = () => {
      controller.signal.throwIfAborted();
      this.runtime.assertTask(task.id);
      if (this.scope(roleId, room, true).scene.version !== scope.scene.version)
        throw webError('WEB_SCOPE_CHANGED', '读取期间主题范围发生变化。');
      if (prior) this.current(roleId, room, replaces, expectedHash);
      if (scheduled) this.studio.readingPlans.guard(scheduled);
    };
    let address = requestedUrl;
    const visited = new Set();
    try {
      for (let hop = 0; hop < 3; hop++) {
        check();
        if (visited.has(address)) throw webError('WEB_REDIRECT', '网页发生循环跳转。');
        visited.add(address);
        // The schema9 HTTP-media transport uses a typed web_read action. Each
        // physical hop owns a separate tool reservation under the original root.
        const attempt = this.runtime.prepareAttempt(task.id, 'media', {
          payloadHash: fingerprint(address),
          transport: {action: readAction, url: address, hop},
        });
        const progress = {dns: 0, http: 0, status: null};
        let reserved;
        try {
          reserved = this.runtime.budget.reserve(attempt.id, {});
          this.runtime.submitAttempt(attempt.id, () => {
            check();
            return true;
          });
          const page = await getPageHop(address, {
            signal: controller.signal,
            onResponse: status => {
              progress.status = status;
            },
            guard: phase => {
              check();
              if (scheduled && hop === 0 && phase === 'dns') this.studio.readingPlans.guard(scheduled, true);
              this.runtime.budget.assertSubmission(attempt.id);
              if (phase === 'dns') progress.dns++;
              if (phase === 'http') progress.http++;
            },
          });
          check();
          this.runtime.budget.assertSubmission(attempt.id);
          if (page.redirect) {
            if (scheduled && new URL(page.redirect).origin !== new URL(requestedUrl).origin)
              throw webError('PLAN_REDIRECT', '计划来源跳转到其他网站，已停止。请手动核对新地址。');
            transaction(this.db, () => {
              this.runtime.finishAttempt(attempt.id, 'succeeded', {
                operation: readAction,
                external: 'response_received',
                ...progress,
                redirect: page.redirect,
              });
              this.runtime.budget.settle(reserved.id);
            });
            address = page.redirect;
            continue;
          }
          const article = extractPage(page.text, page.mime);
          const body = article.paragraphs.map(p => p.text).join('\n'),
            textHash = contentHash(body);
          const record = {
            format: 1,
            readId: task.id,
            attemptId: attempt.id,
            requestedUrl,
            finalUrl: address,
            title: article.title || new URL(address).hostname,
            author: article.author || null,
            readAt: this.runtime.now(),
            mime: page.mime,
            bytes: page.bytes,
            rawHash: page.rawHash,
            textHash,
            paragraphs: article.paragraphs.map(p => ({id: p.id, hash: contentHash(p.text)})),
            truncated: article.truncated,
            replaces,
          };
          let adoptedId = task.id;
          this.store.withdrawals.mutation(() =>
            transaction(this.db, () => {
              check();
              if (scheduled) {
                const previous = this.studio.readingPlans.guard(scheduled);
                record.planSlot = scheduled.id;
                record.comparedTo = scheduled.baselineId;
                if (previous?.record.textHash === textHash) {
                  adoptedId = scheduled.baselineId;
                  this.runtime.finishAttempt(attempt.id, 'succeeded', {
                    operation: readAction,
                    external: 'response_received',
                    ...progress,
                    disposition: 'unchanged',
                    planSlot: scheduled.id,
                    retainedReadId: adoptedId,
                    textHash,
                    rawHash: page.rawHash,
                    requestedUrl,
                    finalUrl: address,
                    readAt: record.readAt,
                  });
                  this.runtime.budget.settle(reserved.id);
                  this.runtime.finishTask(task.id, 'completed', null, {modelState: 'not_requested'});
                  this.studio.readingPlans.finish(scheduled, 'unchanged', adoptedId, '正文未变，沿用上次原文。');
                  return;
                }
              }
              if (prior) this.store.memory.retractSource(roleId, room, prior.row.id);
              const sourceId = insertSource(this.db, {
                roleId,
                conversation: scope.conversation,
                kind: 'external',
                refId: task.id,
                body,
                created: record.readAt,
                metadata: {
                  reviewState: 'ready',
                  speaker: '网页来源：' + (record.author || new URL(address).hostname),
                  origin: address,
                  webRead: record,
                },
              });
              this.runtime.finishAttempt(attempt.id, 'succeeded', {
                operation: readAction,
                external: 'response_received',
                ...progress,
                sourceId,
                captureHash: fingerprint(record),
              });
              this.runtime.budget.settle(reserved.id);
              this.runtime.finishTask(task.id, 'completed', null, {modelState: 'not_requested'});
              if (scheduled)
                this.studio.readingPlans.finish(
                  scheduled,
                  scheduled.baselineId ? 'changed' : 'new',
                  task.id,
                  scheduled.baselineId ? '正文有变化，新版本待整理。' : '首次读到原文，待整理。'
                );
            })
          );
          if (prior) this.studio.cancelInvalidated();
          return this.view(roleId, room, adoptedId);
        } catch (cause) {
          if (!this.studio.closed) {
            const e = controller.signal.aborted ? controller.signal.reason : cause;
            const state = this.runtime.attempt(attempt.id).state;
            if (['prepared', 'submitted'].includes(state)) {
              const sent = progress.dns > 0,
                responded = progress.status !== null;
              this.runtime.finishAttempt(attempt.id, !sent ? 'not_submitted' : responded ? 'rejected' : 'unknown', {
                operation: readAction,
                external: !sent ? 'not_submitted' : responded ? 'response_received' : 'unknown',
                ...progress,
                reason: e.code || 'WEB_READ_FAILED',
              });
              if (reserved) this.runtime.budget.settle(reserved.id, {notSubmitted: !sent, unknown: sent && !responded});
            }
          }
          throw controller.signal.aborted ? controller.signal.reason : cause;
        }
      }
      throw webError('WEB_REDIRECT', '跳转超过两次，未取得正文。');
    } catch (e) {
      if (!this.studio.closed) this.runtime.finishTask(task.id, 'failed', e.code || 'WEB_READ_FAILED');
      if (e.code === 'BUDGET_EXCEEDED' || e.code === 'BUDGET_CHANGED')
        throw webError(e.code, '网页读取未完成：' + e.message);
      if (e.name === 'AbortError') throw webError('WEB_STOPPED', '本次网页读取已停止。');
      if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'ECONNREFUSED'].includes(e.code)) {
        throw webError(e.code, '无法从这个地址取得网页，请检查网络或稍后重新读取。');
      }
      throw e;
    } finally {
      clearTimeout(timer);
      this.studio.jobs.delete(key);
      this.studio.update();
    }
  }
  article(row, record) {
    const lines = row.body.split('\n');
    if (lines.length !== record.paragraphs.length) throw webError('WEB_PROOF', '网页段落数量不匹配。');
    return lines.map((text, i) => {
      const p = record.paragraphs[i];
      if (p.id !== 'P' + (i + 1) || p.hash !== contentHash(text)) throw webError('WEB_PROOF', '网页段落依据不匹配。');
      return {id: p.id, text};
    });
  }
  contentSubmission(roleId, room, url, hash) {
    return this.db
      .prepare(
        `SELECT t.id AS taskId,t.state AS taskState,a.id AS attemptId,a.state,a.evidence_json,r.state AS budgetState
      FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id JOIN content_sources s ON s.ref_id=json_extract(t.input_json,'$.readId') AND s.kind='external' AND s.conversation_id=t.conversation_id
      LEFT JOIN task_attempts a ON a.task_id=t.id AND a.kind='model' LEFT JOIN budget_reservations r ON r.attempt_id=a.id
      WHERE t.role_id=? AND t.room=? AND json_extract(t.input_json,'$.action') IN ('web_summary','web_auto_draft')
      AND s.body_hash=? AND json_extract(s.metadata_json,'$.webRead.requestedUrl')=?
      AND (t.state IN ('queued','running') OR a.state IN ('submitted','succeeded','rejected','unknown'))
      ORDER BY o.sequence DESC,a.ordinal DESC LIMIT 1`
      )
      .get(roleId, room, hash, url);
  }
  summaryRow(roleId, room, id) {
    const result = this.db
      .prepare(
        "SELECT t.id AS taskId,t.context_id,t.state,t.reason,m.id AS messageId,m.content,a.request_id AS requestId FROM runtime_tasks t LEFT JOIN task_messages tm ON tm.task_id=t.id AND tm.phase='output' LEFT JOIN messages m ON m.id=tm.message_id AND m.role_id=t.role_id AND m.room=t.room AND m.speaker='assistant' LEFT JOIN task_attempts a ON a.task_id=t.id AND a.kind='model' AND a.state='succeeded' WHERE t.role_id=? AND t.room=? AND json_extract(t.input_json,'$.action')=? AND json_extract(t.input_json,'$.readId')=? ORDER BY (SELECT sequence FROM runtime_order WHERE task_id=t.id) DESC LIMIT 1"
      )
      .get(roleId, room, summaryAction, id);
    // A local cancellation cannot answer whether the service received the request.
    // A later pre-submission failure must not hide the last actual submission, either.
    const {record} = this.readTarget(roleId, room, id);
    const submission = this.contentSubmission(roleId, room, record.requestedUrl, record.textHash);
    const evidence = parse(submission?.evidence_json || '{}');
    const external = evidence.externalOutcome || evidence.external || null;
    const unresolved =
      submission &&
      (submission.budgetState === 'unknown' ||
        external === 'unknown' ||
        (submission.state === 'unknown' && !['response_received', 'rejected', 'not_submitted'].includes(external)));
    const pending =
      this.studio.runner.pending.has(result?.taskId) ||
      submission?.state === 'submitted' ||
      ['queued', 'running'].includes(submission?.taskState);
    if (!result && !unresolved && !pending) return null;
    const summary = result || {taskId: submission.taskId, state: pending ? 'running' : 'unknown'};
    summary.retry = {
      pending,
      requiresAcknowledgement: !!unresolved,
      taskId: unresolved ? submission.taskId : null,
      attemptId: submission?.attemptId || null,
      external,
      budgetState: submission?.budgetState || null,
    };
    return summary;
  }
  savedNote(roleId, room, readId, messageId) {
    if (!messageId) return null;
    return (
      this.db
        .prepare(
          `SELECT m.id,m.status FROM memories m JOIN memory_versions v ON v.memory_id=m.id AND v.number=1
      WHERE m.role_id=? AND m.room=? AND m.source_id=? AND json_extract(v.claim_json,'$.creationMethod')='web_learning_owner_saved'
      AND json_extract(v.claim_json,'$.reading.readId')=? LIMIT 1`
        )
        .get(roleId, room, messageId, readId) || null
    );
  }
  view(roleId, room, id) {
    const {row, record} = this.readTarget(roleId, room, id);
    let usable = true;
    try {
      this.store.memory.readSourceForContext(roleId, room, row.id);
    } catch {
      usable = false;
    }
    const result = this.summaryRow(roleId, room, id);
    if (result?.state === 'completed') {
      try {
        this.store.memory.assertContext(result.context_id, {roleId, room});
        const output = this.studio.runner.sourceProof(result.messageId);
        this.store.memory.readSourceForContext(roleId, room, output.id);
        result.usable = usable;
      } catch {
        result.usable = false;
      }
    }
    const note = this.savedNote(roleId, room, id, result?.messageId);
    if (note) note.usable = this.store.memory.memoryAvailable(roleId, room, note.id);
    if (result) result.usable = result.usable !== false && usable && (!note || note.usable);
    return {
      ...record,
      sourceId: row.id,
      usable,
      paragraphs: this.article(row, record),
      summary: result || null,
      note: note || null,
    };
  }
  list(roleId, room = 'desktop') {
    this.scope(roleId, room);
    const rows = this.db
      .prepare(
        "SELECT t.id,t.input_json,t.state,t.reason,t.created FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id WHERE t.role_id=? AND t.room=? AND json_extract(t.input_json,'$.action')=? AND NOT EXISTS(SELECT 1 FROM reading_slots p WHERE p.task_id=t.id AND p.state='unchanged') ORDER BY o.sequence DESC LIMIT 30"
      )
      .all(roleId, room, readAction);
    return rows.map(t => {
      const attempt = this.db
        .prepare('SELECT evidence_json FROM task_attempts WHERE task_id=? ORDER BY ordinal DESC LIMIT 1')
        .get(t.id);
      const evidence = parse(attempt?.evidence_json || '{}');
      return {
        id: t.id,
        url: parse(t.input_json).url,
        state: t.state,
        reason: t.reason,
        status: evidence.status ?? null,
        created: t.created,
      };
    });
  }
  async summarize({roleId, room = 'desktop', readId, expectedHash, retryOf = null, acknowledgeUnknown = false}) {
    this.scope(roleId, room, true);
    const {row, record} = this.current(roleId, room, readId, expectedHash);
    const old = this.summaryRow(roleId, room, readId);
    if (old?.state === 'completed') {
      const previous = this.view(roleId, room, readId);
      if (previous.summary.usable) return previous;
    }
    if (old && (['queued', 'running'].includes(old.state) || old.retry.pending))
      throw webError('WEB_BUSY', '这份网页的上次模型请求仍在收尾，请等待回执。');
    if (old?.retry.requiresAcknowledgement && (retryOf !== old.retry.taskId || acknowledgeUnknown !== true)) {
      throw webError('WEB_UNKNOWN', '上次模型提交结果未知，原用量仍保留。请明确选择是否另起一次摘要。');
    }
    if (retryOf && retryOf !== (old?.retry.taskId || old?.taskId))
      throw webError('WEB_CHANGED', '前次摘要记录已变化，请重新核对。');
    const config = this.store.modelConfig(roleId);
    if (config?.status !== 'configured') throw webError('MODEL_CONFIGURATION', '先为这个角色配置模型，再生成摘要。');
    const content = '请整理所选网页（阅读记录 ' + readId + '），使用所给原文段落作为依据。';
    const task = transaction(this.db, () => {
      const messageId = this.store.addMessage(roleId, room, 'user', content, 'desktop');
      return this.runtime.createTask({
        roleId,
        room,
        source: 'desktop',
        configId: config.id,
        transport: {generationOnly: true},
        input: {
          maintenance: true,
          action: summaryAction,
          previousSummary: old?.taskId || null,
          acceptedUnknown: old?.retry.requiresAcknowledgement
            ? {taskId: old.retry.taskId, attemptId: old.retry.attemptId}
            : null,
          readId,
          sourceId: row.id,
          sourceHash: record.textHash,
          messageId,
          text: content,
          sourceProof: this.studio.runner.sourceProof(messageId),
        },
      });
    });
    await this.studio.runner.schedule(task);
    return this.view(roleId, room, readId);
  }
  save({roleId, room = 'desktop', readId, expectedHash, summaryTaskId}) {
    this.scope(roleId, room, true);
    const saved = transaction(this.db, () => {
      const {row, record} = this.current(roleId, room, readId, expectedHash),
        summary = this.summaryRow(roleId, room, readId);
      if (
        !summary ||
        summary.taskId !== summaryTaskId ||
        summary.state !== 'completed' ||
        !summary.messageId ||
        !summary.requestId
      )
        throw webError('WEB_SUMMARY', '没有对应的已完成摘要。');
      this.store.memory.assertContext(summary.context_id, {roleId, room});
      if (
        !this.db
          .prepare('SELECT 1 FROM context_sources WHERE context_id=? AND source_key=?')
          .get(summary.context_id, 'S:' + row.id)
      )
        throw webError('WEB_PROOF', '摘要缺少原网页的来源证明。');
      const existing = this.savedNote(roleId, room, readId, summary.messageId);
      if (!existing) {
        const {ids} = checkedSummary(summary.content, record.paragraphs);
        this.store.memory.saveMemory(
          {roleId, room, kind: 'inference', content: summary.content, sourceId: summary.messageId},
          {
            sourceId: row.id,
            origin: record.finalUrl,
            readId,
            requestId: summary.requestId,
            paragraphIds: ids,
            readAt: record.readAt,
          }
        );
      }
      return this.view(roleId, room, readId);
    });
    this.studio.update();
    return saved;
  }
  withdraw({roleId, room = 'desktop', readId, expectedHash}) {
    if (this.store.recoveryStatus()?.isolated) throw webError('WEB_ISOLATED', '请在原资料中撤回这份网页。');
    const {row, record} = this.readTarget(roleId, room, readId);
    if (record.textHash !== expectedHash) throw webError('WEB_CHANGED', '网页版本已变化，请重新核对。');
    if (row.status === 'retracted') return this.view(roleId, room, readId);
    this.store.memory.retractSource(roleId, room, row.id);
    this.studio.cancelInvalidated();
    this.studio.update();
    return this.view(roleId, room, readId);
  }
}
