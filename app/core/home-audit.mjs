// 家庭状态自检：只读扫描，找出「记录互相矛盾」的地方，不改任何数据。
// 目标是把「看起来正常但已经坏了」的状态提前暴露出来。

function parse(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// 每种问题配一句人话建议。只提示，不自动修改。
const HINTS = {
  state_unreadable: '这份家庭状态写入被中断了，建议从备份恢复，或把家重置一次。',
  state_role_mismatch: '状态被复制到了别的角色名下，建议删掉这个键，或从备份恢复。',
  actor_role_mismatch: '家里那个人挂错了角色编号，先确认哪边是对的再改。',
  event_without_id: '缺编号的事件追不到来源，建议重置这个家。',
  memory_source_missing: '这条记忆的来源丢了，去记忆书架把它撤回。',
  retracted_flag_stale: '事件已标停用但来源还开着，再撤回一次就能对齐。',
  source_retracted_not_flagged: '来源已停用、事件没跟上，退出安全模式后重新撤回一次。',
  orphan_source: '来源对应的事件已经没了，建议删除这条来源。',
  source_not_ready: '来源还没核对完，先去记忆书架核对再决定。',
  memory_version_missing: '记忆声称存在但版本记录缺了，建议从备份恢复。',
  memory_time_drift: '记忆里的时间和事件时间差超过一分钟，建议按事件时间更正。',
};

export function auditLibrary(db) {
  const issues = [];
  const add = (kind, roleId, detail) => issues.push({kind, roleId, detail});

  const rows = db.prepare("SELECT key, value FROM settings WHERE key LIKE 'home.state.v1.%'").all();
  let events = 0;
  let memories = 0;

  for (const row of rows) {
    const roleId = row.key.slice('home.state.v1.'.length);
    const state = parse(row.value);
    if (!state) {
      add('state_unreadable', roleId, '家庭状态无法解析，可能是写入被中断');
      continue;
    }
    if (state.roleId !== roleId) add('state_role_mismatch', roleId, '状态里的角色编号与键不一致：' + state.roleId);
    if (state.actor && state.actor.roleId && state.actor.roleId !== roleId) {
      add('actor_role_mismatch', roleId, '家里那个人挂的是别的角色编号：' + state.actor.roleId);
    }

    const eventIds = new Set();
    for (const event of Array.isArray(state.events) ? state.events : []) {
      if (!event || typeof event.id !== 'string') {
        add('event_without_id', roleId, '有一条事件没有编号，无法核对来源');
        continue;
      }
      eventIds.add(event.id);
      events += 1;
      if (!event.memoryId) continue;
      memories += 1;
      const source = db
        .prepare("SELECT id, status FROM content_sources WHERE kind='home_event' AND ref_id=?")
        .get(event.id);
      if (!source) {
        add('memory_source_missing', roleId, '事件 ' + event.id + ' 声称进了记忆，但找不到对应来源');
        continue;
      }
      if (event.memoryRetracted && source.status === 'active') {
        add('retracted_flag_stale', roleId, '事件 ' + event.id + ' 标了已停用，来源却还是启用状态');
      }
      if (!event.memoryRetracted && source.status !== 'active') {
        add('source_retracted_not_flagged', roleId, '事件 ' + event.id + ' 的来源已停用，世界端却仍当作有效记忆');
      }
      const version = db
        .prepare('SELECT claim_json FROM memory_versions WHERE memory_id=? ORDER BY number DESC LIMIT 1')
        .get(event.memoryId);
      if (!version) {
        add('memory_version_missing', roleId, '记忆 ' + String(event.memoryId).slice(0, 8) + '… 没有版本记录');
        continue;
      }
      const claim = parse(version.claim_json) || {};
      const claimedAt = Number(claim.occurredAt || claim.timeReferenceAt || 0);
      const eventAt = Number(event.at || 0);
      if (claimedAt && eventAt && Math.abs(claimedAt - eventAt) > 60_000) {
        add(
          'memory_time_drift',
          roleId,
          '记忆说的时间与事件时间相差 ' + Math.round(Math.abs(claimedAt - eventAt) / 1000) + ' 秒'
        );
      }
    }

    const sources = db
      .prepare(
        "SELECT id, ref_id, status, metadata_json FROM content_sources WHERE kind='home_event' AND role_id=? AND ref_id NOT LIKE 'away:%'"
      )
      .all(roleId);
    for (const source of sources) {
      if (!eventIds.has(source.ref_id)) {
        add('orphan_source', roleId, '来源 ' + source.id.slice(0, 8) + '… 指向的事件已经不在家庭状态里');
      }
      const meta = parse(source.metadata_json) || {};
      if (meta.reviewState && meta.reviewState !== 'ready') {
        add('source_not_ready', roleId, '来源 ' + source.id.slice(0, 8) + '… 的状态是 ' + meta.reviewState);
      }
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    roles: rows.length,
    events,
    memories,
    issues: issues.map(item => ({...item, hint: HINTS[item.kind] || ''})),
  };
}
