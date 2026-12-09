import {WithdrawalManager} from './withdrawal-manager.mjs';
import {preflightWithdrawalLocation} from './withdrawal-ledger.mjs';
import {offlineAuthorityValid} from './offline-environment.mjs';
import {GroupStore} from './group-store.mjs';
import {openDatabase} from './schema.mjs';
import {
  aliasKey,
  existingNameKey,
  seedRoleModel,
  saveRoleAliases,
  resolveRoleName,
  transaction,
  effectiveRoleModel,
  publicRoleModel,
  publishRoleModel,
  modelCredentialRef,
} from './role-models.mjs';
import {modelEndpoint} from './model.mjs';
import {MemoryStore} from './memory-store.mjs';
import {modelRequestOutcome} from './model-outcome.mjs';
import {RuntimeState} from './runtime-state.mjs';
import {recordMessageOrder, turnOrderStatus, assertTurnOrderHealthy} from './turn-order.mjs';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
export const uid = () => randomUUID();
const day = (now = Date.now()) => new Date(now + 28800000).toISOString().slice(0, 10);
export const text = (v, n = 8000) =>
  String(v ?? '')
    .trim()
    .slice(0, n);
export class Store {
  constructor(directory, options = {}) {
    preflightWithdrawalLocation(directory);
    fs.mkdirSync(directory, {recursive: true});
    this.directory = directory;
    this.now = options.now || Date.now;
    const opened = openDatabase(path.join(directory, 'life.sqlite'), options);
    this.db = opened.db;
    this.executionLock = opened.executionLock;
    this.directory = opened.executionLock.directory;
    this.migration = opened.migration;
    this.memory = new MemoryStore(this.db);
    this.runtime = new RuntimeState(this, {now: this.now});
    this.groups = new GroupStore(this);
    this.memory.groups = this.groups;
    this.memory.assertRunAllowed = () => this.assertExternalAllowed();
    this.withdrawals = new WithdrawalManager(this);
    this.memory.withdrawals = this.withdrawals;
    if (options.checkpoint) this.withdrawals.checkpoint = options.checkpoint;
    this.withdrawals.initialize({autoEnrollNew: options.autoEnrollNewWithdrawals === true});
    // Unknown usage remains charged at its reservation after an interrupted process.
    try {
      this.db.exec('BEGIN IMMEDIATE');
      this.db.prepare("UPDATE usage SET status='interrupted' WHERE status='reserved'").run();
      this.db.prepare("UPDATE outgoing SET state='unknown' WHERE state='sending'").run();
      this.runtime.recover();
      this.db.exec('COMMIT');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      this.db.close();
      throw e;
    }
  }
  close() {
    this.withdrawals?.close();
    this.db.close();
  }
  roles() {
    return this.db.prepare('SELECT * FROM roles ORDER BY created').all();
  }
  role(id) {
    const r = this.db.prepare('SELECT * FROM roles WHERE id=?').get(id);
    if (!r) throw new Error('这个角色不存在');
    return {...r, aliases: this.aliases(id)};
  }
  aliases(id) {
    return this.db
      .prepare('SELECT display FROM role_aliases WHERE role_id=? ORDER BY created,alias_key')
      .all(id)
      .map(a => a.display);
  }
  // 他是谁：名字、别名、人设版本和一句摘要。所有客户端都读这里，不各存一份。
  identity(id) {
    const role = this.role(id),
      info = this.memory.personaInfo(id, {continuity: false}),
      persona = String(role.persona || '');
    return {
      id: role.id,
      name: role.name,
      aliases: role.aliases,
      personaVersion: info?.version ?? null,
      personaLength: persona.length,
      personaSummary: persona.replace(/\s+/gu, ' ').trim().slice(0, 160),
    };
  }
  resolveRole(name) {
    const id = resolveRoleName(this.db, name);
    return id ? this.role(id) : null;
  }
  // Both the revision reader and the approval argument are owned by the trusted local host.
  personaRevision(roleId, version) {
    this.role(roleId);
    return this.memory.personaRevision(roleId, version);
  }
  saveRole(data, {personaApproval} = {}) {
    const name = text(data.name, 60);
    if (!name) throw new Error('给这个角色取一个名字吧');
    const id = data.id || uid(),
      key = aliasKey(name);
    const persona = text(data.persona, 12000),
      color = /^#[a-f\d]{6}$/i.test(data.color || '') ? data.color : '#367d79';
    const limit = Math.max(2000, Math.min(2000000, Math.round(Number(data.dailyLimit) || 30000)));
    return transaction(this.db, () => {
      const previous = data.id ? this.role(id) : null;
      if (personaApproval !== undefined) {
        this.assertWritable('确认原私聊设定');
        if (this.recoveryStatus()?.isolated) throw new Error('隔离资料仅供核对，不变更原私聊授权');
      }
      if (
        (!previous || existingNameKey(previous.name) !== key) &&
        this.roles().some(r => r.id !== id && existingNameKey(r.name) === key)
      )
        throw new Error('另一位角色已使用这个名称');
      if (this.db.prepare('SELECT role_id FROM role_aliases WHERE alias_key=? AND role_id<>?').get(key, id))
        throw new Error('这个名称已是另一位角色的别名');
      this.db
        .prepare(
          'INSERT INTO roles VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,persona=excluded.persona,color=excluded.color,daily_limit=excluded.daily_limit'
        )
        .run(id, name, persona, color, limit, Date.now());
      if (data.aliases !== undefined || !previous) saveRoleAliases(this.db, id, data.aliases || []);
      if (!previous) seedRoleModel(this.db, id, {fromTemplate: data.useTemplate !== false});
      const role = this.role(id);
      this.memory.personaChanged(role, {previous, approval: personaApproval});
      return role;
    });
  }
  addMessage(roleId, room, speaker, content, source = 'desktop', externalId = null, contextId = null, taskId = null) {
    this.role(roleId);
    return transaction(this.db, () => {
      const id = uid();
      this.memory.conversation(roleId, room);
      const r = this.db
        .prepare('INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?,?,?)')
        .run(
          id,
          roleId,
          room,
          speaker,
          text(content, 24000),
          source,
          externalId === null ? null : String(externalId),
          Date.now()
        );
      if (!r.changes) return null;
      this.memory.registerMessage(id, {contextId});
      recordMessageOrder(this.db, id, taskId);
      return id;
    });
  }
  history(roleId, room = 'desktop', limit = 60) {
    this.role(roleId);
    const messages = this.db
      .prepare(
        'SELECT * FROM (SELECT rowid AS sequence,* FROM messages WHERE role_id=? AND room=? ORDER BY created DESC,rowid DESC LIMIT ?) ORDER BY created,sequence'
      )
      .all(roleId, room, Math.min(100, Math.max(1, Number(limit) || 60)));
    if (!messages.length) return messages;

    // A synchronous page read can share checks of the replies' common ancestors.
    const trail = {validationCache: new Map()};
    let scope;
    const annotate = verifySources =>
      messages.map(message => {
        const source = this.db
          .prepare("SELECT id,status FROM content_sources WHERE kind='message' AND ref_id=?")
          .get(message.id);
        let recallState = source?.status === 'needs_review' ? 'needs_review' : 'unavailable';
        if (verifySources && source) {
          try {
            scope ??= this.memory.scope(roleId, room);
            this.memory._source(source.id, scope, new Map(), trail);
            recallState = 'available';
          } catch {
            // An unverified source is still visible in the owner's history.
          }
        }
        const oldPersona =
          recallState !== 'available' &&
          message.speaker === 'assistant' &&
          this.db
            .prepare(
              `SELECT 1 FROM message_derivations d
      JOIN scoped_contexts c ON c.id=d.context_id AND c.role_id=d.role_id
      WHERE d.message_id=? AND d.role_id=? AND c.status='invalidated' AND c.reason='persona_changed'`
            )
            .get(message.id, roleId);
        return {...message, recallState, ...(oldPersona ? {recallReason: 'persona_changed'} : {})};
      });

    let reading = false;
    try {
      return this.memory.withdrawalRead(() => {
        reading = true;
        return annotate(true);
      });
    } catch (error) {
      // A failed check before the read still allows local archival history.
      if (reading) throw error;
      return annotate(false);
    }
  }
  rooms(roleId) {
    this.role(roleId);
    return this.db
      .prepare(
        "SELECT c.room,c.channel,c.scene_id,s.name,s.state,s.version,s.world_id,MAX(m.created) AS updated,COUNT(m.id) AS count FROM conversations c JOIN scenes s ON s.id=c.scene_id LEFT JOIN messages m ON m.role_id=c.role_id AND m.room=c.room WHERE c.role_id=? AND c.channel NOT IN ('management','desktop-group') GROUP BY c.id ORDER BY COALESCE(MAX(m.created),c.created) DESC"
      )
      .all(roleId);
  }
  attach(roleId, messageId, media) {
    const m = this.db.prepare('SELECT role_id FROM messages WHERE id=?').get(messageId);
    if (m?.role_id !== roleId) throw new Error('附件不属于当前角色');
    const ids = [];
    for (const item of media.slice(0, 40)) {
      const id = uid();
      this.db
        .prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?)')
        .run(id, messageId, roleId, 'image', text(item.url, 4000), text(item.speaker, 80));
      ids.push(id);
    }
    return ids;
  }
  attachments(roleId, messageId) {
    return this.db.prepare('SELECT * FROM attachments WHERE role_id=? AND message_id=?').all(roleId, messageId);
  }
  memories(roleId, room) {
    this.role(roleId);
    return this.memory.listMemories(roleId, room);
  }
  saveMemory(data) {
    this.role(data.roleId);
    return this.memory.saveMemory(data);
  }
  reviseMemory(data) {
    this.role(data.roleId);
    return this.memory.reviseMemory(data);
  }
  reserve(roleId, tokens) {
    const role = this.role(roleId),
      today = day(this.now()),
      id = uid();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const used = this.usage(roleId).charged;
      if (used + tokens > role.daily_limit) throw new Error('这个角色今天的额度已用完，可以在角色设置中调整');
      this.db
        .prepare('INSERT INTO usage VALUES(?,?,?,?,?,?,?,?)')
        .run(id, roleId, today, tokens, null, null, 'reserved', Date.now());
      this.db.exec('COMMIT');
      return id;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  settle(id, usage, status = 'complete') {
    const reservation = this.db.prepare('SELECT id FROM budget_reservations WHERE usage_id=?').get(id);
    if (reservation)
      return this.runtime.budget.settle(reservation.id, {usage, notSubmitted: status === 'not_submitted'});
    const input = Number(usage?.prompt_tokens),
      output = Number(usage?.completion_tokens);
    const known = Number.isFinite(input) && input >= 0 && Number.isFinite(output) && output >= 0;
    this.db
      .prepare('UPDATE usage SET input=?,output=?,status=? WHERE id=?')
      .run(known ? input : null, known ? output : null, known ? status : 'usage_unknown', id);
  }
  failUsage(id) {
    const reservation = this.db.prepare('SELECT id FROM budget_reservations WHERE usage_id=?').get(id);
    if (reservation) this.runtime.budget.settle(reservation.id, {unknown: true});
    this.db.prepare("UPDATE usage SET status='failed_unknown' WHERE id=?").run(id);
  }
  usage(roleId) {
    return this.db
      .prepare(
        'SELECT COUNT(*) calls,COALESCE(SUM(input),0) input,COALESCE(SUM(output),0) output,COALESCE(SUM(CASE WHEN input IS NOT NULL AND output IS NOT NULL THEN input+output ELSE reserved END),0) charged,COALESCE(SUM(CASE WHEN input IS NULL THEN 1 ELSE 0 END),0) unknown FROM usage WHERE role_id=? AND day=?'
      )
      .get(roleId, day(this.now()));
  }
  setting(key, fallback = null) {
    const r = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return r ? JSON.parse(r.value) : fallback;
  }
  setSetting(key, value) {
    this.db
      .prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify(value));
  }
  modelConfig(roleId) {
    this.role(roleId);
    return effectiveRoleModel(this.db, roleId);
  }
  publicModelConfig(roleId) {
    this.role(roleId);
    return publicRoleModel(this.db, roleId);
  }
  publishModel(input) {
    this.role(input.roleId);
    return publishRoleModel(this.db, input);
  }
  useModelAsTemplate(roleId) {
    return transaction(this.db, () => {
      const model = this.modelConfig(roleId);
      if (!model || !model.settings.baseUrl || !model.settings.model) throw new Error('先保存这个角色的模型设置');
      this.setSetting('model', {...model.settings});
      const ref = modelCredentialRef(this.db, model),
        cipher = ref ? this.setting('secret:' + ref) : null;
      if (cipher) this.setSetting('secret:model', cipher);
      else this.db.prepare("DELETE FROM settings WHERE key='secret:model'").run();
      this.setSetting('modelTemplateSource', {roleId, configId: model.id, at: Date.now()});
      return true;
    });
  }
  startModelRequest(roleId, config, room, source, hasImages, {contextId = null} = {}) {
    if (config.roleId !== roleId) throw new Error('模型配置不属于这个角色');
    const id = uid(),
      requested = hasImages && config.settings.visionModel ? config.settings.visionModel : config.settings.model;
    transaction(this.db, () => {
      this.db
        .prepare('INSERT INTO model_requests VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          id,
          roleId,
          config.id,
          config.version,
          requested,
          null,
          modelEndpoint(config.settings.baseUrl),
          config.credentialRef,
          room,
          source,
          null,
          'preparing',
          null,
          Date.now(),
          null
        );
      if (contextId) this.db.prepare('INSERT INTO request_contexts VALUES(?,?,?)').run(id, contextId, roleId);
    });
    return id;
  }
  submitModelRequest(id, usageId, {attemptId} = {}) {
    return transaction(this.db, () => {
      if (attemptId)
        this.runtime.submitAttempt(
          attemptId,
          (_task, attempt) => attempt.kind === 'model' && attempt.request_id === id
        );
      const {changes} = this.db
        .prepare("UPDATE model_requests SET usage_id=?,status='submitted' WHERE id=? AND status='preparing'")
        .run(usageId, id);
      if (attemptId && changes !== 1) throw new Error('模型请求记录已变化，提交已取消。');
    });
  }
  finishModelRequest(id, {status, reportedModel = null, errorCode = null}) {
    this.db
      .prepare('UPDATE model_requests SET status=?,reported_model=?,error_code=?,ended=? WHERE id=?')
      .run(status, text(reportedModel, 120) || null, text(errorCode, 80) || null, Date.now(), id);
  }
  modelRequests(roleId) {
    this.role(roleId);
    return this.db
      .prepare(
        'SELECT id,role_id,config_id,config_version,requested_model,reported_model,room,source,usage_id,status,error_code,created,ended FROM model_requests WHERE role_id=? ORDER BY created DESC LIMIT 30'
      )
      .all(roleId)
      .map(row => ({...row, outcome: modelRequestOutcome(row)}));
  }
  recoveryStatus() {
    return this.setting('p0.restoreIsolation', null);
  }
  turnOrderStatus() {
    return turnOrderStatus(this.db);
  }
  assertWritable(what = '写入') {
    const safe = this.setting('safe.mode', null);
    if (safe?.active)
      throw Object.assign(new Error('安全模式：' + what + '暂不可用，先退出安全模式。'), {code: 'SAFE_MODE'});
  }
  assertExternalAllowed() {
    this.assertWritable('对外调用');
    if (this.setting('offline.profile', null) && !offlineAuthorityValid(this.offlineAuthority, this))
      throw Object.assign(new Error('这是离线演练资料，普通启动不能调用真实模型或QQ。'), {
        code: 'OFFLINE_PROFILE_LOCKED',
      });
    if (this.recoveryStatus()?.isolated) throw new Error('恢复资料处于隔离核对状态，模型和QQ连接尚未开放。');
    this.withdrawals?.assertExecutable();
    assertTurnOrderHealthy(this.db);
  }
  log(roleId, kind, detail) {
    this.db
      .prepare('INSERT INTO events VALUES(?,?,?,?,?)')
      .run(uid(), roleId || null, kind, text(detail, 500), Date.now());
  }
  events() {
    return this.db.prepare('SELECT * FROM events ORDER BY created DESC LIMIT 80').all();
  }
  accounts() {
    return this.db
      .prepare('SELECT * FROM accounts')
      .all()
      .map(a => ({...a, owners: JSON.parse(a.owners), reply_enabled: !!a.reply_enabled}));
  }
  accountRevision(id) {
    return this.setting('p2.accountRevision:' + id, {version: 0, credentialRef: 'account:' + id});
  }
  saveAccount(data) {
    this.role(data.roleId);
    const u = new URL(data.wsUrl);
    if (!['ws:', 'wss:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw new Error('请填写不带密码或参数的 WebSocket 地址');
    if (data.replyEnabled) this.assertExternalAllowed();
    if (u.protocol === 'ws:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))
      throw new Error('远程连接请使用 wss，本机连接可使用 ws');
    const owners = String(data.owners || '')
      .split(/[,，\s]+/)
      .filter(x => /^[1-9]\d{4,14}$/.test(x));
    const id = data.id || data.newId || uid();
    if (data.id && !this.accounts().some(a => a.id === data.id)) throw new Error('未找到接入配置');
    const selfId = text(data.selfId, 16);
    if (selfId && !/^[1-9]\d{4,14}$/.test(selfId)) throw new Error('QQ账号应为数字');
    return transaction(this.db, () => {
      const before = this.accountRevision(id);
      if (data.expectedRevision !== undefined && data.expectedRevision !== before.version)
        throw new Error('接入配置已被更新，请刷新后再保存');
      let credentialRef = before.credentialRef;
      if (data.sealedCredential !== undefined) {
        if (typeof data.sealedCredential !== 'string' || !data.sealedCredential)
          throw new Error('没有有效的受保护令牌');
        credentialRef = 'account-credential:' + uid();
        this.setSetting('secret:' + credentialRef, data.sealedCredential);
      }
      this.db
        .prepare(
          'INSERT INTO accounts VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET role_id=excluded.role_id,name=excluded.name,ws_url=excluded.ws_url,self_id=excluded.self_id,owners=excluded.owners,reply_enabled=excluded.reply_enabled'
        )
        .run(
          id,
          data.roleId,
          text(data.name || 'Snow 接入', 50),
          u.href,
          selfId,
          JSON.stringify(owners),
          data.replyEnabled && owners.length ? 1 : 0
        );
      this.setSetting('p2.accountRevision:' + id, {version: before.version + 1, credentialRef});
      this.memory.invalidateKey('A:' + id, 'account_configuration_changed');
      this.runtime?.accountChanged(id);
      return id;
    });
  }
}
