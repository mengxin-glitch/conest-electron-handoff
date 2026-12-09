import {transaction} from './role-models.mjs';
import {loadInputImages, storeInputImages} from './runtime-files.mjs';
import {clipHash, readBoardFrame} from './bili-storyboard.mjs';

export class BiliFeedback {
  constructor(studio) {
    this.studio = studio;
    this.store = studio.db;
    this.db = this.store.db;
    this.live = new Map();
  }
  assert(task) {
    const grant = this.live.get(task.id);
    if (!grant || grant.signal.aborted || this.store.modelConfig(task.role_id)?.id !== task.config_id)
      throw Error('片段或模型授权已变化，请重新核对。');
    grant.assert();
    return grant;
  }
  async verify(task) {
    const grant = this.assert(task);
    await grant.verify();
    this.assert(task);
  }
  async submit({roleId, expectedConfigId, evidenceId, approved}, clip) {
    const room = 'desktop',
      model = this.store.publicModelConfig(roleId);
    if (approved !== true || !model || model.status !== 'configured' || model.id !== expectedConfigId)
      throw Error('请核对当前模型和一次图像请求的授权。');
    if (clip.meta.roleId !== roleId || clip.meta.id !== evidenceId || clipHash(clip.board) !== clip.meta.boardHash)
      throw Error('证据与所选角色不符。');
    clip.assert();
    await clip.verify();
    clip.assert();
    const task = transaction(this.db, () => {
      if (this.store.modelConfig(roleId)?.id !== expectedConfigId) throw Error('模型配置已变化。');
      const old = this.db
        .prepare(
          "SELECT id FROM runtime_tasks WHERE role_id=? AND room=? AND json_extract(input_json,'$.action')='bili_feedback' AND json_extract(input_json,'$.clip.id')=? LIMIT 1"
        )
        .get(roleId, room, evidenceId);
      if (old) throw Error('这份片段已有模型尝试。请查看原记录，用量未知的请求不会自动重发。');
      const m = clip.meta,
        text =
          '请核对 B 站 ' +
          m.bvid +
          ' 第 ' +
          m.part +
          ' 集的 ' +
          (m.fromMs / 1000).toFixed(3) +
          ' 至 ' +
          (m.toMs / 1000).toFixed(3) +
          ' 秒，仅依据这六格视频画面反馈。';
      const messageId = this.store.addMessage(roleId, room, 'user', text, 'desktop');
      const images = storeInputImages(this.store, roleId, messageId, [
        {buffer: clip.board, caption: '六格原始视频采样 · 没有音轨'},
      ]);
      return this.store.runtime.createTask({
        roleId,
        room,
        source: 'desktop',
        configId: expectedConfigId,
        transport: {generationOnly: true},
        input: {
          maintenance: true,
          action: 'bili_feedback',
          messageId,
          text,
          images,
          clip: m,
          sourceProof: this.studio.runner.sourceProof(messageId),
        },
      });
    });
    this.live.set(task.id, clip);
    const abort = () => {
      const job = [...this.studio.jobs.values()].find(c => c.taskId === task.id);
      job?.abort(Error('片段授权已失效。'));
    };
    clip.signal.addEventListener('abort', abort, {once: true});
    try {
      await this.studio.runner.schedule(task);
      return this.view(roleId, task.id);
    } finally {
      this.live.delete(task.id);
      clip.signal.removeEventListener('abort', abort);
    }
  }
  list(roleId, before = null) {
    this.store.role(roleId);
    if (before !== null && (!Number.isSafeInteger(before) || before < 1)) throw Error('无效分页位置。');
    const rows = this.db
      .prepare(
        `SELECT t.id,t.state,t.created,o.sequence,json_extract(t.input_json,'$.clip.bvid') AS bvid,
      json_extract(t.input_json,'$.clip.part') AS part FROM runtime_tasks t JOIN runtime_order o ON o.task_id=t.id WHERE t.role_id=? AND t.room='desktop'
      AND json_extract(t.input_json,'$.action')='bili_feedback' AND (? IS NULL OR o.sequence<?) ORDER BY o.sequence DESC LIMIT 13`
      )
      .all(roleId, before, before);
    return {items: rows.slice(0, 12), nextBefore: rows.length > 12 ? rows[11].sequence : null};
  }
  source(roleId, taskId) {
    const task = this.store.runtime.task(taskId),
      input = JSON.parse(task.input_json);
    if (
      task.role_id !== roleId ||
      task.room !== 'desktop' ||
      input.action !== 'bili_feedback' ||
      input.clip?.roleId !== roleId
    )
      throw Error('片段不属于所选角色。');
    this.store.memory.readSourceForContext(roleId, 'desktop', input.sourceProof.id);
    return {task, input};
  }
  view(roleId, taskId) {
    const {task, input} = this.source(roleId, taskId);
    const attempt = this.db
      .prepare(
        "SELECT a.state,a.evidence_json,r.state AS budgetState FROM task_attempts a LEFT JOIN budget_reservations r ON r.attempt_id=a.id WHERE a.task_id=? AND a.kind='model' ORDER BY a.ordinal DESC LIMIT 1"
      )
      .get(taskId);
    let answer = null;
    if (task.state === 'completed') {
      this.store.memory.assertContext(task.context_id, {roleId, room: 'desktop'});
      const output = this.db
        .prepare(
          "SELECT m.id,m.content FROM task_messages s JOIN messages m ON m.id=s.message_id WHERE s.task_id=? AND s.phase='output' AND m.role_id=? AND m.room='desktop'"
        )
        .get(taskId, roleId);
      if (!output) throw Error('反馈没有对应的助手消息。');
      this.store.memory.readSourceForContext(roleId, 'desktop', this.studio.runner.sourceProof(output.id).id);
      answer = output.content;
    }
    const proof = JSON.parse(attempt?.evidence_json || '{}'),
      external = proof.externalOutcome || proof.external;
    return {
      id: taskId,
      state: task.state,
      clip: input.clip,
      answer,
      unknown:
        attempt?.budgetState === 'unknown' ||
        (attempt?.state === 'unknown' && !['response_received', 'rejected', 'not_submitted'].includes(external)),
    };
  }
  async frame(roleId, taskId, frameId) {
    const {task, input} = this.source(roleId, taskId);
    const [image] = loadInputImages(this.store, roleId, task.input_id, input.images);
    const result = await readBoardFrame(image.buffer, input.clip, frameId);
    this.source(roleId, taskId);
    return result;
  }
}
