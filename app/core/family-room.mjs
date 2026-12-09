import {randomUUID} from 'node:crypto';
import {FamilyNotes} from './family-notes.mjs';
import {transaction} from './role-models.mjs';
import {fingerprint} from './runtime-state.mjs';
import {isPrivateCandidate} from './offline-environment.mjs';
import {
  familySeats,
  familyCandidates,
  closeTopic,
  asksSilence,
  localReply,
  readFamilyAnswer,
} from './family-policy.mjs';

const modes = new Set(['preview', 'model']);
export class FamilyRoom {
  constructor(studio) {
    this.studio = studio;
    this.store = studio.db;
    this.db = this.store.db;
    this.groups = this.store.groups;
    this.runtime = this.store.runtime;
    this.active = null;
    this.notes = new FamilyNotes(this);
  }
  record() {
    const row = this.db.prepare('SELECT * FROM family_home WHERE id=1').get();
    return row
      ? {
          members: familySeats.map(s => ({key: s.key, id: row[s.key]})),
          preview: row.preview_scene,
          model: row.model_scene,
        }
      : null;
  }
  allowed() {
    if (
      this.studio.closed ||
      this.store.recoveryStatus()?.isolated ||
      (this.store.setting('offline.profile') && !isPrivateCandidate(this.store))
    )
      throw Error('请在普通共栖资料中打开家庭客厅。');
    this.store.assertExternalAllowed();
  }
  ensure(choices = {}) {
    this.allowed();
    return transaction(this.db, () => {
      const old = this.record();
      if (old) return old;
      const members = familySeats.map(s => {
        const found = familyCandidates(this.store, s),
          chosen = choices[s.key];
        if (chosen && !found.some(r => r.id === chosen)) throw Error('请选择当前列出的同名伙伴。');
        if (!chosen && found.length > 1) throw Error('有同名的' + s.name + '，请先选择要加入客厅的角色。');
        const r = chosen
          ? this.store.role(chosen)
          : found[0] || this.store.saveRole({name: s.name, aliases: s.aliases, persona: s.voice, useTemplate: true});
        return {key: s.key, id: r.id};
      });
      if (new Set(members.map(m => m.id)).size !== 3) throw Error('客厅需要三位不同的伙伴。');
      const create = name =>
        this.groups.create({name, roleIds: members.map(m => m.id), cooldownMs: 0, unaddressed: true}).scene_id;
      const data = {members, preview: create('家庭客厅 · 本地试聊'), model: create('家庭客厅')};
      this.db
        .prepare('INSERT INTO family_home VALUES(1,?,?,?,?,?)')
        .run(...members.map(m => m.id), data.preview, data.model);
      return data;
    });
  }
  modeOf(sceneId) {
    const data = this.record();
    return data && ['preview', 'model'].find(m => data[m] === sceneId);
  }
  assertShareSource(sceneId, proofs) {
    const home = this.record();
    if (!home || sceneId !== home.model) return;
    const queue = [...proofs.keys()],
      seen = new Set();
    while (queue.length) {
      const key = queue.pop();
      if (seen.has(key)) continue;
      seen.add(key);
      if (seen.size > 10000) throw Error('来源链过长，请先核对记事来源。');
      const id = key.slice(2);
      let sourceScene;
      if (key.startsWith('S:'))
        sourceScene = this.db
          .prepare(
            'SELECT c.scene_id FROM content_sources s JOIN conversations c ON c.id=s.conversation_id WHERE s.id=?'
          )
          .get(id)?.scene_id;
      if (key.startsWith('E:'))
        sourceScene = this.db.prepare('SELECT scene_id FROM group_posts WHERE id=?').get(id)?.scene_id;
      if (key.startsWith('D:') || key.startsWith('X:')) {
        sourceScene = this.db.prepare('SELECT scene_id FROM scoped_contexts WHERE id=?').get(id)?.scene_id;
        queue.push(
          ...this.db
            .prepare('SELECT source_key FROM context_sources WHERE context_id=?')
            .all(id)
            .map(p => p.source_key)
        );
      }
      if (key.startsWith('G:'))
        queue.push(
          ...this.db
            .prepare('SELECT source_key FROM share_dependencies WHERE proposal_id=?')
            .all(id)
            .map(p => p.source_key)
        );
      if (sourceScene === home.preview)
        throw Error('试聊合成记录保留在体验房。请由你重新写下确认要留给小家的手记，并注明试聊灵感来源。');
    }
  }
  seatAliases(roleId) {
    const bound = this.record()?.members.find(m => m.id === roleId),
      seat = familySeats.find(s => s.key === bound?.key);
    return seat ? [seat.name, ...seat.aliases] : [];
  }
  members(data) {
    return familySeats.map(s => {
      const found = data ? [] : familyCandidates(this.store, s),
        id = data?.members.find(m => m.key === s.key)?.id || (found.length === 1 ? found[0].id : null);
      const role = id ? this.store.role(id) : null,
        config = id ? this.store.publicModelConfig(id) : null;
      return {
        key: s.key,
        id,
        name: role?.name || s.name,
        voice: s.voice,
        candidates: found.map(r => ({id: r.id, name: r.name})),
        ready: config?.status === 'configured',
        otherCandidates: data
          ? familyCandidates(this.store, s)
              .filter(r => r.id !== id)
              .map(r => ({id: r.id, name: r.name}))
          : [],
        configId: config?.id || null,
        model: config?.settings?.model || '',
        paused: id ? !!this.runtime.control('role', id).paused : false,
      };
    });
  }
  view(mode = this.store.setting('family.lastMode', 'preview'), before = null) {
    if (!modes.has(mode)) throw Error('未知的客厅模式。');
    if (before !== null && (!Number.isSafeInteger(before) || before < 1)) throw Error('无效的聊天记录位置。');
    const data = this.record(),
      sceneId = data?.[mode],
      members = this.members(data),
      last = sceneId && this.store.setting('family.last.' + sceneId);
    const roomStopped =
      !!sceneId && (this.groups.space(sceneId).state !== 'active' || !!this.runtime.control('scene', sceneId).paused);
    const active = this.active?.sceneId === sceneId ? this.active : null;
    const posts = sceneId
      ? this.groups.publicHistory(sceneId, before).map(p => {
          const parent = this.groups.post(p.id).parent_id;
          return {
            ...p,
            body: p.status === 'active' ? p.body : '这句话已撤回。',
            replyTo: parent ? this.groups.post(parent).actor_label : null,
          };
        })
      : [];
    const older =
      posts.length &&
      this.db.prepare('SELECT 1 FROM group_posts WHERE scene_id=? AND number<? LIMIT 1').get(sceneId, posts[0].number);
    const rootCap = mode === 'model' ? (this.runtime.budget.current()?.config.limits.root.requests ?? 3) : null;
    return {
      mode,
      sceneId: sceneId || null,
      members,
      posts,
      nextBefore: older ? posts[0].number : null,
      rootCap,
      roomStopped,
      busy: !!active,
      speaker: active?.speaker?.name || null,
      speakerId: active?.speaker?.id || null,
      outcome: active ? null : last?.outcome || (last?.state === 'running' ? '上次接话已随程序停止。' : null),
      limit: this.store.setting('family.limit.' + mode, 3),
      isolated: !!this.store.recoveryStatus()?.isolated || !!this.store.setting('offline.profile'),
    };
  }
  switchMode(mode) {
    if (!modes.has(mode)) throw Error('未知的客厅模式。');
    this.allowed();
    this.stop();
    this.store.setSetting('family.lastMode', mode);
    this.studio.update();
    return this.view(mode);
  }
  guard(task) {
    const f = task.input_json && JSON.parse(task.input_json).family;
    if (!f) {
      if (this.modeOf(task.scene_id)) throw Error('家庭客厅没有授权这次接话。');
      return;
    }
    const r = this.active;
    if (
      !r ||
      r.id !== f.id ||
      r.sceneId !== task.scene_id ||
      r.stopped ||
      r.mode !== f.mode ||
      this.modeOf(task.scene_id) !== r.mode
    )
      throw Error('这轮家庭接话已停止。');
    const member = r.members.find(m => m.id === task.role_id);
    if (!member || (r.mode === 'model' && this.store.modelConfig(member.id)?.id !== member.configId))
      throw Error('伙伴或模型配置已变化，请重新开个话头。');
  }
  turn(task) {
    this.guard(task);
    const r = this.active,
      speaker = r.members.find(m => m.id === task.role_id);
    const remaining =
      r.seen.length < r.limit && !closeTopic(r.topic)
        ? r.members.filter(
            m =>
              !r.seen.includes(m.id) && !this.runtime.control('role', m.id).paused && (r.mode === 'preview' || m.ready)
          )
        : [];
    return {speaker, remaining};
  }
  interpret(task, raw) {
    const f = this.turn(task),
      answer = readFamilyAnswer(raw, f.remaining);
    this.active.next = answer.next;
    return answer.say;
  }
  async local(task) {
    this.runtime.claim(task.id);
    await new Promise(r => setTimeout(r, 480));
    this.runtime.assertTask(task.id);
    const round = this.active,
      input = JSON.parse(task.input_json),
      turn = this.turn(task),
      post = this.groups.post(input.groupPostId);
    this.studio.runner.assertInput(task);
    const context = this.store.memory.buildContext(task.role_id, task.room, {
      inputId: task.input_id,
      taskId: task.id,
      route: JSON.parse(task.route_json),
    });
    const answer = localReply(turn, round.topic, post);
    round.next = answer.next;
    transaction(this.db, () => {
      this.groups.confirmedReply(task, context.id, answer.say);
      this.runtime.finishTask(task.id, 'completed', null, {modelState: 'not_requested', contextId: context.id});
    });
  }
  start({
    content,
    mode = 'preview',
    targetRoleId = null,
    targetKey = null,
    limit = 3,
    choices = {},
    requestId,
    expectedModels,
  }) {
    this.allowed();
    const topic = String(content || '').trim();
    if (
      !topic ||
      topic.length > 4000 ||
      !modes.has(mode) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 3 ||
      !/^[-a-f\d]{36}$/i.test(requestId || '')
    )
      throw Error('请核对话题、模式和本轮人数。');
    const silent = asksSilence(topic);
    const marker = 'family.input.' + requestId,
      signature = fingerprint(
        silent ? [mode, topic] : [mode, topic, targetRoleId, targetKey, limit, expectedModels || null]
      );
    const cached = this.store.setting(marker);
    if (cached) {
      if (cached.signature !== signature) throw Error('这次发送编号已经使用。');
      return {id: cached.id};
    }
    // An owner's stop applies to the room even if their previous speaker or model is no longer available.
    if (silent) {
      this.stop();
      targetRoleId = null;
    }
    const data = this.ensure(choices),
      members = silent ? [] : this.members(data),
      sceneId = data[mode];
    if (!silent && targetKey) {
      const seat = members.find(m => m.key === targetKey);
      if (!seat || (targetRoleId && targetRoleId !== seat.id)) throw Error('请重新核对点名对象。');
      targetRoleId = seat.id;
    }
    if (!silent && mode === 'model') {
      if (!members.some(m => m.ready)) throw Error('请先为至少一位伙伴配置模型，也可以选择免费的本地试聊。');
      if (!expectedModels || members.some(m => expectedModels[m.id] !== m.configId))
        throw Error('角色模型已变化，请核对当前成员后再发送。');
    }
    if (targetRoleId && !members.some(m => m.id === targetRoleId && !m.paused && (mode === 'preview' || m.ready)))
      throw Error('点名的伙伴目前无法回应。');
    if (!silent) this.stop('你开了新的话头，上一轮接话已停。');
    const round = {
      id: randomUUID(),
      mode,
      sceneId,
      topic,
      limit,
      members,
      silent,
      seen: [],
      next: null,
      speaker: null,
      taskId: null,
      stopped: false,
    };
    let first;
    this.active = round;
    try {
      first = transaction(this.db, () => {
        const result = this.groups._accept({sceneId, content: topic, targetRoleId}, null, {
          id: round.id,
          mode,
          limit,
          silent,
        });
        this.store.setSetting(marker, {id: round.id, signature});
        this.store.setSetting('family.lastMode', mode);
        this.store.setSetting('family.limit.' + mode, limit);
        this.store.setSetting('family.last.' + sceneId, {id: round.id, state: 'running'});
        return result;
      });
    } catch (e) {
      this.active = null;
      throw e;
    }
    round.done = this.drive(round, first.task);
    return {id: round.id, postId: first.postId};
  }
  nextTask(round, parentRoleTask, post, who) {
    return transaction(this.db, () => {
      this.guard(parentRoleTask);
      const parent = this.groups.post(post.id),
        scope = this.store.memory.scope(who.id, this.groups.room(round.sceneId));
      this.groups.postEvidence(parent.id, scope);
      const message = this.db
        .prepare(
          'SELECT m.* FROM messages m JOIN group_message_links l ON l.message_id=m.id WHERE l.post_id=? AND m.role_id=? AND m.room=?'
        )
        .get(parent.id, who.id, this.groups.room(round.sceneId));
      if (!message) throw Error('无法核对上一位伙伴的原话。');
      const task = this.runtime.createTask({
        roleId: who.id,
        room: message.room,
        source: 'desktop',
        rootId: parentRoleTask.root_id,
        parentId: parentRoleTask.id,
        configId: who.configId,
        transport: {generationOnly: true},
        input: {
          maintenance: true,
          action: 'family_reply',
          family: {id: round.id, mode: round.mode, limit: round.limit},
          text: message.content,
          messageId: message.id,
          images: [],
          groupPostId: parent.id,
          sourceProof: this.studio.runner.sourceProof(message.id),
        },
      });
      this.db.prepare("INSERT INTO group_turns VALUES(?,?,'FAMILY_HANDOFF')").run(parent.id, task.id);
      this.db
        .prepare(
          'UPDATE group_participants SET last_selected_sequence=?,last_selected_at=? WHERE scene_id=? AND role_id=?'
        )
        .run(parent.number, this.runtime.now(), round.sceneId, who.id);
      return task;
    });
  }
  async drive(round, first) {
    let task = first,
      outcome = round.silent
        ? '大家已停下来，等你再开口。'
        : first
          ? '聊到这里，等你接话。'
          : '这次暂时没有可回应的伙伴。';
    try {
      while (task && this.active === round && !round.stopped) {
        round.taskId = task.id;
        round.seen.push(task.role_id);
        round.speaker = round.members.find(m => m.id === task.role_id);
        round.next = null;
        this.studio.update();
        if (round.mode === 'preview') await this.local(task);
        else await this.studio.runner.schedule(task);
        if (this.active !== round || round.stopped) break;
        const post = this.db.prepare("SELECT id FROM group_posts WHERE task_id=? AND status='active'").get(task.id);
        const next = this.turn(task).remaining.find(m => m.key === round.next);
        if (!post || !next) break;
        task = this.nextTask(round, task, post, next);
      }
    } catch (e) {
      if (!this.studio.closed && this.active === round) {
        if (task) this.runtime.cancelTask(task.id, 'FAMILY_TURN_ENDED');
        outcome = '接话已停。' + String(e.message || '本轮未完成').slice(0, 160);
      }
    } finally {
      if (!this.studio.closed && this.active === round) this.finish(round, outcome);
    }
  }
  finish(round, outcome) {
    round.stopped = true;
    this.active = null;
    this.store.setSetting('family.last.' + round.sceneId, {id: round.id, state: 'ended', outcome});
    this.studio.update();
  }
  stop(reason = '接话已暂停，等你再开口。') {
    const r = this.active;
    if (!r) return false;
    r.stopped = true;
    if (r.taskId) {
      for (const job of this.studio.jobs.values())
        if (job.taskId === r.taskId) job.abort(Error('主人已打断这轮接话。'));
      this.runtime.cancelTask(r.taskId, 'FAMILY_INTERRUPTED');
    }
    this.finish(r, reason);
    return true;
  }
}
