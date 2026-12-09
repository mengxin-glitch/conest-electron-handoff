import {modelRequestOutcome} from './model-outcome.mjs';

const keys = {
  execution_controls: ['scope_type', 'scope_id'],
  runtime_tasks: ['id'],
  task_attempts: ['id'],
  outbox_parts: ['id'],
  budget_reservations: ['id'],
  budget_allocations: ['reservation_id', 'scope_type'],
  usage: ['id'],
  scoped_contexts: ['id'],
  model_requests: ['id'],
};
const zero = {requests: 0, tokens: 0, images: 0, tools: 0, costMicros: 0};
const openRequestStates = ['preparing', 'submitted'];
const pendingRequestIds = `SELECT id FROM model_requests WHERE status IN ('${openRequestStates.join("','")}')`;
const pendingContextIds = `SELECT context_id FROM request_contexts WHERE request_id IN (${pendingRequestIds})`;
export function recoverySnapshot(db) {
  return {
    runtime_order: db.prepare("SELECT * FROM runtime_order WHERE kind='legacy_task'").all(),
    execution_controls: db
      .prepare("SELECT * FROM execution_controls WHERE scope_type='platform' AND scope_id='all'")
      .all(),
    runtime_tasks: db
      .prepare("SELECT * FROM runtime_tasks WHERE state IN ('queued','running','ready','sending')")
      .all(),
    task_attempts: db
      .prepare(
        `SELECT * FROM task_attempts WHERE state IN ('prepared','submitted') OR request_id IN (${pendingRequestIds})`
      )
      .all(),
    outbox_parts: db.prepare("SELECT * FROM outbox_parts WHERE state IN ('ready','submitted')").all(),
    budget_reservations: db.prepare("SELECT * FROM budget_reservations WHERE state='reserved'").all(),
    budget_allocations: db
      .prepare(
        "SELECT * FROM budget_allocations WHERE reservation_id IN (SELECT id FROM budget_reservations WHERE state='reserved')"
      )
      .all(),
    usage: db
      .prepare("SELECT * FROM usage WHERE id IN (SELECT usage_id FROM budget_reservations WHERE state='reserved')")
      .all(),
    model_requests: db
      .prepare(
        `SELECT * FROM model_requests WHERE id IN (${pendingRequestIds}) OR usage_id IN (SELECT usage_id FROM budget_reservations WHERE state='reserved')`
      )
      .all(),
    request_contexts: db.prepare(`SELECT * FROM request_contexts WHERE request_id IN (${pendingRequestIds})`).all(),
    scoped_contexts: db
      .prepare(`SELECT * FROM scoped_contexts WHERE status='valid' AND id IN (${pendingContextIds})`)
      .all(),
  };
}

function recoverModelRequests(tables, reason) {
  // Older binaries recorded the attempt before updating the request row.
  const possiblySubmitted = new Set(
    (tables.task_attempts ?? [])
      .filter(attempt => !['prepared', 'cancelled', 'not_submitted'].includes(attempt.state))
      .map(attempt => attempt.request_id)
  );
  const interrupted = new Set();
  for (const request of tables.model_requests ?? []) {
    if (!openRequestStates.includes(request.status)) continue;
    interrupted.add(request.id);
    const unknown = request.status === 'submitted' || possiblySubmitted.has(request.id);
    request.status = unknown ? 'interrupted' : 'failed';
    request.error_code = unknown ? reason : 'LOCAL_NOT_SUBMITTED';
  }

  const affected = new Set(
    (tables.request_contexts ?? []).filter(row => interrupted.has(row.request_id)).map(row => row.context_id)
  );
  for (const context of tables.scoped_contexts ?? []) {
    if (context.status === 'valid' && affected.has(context.id)) {
      context.status = 'interrupted';
      context.reason = reason;
    }
  }
}

function settleInterruptedReservations(tables, now) {
  const attempts = new Map((tables.task_attempts ?? []).map(row => [row.id, row]));
  const requests = new Map((tables.model_requests ?? []).map(row => [row.id, row]));
  const usageById = new Map((tables.usage ?? []).map(row => [row.id, row]));
  const allocations = Map.groupBy(tables.budget_allocations ?? [], row => row.reservation_id);
  for (const reservation of tables.budget_reservations ?? []) {
    if (reservation.state !== 'reserved') continue;
    const attempt = attempts.get(reservation.attempt_id);
    const request = requests.get(attempt?.request_id);
    const notSubmitted =
      attempt?.state === 'prepared' && (!request || modelRequestOutcome(request).externalOutcome === 'not_submitted');
    reservation.state = notSubmitted ? 'released' : 'unknown';
    reservation.actual_json = notSubmitted
      ? JSON.stringify({...zero, costEvidence: JSON.parse(reservation.pricing_json).costEvidence})
      : null;
    reservation.settled = now;
    const usage = usageById.get(reservation.usage_id);
    if (usage) {
      const count = notSubmitted ? 0 : null;
      Object.assign(usage, {input: count, output: count, status: notSubmitted ? 'not_submitted' : 'usage_unknown'});
    }
    if (notSubmitted)
      for (const row of allocations.get(reservation.id) ?? [])
        Object.assign(row, {requests: 0, tokens: 0, images: 0, tools: 0, cost_micros: 0});
  }
}

