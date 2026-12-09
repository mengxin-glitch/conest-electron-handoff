import {BiliFeedback} from '../../bili-feedback.mjs';
import {feedbackMessages, checkedClipFeedback} from '../../bili-storyboard.mjs';

export const biliFeature = {
  id: 'bili',
  property: 'biliFeedback',
  createService: ({studio}) => new BiliFeedback(studio),
  turnHooks(biliFeedback) {
    return {
      async beforeTurn(ctx) {
        if (ctx.inputRecord.action !== 'bili_feedback') return;
        ctx.clip = ctx.inputRecord.clip;
        ctx.webSourceId = ctx.inputRecord.sourceProof.id;
        ctx.deferBeforeSubmit = true;
        ctx.beforeSerialize = () => biliFeedback.verify(ctx.task);
        await biliFeedback.verify(ctx.task);
      },
      async buildContext(ctx) {
        if (!ctx.clip) return;
        const image = ctx.parts.find(p => p.type === 'image_url');
        if (!image || ctx.images.length !== 1) throw Error('片段缺少已核对的六格图像。');
        await biliFeedback.verify(ctx.task);
        ctx.messages.splice(0, ctx.messages.length, ...feedbackMessages(ctx.clip, image.image_url.url));
      },
      beforeSubmit(ctx) {
        if (ctx.clip) biliFeedback.assert(ctx.task);
      },
      async validateResponse(ctx) {
        if (!ctx.clip) return;
        await biliFeedback.verify(ctx.task);
        ctx.controller.signal.throwIfAborted();
        ctx.studio.db.runtime.assertTask(ctx.task.id);
        ctx.studio.db.memory.assertContext(ctx.context.id, {roleId: ctx.roleId, room: ctx.room, route: ctx.route});
        if (ctx.studio.db.runtime.attempt(ctx.attemptId).state !== 'submitted') {
          throw Error('模型适配器缺少提交回执。');
        }
        ctx.result.answer = checkedClipFeedback(ctx.result.answer, ctx.clip);
      },
    };
  },
};
