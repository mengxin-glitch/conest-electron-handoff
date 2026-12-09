import {fingerprint} from './runtime-state.mjs';

// The notebook shares one versioned owner record through the existing group grants.
export class FamilyNotes {
  constructor(family) {
    this.family = family;
    this.store = family.store;
    this.db = family.db;
  }
  scope() {
    const home = this.family.record();
    if (!home) throw Error('请先布置家庭客厅。');
    const space = this.family.groups.space(home.model),
      members = this.family.members(home);
    return {
      sceneId: home.model,
      room: this.family.groups.room(home.model),
      roleId: home.members[0].id,
      names: ['你', ...members.map(m => m.name)],
      binding: fingerprint([
        home.model,
        space.scene_version,
        space.rules_version,
        this.family.groups.audience(home.model),
        members.map(m => m.name),
      ]),
    };
  }
  record(id) {
    const entry = this.store.setting('family.note.' + id),
      scope = this.scope();
    if (!entry || entry.id !== id || entry.room !== scope.room || entry.roleId !== scope.roleId)
      throw Error('这条记事不属于当前小家。');
    const memory = this.store.memory.listMemories(entry.roleId).find(m => m.id === id);
    if (!memory || memory.room !== scope.room) throw Error('这条记事的原记录不可用。');
    let usable = false;
    if (memory.status === 'active')
      try {
        for (const member of this.family.record().members)
          this.family.groups.shareEvidence(entry.shareId, this.store.memory.scope(member.id, scope.room));
        usable = true;
      } catch {}
    return {
      id,
      roleId: entry.roleId,
      room: scope.room,
      content: memory.content,
      versionId: memory.version_id,
      version: memory.version,
      created: memory.created,
      eventTime: memory.claim.eventTimeText,
      sourceIds: memory.sourceIds,
      status: memory.status,
      usable,
      shareId: entry.shareId,
    };
  }
  view(before = null) {
    const scope = this.scope();
    if (before !== null && (!Number.isSafeInteger(before) || before < 1)) throw Error('记事翻页位置无效。');
    const rows = this.db
      .prepare(
        "SELECT rowid,value FROM settings WHERE key LIKE 'family.note.%' AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT 21"
      )
      .all(before, before);
    return {
      ...scope,
      notes: rows.slice(0, 20).map(row => this.record(JSON.parse(row.value).id)),
      nextBefore: rows.length > 20 ? rows[19].rowid : null,
    };
  }
  save({id = null, expectedVersionId = null, content, eventTime = '', binding, requestId}) {
    this.family.allowed();
    if (
      typeof content !== 'string' ||
      !content.trim() ||
      content.length > 1600 ||
      typeof eventTime !== 'string' ||
      eventTime.length > 120 ||
      !/^[-a-f\d]{36}$/i.test(requestId || '')
    )
      throw Error('请填写一条不超过1600字的记事。');
    const signature = fingerprint([id, expectedVersionId, content, eventTime, binding]),
      key = 'family.note-request.' + requestId,
      cached = this.store.setting(key);
    if (cached) {
      if (cached.signature !== signature) throw Error('这个保存编号已经使用。');
      return {id: cached.id};
    }
    const scope = this.scope();
    if (binding !== scope.binding) throw Error('小家的成员或范围已变化，请重新核对。');
    const result = this.store.memory.withdrawalMutation(() => {
      if (id) {
        const old = this.record(id);
        if (old.status !== 'active' || !expectedVersionId || old.versionId !== expectedVersionId)
          throw Error('记事已经更正或停用，请重新打开。');
        this.store.reviseMemory({
          id,
          roleId: scope.roleId,
          expectedVersionId,
          content,
          kind: 'inference',
          eventTimeText: eventTime,
        });
        const decision = this.db.prepare('SELECT state FROM share_decisions WHERE proposal_id=?').get(old.shareId);
        if (decision?.state === 'approved') this.family.groups.revoke(old.shareId);
      } else
        id = this.store.saveMemory({
          roleId: scope.roleId,
          room: scope.room,
          content,
          kind: 'inference',
          eventTimeText: eventTime,
        });
      const head = this.db.prepare('SELECT version_id FROM memory_heads WHERE memory_id=?').get(id);
      const proposal = this.family.groups.propose({
        roleId: scope.roleId,
        memoryId: id,
        memoryVersionId: head.version_id,
        sceneId: scope.sceneId,
        summary: content.trim(),
      });
      this.family.groups.approve({id: proposal.id, revision: proposal.revision, reviewHash: proposal.reviewHash});
      this.store.setSetting('family.note.' + id, {id, roleId: scope.roleId, room: scope.room, shareId: proposal.id});
      this.store.setSetting(key, {id, signature});
      return {id};
    });
    this.family.studio.cancelInvalidated();
    this.family.studio.update();
    return result;
  }
  remove({id, expectedVersionId}) {
    this.family.allowed();
    const note = this.record(id);
    if (note.status === 'retracted') return {id};
    if (!expectedVersionId || note.versionId !== expectedVersionId) throw Error('记事已经有新版本，请重新核对。');
    this.store.memory.withdrawalMutation(() => {
      this.store.reviseMemory({id, roleId: note.roleId, expectedVersionId, status: 'retracted'});
      const decision = this.db.prepare('SELECT state FROM share_decisions WHERE proposal_id=?').get(note.shareId);
      if (decision?.state === 'approved') this.family.groups.revoke(note.shareId);
    });
    this.family.studio.cancelInvalidated();
    this.family.studio.update();
    return {id};
  }
}