function recoverAttemptsAndParts(tables, now, reason) {
  for (const attempt of tables.task_attempts ?? []) {
    if (!['prepared', 'submitted'].includes(attempt.state)) continue;
    const pending = attempt.state === 'prepared';
    attempt.state = pending ? 'cancelled' : 'unknown';
    attempt.evidence_json = JSON.stringify({
      local: reason.toLowerCase(),
      external: pending ? 'not_submitted' : 'unknown',
    });
    attempt.ended = now;
  }
  for (const part of tables.outbox_parts ?? []) {
    if (part.state === 'ready') part.state = 'cancelled';
    else if (part.state === 'submitted') part.state = 'unknown';
  }
}

function recoverTasks(tables, isolated, reason) {
  const legacyTasks = new Set(
    (tables.runtime_order ?? []).filter(row => row.kind === 'legacy_task').map(row => row.task_id)
  );
  for (const task of tables.runtime_tasks ?? []) {
    const unverified = task.state === 'queued' && legacyTasks.has(task.id);
    if (!['running', 'ready', 'sending'].includes(task.state) && !(isolated && task.state === 'queued') && !unverified)
      continue;
    task.state = task.model_state === 'submitted' || task.state === 'sending' ? 'unknown' : 'cancelled';
    task.reason = unverified ? 'QUEUE_ORDER_UNVERIFIED' : reason;
    if (task.model_state === 'submitted') task.model_state = 'unknown';
    else if (task.model_state === 'preparing') task.model_state = 'cancelled';
    if (task.send_state === 'submitted') task.send_state = 'unknown';
    else if (['pending', 'ready'].includes(task.send_state)) task.send_state = 'cancelled';
  }
}

function pauseIsolated(tables, now, reason) {
  if (!tables.execution_controls) return;
  const platform = tables.execution_controls.find(row => row.scope_type === 'platform' && row.scope_id === 'all');
  if (platform) {
    Object.assign(platform, {epoch: platform.epoch + 1, paused: 1, reason, changed: now});
  } else {
    tables.execution_controls.push({
      scope_type: 'platform',
      scope_id: 'all',
      epoch: 1,
      paused: 1,
      reason,
      changed: now,
    });
  }
}

function tableUpdates(tables, result) {
  const updates = [];
  for (const [table, identity] of Object.entries(keys)) {
    if (!result[table]) continue;
    const index = new Map((tables[table] || []).map(row => [JSON.stringify(identity.map(k => row[k])), row]));
    for (const row of result[table]) {
      const old = index.get(JSON.stringify(identity.map(k => row[k])));
      if (!old) {
        updates.push({table, insert: row});
        continue;
      }
      const fields = Object.keys(row).filter(k => !identity.includes(k) && row[k] !== old[k]);
      if (fields.length)
        updates.push({
          table,
          keys: Object.fromEntries(identity.map(k => [k, row[k]])),
          fields: Object.fromEntries(fields.map(k => [k, row[k]])),
        });
    }
  }
  return updates;
}

export function planRuntimeRecovery(tables, {now = Date.now(), isolated = false} = {}) {
  const result = structuredClone(tables);
  const reason = isolated ? 'RESTORED_ISOLATED' : 'PROCESS_RESTART';
  recoverModelRequests(result, reason);
  settleInterruptedReservations(result, now);
  recoverAttemptsAndParts(result, now, reason);
  recoverTasks(result, isolated, reason);
  if (isolated) pauseIsolated(result, now, reason);
  return {tables: result, updates: tableUpdates(tables, result)};
}
export function applyRuntimeRecovery(db, plan) {
  for (const update of plan.updates) {
    if (!keys[update.table]) throw Error('Recovery table is not registered');
    if (update.insert) {
      const names = Object.keys(update.insert);
      db.prepare(
        'INSERT INTO ' + update.table + '(' + names.join(',') + ') VALUES(' + names.map(() => '?').join(',') + ')'
      ).run(...names.map(k => update.insert[k]));
    } else {
      const fields = Object.keys(update.fields),
        identity = Object.keys(update.keys);
      db.prepare(
        'UPDATE ' +
          update.table +
          ' SET ' +
          fields.map(k => k + '=?').join(',') +
          ' WHERE ' +
          identity.map(k => k + '=?').join(' AND ')
      ).run(...fields.map(k => update.fields[k]), ...identity.map(k => update.keys[k]));
    }
  }
}
